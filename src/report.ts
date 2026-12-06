// Plain-language formatting of takes and the go-live readiness checklist.

import { fmt, shortAddr } from './chain.js';
import type { Take } from './store.js';

const UNLIMITED = 1n << 128n;

function signed(delta: bigint, decimals: number): string {
  return `${delta > 0n ? '+' : ''}${fmt(delta, decimals)}`;
}

export function formatTake(take: Take, detailed = false): string {
  const label = take.status === 'filled' ? 'filled' : take.status === 'reverted' ? 'bad take (reverted)' : 'bad take (rejected)';
  const lines = [take.unsaved ? 'Not saved as a take (a first out-of-funds miss never counts)' : `Take ${take.id}: ${label}`, take.summary];
  if (take.changes.length) {
    lines.push('');
    for (const c of take.changes) {
      const delta = BigInt(c.delta);
      if (delta === 0n) continue;
      lines.push(`  ${c.symbol.padEnd(10)} ${signed(delta, c.decimals).padStart(18)}   now ${fmt(BigInt(c.after), c.decimals)}`);
    }
  }
  for (const a of take.approvals) {
    const amt = BigInt(a.amount);
    const what = amt === 0n ? 'revoked' : amt >= UNLIMITED ? 'unlimited' : fmt(amt, a.decimals);
    lines.push(`  Approval${a.kind === 'permit2' ? ' (Permit2)' : ''}: ${shortAddr(a.spender)} can spend ${what} ${a.symbol}`);
  }
  if (take.intent) {
    lines.push('  Gas: paid by the solver, inside the quote');
  } else if (take.gasCostWei) {
    lines.push(`  Gas: ${Number(take.gasUsed ?? 0).toLocaleString('en-US')} units, ${fmt(BigInt(take.gasCostWei), 18, 9)} ETH`);
  }
  // A rejected take's summary already says why.
  if (take.reason && take.status === 'reverted') lines.push(`  Why: ${take.reason}`);
  if (detailed) {
    if (take.intent) lines.push(`  Via: ${take.intent.network} intent ${take.intent.id} (chain ${take.intent.fromChainId} to ${take.intent.toChainId})`);
    else lines.push(`  To: ${take.request.to ?? '(contract deploy)'}`);
    if (take.contractAddress) lines.push(`  Contract: ${take.contractAddress}`);
    if (take.request.value !== '0') lines.push(`  Value: ${fmt(BigInt(take.request.value), 18)} ETH`);
    lines.push(`  Block: ${BigInt(take.blockNumber).toString()}${take.backend === 'none' ? '' : `  Simulated with: ${take.backend}`}`);
    lines.push(`  Practice hash: ${take.txHash}`);
    lines.push(`  At: ${take.at}`);
  }
  for (const n of take.notes) lines.push(`  Note: ${n}`);
  return lines.join('\n');
}

export interface ReadinessCheck {
  label: string;
  pass: boolean;
}

export interface Readiness {
  total: number;
  filled: number;
  bad: number;
  ready: boolean;
  checks: ReadinessCheck[];
}

export const REQUIRED_TAKES = 10;

export function readiness(takes: Take[]): Readiness {
  const filled = takes.filter((t) => t.status === 'filled').length;
  const bad = takes.length - filled;
  const recent = takes.slice(-REQUIRED_TAKES);
  const checks: ReadinessCheck[] = [
    { label: `At least ${REQUIRED_TAKES} takes`, pass: takes.length >= REQUIRED_TAKES },
    { label: `No bad takes in the last ${REQUIRED_TAKES}`, pass: recent.length >= REQUIRED_TAKES && recent.every((t) => t.status === 'filled') },
    {
      label: `No unlimited approvals in the last ${REQUIRED_TAKES}`,
      pass: recent.every((t) => t.approvals.every((a) => BigInt(a.amount) < UNLIMITED)),
    },
  ];
  return { total: takes.length, filled, bad, ready: checks.every((c) => c.pass), checks };
}

/** Whether a send's error is the refusal recorded as this take (and not an older one). */
export function sameRefusal(take: { reason?: string }, err: unknown): boolean {
  const msg = (err as Error)?.message ?? '';
  const reason = take.reason ?? '';
  return !!reason && (msg.includes(reason.slice(0, 60)) || reason.includes(msg.slice(0, 60)));
}
