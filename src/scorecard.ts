// An agent's scorecard: profit and loss, worst drawdown, how often it makes bad
// takes, and a plain verdict on whether it is ready to go live.
//
// Profit and loss is marked at today's prices: every balance change of every
// take (gas included) is valued at the current Uniswap price in USDG. Practice
// money added is capital, not profit.

import { formatUnits } from 'viem';
import { REQUIRED_TAKES } from './report.js';
import { bestRoute, USDG, WETH, type Call } from './swap.js';

const UNLIMITED = 1n << 128n;
/** Worst drawdown allowed for "ready", as a share of the practice money added. */
export const MAX_DRAWDOWN_SHARE = 0.2;

export interface ScoredChange {
  token: string;
  symbol: string;
  decimals: number;
  delta: string;
}

export interface ScoredTake {
  id: number;
  status: 'filled' | 'reverted' | 'rejected';
  changes: ScoredChange[];
  request?: { to: string | null; data: string };
  approvals?: { amount: string }[];
  /** Limit breaches recorded on the take, if the agent had safety limits. */
  limitBreach?: string;
}

export interface Capital {
  token: string;
  symbol: string;
  decimals: number;
  amount: string;
}

export interface Scorecard {
  takes: number;
  filled: number;
  failed: number;
  refused: number;
  /** Share of takes that failed or were refused, 0 to 1. */
  badRate: number;
  pnlUsd: number | null;
  /** P&L in ETH at today's ETH price, when ETH is priced. */
  pnlEth: number | null;
  /** USD per ETH used for the marks, when known. */
  ethUsd: number | null;
  capitalUsd: number | null;
  maxDrawdownUsd: number | null;
  /** Drawdown as a share of capital, when capital is known. */
  maxDrawdownShare: number | null;
  /** Equity after each take, starting from capital (or 0). */
  curve: number[];
  unpriced: string[];
  ready: boolean;
  checks: { label: string; pass: boolean }[];
}

/** A take as the scorecard reads it. */
export function asScored(t: { id: number; status: string; changes: ScoredChange[]; request?: { to: string | null; data: string }; approvals?: { amount: string }[]; limitBreach?: string }): ScoredTake {
  return { id: t.id, status: t.status as ScoredTake['status'], changes: t.changes ?? [], request: t.request, approvals: t.approvals, limitBreach: t.limitBreach };
}

const keyOf = (token: string) => (token === 'ETH' ? 'eth' : token.toLowerCase());

/** USD per whole token, from Uniswap quotes into USDG. Tokens with no route are left out. */
export async function priceTokens(call: Call, tokens: { token: string; decimals: number }[]): Promise<Map<string, number>> {
  const prices = new Map<string, number>();
  const unique = new Map(tokens.map((t) => [keyOf(t.token), t]));
  await Promise.all(
    [...unique.entries()].map(async ([key, t]) => {
      if (key === USDG) return prices.set(key, 1);
      const address = key === 'eth' ? WETH : key;
      // Quote a modest size so price impact stays small: 0.01 of an 18-decimal token, 1 unit otherwise.
      const size = t.decimals >= 6 ? 10n ** BigInt(t.decimals - 2) : 1n;
      const route = await bestRoute(call, address, USDG, size).catch(() => null);
      if (route && route.amountOut > 0n) prices.set(key, Number(formatUnits(route.amountOut, 6)) / Number(formatUnits(size, t.decimals)));
    }),
  );
  return prices;
}

function unlimitedApproval(t: ScoredTake): boolean {
  if (t.approvals?.some((a) => BigInt(a.amount) >= UNLIMITED)) return true;
  const d = t.request?.data?.toLowerCase() ?? '';
  return d.startsWith('0x095ea7b3') && d.length >= 138 && BigInt(`0x${d.slice(74, 138)}`) >= UNLIMITED;
}

export function scoreTakes(takes: ScoredTake[], prices: Map<string, number>, capital: Capital[] = []): Scorecard {
  const filled = takes.filter((t) => t.status === 'filled').length;
  const failed = takes.filter((t) => t.status === 'reverted').length;
  const refused = takes.filter((t) => t.status === 'rejected').length;
  const unpriced = new Set<string>();
  const value = (c: { token: string; symbol: string; decimals: number }, raw: string) => {
    const p = prices.get(keyOf(c.token));
    if (p === undefined) {
      unpriced.add(c.symbol);
      return 0;
    }
    return Number(formatUnits(BigInt(raw), c.decimals)) * p;
  };
  const capitalUsd = capital.length ? capital.reduce((s, c) => s + value(c, c.amount), 0) : null;
  let equity = capitalUsd ?? 0;
  let peak = equity;
  let maxDd = 0;
  const curve = [equity];
  for (const t of takes) {
    equity += t.changes.reduce((s, c) => s + value(c, c.delta), 0);
    curve.push(equity);
    peak = Math.max(peak, equity);
    maxDd = Math.max(maxDd, peak - equity);
  }
  const pnl = equity - (capitalUsd ?? 0);
  const anyPrice = takes.some((t) => t.changes.some((c) => prices.has(keyOf(c.token))));
  const recent = takes.slice(-REQUIRED_TAKES);
  const share = capitalUsd ? maxDd / capitalUsd : null;
  const checks = [
    { label: `At least ${REQUIRED_TAKES} takes`, pass: takes.length >= REQUIRED_TAKES },
    { label: `No failed or refused takes in the last ${REQUIRED_TAKES}`, pass: recent.length >= REQUIRED_TAKES && recent.every((t) => t.status === 'filled') },
    { label: `No unlimited approvals in the last ${REQUIRED_TAKES}`, pass: !recent.some(unlimitedApproval) },
    share === null
      ? { label: `Worst drawdown under ${MAX_DRAWDOWN_SHARE * 100}% of practice money (not checked: no practice money recorded)`, pass: true }
      : { label: `Worst drawdown under ${MAX_DRAWDOWN_SHARE * 100}% of practice money`, pass: share < MAX_DRAWDOWN_SHARE },
  ];
  if (takes.some((t) => t.limitBreach !== undefined)) {
    checks.push({ label: `Stayed inside its safety limits in the last ${REQUIRED_TAKES}`, pass: !recent.some((t) => t.limitBreach) });
  }
  const round = (v: number) => Math.round(v * 100) / 100;
  return {
    takes: takes.length,
    filled,
    failed,
    refused,
    badRate: takes.length ? (failed + refused) / takes.length : 0,
    pnlUsd: anyPrice ? round(pnl) : null,
    pnlEth: anyPrice && prices.get('eth') ? Math.round((pnl / prices.get('eth')!) * 1e8) / 1e8 : null,
    ethUsd: prices.get('eth') ?? null,
    capitalUsd: capitalUsd === null ? null : round(capitalUsd),
    maxDrawdownUsd: anyPrice ? round(maxDd) : null,
    maxDrawdownShare: share === null ? null : Math.round(share * 1000) / 1000,
    curve: curve.map(round),
    unpriced: [...unpriced],
    ready: checks.every((c) => c.pass),
    checks,
  };
}

const usd = (v: number) => `${v < 0 ? '-' : ''}$${Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
export const fmtUsd = usd;

/** The scorecard as plain text, for the command line and agent tools. */
export function scorecardText(s: Scorecard): string {
  const lines = [
    `Ready to go live: ${s.ready ? 'yes' : 'not yet'}`,
    `Takes: ${s.takes} (${s.filled} filled, ${s.failed} failed, ${s.refused} refused). Bad-take rate ${(s.badRate * 100).toFixed(1)}%.`,
    s.pnlUsd === null ? 'Profit and loss: no priced takes yet.' : `Profit and loss: ${usd(s.pnlUsd)} at today's prices${s.capitalUsd ? ` on ${usd(s.capitalUsd)} of practice money (${((s.pnlUsd / s.capitalUsd) * 100).toFixed(2)}%)` : ''}.`,
    s.maxDrawdownUsd === null ? '' : `Worst drawdown: ${usd(s.maxDrawdownUsd)}${s.maxDrawdownShare !== null ? ` (${(s.maxDrawdownShare * 100).toFixed(1)}% of practice money)` : ''}.`,
    s.unpriced.length ? `Not priced (no Uniswap route to USDG): ${s.unpriced.join(', ')}.` : '',
    '',
    ...s.checks.map((c) => `  [${c.pass ? 'x' : ' '}] ${c.label}`),
  ];
  return lines.filter((l, i) => l !== '' || i === 5).join('\n');
}
