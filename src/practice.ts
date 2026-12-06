// Practice functions shared by the agent-framework integrations (Virtuals
// GAME, ElizaOS): each one is a JSON-RPC call to a Stuntman endpoint, either a
// witness endpoint or a local practice RPC.
import { parseUnits } from 'viem';
import { formatTake, sameRefusal } from './report.js';
import { remoteCall, RemoteError } from './remote.js';
import type { Take } from './store.js';
import { planSwap, type Call } from './swap.js';
import { scorecardText, type Scorecard } from './scorecard.js';

export const isAddress = (s: unknown): s is string => typeof s === 'string' && /^0x[0-9a-fA-F]{40}$/.test(s);

/** The practice functions as plain async functions, independent of the GAME SDK. */
export function practiceActions(endpoint: string, via?: Call) {
  const call = <T>(method: string, params: unknown[] = []) => (via ? via<T>(method, params) : remoteCall<T>(endpoint, method, params));
  let account: string | null = null;
  const who = async () => (account ??= (await call<{ account: string }>('stuntman_status')).account);

  return {
    async status(): Promise<string> {
      const s = await call<{ account: string; chainId: number; takes?: number }>('stuntman_status');
      const takes = await call<Take[]>('stuntman_takes', [200]);
      const filled = takes.filter((t) => t.status === 'filled').length;
      const failed = takes.filter((t) => t.status === 'reverted').length;
      const witnessed = /\/w\/[0-9a-f]{48}$/.test(endpoint);
      return [
        `Practicing as ${s.account} on chain ${s.chainId}. Nothing is ever broadcast.`,
        `Recent takes: ${takes.length} (${filled} filled, ${failed} failed).`,
        witnessed ? `Witnessed: every take is signed and kept on the public record at ${new URL(endpoint).origin}/a/${s.account}.` : 'Local practice: takes stay on this machine.',
      ].join('\n');
    },

    async balances(): Promise<string> {
      const rows = await call<{ token: string; symbol: string; formatted: string; practice: boolean }[]>('stuntman_balances');
      return rows.map((r) => `${r.symbol}: ${r.formatted}${r.practice ? '' : ' (real balance)'}${r.token === 'ETH' ? '' : ` [${r.token}]`}`).join('\n');
    },

    async send(to: string | undefined, data: string | undefined, value: string | undefined): Promise<{ ok: boolean; text: string }> {
      const from = await who();
      const tx: Record<string, string> = { from, data: data && /^0x[0-9a-fA-F]*$/.test(data) ? data : '0x' };
      if (to) {
        if (!isAddress(to)) return { ok: false, text: 'to must be a contract or wallet address (0x followed by 40 characters), or empty to deploy a contract.' };
        tx.to = to;
      }
      if (value) {
        if (!/^[0-9]+$/.test(value)) return { ok: false, text: 'value must be a whole number of wei, for example 50000000000000000 for 0.05 ETH.' };
        tx.value = `0x${BigInt(value).toString(16)}`;
      }
      try {
        const hash = await call<string>('eth_sendTransaction', [tx]);
        const take = (await call<Take[]>('stuntman_takes', [5])).find((t) => t.txHash.toLowerCase() === hash.toLowerCase());
        if (!take) return { ok: true, text: `Practice transaction ${hash}. Nothing was broadcast.` };
        return { ok: take.status === 'filled', text: `${formatTake(take)}\nNothing was broadcast.` };
      } catch (err) {
        const latest = (await call<Take[]>('stuntman_takes', [1]).catch(() => []))[0];
        if (err instanceof RemoteError && latest?.status === 'rejected' && Date.now() - Date.parse(latest.at) < 15_000 && sameRefusal(latest, err)) {
          return { ok: false, text: `${formatTake(latest)}\nNothing was broadcast.` };
        }
        const msg = (err as Error).message;
        if (/Out of practice ETH/.test(msg)) return { ok: false, text: `Not saved as a take (a first out-of-funds miss never counts)\n${msg}` };
        return { ok: false, text: msg };
      }
    },

    /** Quotes on Uniswap v3, then sends an exact approval when needed and the swap, all in practice. */
    async swap(from: string | undefined, to: string | undefined, amount: string | undefined, slippagePct?: number): Promise<{ ok: boolean; text: string }> {
      if (!from || !to || !amount) return { ok: false, text: 'Give the token to sell, the token to buy and the amount to sell, for example ETH, TSLA and 0.05.' };
      const account = await who();
      const rpc: Call = (method, params) => call(method, params ?? []);
      let plan;
      try {
        plan = await planSwap(rpc, account, { from, to, amount, slippagePct });
      } catch (err) {
        return { ok: false, text: (err as Error).message };
      }
      // One "nothing was broadcast" for the whole swap, not one per take.
      const lines = [plan.describe];
      const body = (t: string) => t.replace(/\n?Nothing was broadcast\.\s*$/, '');
      for (const tx of plan.txs) {
        const out = await this.send(tx.to, tx.data, tx.value.toString());
        lines.push('', body(out.text));
        if (!out.ok) return { ok: false, text: [...lines, 'Nothing was broadcast.'].join('\n') };
      }
      return { ok: true, text: [...lines, 'Nothing was broadcast.'].join('\n') };
    },

    async scorecard(): Promise<string> {
      const s = await call<Scorecard>('stuntman_scorecard');
      const witnessed = /\/w\/[0-9a-f]{48}$/.test(endpoint);
      const link = witnessed ? `\nShareable record: ${new URL(endpoint).origin}/a/${await who()}` : '';
      return `${scorecardText(s)}${link}`;
    },

    async takes(limit = 10): Promise<string> {
      const takes = await call<Take[]>('stuntman_takes', [Math.max(1, Math.min(50, limit))]);
      return takes.length ? takes.map((t) => formatTake(t)).join('\n\n') : 'No takes yet.';
    },

    async fund(asset: string | undefined, amount: string | undefined): Promise<{ ok: boolean; text: string }> {
      if (!asset || !amount) return { ok: false, text: 'Give an asset (ETH or a token address) and an amount, for example ETH and 1.' };
      const isEth = asset.toUpperCase() === 'ETH';
      if (!isEth && !isAddress(asset)) return { ok: false, text: 'asset must be ETH or a token address.' };
      let decimals = 18;
      if (!isEth) {
        const raw = await call<string>('eth_call', [{ to: asset, data: '0x313ce567' }, 'latest']);
        decimals = Number(BigInt(raw));
      }
      try {
        const units = parseUnits(amount, decimals);
        const r = await call<{ symbol: string; decimals: number; balance: string }>('stuntman_fund', [isEth ? 'ETH' : asset, units.toString()]);
        return { ok: true, text: `Added ${amount} ${r.symbol} of practice money.` };
      } catch (err) {
        const msg = (err as Error).message;
        return {
          ok: false,
          text: /method|not found|unsupported/i.test(msg) ? 'This endpoint does not add practice money. Use "stuntman fund" on the machine running it.' : msg,
        };
      }
    },
  };
}


/** The bits of zod used to describe tool inputs; any zod 3 or 4 fits. */
export interface ZodLike {
  object: (shape: Record<string, unknown>) => unknown;
  string: () => { describe: (d: string) => unknown; optional: () => { describe: (d: string) => unknown } };
  number: () => {
    int: () => { min: (n: number) => { max: (n: number) => { optional: () => { describe: (d: string) => unknown } } } };
    min: (n: number) => { max: (n: number) => { optional: () => { describe: (d: string) => unknown } } };
  };
}

export interface PracticeTool {
  name: string;
  description: string;
  schema: unknown;
  run: (args: Record<string, unknown>) => Promise<string>;
}

/** What an agent should know while practicing, for its system prompt. */
export const PRACTICE_INSTRUCTIONS =
  'You are in practice mode on Robinhood Chain through Stuntman. Every transaction you send is simulated at the latest block with practice money and never broadcast. Practice a trade before making it for real, and read the result before deciding.';

/** The practice functions as framework-neutral tools: name, description, input schema and a runner that always returns text. */
export function practiceTools(endpoint: string, z: ZodLike): PracticeTool[] {
  const a = practiceActions(endpoint);
  const text = (out: string | { ok: boolean; text: string }) => (typeof out === 'string' ? out : out.ok ? out.text : `Failed: ${out.text}`);
  const safe = (fn: (args: Record<string, unknown>) => Promise<string | { ok: boolean; text: string }>) => async (args: Record<string, unknown>) => {
    try {
      return text(await fn(args ?? {}));
    } catch (err) {
      return `Failed: ${(err as Error).message}`;
    }
  };
  const str = (v: unknown) => (v === null || v === undefined || v === '' ? undefined : String(v));
  return [
    {
      name: 'stuntman_practice_status',
      description: 'Show the practice account on Robinhood Chain, recent practice results, and whether takes are witnessed on a public record. Every transaction sent through Stuntman is practice: simulated, never broadcast.',
      schema: z.object({}),
      run: safe(() => a.status()),
    },
    {
      name: 'stuntman_practice_balances',
      description: 'Practice balances of ETH and tokens on Robinhood Chain. These are practice money, not real funds.',
      schema: z.object({}),
      run: safe(() => a.balances()),
    },
    {
      name: 'stuntman_practice_scorecard',
      description: "The agent's scorecard: profit and loss at today's prices, worst drawdown, bad-take rate and a ready-to-go-live verdict with the checks behind it.",
      schema: z.object({}),
      run: safe(() => a.scorecard()),
    },
    {
      name: 'stuntman_practice_takes',
      description: 'Recent practice takes, newest first, with results and the reason for any failure.',
      schema: z.object({ limit: z.number().int().min(1).max(50).optional().describe('How many takes, up to 50. Default 10.') }),
      run: safe((args) => a.takes(Number(args.limit ?? 10))),
    },
    {
      name: 'stuntman_send_practice_transaction',
      description: 'Send any transaction in practice: simulated at the latest block of Robinhood Chain with practice money, never broadcast. Returns whether it filled and what changed.',
      schema: z.object({
        to: z.string().optional().describe('Contract or wallet address. Leave out to deploy a contract.'),
        data: z.string().optional().describe('Calldata as 0x hex. Leave out for a plain ETH send.'),
        value: z.string().optional().describe('ETH to send, in wei as a whole number.'),
      }),
      run: safe((args) => a.send(str(args.to), str(args.data), str(args.value))),
    },
    {
      name: 'stuntman_practice_swap',
      description:
        'Practice a token swap on Robinhood Chain: quoted on Uniswap v3, routed through the best pool, approved for the exact amount and played out at the latest block with practice money. Never broadcast. Tokens: ETH, USDG, a Robinhood stock ticker such as TSLA or NVDA, or a token address.',
      schema: z.object({
        from: z.string().describe('Token to sell: ETH, USDG, a stock ticker such as TSLA, or an address'),
        to: z.string().describe('Token to buy: ETH, USDG, a stock ticker such as TSLA, or an address'),
        amount: z.string().describe('Amount of the token to sell, in whole units, for example 0.05'),
        slippage: z.number().min(0).max(50).optional().describe('Worst price accepted, percent below the quote. Default 0.5.'),
      } as Record<string, unknown>),
      run: safe((args) => a.swap(str(args.from), str(args.to), str(args.amount), args.slippage === undefined || args.slippage === null ? undefined : Number(args.slippage))),
    },
    {
      name: 'stuntman_add_practice_money',
      description: 'Add practice money on a witness endpoint. It shows on the public record.',
      schema: z.object({
        asset: z.string().describe('ETH or a token address'),
        amount: z.string().describe('Amount in whole units, for example 1 or 250.5'),
      }),
      run: safe((args) => a.fund(str(args.asset), str(args.amount))),
    },
  ];
}
