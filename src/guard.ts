// stuntman/guard: the safety limits an agent practiced with, applied live.
//
//   import { guardWalletClient } from 'stuntman/guard';
//   const wallet = guardWalletClient(walletClient);   // reads ./stuntman-limits.json or STUNTMAN_LIMITS
//
// Every sendTransaction and writeContract is checked before it is signed:
// allowed contracts and tokens, unlimited approvals, slippage against a fresh
// Uniswap quote, the max trade size, and the daily loss cap (from the wallet's
// value at the start of the UTC day). A transaction that breaks a limit throws
// LimitError and is never sent.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { decodeFunctionData, encodeFunctionData, formatUnits, parseAbi, type Hex } from 'viem';
import { decodeRouterSwap, normalizeLimits, ruleBreach, slippageBreach, type Limits } from './limits.js';
import { priceTokens } from './scorecard.js';
import { USDG, WETH, type Call } from './swap.js';

export type { Limits };

export class LimitError extends Error {
  constructor(public readonly breach: string) {
    super(`Stuntman guard: this transaction ${breach}. It was not sent.`);
    this.name = 'LimitError';
  }
}

/** Limits from an object, a JSON string, a file, STUNTMAN_LIMITS, or ./stuntman-limits.json. */
export function loadLimits(source?: Limits | string): Limits {
  if (source && typeof source === 'object') return normalizeLimits(source);
  let text = typeof source === 'string' ? source : process.env.STUNTMAN_LIMITS;
  if (text && !text.trim().startsWith('{') && existsSync(text)) text = readFileSync(text, 'utf8');
  if (!text && existsSync('stuntman-limits.json')) text = readFileSync('stuntman-limits.json', 'utf8');
  if (!text) throw new Error('No limits found. Run "stuntman limits export > stuntman-limits.json", or set STUNTMAN_LIMITS.');
  return normalizeLimits(JSON.parse(text));
}

const ERC20 = parseAbi(['function balanceOf(address) view returns (uint256)', 'function decimals() view returns (uint8)', 'function symbol() view returns (string)', 'function transfer(address,uint256) returns (bool)']);

export interface GuardOptions {
  limits?: Limits | string;
  /** The wallet the guard protects. */
  account: string;
  /** Any Robinhood Chain RPC, for quotes and balances. */
  rpcUrl?: string;
  /** Where the start-of-day value is kept. Default ~/.stuntman/guard-<account>.json. */
  stateFile?: string | null;
  fetcher?: typeof fetch;
}

export interface Guard {
  limits: Limits;
  /** Throws LimitError when the transaction breaks a limit. */
  check(tx: { to?: string | null; data?: string; value?: bigint | string | number }): Promise<void>;
}

export function createGuard(opts: GuardOptions): Guard {
  const limits = loadLimits(opts.limits);
  const rpcUrl = opts.rpcUrl ?? process.env.STUNTMAN_LIVE_RPC_URL ?? 'https://rpc.mainnet.chain.robinhood.com';
  const fetcher = opts.fetcher ?? fetch;
  let id = 0;
  const call: Call = async <T>(method: string, params: unknown[] = []) => {
    const res = await fetcher(rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) });
    const out = (await res.json()) as { result?: T; error?: { message: string } };
    if (out.error) throw new Error(out.error.message);
    return out.result as T;
  };
  const account = opts.account.toLowerCase();
  const stateFile = opts.stateFile === null ? null : (opts.stateFile ?? join(process.env.STUNTMAN_HOME ?? join(homedir(), '.stuntman'), `guard-${account}.json`));
  const tokens = [...new Set([USDG, ...(limits.allowTokens ?? []).filter((t) => t !== WETH)])];

  const portfolioUsd = async (): Promise<number> => {
    const eth = BigInt(await call<string>('eth_getBalance', [account, 'latest']));
    const rows = await Promise.all(
      tokens.map(async (t) => {
        const read = (fn: 'balanceOf' | 'decimals', args: unknown[] = []) =>
          call<Hex>('eth_call', [{ to: t, data: encodeFunctionData({ abi: ERC20, functionName: fn, args: args as never }) }, 'latest']);
        const [bal, dec] = await Promise.all([read('balanceOf', [account]), read('decimals')]);
        return { token: t, symbol: t, decimals: Number(BigInt(dec)), raw: BigInt(bal) };
      }),
    );
    const prices = await priceTokens(call, [{ token: 'ETH', decimals: 18 }, ...rows]);
    let total = Number(formatUnits(eth, 18)) * (prices.get('eth') ?? 0);
    for (const r of rows) total += Number(formatUnits(r.raw, r.decimals)) * (prices.get(r.token) ?? 0);
    return total;
  };

  const today = () => new Date().toISOString().slice(0, 10);
  let memo: { day: string; startUsd: number } | null = null;
  const startOfDay = async (now: number): Promise<number> => {
    if (!memo && stateFile && existsSync(stateFile)) {
      try {
        memo = JSON.parse(readFileSync(stateFile, 'utf8'));
      } catch {
        memo = null;
      }
    }
    if (!memo || memo.day !== today()) {
      memo = { day: today(), startUsd: now };
      if (stateFile) {
        mkdirSync(dirname(stateFile), { recursive: true });
        writeFileSync(stateFile, JSON.stringify(memo), { mode: 0o600 });
      }
    }
    return memo.startUsd;
  };

  const tradeUsd = async (tx: { to: string | null; data: string; value: bigint }): Promise<number> => {
    const parts: { token: string; decimals: number; raw: bigint }[] = [];
    if (tx.value > 0n) parts.push({ token: 'ETH', decimals: 18, raw: tx.value });
    const swap = decodeRouterSwap(tx.to, tx.data);
    if (swap && !(swap.path[0] === WETH && tx.value > 0n)) {
      const dec = swap.path[0] === WETH ? 18 : Number(BigInt(await call<Hex>('eth_call', [{ to: swap.path[0], data: encodeFunctionData({ abi: ERC20, functionName: 'decimals' }) }, 'latest'])));
      parts.push({ token: swap.path[0] === WETH ? 'ETH' : swap.path[0], decimals: dec, raw: swap.amountIn });
    }
    if (tx.to && tx.data.toLowerCase().startsWith('0xa9059cbb')) {
      try {
        const d = decodeFunctionData({ abi: ERC20, data: tx.data as Hex });
        const dec = Number(BigInt(await call<Hex>('eth_call', [{ to: tx.to, data: encodeFunctionData({ abi: ERC20, functionName: 'decimals' }) }, 'latest'])));
        parts.push({ token: tx.to.toLowerCase(), decimals: dec, raw: d.args[1] as bigint });
      } catch {
        /* not a transfer */
      }
    }
    if (!parts.length) return 0;
    const prices = await priceTokens(call, parts);
    return parts.reduce((s, p) => s + Number(formatUnits(p.raw, p.decimals)) * (prices.get(p.token === 'ETH' ? 'eth' : p.token) ?? 0), 0);
  };

  return {
    limits,
    async check(raw) {
      const tx = { to: raw.to ? String(raw.to) : null, data: String(raw.data ?? '0x'), value: BigInt(raw.value ?? 0) };
      const rule = ruleBreach(limits, tx) ?? (await slippageBreach(limits, call, tx));
      if (rule) throw new LimitError(rule);
      if (limits.maxTradeUsd !== undefined) {
        const size = await tradeUsd(tx);
        if (size > limits.maxTradeUsd) throw new LimitError(`sends out $${size.toFixed(2)}, over the $${limits.maxTradeUsd} max trade`);
      }
      if (limits.dailyLossUsd !== undefined) {
        const now = await portfolioUsd();
        const start = await startOfDay(now);
        if (start - now > limits.dailyLossUsd) throw new LimitError(`comes after a $${(start - now).toFixed(2)} loss today, over the $${limits.dailyLossUsd} daily cap`);
      }
    },
  };
}

interface WalletLike {
  account?: { address: string } | null;
  sendTransaction: (args: Record<string, unknown>) => Promise<unknown>;
  writeContract?: (args: Record<string, unknown>) => Promise<unknown>;
}

/** A viem wallet client that checks every transaction against the limits before signing it. */
export function guardWalletClient<W extends WalletLike>(wallet: W, opts: Partial<GuardOptions> = {}): W & { guard: Guard } {
  const account = opts.account ?? wallet.account?.address;
  if (!account) throw new Error('guardWalletClient needs a wallet client with an account, or pass { account }.');
  const guard = createGuard({ ...opts, account });
  return new Proxy(wallet, {
    get(target, prop, receiver) {
      if (prop === 'guard') return guard;
      if (prop === 'sendTransaction') {
        return async (args: Record<string, unknown>) => {
          await guard.check({ to: args.to as string, data: args.data as string, value: args.value as bigint });
          return target.sendTransaction(args);
        };
      }
      if (prop === 'writeContract' && target.writeContract) {
        return async (args: Record<string, unknown>) => {
          const encode = encodeFunctionData as unknown as (o: { abi: unknown; functionName: unknown; args: unknown }) => Hex;
          const data = encode({ abi: args.abi, functionName: args.functionName, args: args.args });
          await guard.check({ to: args.address as string, data, value: args.value as bigint });
          return target.writeContract!(args);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  }) as W & { guard: Guard };
}
