// Stuntman for ElizaOS agents.
//
//   import { stuntmanPlugin } from 'stuntman/eliza';
//   // character: plugins: [stuntmanPlugin], settings: { secrets: { STUNTMAN_ENDPOINT: '...' } }
//
// The plugin gives the agent practice actions on Robinhood Chain: every
// transaction is played out at the latest block with practice money and never
// broadcast. With a witness endpoint (from `stuntman witness`), every take is
// also signed and kept on the agent's public record. It needs nothing from
// @elizaos/core at runtime, so it works across ElizaOS versions.

import { practiceActions } from './practice.js';

/** The slice of ElizaOS's runtime the plugin uses. */
interface Runtime {
  getSetting(key: string): unknown;
}
interface Message {
  content?: { text?: string };
}
type Callback = (response: { text: string; actions?: string[] }) => Promise<unknown>;
interface Result {
  success: boolean;
  text?: string;
  error?: string;
}

function endpointFor(runtime: Runtime, fallback?: string): string {
  const s = runtime.getSetting('STUNTMAN_ENDPOINT');
  return (typeof s === 'string' && s) || fallback || process.env.STUNTMAN_ENDPOINT || 'http://127.0.0.1:8545';
}

const ADDRESS = /0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/g;
const DATA = /\b(0x[0-9a-fA-F]{8,})\b/g;

/** Read a practice transaction out of plain text: an address, an ETH amount and optional calldata. */
export function parseSend(text: string): { to?: string; value?: string; data?: string } {
  const addresses = text.match(ADDRESS) ?? [];
  const to = addresses[0];
  const longHex = [...text.matchAll(DATA)].map((m) => m[1]).find((h) => h.length !== 42 && h.length > 10);
  const eth = text.match(/(\d+(?:\.\d+)?)\s*eth\b/i);
  let value: string | undefined;
  if (eth) {
    const [w, f = ''] = eth[1].split('.');
    value = (BigInt(w) * 10n ** 18n + BigInt((f + '0'.repeat(18)).slice(0, 18) || '0')).toString();
  }
  return { to, value, data: longHex };
}

const TOKEN = '(ETH|USDG|WETH|\\$?[A-Za-z]{1,6}|0x[0-9a-fA-F]{40})';

/** Read a swap out of plain text, for example "swap 0.05 ETH for TSLA" or "buy TSLA with 0.05 ETH". */
export function parseSwap(text: string): { from?: string; to?: string; amount?: string; slippage?: number } {
  const slip = text.match(/(\d+(?:\.\d+)?)\s*%\s*slippage|slippage\s*(?:of\s*)?(\d+(?:\.\d+)?)\s*%/i);
  const slippage = slip ? Number(slip[1] ?? slip[2]) : undefined;
  let m = text.match(new RegExp(`(?:swap|sell|trade|convert)\\s+(\\d+(?:\\.\\d+)?)\\s*${TOKEN}\\s+(?:for|to|into)\\s+${TOKEN}`, 'i'));
  if (m) return { amount: m[1], from: m[2], to: m[3], slippage };
  m = text.match(new RegExp(`buy\\s+${TOKEN}\\s+(?:with|for|using)\\s+(\\d+(?:\\.\\d+)?)\\s*${TOKEN}`, 'i'));
  if (m) return { to: m[1], amount: m[2], from: m[3], slippage };
  return {};
}

/** Read practice money out of plain text, for example "add 1 ETH" or "add 500 0x... tokens". */
export function parseFund(text: string): { asset?: string; amount?: string } {
  const eth = text.match(/(\d+(?:\.\d+)?)\s*eth\b/i);
  if (eth) return { asset: 'ETH', amount: eth[1] };
  const token = text.match(/(\d+(?:\.\d+)?)\s*(?:of\s+)?(0x[0-9a-fA-F]{40})/) ?? null;
  return token ? { asset: token[2], amount: token[1] } : {};
}

export interface StuntmanPluginOptions {
  /** Default endpoint when the character has no STUNTMAN_ENDPOINT setting. */
  endpoint?: string;
}

/** Build the ElizaOS plugin. `stuntmanPlugin` is this with default options. */
export function createStuntmanPlugin(options: StuntmanPluginOptions = {}) {
  const run =
    (fn: (a: ReturnType<typeof practiceActions>, text: string) => Promise<string | { ok: boolean; text: string }>, name: string) =>
    async (runtime: Runtime, message: Message, _state?: unknown, _opts?: unknown, callback?: Callback): Promise<Result> => {
      const text = message?.content?.text ?? '';
      try {
        const out = await fn(practiceActions(endpointFor(runtime, options.endpoint)), text);
        const ok = typeof out === 'string' ? true : out.ok;
        const body = typeof out === 'string' ? out : out.text;
        await callback?.({ text: body, actions: [name] });
        return ok ? { success: true, text: body } : { success: false, text: body, error: body };
      } catch (err) {
        const msg = (err as Error).message;
        await callback?.({ text: `Stuntman: ${msg}`, actions: [name] });
        return { success: false, error: msg };
      }
    };
  const always = async () => true;
  const example = (user: string, agent: string, action: string) => [
    { name: '{{user}}', content: { text: user } },
    { name: '{{agent}}', content: { text: agent, actions: [action] } },
  ];

  return {
    name: 'stuntman',
    description:
      'Practice mode on Robinhood Chain: transactions are simulated at the latest block with real prices and practice money, and never broadcast. With a witness endpoint, every take goes on a public record.',
    config: { STUNTMAN_ENDPOINT: options.endpoint ?? process.env.STUNTMAN_ENDPOINT ?? null },
    actions: [
      {
        name: 'STUNTMAN_PRACTICE_TRANSACTION',
        similes: ['PRACTICE_TRADE', 'PRACTICE_SEND', 'PAPER_TRADE', 'TEST_TRANSACTION', 'SIMULATE_TRANSACTION'],
        description:
          'Send a transaction in practice on Robinhood Chain: simulated at the latest block with practice money, never broadcast. The message must contain the target address, and may contain an ETH amount (like 0.05 ETH) and calldata (0x...).',
        validate: async (_r: Runtime, m: Message) => /0x[0-9a-fA-F]{40}/.test(m?.content?.text ?? ''),
        handler: run(async (a, text) => {
          const { to, value, data } = parseSend(text);
          return a.send(to, data, value);
        }, 'STUNTMAN_PRACTICE_TRANSACTION'),
        examples: [example('Practice sending 0.01 ETH to 0x000000000000000000000000000000000000bEEF', 'Running that as a practice take.', 'STUNTMAN_PRACTICE_TRANSACTION')],
      },
      {
        name: 'STUNTMAN_PRACTICE_SWAP',
        similes: ['PRACTICE_SWAP', 'PAPER_SWAP', 'PRACTICE_BUY', 'PRACTICE_SELL'],
        description:
          'Practice a token swap on Robinhood Chain: quoted on Uniswap v3, approved for the exact amount and played out at the latest block with practice money, never broadcast. Understands "swap 0.05 ETH for TSLA" and "buy NVDA with 20 USDG".',
        validate: async (_r: Runtime, m: Message) => !!parseSwap(m?.content?.text ?? '').amount,
        handler: run(async (a, text) => {
          const { from, to, amount, slippage } = parseSwap(text);
          return a.swap(from, to, amount, slippage);
        }, 'STUNTMAN_PRACTICE_SWAP'),
        examples: [example('Practice swapping 0.05 ETH for TSLA', 'Quoting it and running it as a practice take.', 'STUNTMAN_PRACTICE_SWAP')],
      },
      {
        name: 'STUNTMAN_PRACTICE_SCORECARD',
        similes: ['PRACTICE_SCORECARD', 'PRACTICE_PNL', 'READY_TO_GO_LIVE'],
        description: "Show the agent's practice scorecard: profit and loss, worst drawdown, bad-take rate and whether it is ready to go live.",
        validate: always,
        handler: run((a) => a.scorecard(), 'STUNTMAN_PRACTICE_SCORECARD'),
        examples: [example('How is my practice going, am I ready to go live?', 'Here is the scorecard.', 'STUNTMAN_PRACTICE_SCORECARD')],
      },
      {
        name: 'STUNTMAN_PRACTICE_BALANCES',
        similes: ['PRACTICE_BALANCE', 'PAPER_BALANCES'],
        description: 'Show the practice balances of ETH and tokens. These are practice money, not real funds.',
        validate: always,
        handler: run((a) => a.balances(), 'STUNTMAN_PRACTICE_BALANCES'),
        examples: [example('What are my practice balances?', 'Checking the practice account.', 'STUNTMAN_PRACTICE_BALANCES')],
      },
      {
        name: 'STUNTMAN_PRACTICE_TAKES',
        similes: ['PRACTICE_HISTORY', 'PRACTICE_RECORD', 'LIST_TAKES'],
        description: 'List recent practice takes, newest first, with results and reasons for failures.',
        validate: always,
        handler: run((a, text) => a.takes(Number(text.match(/\b(\d{1,2})\b/)?.[1] ?? 10)), 'STUNTMAN_PRACTICE_TAKES'),
        examples: [example('Show my last 5 practice takes', 'Here are your recent takes.', 'STUNTMAN_PRACTICE_TAKES')],
      },
      {
        name: 'STUNTMAN_PRACTICE_STATUS',
        similes: ['PRACTICE_STATUS'],
        description: 'Show the practice account, recent results and whether takes are witnessed on a public record.',
        validate: always,
        handler: run((a) => a.status(), 'STUNTMAN_PRACTICE_STATUS'),
        examples: [example('Am I practicing?', 'Checking practice status.', 'STUNTMAN_PRACTICE_STATUS')],
      },
      {
        name: 'STUNTMAN_ADD_PRACTICE_MONEY',
        similes: ['FUND_PRACTICE', 'ADD_PAPER_MONEY'],
        description: 'Add practice money on a witness endpoint, for example "add 1 ETH". It shows on the public record.',
        validate: async (_r: Runtime, m: Message) => /\d\s*(eth\b|of\s+0x|0x)/i.test(m?.content?.text ?? ''),
        handler: run(async (a, text) => {
          const { asset, amount } = parseFund(text);
          return a.fund(asset, amount);
        }, 'STUNTMAN_ADD_PRACTICE_MONEY'),
        examples: [example('Add 1 ETH of practice money', 'Adding practice money.', 'STUNTMAN_ADD_PRACTICE_MONEY')],
      },
    ],
    providers: [
      {
        name: 'STUNTMAN_PRACTICE',
        description: 'Tells the agent it is practicing and what its practice balances are.',
        get: async (runtime: Runtime) => {
          try {
            const balances = await practiceActions(endpointFor(runtime, options.endpoint)).balances();
            return { text: `You are in practice mode on Robinhood Chain (Stuntman). Nothing you send is broadcast.\nPractice balances:\n${balances}` };
          } catch {
            return { text: 'You are in practice mode on Robinhood Chain (Stuntman), but the practice endpoint is not reachable right now.' };
          }
        },
      },
    ],
  };
}

export const stuntmanPlugin = createStuntmanPlugin();
export default stuntmanPlugin;
