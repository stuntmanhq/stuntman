// Stuntman for Virtuals GAME agents.
//
//   import { GameAgent } from '@virtuals-protocol/game';
//   import { stuntmanWorker } from 'stuntman/game';
//
//   const agent = new GameAgent(process.env.GAME_API_KEY, {
//     name: 'My trader',
//     goal: 'Trade on Robinhood Chain',
//     description: '...',
//     workers: [await stuntmanWorker({ endpoint: process.env.STUNTMAN_ENDPOINT })],
//   });
//
// The worker gives the agent practice functions: every transaction it sends is
// played out at the latest block with practice money and never broadcast. With
// a witness endpoint (from `stuntman witness`), every take is also signed and
// kept on the agent's public record.

import { practiceActions } from './practice.js';

export { practiceActions } from './practice.js';

export interface StuntmanWorkerOptions {
  /** A witness endpoint (https://stuntmanhq.xyz/w/...) or a local practice RPC (http://127.0.0.1:8545). */
  endpoint?: string;
  id?: string;
  name?: string;
  description?: string;
}

interface GameModule {
  GameWorker: new (o: { id: string; name: string; description: string; functions: unknown[]; getEnvironment?: () => Promise<Record<string, unknown>> }) => unknown;
  GameFunction: new (o: { name: string; description: string; args: { name: string; description: string; optional?: boolean }[]; executable: (args: Record<string, string | undefined>, logger: (m: string) => void) => Promise<unknown> }) => unknown;
  ExecutableGameFunctionResponse: new (status: unknown, feedback: string) => unknown;
  ExecutableGameFunctionStatus: { Done: unknown; Failed: unknown };
}

async function loadGame(): Promise<GameModule> {
  const name = '@virtuals-protocol/game';
  try {
    return (await import(name)) as GameModule;
  } catch {
    throw new Error('stuntman/game needs the Virtuals GAME SDK. Install it with: npm install @virtuals-protocol/game');
  }
}

/** A GAME worker with Stuntman's practice functions. */
export async function stuntmanWorker(options: StuntmanWorkerOptions = {}): Promise<unknown> {
  const endpoint = options.endpoint ?? process.env.STUNTMAN_ENDPOINT ?? 'http://127.0.0.1:8545';
  const game = await loadGame();
  const actions = practiceActions(endpoint);
  const done = (text: string) => new game.ExecutableGameFunctionResponse(game.ExecutableGameFunctionStatus.Done, text);
  const failed = (text: string) => new game.ExecutableGameFunctionResponse(game.ExecutableGameFunctionStatus.Failed, text);
  const safe = (fn: (args: Record<string, string | undefined>) => Promise<{ ok: boolean; text: string } | string>) => async (args: Record<string, string | undefined>) => {
    try {
      const out = await fn(args);
      return typeof out === 'string' ? done(out) : out.ok ? done(out.text) : failed(out.text);
    } catch (err) {
      return failed((err as Error).message);
    }
  };

  const functions = [
    new game.GameFunction({
      name: 'practice_status',
      description: 'Show the practice account, recent takes and whether takes are witnessed on a public record.',
      args: [],
      executable: safe(() => actions.status()),
    }),
    new game.GameFunction({
      name: 'practice_balances',
      description: 'Practice balances of ETH and tokens. These are practice money, not real funds.',
      args: [],
      executable: safe(() => actions.balances()),
    }),
    new game.GameFunction({
      name: 'send_practice_transaction',
      description:
        'Send a transaction in practice: it is simulated at the latest block of Robinhood Chain with real prices and practice money, and never broadcast. Returns whether it filled or failed and what changed.',
      args: [
        { name: 'to', description: 'Contract or wallet address. Leave empty to deploy a contract.', optional: true },
        { name: 'data', description: 'Calldata as 0x hex. Empty for a plain ETH send.', optional: true },
        { name: 'value', description: 'ETH to send, in wei as a whole number.', optional: true },
      ],
      executable: safe((a) => actions.send(a.to, a.data, a.value)),
    }),
    new game.GameFunction({
      name: 'practice_swap',
      description:
        'Practice a token swap on Robinhood Chain: quoted on Uniswap v3, routed through the best pool, approved for the exact amount and played out at the latest block with practice money. Never broadcast. Tokens: ETH, USDG, a Robinhood stock ticker such as TSLA, or an address.',
      args: [
        { name: 'from', description: 'Token to sell: ETH, USDG, a stock ticker or an address' },
        { name: 'to', description: 'Token to buy: ETH, USDG, a stock ticker or an address' },
        { name: 'amount', description: 'Amount of the token to sell, in whole units, for example 0.05' },
        { name: 'slippage', description: 'Worst price accepted, percent below the quote. Default 0.5', optional: true },
      ],
      executable: safe((a) => actions.swap(a.from, a.to, a.amount, a.slippage ? Number(a.slippage) : undefined)),
    }),
    new game.GameFunction({
      name: 'practice_scorecard',
      description: "The agent's scorecard: profit and loss at today's prices, worst drawdown, bad-take rate and whether it is ready to go live.",
      args: [],
      executable: safe(() => actions.scorecard()),
    }),
    new game.GameFunction({
      name: 'list_practice_takes',
      description: 'Recent practice takes, newest first, with results and reasons for failures.',
      args: [{ name: 'limit', description: 'How many takes, up to 50. Default 10.', optional: true }],
      executable: safe((a) => actions.takes(Number(a.limit ?? 10) || 10)),
    }),
    new game.GameFunction({
      name: 'add_practice_money',
      description: 'Add practice money (witness endpoints only). It shows on the public record.',
      args: [
        { name: 'asset', description: 'ETH or a token address' },
        { name: 'amount', description: 'Amount in whole units, for example 1 or 250.5' },
      ],
      executable: safe((a) => actions.fund(a.asset, a.amount)),
    }),
  ];

  return new game.GameWorker({
    id: options.id ?? 'stuntman_practice',
    name: options.name ?? 'Stuntman practice',
    description:
      options.description ??
      'Practices trades on Robinhood Chain before they are real: transactions are simulated at the latest block with real prices and practice money, and never broadcast.',
    functions,
    getEnvironment: async () => ({ practice: true, endpoint: new URL(endpoint).origin }),
  });
}
