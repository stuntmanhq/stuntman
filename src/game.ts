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

import { parseUnits } from 'viem';
import { formatTake } from './report.js';
import { remoteCall, RemoteError } from './remote.js';
import type { Take } from './store.js';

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

const isAddress = (s: unknown): s is string => typeof s === 'string' && /^0x[0-9a-fA-F]{40}$/.test(s);

/** The practice functions as plain async functions, independent of the GAME SDK. */
export function practiceActions(endpoint: string) {
  const call = <T>(method: string, params: unknown[] = []) => remoteCall<T>(endpoint, method, params);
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
        if (err instanceof RemoteError && latest?.status === 'rejected' && Date.now() - Date.parse(latest.at) < 15_000) {
          return { ok: false, text: `${formatTake(latest)}\nNothing was broadcast.` };
        }
        return { ok: false, text: (err as Error).message };
      }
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
