// stuntman scorecard --ci: the scorecard as a gate for a CI pipeline.
//
// Checks the practice record against thresholds from flags, stuntman.ci.json
// or a "stuntman" key in package.json (flags win), prints one plain line per
// check and exits 0 when ready, 1 when not, 2 on an error.

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Scorecard } from './scorecard.js';

export interface CiThresholds {
  /** Highest bad-take rate allowed, in percent. */
  maxBadRate: number | null;
  /** Deepest drawdown allowed, in percent of practice money. */
  maxDrawdown: number | null;
  /** Fewest takes allowed. */
  minTakes: number | null;
  /** Lowest P&L allowed, in ETH. Off unless set. */
  minPnl: number | null;
}

export const CI_DEFAULTS: CiThresholds = { maxBadRate: 10, maxDrawdown: 20, minTakes: 25, minPnl: null };

/** A usage problem: the CI run exits 2. */
export class CiError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CiError';
  }
}

const KEYS = ['maxBadRate', 'maxDrawdown', 'minTakes', 'minPnl'] as const;

function number(name: string, raw: unknown, opts: { pct?: boolean; int?: boolean; signed?: boolean } = {}): number | null {
  if (raw === null || raw === undefined) return null;
  if (raw === true) throw new CiError(`${name} needs a value.`);
  let s = String(raw).trim();
  if (opts.pct) s = s.replace(/%$/, '');
  else if (/%$/.test(s)) throw new CiError(`${name} takes a number, not a percentage: "${raw}".`);
  if (opts.signed === false || !opts.signed) {
    if (!/^\d+(\.\d+)?$/.test(s)) throw new CiError(`${name} must be a number${opts.pct ? ' or percentage' : ''} of zero or more, got "${raw}".`);
  } else if (!/^-?\d+(\.\d+)?$/.test(s)) {
    throw new CiError(`${name} must be a number, got "${raw}".`);
  }
  const v = Number(s);
  if (opts.int && !Number.isInteger(v)) throw new CiError(`${name} must be a whole number, got "${raw}".`);
  if (opts.pct && v > 100) throw new CiError(`${name} must be at most 100%, got "${raw}".`);
  return v;
}

function validate(source: string, o: Record<string, unknown>): Partial<CiThresholds> {
  const out: Partial<CiThresholds> = {};
  for (const k of Object.keys(o)) if (!(KEYS as readonly string[]).includes(k)) throw new CiError(`${source}: unknown setting "${k}". Use ${KEYS.join(', ')}.`);
  if ('maxBadRate' in o) out.maxBadRate = number(`${source} maxBadRate`, o.maxBadRate, { pct: true });
  if ('maxDrawdown' in o) out.maxDrawdown = number(`${source} maxDrawdown`, o.maxDrawdown, { pct: true });
  if ('minTakes' in o) out.minTakes = number(`${source} minTakes`, o.minTakes, { int: true });
  if ('minPnl' in o) out.minPnl = number(`${source} minPnl`, o.minPnl, { signed: true });
  return out;
}

/** Thresholds from stuntman.ci.json, else the "stuntman" key in package.json, in this folder. */
export function readCiConfig(dir: string): { source: string | null; values: Partial<CiThresholds> } {
  const file = join(dir, 'stuntman.ci.json');
  if (existsSync(file)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      throw new CiError('stuntman.ci.json is not valid JSON.');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new CiError('stuntman.ci.json must hold an object.');
    return { source: 'stuntman.ci.json', values: validate('stuntman.ci.json', parsed as Record<string, unknown>) };
  }
  const pkg = join(dir, 'package.json');
  if (existsSync(pkg)) {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(readFileSync(pkg, 'utf8'));
    } catch {
      return { source: null, values: {} };
    }
    const conf = parsed?.stuntman;
    if (conf !== undefined) {
      if (!conf || typeof conf !== 'object' || Array.isArray(conf)) throw new CiError('The "stuntman" key in package.json must hold an object.');
      return { source: 'package.json', values: validate('package.json "stuntman"', conf as Record<string, unknown>) };
    }
  }
  return { source: null, values: {} };
}

/** Thresholds from flags. Flags given override the config file. */
export function ciFlags(flags: Record<string, string | boolean | undefined>): Partial<CiThresholds> {
  const out: Partial<CiThresholds> = {};
  if (flags['max-bad-rate'] !== undefined) out.maxBadRate = number('--max-bad-rate', flags['max-bad-rate'], { pct: true });
  if (flags['max-drawdown'] !== undefined) out.maxDrawdown = number('--max-drawdown', flags['max-drawdown'], { pct: true });
  if (flags['min-takes'] !== undefined) out.minTakes = number('--min-takes', flags['min-takes'], { int: true });
  if (flags['min-pnl'] !== undefined) out.minPnl = number('--min-pnl', flags['min-pnl'], { signed: true });
  return out;
}

export interface CiCheck {
  name: 'badTakeRate' | 'worstDrawdown' | 'takes' | 'pnl';
  value: number | null;
  limit: number;
  pass: boolean;
}

export interface CiResult {
  ready: boolean;
  checks: CiCheck[];
  takes: number;
  /** Percent. */
  badTakeRate: number;
  /** Percent of practice money, when it can be measured. */
  worstDrawdown: number | null;
  /** ETH. */
  pnl: number | null;
}

export function runCi(s: Scorecard, t: CiThresholds, allowEmpty = false): CiResult {
  if (!s.takes && !allowEmpty) throw new CiError('No takes yet. Run your agent on set first.');
  // The scorecard rounded these once; use them as they are, so every view agrees.
  const bad = s.badRatePct;
  const dd = s.maxDrawdownPct;
  const checks: CiCheck[] = [];
  if (t.maxBadRate !== null) checks.push({ name: 'badTakeRate', value: bad, limit: t.maxBadRate, pass: bad <= t.maxBadRate });
  if (t.maxDrawdown !== null) checks.push({ name: 'worstDrawdown', value: dd, limit: t.maxDrawdown, pass: dd !== null && dd <= t.maxDrawdown });
  if (t.minTakes !== null) checks.push({ name: 'takes', value: s.takes, limit: t.minTakes, pass: s.takes >= t.minTakes });
  if (t.minPnl !== null) checks.push({ name: 'pnl', value: s.pnlEth, limit: t.minPnl, pass: s.pnlEth !== null && s.pnlEth >= t.minPnl });
  if (!checks.length) throw new CiError('Every check is turned off. Set at least one of --max-bad-rate, --max-drawdown, --min-takes or --min-pnl.');
  return { ready: checks.every((c) => c.pass), checks, takes: s.takes, badTakeRate: bad, worstDrawdown: dd, pnl: s.pnlEth };
}

const pct = (v: number) => `${Number.isInteger(v) ? v : v.toFixed(1)}%`;

/** One plain line per check, then the verdict. No color: CI logs stay clean. */
export function ciText(r: CiResult): string {
  const lines = r.checks.map((c) => {
    const tag = c.pass ? 'PASS' : 'FAIL';
    switch (c.name) {
      case 'badTakeRate':
        return `${tag}  bad-take rate ${(c.value ?? 0).toFixed(1)}% (max ${pct(c.limit)})`;
      case 'worstDrawdown':
        return `${tag}  worst drawdown ${c.value === null ? 'unknown (no priced takes)' : `${c.value.toFixed(1)}%`} (max ${pct(c.limit)})`;
      case 'takes':
        return `${tag}  takes ${c.value} (min ${c.limit})`;
      case 'pnl':
        return `${tag}  P&L ${c.value === null ? 'unknown (ETH has no price)' : `${c.value} ETH`} (min ${c.limit} ETH)`;
    }
  });
  const failed = r.checks.filter((c) => !c.pass).length;
  const n = r.checks.length;
  lines.push(failed ? `Not ready. ${failed} of ${n} check${n === 1 ? '' : 's'} failed.` : `Ready. ${n === 1 ? 'The check' : `All ${n} checks`} passed.`);
  return lines.join('\n');
}

const LABELS: Record<CiCheck['name'], string> = { badTakeRate: 'bad-take rate', worstDrawdown: 'worst drawdown', takes: 'takes', pnl: 'P&L' };

/** The same checks as a Markdown table, for a CI job summary. */
export function ciMarkdown(r: CiResult): string {
  const value = (c: CiCheck) =>
    c.value === null ? 'unknown' : c.name === 'takes' ? String(c.value) : c.name === 'pnl' ? `${c.value} ETH` : `${c.value.toFixed(1)}%`;
  const limit = (c: CiCheck) => (c.name === 'takes' ? String(c.limit) : c.name === 'pnl' ? `${c.limit} ETH` : pct(c.limit));
  const failed = r.checks.filter((c) => !c.pass).length;
  const n = r.checks.length;
  return [
    `### Stuntman practice gate: ${r.ready ? 'ready' : 'not ready'}`,
    '',
    '| Check | Value | Limit | Result |',
    '| --- | --- | --- | --- |',
    ...r.checks.map((c) => `| ${LABELS[c.name]} | ${value(c)} | ${limit(c)} | ${c.pass ? 'PASS' : 'FAIL'} |`),
    '',
    failed ? `Not ready. ${failed} of ${n} check${n === 1 ? '' : 's'} failed.` : `Ready. ${n === 1 ? 'The check' : `All ${n} checks`} passed.`,
  ].join('\n');
}
