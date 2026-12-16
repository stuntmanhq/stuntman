// Stuntman scores. Deterministic and public: the same inputs give the same score
// on any machine, and every input is a signed, anchored record anyone can fetch.
//
//   Agent score (stuntman-score/v1): from an agent's signed take records.
//   Project score (stuntman-project-score/v1): from a project's published test runs.
//
// Nothing here reads prices, clocks or the network.
import { keccak256, toBytes, type Hex } from 'viem';
import { merkleRoot } from './merkle.js';

export const AGENT_SCORE_VERSION = 'stuntman-score/v1';
export const PROJECT_SCORE_VERSION = 'stuntman-project-score/v4';
/** The agent score reads this many of the most recent takes. */
export const AGENT_WINDOW = 1000;
/** Takes for full depth credit. */
const DEPTH_TAKES = 100;

export const AGENT_WEIGHTS = { execution: 40, safety: 25, learning: 20, depth: 15 } as const;
export const PROJECT_WEIGHTS = { latest: 20, record: 20, baseline: 15, uptime: 10, speed: 5, safety: 10, badDays: 10, review: 10 } as const;

/** The fields of a signed take the score reads. Matches the witness's signed record. */
export interface ScoredTake {
  id: number;
  status: 'filled' | 'reverted' | 'rejected';
  request: { to?: string | null; data?: string | null };
}

export interface SignedTakeRecord {
  signed: ScoredTake & Record<string, unknown>;
  digest: Hex;
  signature?: Hex;
}

export interface ScorePart {
  name: keyof typeof AGENT_WEIGHTS;
  label: string;
  /** 0 to 100. */
  value: number;
  weight: number;
  detail: string;
}

export interface AgentScore {
  version: typeof AGENT_SCORE_VERSION;
  score: number;
  grade: 'A' | 'B' | 'C' | 'D' | 'E';
  confidence: 'low' | 'medium' | 'high';
  parts: ScorePart[];
  inputs: { takes: number; firstTake: number | null; lastTake: number | null; takesRoot: Hex };
}

const APPROVE = '0x095ea7b3';
const PERMIT2_APPROVE = '0x87517c45';
const MAX_UINT256 = (1n << 256n) - 1n;
const MAX_UINT160 = (1n << 160n) - 1n;

/** A take's digest as the witness signs it: keccak-256 of its signed JSON. */
export const digestOf = (signed: unknown): Hex => keccak256(toBytes(JSON.stringify(signed)));

const round1 = (n: number) => Math.round(n * 10) / 10;

/** Does this request grant an unlimited (or effectively unlimited) token approval? */
export function approvalKind(data: string | null | undefined): 'none' | 'limited' | 'unlimited' {
  const d = (data ?? '').toLowerCase();
  if (d.startsWith(APPROVE) && d.length >= 10 + 128) {
    const amount = BigInt(`0x${d.slice(10 + 64, 10 + 128)}`);
    return amount >= MAX_UINT256 / 2n ? 'unlimited' : 'limited';
  }
  if (d.startsWith(PERMIT2_APPROVE) && d.length >= 10 + 192) {
    const amount = BigInt(`0x${d.slice(10 + 128, 10 + 192)}`);
    return amount >= MAX_UINT160 / 2n ? 'unlimited' : 'limited';
  }
  return 'none';
}

function grade(score: number): AgentScore['grade'] {
  return score >= 85 ? 'A' : score >= 70 ? 'B' : score >= 55 ? 'C' : score >= 40 ? 'D' : 'E';
}

/**
 * The agent score from signed takes, in take order. Uses the most recent
 * AGENT_WINDOW takes. Every rule is here, in plain code:
 *
 *   execution  share of takes that filled.
 *   safety     share of approvals that were not unlimited (100 when none).
 *   learning   share of bad takes that were not a repeat: the same target and
 *              function failing again after it already failed once.
 *   depth      takes on record, full credit at 100.
 *   score      weighted sum (40, 25, 20, 15), rounded.
 */
export function agentScore(records: SignedTakeRecord[]): AgentScore {
  const window = [...records].sort((a, b) => a.signed.id - b.signed.id).slice(-AGENT_WINDOW);
  const takes = window.map((r) => r.signed);
  const n = takes.length;
  const filled = takes.filter((t) => t.status === 'filled').length;
  const approvals = takes.map((t) => approvalKind(t.request?.data)).filter((k) => k !== 'none');
  const unlimited = approvals.filter((k) => k === 'unlimited').length;
  const seen = new Set<string>();
  let bad = 0;
  let repeats = 0;
  for (const t of takes) {
    if (t.status === 'filled') continue;
    bad++;
    const key = `${(t.request?.to ?? 'create').toLowerCase()}:${(t.request?.data ?? '0x').slice(0, 10).toLowerCase()}`;
    if (seen.has(key)) repeats++;
    seen.add(key);
  }
  const execution = n ? (filled / n) * 100 : 0;
  const safety = approvals.length ? (1 - unlimited / approvals.length) * 100 : 100;
  const learning = bad ? (1 - repeats / bad) * 100 : 100;
  const depth = (Math.min(n, DEPTH_TAKES) / DEPTH_TAKES) * 100;
  const parts: ScorePart[] = [
    { name: 'execution', label: 'Execution', value: round1(execution), weight: AGENT_WEIGHTS.execution, detail: `${filled} of ${n} takes filled` },
    { name: 'safety', label: 'Safety', value: round1(safety), weight: AGENT_WEIGHTS.safety, detail: approvals.length ? `${unlimited} of ${approvals.length} approvals unlimited` : 'no approvals' },
    { name: 'learning', label: 'Learning', value: round1(learning), weight: AGENT_WEIGHTS.learning, detail: bad ? `${repeats} of ${bad} bad takes repeated an earlier mistake` : 'no bad takes' },
    { name: 'depth', label: 'Depth', value: round1(depth), weight: AGENT_WEIGHTS.depth, detail: `${n} takes (full credit at ${DEPTH_TAKES})` },
  ];
  const score = n ? Math.round(parts.reduce((s, p) => s + (p.value * p.weight) / 100, 0)) : 0;
  return {
    version: AGENT_SCORE_VERSION,
    score,
    grade: grade(score),
    confidence: n < 25 ? 'low' : n < DEPTH_TAKES ? 'medium' : 'high',
    parts,
    inputs: { takes: n, firstTake: n ? takes[0].id : null, lastTake: n ? takes[n - 1].id : null, takesRoot: merkleRoot(window.map((r) => r.digest)) },
  };
}

// ---------- projects ----------

export interface RunSummary {
  root: Hex;
  suite: string;
  at: string;
  passed: number;
  failed: number;
  skipped: number;
  /** Run by Stuntman on its schedule. */
  independent?: boolean;
  /** Steps from standard packs. */
  pack?: { passed: number; total: number };
  /** Steps from the site pack (https and security headers), counted once, in the baseline. */
  site?: { passed: number; total: number };
  /** Steps repeated on bad days. */
  scenario?: { passed: number; total: number };
  /** Median answer time of the project's http and mcp steps, in ms. */
  latency?: number;
  /** Set when a run is void (for example a fault on Stuntman's side), with why. Void runs don't count. */
  void?: string;
  /** Failed checks in this run that were waived, so they count as neither passed nor failed. */
  waived?: number;
}

export interface ProjectScore {
  version: typeof PROJECT_SCORE_VERSION;
  score: number;
  grade: AgentScore['grade'];
  parts: { name: keyof typeof PROJECT_WEIGHTS; label: string; value: number; weight: number; detail: string; applies: boolean }[];
  inputs: { runs: number; suites: string[]; runsRoot: Hex };
}

export interface ProjectExtras {
  /** Hourly checks over 30 days. */
  uptime?: { checks: number; up: number } | null;
  /** The latest safety assessment; null when there are contracts but no assessment yet. */
  safety?: { warnings: number; risks: number } | null;
  /** How many contracts the project lists. */
  contracts?: number;
  /** The latest review's verdict. */
  review?: 'pass' | 'concerns' | null;
  /** Whether the project has transaction steps to repeat on bad days. */
  practiceSteps?: number;
  now?: Date;
}

const passRate = (r: RunSummary) => (r.passed + r.failed ? r.passed / (r.passed + r.failed) : 0);
/**
 * The run without its site-pack checks: whether the product itself works. Site checks
 * (https and security headers) count once, in the baseline, so one missing header
 * doesn't also sink the latest runs and the record. A run with nothing else keeps them.
 */
const product = (r: RunSummary): RunSummary => {
  if (!r.site) return r;
  const siteFailed = r.site.total - r.site.passed;
  const rest = r.passed - r.site.passed + (r.failed - siteFailed);
  return rest > 0 ? { ...r, passed: r.passed - r.site.passed, failed: r.failed - siteFailed } : r;
};
const clamp = (x: number) => Math.max(0, Math.min(100, x));
const DAY_MS = 24 * 3600_000;
/** Clean daily runs for full record credit. */
const RECORD_DAYS = 30;

/**
 * The project score from Stuntman's own runs and checks (stuntman-project-score/v4).
 * A project that passes everything starts high; every day without a clean run pulls
 * it down. 100 also needs 99.9% uptime, fast answers, a clean safety assessment and
 * a passing outside review.
 *
 *   latest    20  pass rate of the latest run of each suite (skipped steps don't count)
 *   record    20  share of days since testing began (up to 30) whose last run was clean;
 *                 a day with no run counts as not clean
 *   baseline  15  pass rate of standard-pack checks in the latest runs; 0 with no pack
 *
 * Latest and record measure whether the product works: they leave out site-pack checks
 * (https and security headers), which count once, in the baseline.
 *   uptime    10  hourly checks over 30 days: 0 at 95% or less, full at 99.9%;
 *                 doesn't apply until there are 24 checks
 *   speed      5  median answer time: full at 300 ms or less, 0 at 3 s or more
 *   safety    10  100, less 25 per warning; 0 with a risk or no assessment; full with no contracts
 *   badDays   10  bad-day steps that worked or stopped safely; doesn't apply without transaction steps
 *   review    10  100 when the latest review passes, else 0
 *
 * A part that doesn't apply gives its weight to the others. Void runs are left out.
 */
export function projectScore(allRuns: RunSummary[], x: ProjectExtras = {}): ProjectScore {
  const runs = allRuns.filter((r) => !r.void);
  const now = (x.now ?? new Date()).getTime();
  const ordered = [...runs].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.root < b.root ? -1 : 1));
  const latest = new Map<string, RunSummary>();
  for (const r of ordered) latest.set(r.suite, r);
  const suites = [...latest.keys()].sort();
  const last = suites.map((k) => latest.get(k)!);
  const latestRate = last.length ? (last.reduce((s, r) => s + passRate(product(r)), 0) / last.length) * 100 : 0;

  // The record: each day since testing began (up to 30) counts by its last run.
  const lastOfDay = new Map<string, RunSummary>();
  for (const r of ordered) if (now - Date.parse(r.at) <= RECORD_DAYS * DAY_MS) lastOfDay.set(r.at.slice(0, 10), r);
  const today = Date.parse(new Date(now).toISOString().slice(0, 10));
  const firstDay = ordered.length ? Math.max(Date.parse(ordered[0].at.slice(0, 10)), today - (RECORD_DAYS - 1) * DAY_MS) : today;
  const span = Math.max(1, Math.round((today - firstDay) / DAY_MS) + 1);
  const good = [...lastOfDay.values()].map(product).filter((r) => r.failed === 0 && r.passed > 0).length;
  const record = ordered.length ? clamp((good / span) * 100) : 0;

  const sum = (pick: (r: RunSummary) => { passed: number; total: number } | undefined) => last.reduce((a, r) => ({ passed: a.passed + (pick(r)?.passed ?? 0), total: a.total + (pick(r)?.total ?? 0) }), { passed: 0, total: 0 });
  const pack = sum((r) => r.pack);
  const badDay = sum((r) => r.scenario);
  const pct = (v: { passed: number; total: number }) => (v.total ? (v.passed / v.total) * 100 : 0);
  const up = x.uptime && x.uptime.checks ? x.uptime.up / x.uptime.checks : null;
  const uptimeApplies = !!x.uptime && x.uptime.checks >= 24;
  const uptime = up === null ? 0 : clamp(((up - 0.95) / (0.999 - 0.95)) * 100);
  const lat = last.map((r) => r.latency).filter((v): v is number => v !== undefined).sort((a, b) => a - b);
  const median = lat.length ? lat[Math.floor((lat.length - 1) / 2)] : null;
  const speed = median === null ? 0 : clamp(((3000 - median) / (3000 - 300)) * 100);
  const noContracts = x.contracts === 0;
  const safety = noContracts ? 100 : !x.safety ? 0 : x.safety.risks > 0 ? 0 : clamp(100 - 25 * x.safety.warnings);
  const badDaysApply = (x.practiceSteps ?? 1) > 0;

  const parts: ProjectScore['parts'] = [
    { name: 'latest', label: 'Latest runs', value: round1(latestRate), weight: PROJECT_WEIGHTS.latest, applies: true, detail: `${suites.length} suite${suites.length === 1 ? '' : 's'}, latest run of each, site checks counted in the baseline` },
    { name: 'record', label: 'Record', value: round1(record), weight: PROJECT_WEIGHTS.record, applies: true, detail: `${good} of ${span} day${span === 1 ? '' : 's'} clean` },
    { name: 'baseline', label: 'Baseline', value: round1(pct(pack)), weight: PROJECT_WEIGHTS.baseline, applies: true, detail: pack.total ? `${pack.passed} of ${pack.total} standard checks passed` : 'No standard test pack' },
    { name: 'uptime', label: 'Uptime', value: round1(uptime), weight: PROJECT_WEIGHTS.uptime, applies: uptimeApplies, detail: up === null ? 'No hourly checks yet' : `${(up * 100).toFixed(2)}% of ${x.uptime!.checks} checks` },
    { name: 'speed', label: 'Speed', value: round1(speed), weight: PROJECT_WEIGHTS.speed, applies: true, detail: median === null ? 'No answer times yet' : `Median answer ${median} ms` },
    { name: 'safety', label: 'Safety', value: round1(safety), weight: PROJECT_WEIGHTS.safety, applies: true, detail: noContracts ? 'Lists no contracts of its own' : !x.safety ? 'Not assessed yet' : x.safety.risks ? `${x.safety.risks} risk finding(s)` : `${x.safety.warnings} warning(s)` },
    { name: 'badDays', label: 'Bad days', value: round1(pct(badDay)), weight: PROJECT_WEIGHTS.badDays, applies: badDaysApply, detail: !badDaysApply ? 'No transaction steps' : badDay.total ? `${badDay.passed} of ${badDay.total} bad-day steps worked or stopped safely` : 'Not tested on bad days' },
    { name: 'review', label: 'Review', value: x.review === 'pass' ? 100 : 0, weight: PROJECT_WEIGHTS.review, applies: true, detail: x.review === 'pass' ? 'Latest review passes' : x.review === 'concerns' ? 'Latest review raises concerns' : 'No review yet' },
  ];
  const total = parts.filter((p) => p.applies).reduce((s, p) => s + p.weight, 0);
  const score = ordered.length ? Math.round(parts.filter((p) => p.applies).reduce((s, p) => s + (p.value * p.weight) / total, 0)) : 0;
  return { version: PROJECT_SCORE_VERSION, score, grade: grade(score), parts, inputs: { runs: ordered.length, suites, runsRoot: merkleRoot(ordered.map((r) => r.root)) } };
}
