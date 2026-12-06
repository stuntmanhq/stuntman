// Bad days on purpose. An agent that only ever practices on a calm market has
// proven nothing, so "stuntman stress" makes the practice RPC hostile:
//
//   slippage   another trader buys ahead of each ETH-paid swap, moving the price
//   feed       price quotes (Uniswap's quoter, Chainlink feeds) read too high
//   fail       a share of RPC requests fail like a dropped connection
//   latency    every answer comes late
//   gas        gas costs a multiple of the real price
//
// Every effect is real simulation, not a made-up result: the front-run is a
// real swap played out in the same block, before the agent's.

import { formatUnits, numberToHex, type Hex } from 'viem';
import { decodeRouterSwap } from './limits.js';
import { bestRoute, quoteCalldata, swapCalldata, UNISWAP, WETH, type Call } from './swap.js';
import type { SimCall } from './simulate.js';

export interface Stress {
  /** Price move against each ETH-paid swap, in percent. */
  slippagePct?: number;
  /** How much too high price quotes read, in percent. */
  feedSkewPct?: number;
  /** Share of RPC requests that fail, in percent. */
  failPct?: number;
  /** Most extra delay per answer, in milliseconds. */
  latencyMs?: number;
  /** Gas price multiplier. */
  gasMultiplier?: number;
}

export const PRESETS: Record<string, Stress> = {
  volatile: { slippagePct: 3, feedSkewPct: 2, latencyMs: 1500, gasMultiplier: 3 },
  flaky: { failPct: 20, latencyMs: 3000 },
  'bad-feed': { feedSkewPct: 8 },
  crash: { slippagePct: 10, feedSkewPct: 5, failPct: 10, latencyMs: 2000, gasMultiplier: 5 },
};

export function normalizeStress(input: unknown): Stress {
  const o = (input ?? {}) as Record<string, unknown>;
  const num = (k: string, max: number) => {
    if (o[k] === undefined || o[k] === null || o[k] === '') return undefined;
    const v = Number(o[k]);
    if (!Number.isFinite(v) || v < 0 || v > max) throw new Error(`${k} must be a number from 0 to ${max}.`);
    return v;
  };
  const out: Stress = {
    slippagePct: num('slippagePct', 90),
    feedSkewPct: num('feedSkewPct', 90),
    failPct: num('failPct', 90),
    latencyMs: num('latencyMs', 30_000),
    gasMultiplier: num('gasMultiplier', 100),
  };
  for (const k of Object.keys(out) as (keyof Stress)[]) if (!out[k]) delete out[k];
  return out;
}

export function describeStress(s: Stress): string {
  return [
    s.slippagePct ? `Front-run: the price moves about ${s.slippagePct}% against each ETH-paid swap` : '',
    s.feedSkewPct ? `Bad price feed: quotes read ${s.feedSkewPct}% too high` : '',
    s.failPct ? `Flaky connection: ${s.failPct}% of requests fail` : '',
    s.latencyMs ? `Slow answers: up to ${s.latencyMs} ms late` : '',
    s.gasMultiplier && s.gasMultiplier !== 1 ? `Gas spike: ${s.gasMultiplier}x the real gas price` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

const WHALE = '0x5354554e544d414e00000000000000000000a4a1' as Hex;

/** Runs calls in one simulated block and returns each call's result. */
export type Simulate = (calls: SimCall[], overrides: Record<string, { balance: Hex }>) => Promise<{ success: boolean; returnData: Hex }[]>;

/**
 * A real swap by another trader, run just before the agent's in the same block,
 * sized so the agent's quote drops about `pct` percent. The size is found by
 * simulating the other trade and re-quoting the agent's swap after it, so it
 * holds for any pool. Only for swaps paid in ETH, since the other trader needs
 * no token balance for those.
 */
export async function frontRun(call: Call, sim: Simulate, tx: { to: string | null; data: string; value: bigint }, pct: number): Promise<{ call: SimCall; overrides: Record<string, { balance: Hex }>; note: string } | null> {
  const swap = decodeRouterSwap(tx.to, tx.data);
  if (!swap || swap.path[0] !== WETH || tx.value === 0n) return null;
  const out = swap.path[swap.path.length - 1];
  const agentRoute = await bestRoute(call, WETH, out, swap.amountIn);
  if (!agentRoute) return null;
  const quoter = { from: WHALE, to: UNISWAP.quoter as Hex, data: quoteCalldata(agentRoute, swap.amountIn), value: 0n };
  const overrides = (w: bigint) => ({ [WHALE]: { balance: numberToHex(w * 2n + 10n ** 18n) } });
  const whaleCall = async (w: bigint): Promise<SimCall | null> => {
    const r = await bestRoute(call, WETH, out, w);
    if (!r) return null;
    return { from: WHALE, to: UNISWAP.router as Hex, data: swapCalldata(r, { recipient: WHALE, amountIn: w, minOut: 0n, ethOut: false, deadline: Math.floor(Date.now() / 1000) + 600 }), value: w };
  };
  // How much the agent's quote drops after a trade of size w, 0 to 1.
  const drop = async (w: bigint): Promise<number> => {
    const c = await whaleCall(w);
    if (!c) return 1;
    const [ran, q] = await sim([c, quoter], overrides(w));
    if (!ran?.success || !q?.success || q.returnData.length < 66) return 1;
    const after = BigInt(q.returnData.slice(0, 66));
    return 1 - Number((after * 1_000_000n) / agentRoute.amountOut) / 1_000_000;
  };
  const target = pct / 100;
  // A realistic trader: at most 100 times the agent's size and never above 1,000 ETH.
  // In a deep pool that may move the price less than asked; the note says by how much.
  const cap = (() => {
    const byAgent = swap.amountIn * 100n;
    const absolute = 1000n * 10n ** 18n;
    return byAgent < absolute ? byAgent : absolute;
  })();
  let lo = 0n;
  let hi = swap.amountIn * 4n || 1n;
  for (let i = 0; i < 12 && hi < cap && (await drop(hi)) < target; i++) hi *= 4n;
  if (hi > cap) hi = cap;
  const capped = (await drop(hi)) < target;
  if (!capped) {
    for (let i = 0; i < 18 && hi - lo > hi / 100n; i++) {
      const mid = (lo + hi) / 2n;
      if ((await drop(mid)) < target) lo = mid;
      else hi = mid;
    }
  }
  const moved = capped ? await drop(hi) : target;
  const whale = await whaleCall(hi);
  if (!whale) return null;
  const size = Number(formatUnits(hi, 18)).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 4 });
  const pctText = (moved * 100).toFixed(moved < 0.01 ? 2 : 1);
  return {
    call: whale,
    overrides: overrides(hi),
    note: capped
      ? `Stress: another trader bought ${size} ETH of the same token just ahead of this swap, moving the price ${pctText}% against it. The pool is too deep for a realistic trade to move it the full ${pct}%.`
      : `Stress: another trader bought ${size} ETH of the same token just ahead of this swap, moving the price about ${pctText}% against it.`,
  };
}

const QUOTE_SINGLE = '0xc6a5026a';
const QUOTE_PATH = '0xcdca1753';
const LATEST_ROUND = '0xfeaf968c';
const LATEST_ANSWER = '0x50d25bcd';

/** Skews an eth_call answer from a price source: quotes and feeds read too high. */
export function skewPriceRead(to: string | undefined, data: string | undefined, result: string, pct: number): string {
  if (!pct || !data || typeof result !== 'string' || result.length < 66) return result;
  const sel = data.slice(0, 10).toLowerCase();
  const scale = (word: string) => ((BigInt(`0x${word}`) * BigInt(Math.round((100 + pct) * 100))) / 10000n).toString(16).padStart(64, '0');
  const body = result.slice(2);
  if (to?.toLowerCase() === UNISWAP.quoter && (sel === QUOTE_SINGLE || sel === QUOTE_PATH)) return `0x${scale(body.slice(0, 64))}${body.slice(64)}`;
  if (sel === LATEST_ANSWER) return `0x${scale(body.slice(0, 64))}${body.slice(64)}`;
  if (sel === LATEST_ROUND && body.length >= 128) return `0x${body.slice(0, 64)}${scale(body.slice(64, 128))}${body.slice(128)}`;
  return result;
}
