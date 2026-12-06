// Safety limits: the same rules in practice and live.
//
// In practice, a take that breaks a limit is refused and kept on the record as
// a limit breach. Live, stuntman/guard refuses the same transaction before it
// is signed. So the limits an agent rehearses with are the limits it runs with.

import { decodeFunctionData, formatUnits, type Hex } from 'viem';
import { bestRoute, SWAP_ROUTER_ABI, STOCK_TOKENS, UNISWAP, USDG, WETH, type Call } from './swap.js';

export interface Limits {
  /** Largest value one transaction may send out, in USD at today's prices. */
  maxTradeUsd?: number;
  /** Largest loss allowed over the last 24 hours, in USD. */
  dailyLossUsd?: number;
  /** Largest slippage a swap may accept, in percent below the quote. */
  maxSlippagePct?: number;
  /** Tokens the agent may trade (addresses or tickers). Empty: any. */
  allowTokens?: string[];
  /** Contracts the agent may call besides those tokens. Empty: any. */
  allowContracts?: string[];
  /** Refuse approvals of unlimited amounts. On unless set to false. */
  noUnlimitedApprovals?: boolean;
}

const UNLIMITED = 1n << 128n;
const APPROVE = '0x095ea7b3';
const isAddr = (s: string) => /^0x[0-9a-fA-F]{40}$/.test(s);

function addressOf(token: string): string {
  const t = token.trim();
  if (isAddr(t)) return t.toLowerCase();
  const up = t.toUpperCase();
  if (up === 'ETH' || up === 'WETH') return WETH;
  if (up === 'USDG') return USDG;
  const stock = STOCK_TOKENS[up.replace(/^\$/, '')];
  if (!stock) throw new Error(`Unknown token "${token}" in the limits. Use ETH, USDG, a Robinhood stock ticker or an address.`);
  return stock;
}

/** Checks and tidies limits from a file, flags or an API. */
export function normalizeLimits(input: unknown): Limits {
  const o = (input ?? {}) as Record<string, unknown>;
  const num = (k: string, max: number) => {
    if (o[k] === undefined || o[k] === null || o[k] === '') return undefined;
    const v = Number(o[k]);
    if (!Number.isFinite(v) || v < 0 || v > max) throw new Error(`${k} must be a number from 0 to ${max}.`);
    return v;
  };
  const list = (k: string, map: (s: string) => string) => {
    const v = o[k];
    if (v === undefined || v === null || v === '') return undefined;
    const items = (Array.isArray(v) ? v : String(v).split(',')).map((x) => String(x).trim()).filter(Boolean);
    return items.length ? [...new Set(items.map(map))] : undefined;
  };
  const out: Limits = {
    maxTradeUsd: num('maxTradeUsd', 1e12),
    dailyLossUsd: num('dailyLossUsd', 1e12),
    maxSlippagePct: num('maxSlippagePct', 100),
    allowTokens: list('allowTokens', addressOf),
    allowContracts: list('allowContracts', (s) => {
      if (!isAddr(s)) throw new Error(`allowContracts takes addresses; "${s}" is not one.`);
      return s.toLowerCase();
    }),
    noUnlimitedApprovals: o.noUnlimitedApprovals === false || o.noUnlimitedApprovals === 'false' ? false : true,
  };
  for (const k of Object.keys(out) as (keyof Limits)[]) if (out[k] === undefined) delete out[k];
  return out;
}

export function describeLimits(l: Limits): string {
  const lines = [
    l.maxTradeUsd !== undefined ? `Max trade: $${l.maxTradeUsd}` : '',
    l.dailyLossUsd !== undefined ? `Daily loss cap: $${l.dailyLossUsd}` : '',
    l.maxSlippagePct !== undefined ? `Max slippage: ${l.maxSlippagePct}%` : '',
    l.allowTokens?.length ? `Tokens allowed: ${l.allowTokens.join(', ')}` : '',
    l.allowContracts?.length ? `Other contracts allowed: ${l.allowContracts.join(', ')}` : '',
    l.noUnlimitedApprovals !== false ? 'Unlimited approvals: refused' : 'Unlimited approvals: allowed',
  ].filter(Boolean);
  return lines.join('\n');
}

interface SwapView {
  path: string[];
  fees: number[];
  amountIn: bigint;
  minOut: bigint;
}

/** The swap inside SwapRouter02 calldata (direct, or wrapped in multicall with an unwrap). */
export function decodeRouterSwap(to: string | null, data: string): SwapView | null {
  if (!to || to.toLowerCase() !== UNISWAP.router) return null;
  let calls: Hex[] = [data as Hex];
  try {
    const top = decodeFunctionData({ abi: SWAP_ROUTER_ABI, data: data as Hex });
    if (top.functionName === 'multicall') calls = [...(top.args[1] as Hex[])];
  } catch {
    return null;
  }
  let swap: SwapView | null = null;
  let unwrapMin: bigint | null = null;
  for (const c of calls) {
    try {
      const d = decodeFunctionData({ abi: SWAP_ROUTER_ABI, data: c });
      if (d.functionName === 'exactInputSingle') {
        const p = d.args[0] as { tokenIn: string; tokenOut: string; fee: number; amountIn: bigint; amountOutMinimum: bigint };
        swap = { path: [p.tokenIn.toLowerCase(), p.tokenOut.toLowerCase()], fees: [Number(p.fee)], amountIn: p.amountIn, minOut: p.amountOutMinimum };
      } else if (d.functionName === 'exactInput') {
        const p = d.args[0] as { path: Hex; amountIn: bigint; amountOutMinimum: bigint };
        const raw = p.path.slice(2);
        const path = [`0x${raw.slice(0, 40)}`];
        const fees: number[] = [];
        for (let i = 40; i < raw.length; i += 46) {
          fees.push(parseInt(raw.slice(i, i + 6), 16));
          path.push(`0x${raw.slice(i + 6, i + 46)}`);
        }
        swap = { path, fees, amountIn: p.amountIn, minOut: p.amountOutMinimum };
      } else if (d.functionName === 'unwrapWETH9') {
        unwrapMin = d.args[0] as bigint;
      }
    } catch {
      /* not a call we read */
    }
  }
  if (swap && swap.minOut === 0n && unwrapMin !== null) swap.minOut = unwrapMin;
  return swap;
}

/** Checks that need no prices: allowed contracts and tokens, unlimited approvals. */
export function ruleBreach(l: Limits, tx: { to: string | null; data: string }): string | null {
  const to = tx.to?.toLowerCase() ?? null;
  const data = (tx.data ?? '0x').toLowerCase();
  if (data.startsWith(APPROVE) && data.length >= 138 && l.noUnlimitedApprovals !== false && BigInt(`0x${data.slice(74, 138)}`) >= UNLIMITED) {
    return 'unlimited approval';
  }
  const tokens = l.allowTokens ?? [];
  const contracts = l.allowContracts ?? [];
  if (tokens.length || contracts.length) {
    if (to && !tokens.includes(to) && !contracts.includes(to) && to !== UNISWAP.router) return `calls ${to}, which isn't on the allowed list`;
    const swap = decodeRouterSwap(to, data);
    if (swap && tokens.length) {
      const off = swap.path.find((t) => t !== WETH && !tokens.includes(t));
      if (off) return `trades ${off}, which isn't an allowed token`;
    }
  }
  return null;
}

/** Slippage a router swap accepts, against a fresh quote for its exact path. */
export async function slippageBreach(l: Limits, call: Call, tx: { to: string | null; data: string }): Promise<string | null> {
  if (l.maxSlippagePct === undefined) return null;
  const swap = decodeRouterSwap(tx.to, tx.data);
  if (!swap || swap.amountIn === 0n) return null;
  const quote = await quotePath(call, swap.path, swap.amountIn).catch(() => null);
  if (!quote) return null;
  const accepted = Number(((quote - (swap.minOut > quote ? quote : swap.minOut)) * 10000n) / quote) / 100;
  return accepted > l.maxSlippagePct ? `accepts ${accepted}% slippage, over the ${l.maxSlippagePct}% limit` : null;
}

async function quotePath(call: Call, path: string[], amountIn: bigint): Promise<bigint> {
  // The best quote available now for the same tokens: what the swap could have asked for.
  const route = await bestRoute(call, path[0], path[path.length - 1], amountIn);
  if (!route) throw new Error('no quote');
  return route.amountOut;
}

export interface Valued {
  token: string;
  symbol: string;
  decimals: number;
  delta: string;
}

const keyOf = (t: string) => (t === 'ETH' ? 'eth' : t.toLowerCase());

/** USD sent out by a set of balance changes, leaving gas aside. */
export function outflowUsd(changes: Valued[], prices: Map<string, number>, gasWei = 0n): number {
  let total = 0;
  for (const c of changes) {
    let d = BigInt(c.delta);
    if (c.token === 'ETH') d += gasWei;
    if (d >= 0n) continue;
    total += Number(formatUnits(-d, c.decimals)) * (prices.get(keyOf(c.token)) ?? 0);
  }
  return total;
}

/** USD change of a set of balance changes, gas included. */
export function changeUsd(changes: Valued[], prices: Map<string, number>): number {
  return changes.reduce((s, c) => s + Number(formatUnits(BigInt(c.delta), c.decimals)) * (prices.get(keyOf(c.token)) ?? 0), 0);
}

/** Size and daily loss, once the take's effect is known. */
export function valueBreach(l: Limits, take: { changes: Valued[]; gasWei: bigint }, recent: Valued[][], prices: Map<string, number>): string | null {
  if (l.maxTradeUsd !== undefined) {
    const size = outflowUsd(take.changes, prices, take.gasWei);
    if (size > l.maxTradeUsd) return `sends out $${size.toFixed(2)}, over the $${l.maxTradeUsd} max trade`;
  }
  if (l.dailyLossUsd !== undefined) {
    const day = [...recent, take.changes].reduce((s, ch) => s + changeUsd(ch, prices), 0);
    if (-day > l.dailyLossUsd) return `would bring the last 24 hours to a $${(-day).toFixed(2)} loss, over the $${l.dailyLossUsd} daily cap`;
  }
  return null;
}
