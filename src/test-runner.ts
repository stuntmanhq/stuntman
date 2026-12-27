// stuntman test: runs a project's test spec (stuntman.test.json) and keeps the
// evidence. Every step's request and response, screenshots and the practice takes
// it made are written to .stuntman/runs/<run>/ and hashed into one run root,
// which "stuntman test --publish" sends to the witness to sign and anchor.
//
// Step types:
//   http        a request to the project's app or API
//   rpc         a JSON-RPC call, to practice by default or to any endpoint
//   tx          a transaction, sent in practice (never broadcast)
//   swap        a Uniswap swap, sent in practice (never broadcast)
//   trap        buy a token, send some on, sell the rest back: catches tokens that
//               can't be sold, hidden taxes and transfer fees
//   mcp         an MCP server: handshake, tool list, a bad call, and a real one
//   screenshot  a page captured with Playwright, when it is installed
//
// Standard packs ("packs") expand into the same baseline steps for every project
// of a kind, and "scenarios" repeat practice steps on bad market days.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { encodeFunctionData, formatUnits, getAddress, isAddress, keccak256, parseUnits, toHex, type Hex } from 'viem';
import { artifactRef, isSlug, RUN_KIND, runRoot, STEP_TYPES, type ArtifactRef, type RunManifest, type StepResult, type StepType, type TakeRef } from './evidence.js';
import type { BalanceChange, Take } from './store.js';

export interface MatchRule {
  exists?: boolean;
  equals?: unknown;
  gte?: number;
  lte?: number;
  matches?: string;
  contains?: string;
}
/** A value to equal, or a rule. */
export type Matcher = unknown;

/** A balance change rule, in whole tokens: "-10" exactly, or { gte, lte }. */
export type ChangeRule = string | { gte?: string; lte?: string };

export interface Expect {
  /** A number, or "2xx", "4xx", "<500". */
  status?: number | string;
  contains?: string;
  json?: Record<string, Matcher>;
  headers?: Record<string, Matcher>;
  isJson?: boolean;
  result?: unknown;
  error?: boolean;
  maxMs?: number;
  /** tx and swap: how balances must change, by token symbol or address. */
  changes?: Record<string, ChangeRule>;
  /** tx and swap: the only tokens allowed to change (ETH for gas is always allowed). */
  only?: string[];
  /** tx and swap: allow an unlimited token approval (refused by default). */
  unlimitedApproval?: boolean;
  /** trap: the most a buy and sell back may lose, in percent (default 15). */
  maxLossPct?: number;
  /** mcp: tools that must be listed. */
  tools?: string[];
  /** http: the page refuses to be framed by other sites (X-Frame-Options or CSP frame-ancestors). */
  frameProtection?: boolean;
  /** http: the page sets a Content Security Policy, as a header or in a meta tag. */
  csp?: boolean;
}

export interface StepSpec {
  name: string;
  http?: { url: string; method?: string; headers?: Record<string, string>; body?: unknown; /** false to see a redirect itself */ follow?: boolean };
  rpc?: { method: string; params?: unknown[]; url?: string };
  tx?: { to?: string; data?: string; value?: string };
  swap?: { from: string; to: string; amount: string; slippage?: number };
  trap?: { token: string; quote?: string; amount?: string };
  mcp?: { url: string; headers?: Record<string, string>; tool?: string; args?: Record<string, unknown> };
  screenshot?: { url: string; waitMs?: number; fullPage?: boolean };
  expect?: Expect;
  /** Set on steps a pack added. */
  pack?: Pack;
}

export const PACKS = ['site', 'api', 'mcp', 'token'] as const;
export type Pack = (typeof PACKS)[number];
export interface PackSpec {
  kind: Pack;
  url?: string;
  token?: string;
  quote?: string;
  amount?: string;
  tool?: string;
  args?: Record<string, unknown>;
}

/** Bad days practice steps are repeated on (see stress.ts). */
export const SCENARIOS = ['volatile', 'crash', 'bad-feed'] as const;
export type Scenario = (typeof SCENARIOS)[number];

export interface TestSpec {
  project: string;
  suite?: string;
  /** For the explorer: the project's name, site, a line about it and its contracts. */
  name?: string;
  url?: string;
  description?: string;
  contracts?: string[];
  /** Standard test packs: the same baseline for every project of a kind. */
  packs?: PackSpec[];
  /** Repeat tx and swap steps on these bad days. */
  scenarios?: Scenario[];
  steps?: StepSpec[];
}

export type Call = <T>(method: string, params?: unknown[]) => Promise<T>;

export interface Practice {
  call: Call;
  account: string;
  chainId: number;
  witnessed: boolean;
  send(to: string | undefined, data: string | undefined, value: string | undefined): Promise<{ ok: boolean; text: string }>;
  swap(from: string, to: string, amount: string, slippage?: number): Promise<{ ok: boolean; text: string }>;
}

export interface RunnerDeps {
  fetcher?: typeof fetch;
  /** Practice JSON-RPC. Needed for rpc (without url), tx, swap and trap steps. */
  practice?: Practice;
  /** Practice on a bad day, for scenarios. */
  stressed?: (scenario: Scenario) => Promise<Practice>;
  /** Why screenshot steps are skipped when there is no screenshot function. */
  screenshotSkip?: string;
  /** Takes a screenshot; null when Playwright is not installed. */
  screenshot?: ((url: string, opts: { waitMs: number; fullPage: boolean }) => Promise<{ png: Uint8Array; text: string; status: number | null }>) | null;
  env?: Record<string, string | undefined>;
  runner: string;
  now?: () => Date;
}

export class SpecError extends Error {}

const stepType = (s: StepSpec): StepType | null => {
  const found = STEP_TYPES.filter((t) => s[t] !== undefined);
  return found.length === 1 ? found[0] : null;
};

const isUrl = (u: unknown, https = false) => (https ? /^https:\/\/\S{3,300}$/ : /^https?:\/\/\S{3,300}$/).test(String(u ?? ''));

/** The steps a pack stands for. Deterministic: the same pack always gives the same steps. */
export function packSteps(p: PackSpec): StepSpec[] {
  const tag = (s: StepSpec): StepSpec => ({ ...s, pack: p.kind });
  if (p.kind === 'site') {
    const base = p.url!.replace(/\/$/, '');
    return [
      tag({ name: 'Site loads over https in under 1.5 seconds', http: { url: p.url! }, expect: { status: '2xx', maxMs: 1500 } }),
      tag({ name: 'Plain http redirects to https', http: { url: p.url!.replace(/^https:/, 'http:'), follow: false }, expect: { status: '3xx', headers: { location: { matches: '^https://' } } } }),
      tag({ name: 'Browsers are told to always use https, for a year or more', http: { url: p.url! }, expect: { headers: { 'strict-transport-security': { matches: 'max-age=([3-9]\\d{7}|\\d{9,})' } } } }),
      tag({ name: 'Sets a Content Security Policy', http: { url: p.url! }, expect: { csp: true } }),
      tag({ name: 'Refuses to be framed by other sites', http: { url: p.url! }, expect: { frameProtection: true } }),
      tag({ name: 'Stops browsers guessing content types', http: { url: p.url! }, expect: { headers: { 'x-content-type-options': { matches: '^nosniff$' } } } }),
      tag({ name: 'Sets a referrer policy', http: { url: p.url! }, expect: { headers: { 'referrer-policy': { exists: true } } } }),
      tag({ name: 'A missing page answers 404', http: { url: `${base}/stuntman-check-missing-page` }, expect: { status: 404 } }),
    ];
  }
  if (p.kind === 'api') {
    const base = p.url!.replace(/\/$/, '');
    return [
      tag({ name: 'API answers with JSON in under 1 second', http: { url: p.url! }, expect: { status: '2xx', isJson: true, headers: { 'content-type': { contains: 'application/json' } }, maxMs: 1000 } }),
      tag({ name: 'API refuses a malformed request with a 4xx', http: { url: p.url!, method: 'POST', headers: { 'content-type': 'application/json' }, body: '{not json' }, expect: { status: '4xx' } }),
      // At the API's root: a sub-path of one endpoint (say /status/x) is that endpoint's business.
      tag({ name: 'API answers an unknown path with a 4xx', http: { url: `${new URL(base).origin}/stuntman-check-missing` }, expect: { status: '4xx' } }),
    ];
  }
  if (p.kind === 'mcp') {
    return [tag({ name: 'MCP server: handshake, tools, bad call and a real call', mcp: { url: p.url!, ...(p.tool ? { tool: p.tool, args: p.args ?? {} } : {}) }, expect: { maxMs: 5000 } })];
  }
  const token = getAddress(p.token!);
  return [
    tag({ name: 'Token contract has code', rpc: { method: 'eth_getCode', params: [token, 'latest'] }, expect: { result: { matches: '^0x[0-9a-fA-F]{20,}$' } } }),
    tag({ name: 'Token answers decimals() and symbol()', rpc: { method: 'eth_call', params: [{ to: token, data: '0x313ce567' }, 'latest'] }, expect: { result: { matches: '^0x[0-9a-fA-F]{64}$' } } }),
    tag({ name: 'Token can be bought, sent on in full and sold back', trap: { token, quote: p.quote, amount: p.amount } }),
  ];
}

/** Every step a spec runs: its packs first, then its own steps. */
export function allSteps(spec: TestSpec): StepSpec[] {
  return [...(spec.packs ?? []).flatMap(packSteps), ...(spec.steps ?? [])];
}

/** Plain checks on a spec, so mistakes show before anything runs. */
export function checkSpec(spec: unknown): TestSpec {
  const s = spec as TestSpec;
  if (!s || typeof s !== 'object') throw new SpecError('The test spec must be a JSON object.');
  if (!isSlug(s.project)) throw new SpecError('"project" must be a slug: lowercase letters, digits and dashes, for example "my-dex".');
  if (s.suite !== undefined && !isSlug(s.suite)) throw new SpecError('"suite" must be a slug: lowercase letters, digits and dashes.');
  if (s.name !== undefined && (typeof s.name !== 'string' || !s.name.trim() || s.name.length > 60)) throw new SpecError('"name" must be text, up to 60 characters.');
  if (s.url !== undefined && !isUrl(s.url)) throw new SpecError('"url" must start with https://.');
  if (s.description !== undefined && (typeof s.description !== 'string' || s.description.length > 280)) throw new SpecError('"description" must be text, up to 280 characters.');
  if (s.contracts !== undefined && (!Array.isArray(s.contracts) || s.contracts.length > 10 || s.contracts.some((c) => !isAddress(c)))) throw new SpecError('"contracts" must list up to 10 contract addresses.');
  if (s.packs !== undefined) {
    if (!Array.isArray(s.packs) || s.packs.length > 10) throw new SpecError('"packs" must list up to 10 packs.');
    for (const p of s.packs) {
      if (!p || !PACKS.includes(p.kind)) throw new SpecError(`A pack needs a kind: ${PACKS.join(', ')}.`);
      if (p.kind === 'token' && !isAddress(String(p.token ?? ''))) throw new SpecError('A token pack needs "token", the token\'s address.');
      if (p.kind !== 'token' && !isUrl(p.url)) throw new SpecError(`A ${p.kind} pack needs "url", starting with https://.`);
    }
  }
  if (s.scenarios !== undefined && (!Array.isArray(s.scenarios) || s.scenarios.some((x) => !SCENARIOS.includes(x)))) throw new SpecError(`"scenarios" can list: ${SCENARIOS.join(', ')}.`);
  if (s.steps !== undefined && !Array.isArray(s.steps)) throw new SpecError('"steps" must be a list.');
  const steps = allSteps(s);
  if (steps.length === 0) throw new SpecError('List at least one pack or step.');
  if (steps.length > 50) throw new SpecError('A run has at most 50 steps, packs included.');
  steps.forEach((st, i) => {
    const where = `Step ${i + 1}${st?.name ? ` ("${st.name}")` : ''}`;
    if (!st || typeof st.name !== 'string' || !st.name.trim()) throw new SpecError(`${where} needs a "name".`);
    const t = stepType(st);
    if (!t) throw new SpecError(`${where} needs exactly one of: ${STEP_TYPES.join(', ')}.`);
    if (t === 'http' && !isUrl(st.http!.url)) throw new SpecError(`${where}: http.url must start with http:// or https://.`);
    if (t === 'rpc' && typeof st.rpc!.method !== 'string') throw new SpecError(`${where}: rpc.method is required, for example "eth_chainId".`);
    if (t === 'tx' && st.tx!.to !== undefined && !isAddress(st.tx!.to)) throw new SpecError(`${where}: tx.to must be an address.`);
    if (t === 'swap' && !(st.swap!.from && st.swap!.to && st.swap!.amount)) throw new SpecError(`${where}: swap needs from, to and amount, for example ETH, USDG and "0.01".`);
    if (t === 'trap' && !isAddress(String(st.trap!.token ?? ''))) throw new SpecError(`${where}: trap.token must be the token's address.`);
    if (t === 'mcp' && !isUrl(st.mcp!.url)) throw new SpecError(`${where}: mcp.url must start with http:// or https://.`);
    if (t === 'screenshot' && !isUrl(st.screenshot!.url)) throw new SpecError(`${where}: screenshot.url must start with http:// or https://.`);
  });
  return s;
}

/** ${env.NAME} in strings is read from the environment; artifacts keep the placeholder. */
function fillEnv<T>(value: T, env: Record<string, string | undefined>): T {
  if (typeof value === 'string') {
    return value.replace(/\$\{env\.([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, k: string) => {
      const v = env[k];
      if (v === undefined) throw new SpecError(`The spec uses \${env.${k}} but ${k} is not set.`);
      return v;
    }) as T;
  }
  if (Array.isArray(value)) return value.map((v) => fillEnv(v, env)) as T;
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fillEnv(v, env)])) as T;
  return value;
}

/** a.b.0.c paths into JSON. */
export function pathGet(obj: unknown, path: string): { found: boolean; value: unknown } {
  let cur: unknown = obj;
  for (const part of path.split('.').filter(Boolean)) {
    if (cur === null || typeof cur !== 'object' || !(part in (cur as object))) return { found: false, value: undefined };
    cur = (cur as Record<string, unknown>)[part];
  }
  return { found: true, value: cur };
}

const show = (v: unknown) => (typeof v === 'string' ? JSON.stringify(v) : JSON.stringify(v) ?? 'nothing');
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b) || (typeof a === 'string' && typeof b === 'string' && /^0x/i.test(a) && a.toLowerCase() === b.toLowerCase());
const RULE_KEYS = ['exists', 'equals', 'gte', 'lte', 'matches', 'contains'];
const isRule = (m: unknown): m is MatchRule => m !== null && typeof m === 'object' && !Array.isArray(m) && Object.keys(m as object).some((k) => RULE_KEYS.includes(k));

function matchOne(at: string, found: boolean, value: unknown, m: Matcher): { label: string; pass: boolean } {
  if (!isRule(m)) return { label: `${at} is ${show(m)} (got ${found ? show(value) : 'nothing'})`, pass: found && same(value, m) };
  const parts: string[] = [];
  let pass = true;
  if (m.exists !== undefined) {
    parts.push(m.exists ? 'exists' : 'is absent');
    pass &&= found === m.exists;
  }
  if (m.equals !== undefined) {
    parts.push(`is ${show(m.equals)}`);
    pass &&= found && same(value, m.equals);
  }
  if (typeof m.gte === 'number') {
    parts.push(`>= ${m.gte}`);
    pass &&= found && Number(value) >= m.gte;
  }
  if (typeof m.lte === 'number') {
    parts.push(`<= ${m.lte}`);
    pass &&= found && Number(value) <= m.lte;
  }
  if (typeof m.matches === 'string') {
    parts.push(`matches /${m.matches}/`);
    pass &&= found && new RegExp(m.matches).test(String(value));
  }
  if (typeof m.contains === 'string') {
    parts.push(`contains ${show(m.contains)}`);
    pass &&= found && String(typeof value === 'string' ? value : JSON.stringify(value)).includes(m.contains);
  }
  const got = found ? show(value) : 'nothing';
  return { label: `${at} ${parts.join(', ')} (got ${got.length > 80 ? `${got.slice(0, 77)}...` : got})`, pass };
}

function matchChecks(prefix: string, data: unknown, json: Record<string, Matcher>): { label: string; pass: boolean }[] {
  return Object.entries(json).map(([path, m]) => {
    const { found, value } = pathGet(data, path);
    return matchOne(`${prefix}${path}`, found, value, m);
  });
}

function statusCheck(want: number | string | undefined, got: number): { label: string; pass: boolean } {
  const w = want === undefined ? '2xx' : String(want);
  const pass = /^[1-5]xx$/.test(w) ? Math.floor(got / 100) === Number(w[0]) : w.startsWith('<') ? got < Number(w.slice(1)) : String(got) === w;
  return { label: `status is ${w} (got ${got})`, pass };
}

const enc = (v: unknown) => new TextEncoder().encode(`${JSON.stringify(v, null, 2)}\n`);
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'step';

// ---------- balance changes ----------

const MAX_HALF = 1n << 255n;
const TRANSFER_TOPIC = keccak256(toHex('Transfer(address,address,uint256)'));
/** Where the trap step sends tokens: an address nobody holds a key for. */
export const TRAP_RECIPIENT = getAddress(`0x${keccak256(toHex('stuntman transfer check')).slice(26)}`);

/** Net balance change per token over a step's takes, in the smallest unit. */
function netChanges(takes: Take[]): Map<string, { change: BalanceChange; delta: bigint }> {
  const out = new Map<string, { change: BalanceChange; delta: bigint }>();
  for (const t of takes) {
    for (const c of t.changes ?? []) {
      const key = String(c.token).toLowerCase();
      const cur = out.get(key);
      out.set(key, { change: c, delta: (cur?.delta ?? 0n) + BigInt(c.delta) });
    }
  }
  return out;
}

const findToken = (net: Map<string, { change: BalanceChange; delta: bigint }>, key: string) => {
  const k = key.toLowerCase();
  return net.get(k) ?? [...net.values()].find((v) => v.change.symbol.toLowerCase() === k);
};

function changeChecks(takes: Take[], exp: Expect): { label: string; pass: boolean }[] {
  const net = netChanges(takes);
  const checks: { label: string; pass: boolean }[] = [];
  for (const [key, rule] of Object.entries(exp.changes ?? {})) {
    const hit = findToken(net, key);
    const dec = hit?.change.decimals ?? 18;
    const got = hit?.delta ?? 0n;
    const gotText = formatUnits(got, dec);
    if (typeof rule === 'string') {
      checks.push({ label: `${key} changes by exactly ${rule} (got ${gotText})`, pass: got === parseUnits(rule, dec) });
    } else {
      const parts: string[] = [];
      let pass = true;
      if (rule.gte !== undefined) {
        parts.push(`at least ${rule.gte}`);
        pass &&= got >= parseUnits(rule.gte, dec);
      }
      if (rule.lte !== undefined) {
        parts.push(`at most ${rule.lte}`);
        pass &&= got <= parseUnits(rule.lte, dec);
      }
      checks.push({ label: `${key} changes by ${parts.join(' and ')} (got ${gotText})`, pass });
    }
  }
  if (exp.only) {
    const allowed = exp.only.map((x) => x.toLowerCase());
    const others = [...net.entries()].filter(([k, v]) => k !== 'eth' && v.delta !== 0n && !allowed.includes(k) && !allowed.includes(v.change.symbol.toLowerCase()));
    checks.push({ label: `only ${exp.only.join(', ')} change${others.length ? ` (also changed: ${others.map(([, v]) => v.change.symbol).join(', ')})` : ''}`, pass: others.length === 0 });
  }
  if (!exp.unlimitedApproval) {
    const unlimited = takes.flatMap((t) => t.approvals ?? []).filter((a) => BigInt(a.amount) >= MAX_HALF);
    checks.push({ label: `no unlimited token approval${unlimited.length ? ` (got ${unlimited.map((a) => `${a.symbol} to ${a.spender}`).join(', ')})` : ''}`, pass: unlimited.length === 0 });
  }
  return checks;
}

/** Nothing but gas left the wallet. */
const lostNothing = (takes: Take[]) => [...netChanges(takes).entries()].every(([k, v]) => k === 'eth' || v.delta >= 0n);

async function takesSince(p: Practice, before: number): Promise<Take[]> {
  return (await p.call<Take[]>('stuntman_takes', [20]).catch(() => [])).filter((t) => t.id > before).sort((a, b) => a.id - b.id);
}
const lastTakeId = async (p: Practice) => (await p.call<Take[]>('stuntman_takes', [1]).catch(() => []))[0]?.id ?? 0;
const takeRefs = (takes: Take[]): TakeRef[] => takes.map((t) => ({ id: t.id, txHash: t.txHash, status: t.status }));
const takeDetail = (takes: Take[]) => takes.map((t) => ({ id: t.id, txHash: t.txHash, status: t.status, block: t.blockNumber, summary: t.summary, reason: t.reason ?? null, changes: t.changes, approvals: t.approvals }));

// ---------- MCP ----------

async function mcpExchange(fetcher: typeof fetch, url: string, headers: Record<string, string>, log: unknown[]) {
  let session: string | null = null;
  let id = 0;
  return async (method: string, params: unknown, notify = false): Promise<{ result?: unknown; error?: { code?: number; message: string } }> => {
    const body = notify ? { jsonrpc: '2.0', method, params } : { jsonrpc: '2.0', id: ++id, method, params };
    const res = await fetcher(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(session ? { 'mcp-session-id': session } : {}), ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    session = res.headers.get('mcp-session-id') ?? session;
    const text = await res.text();
    if (notify) {
      log.push({ method, status: res.status });
      return {};
    }
    type Reply = { id?: number; result?: unknown; error?: { code?: number; message: string } };
    let msg: Reply | null = null;
    if ((res.headers.get('content-type') ?? '').includes('text/event-stream')) {
      for (const line of text.split('\n')) {
        if (!line.startsWith('data:')) continue;
        try {
          const m = JSON.parse(line.slice(5).trim()) as Reply | null;
          if (m && m.id === id) msg = m;
        } catch {
          /* not JSON */
        }
      }
    } else {
      try {
        msg = JSON.parse(text) as Reply;
      } catch {
        msg = null;
      }
    }
    const out = msg ?? { error: { message: `answered ${res.status} without a JSON-RPC reply` } };
    log.push({ method, params, status: res.status, reply: out });
    return out;
  };
}

// ---------- running ----------

export interface RunOutput {
  manifest: RunManifest;
  dir: string;
  files: { name: string; bytes: Uint8Array }[];
}

/** Runs every step in order. A failing step does not stop the run. With outRoot null, nothing is written. */
export async function runTests(spec: TestSpec, outRoot: string | null, deps: RunnerDeps): Promise<RunOutput> {
  checkSpec(spec);
  const fetcher = deps.fetcher ?? fetch;
  const env = deps.env ?? process.env;
  const at = (deps.now ?? (() => new Date()))().toISOString();
  const files: { name: string; bytes: Uint8Array }[] = [];
  const artifacts: ArtifactRef[] = [];
  const steps: StepResult[] = [];
  const keep = (name: string, type: string, bytes: Uint8Array): number => {
    files.push({ name, bytes });
    artifacts.push(artifactRef(name, type, bytes));
    return artifacts.length - 1;
  };
  let usedPractice = false;
  const needPractice = (what: string): Practice => {
    if (!deps.practice) throw new SpecError(`${what} steps run in practice, and there is no practice record here. Run "npx stuntman init --new" first.`);
    usedPractice = true;
    return deps.practice;
  };
  const block = deps.practice ? await deps.practice.call<string>('eth_blockNumber').catch(() => null) : null;

  const plan: { st: StepSpec; scenario?: Scenario }[] = allSteps(spec).map((st) => ({ st }));
  for (const sc of spec.scenarios ?? []) for (const st of allSteps(spec)) if (st.tx || st.swap) plan.push({ st: { ...st, name: `${st.name} [${sc}]` }, scenario: sc });

  for (const [i, { st, scenario }] of plan.entries()) {
    const type = stepType(st)!;
    const prefix = `${String(i + 1).padStart(2, '0')}-${slug(st.name)}`;
    const exp = st.expect ?? {};
    const r: StepResult = { name: st.name, type, status: 'passed', ms: 0, checks: [], artifacts: [], takes: [], ...(st.pack ? { pack: st.pack } : {}), ...(scenario ? { scenario } : {}) };
    const t0 = performance.now();
    try {
      if (type === 'http') {
        const h = st.http!;
        const method = (h.method ?? (h.body === undefined ? 'GET' : 'POST')).toUpperCase();
        const headers: Record<string, string> = { ...(h.headers ?? {}) };
        if (h.body !== undefined && typeof h.body !== 'string' && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) headers['content-type'] = 'application/json';
        const body = h.body === undefined ? undefined : typeof h.body === 'string' ? h.body : JSON.stringify(h.body);
        const res = await fetcher(fillEnv(h.url, env), { method, headers: fillEnv(headers, env), body: body === undefined ? undefined : fillEnv(body, env), redirect: h.follow === false ? 'manual' : 'follow', signal: AbortSignal.timeout(30_000) });
        const text = await res.text();
        r.ms = Math.round(performance.now() - t0);
        let json: unknown = undefined;
        try {
          json = JSON.parse(text);
        } catch {
          /* not JSON */
        }
        const resHeaders = Object.fromEntries([...res.headers.entries()].filter(([k]) => !/^(set-cookie|authorization)$/i.test(k)));
        r.artifacts.push(keep(`${prefix}.json`, 'application/json', enc({ request: { method, url: h.url, headers: h.headers ?? {}, body: h.body ?? null }, response: { status: res.status, headers: resHeaders, body: json ?? text.slice(0, 100_000) }, ms: r.ms })));
        r.checks.push(statusCheck(exp.status, res.status));
        if (exp.isJson) r.checks.push({ label: 'body is JSON', pass: json !== undefined });
        if (exp.contains !== undefined) r.checks.push({ label: `body contains ${show(exp.contains)}`, pass: text.includes(exp.contains) });
        if (exp.json) r.checks.push(...(json === undefined ? [{ label: 'body is JSON', pass: false }] : matchChecks('body.', json, exp.json)));
        if (exp.headers) r.checks.push(...Object.entries(exp.headers).map(([k, m]) => matchOne(`header ${k}`, res.headers.has(k), res.headers.get(k), m)));
        if (exp.csp) {
          // A policy in a meta tag is enforced by browsers too (except frame-ancestors, checked on its own).
          const header = res.headers.has('content-security-policy');
          const meta = /<meta[^>]+http-equiv\s*=\s*["']?content-security-policy["']?[^>]*\scontent\s*=\s*["'][^"']+/i.test(text);
          r.checks.push({ label: `sets a Content Security Policy${header ? ' (header)' : meta ? ' (meta tag)' : ' (no header or meta tag)'}`, pass: header || meta });
        }
        if (exp.frameProtection) {
          const xfo = res.headers.get('x-frame-options');
          const csp = res.headers.get('content-security-policy') ?? '';
          r.checks.push({ label: `refuses to be framed by other sites${xfo ? ` (X-Frame-Options ${xfo})` : /frame-ancestors/i.test(csp) ? ' (CSP frame-ancestors)' : ' (no X-Frame-Options or frame-ancestors)'}`, pass: !!xfo || /frame-ancestors/i.test(csp) });
        }
      } else if (type === 'rpc') {
        const q = st.rpc!;
        let result: unknown;
        let error: { code?: number; message: string } | null = null;
        if (q.url) {
          const res = await fetcher(fillEnv(q.url, env), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: q.method, params: q.params ?? [] }), signal: AbortSignal.timeout(30_000) });
          const body = (await res.json().catch(() => ({ error: { message: `answered ${res.status} without JSON` } }))) as { result?: unknown; error?: { code?: number; message: string } };
          result = body.result;
          error = body.error ?? null;
        } else {
          const p = needPractice('This rpc');
          try {
            result = await p.call(q.method, q.params ?? []);
          } catch (e) {
            error = { message: (e as Error).message };
          }
        }
        r.ms = Math.round(performance.now() - t0);
        r.artifacts.push(keep(`${prefix}.json`, 'application/json', enc({ request: { url: q.url ?? 'practice', method: q.method, params: q.params ?? [] }, response: error ? { error } : { result }, ms: r.ms })));
        if (exp.error) r.checks.push({ label: `answers with an error${error ? ` (${error.message.slice(0, 120)})` : ' (got a result)'}`, pass: !!error });
        else r.checks.push({ label: error ? `answers without an error (got: ${error.message.slice(0, 160)})` : 'answers without an error', pass: !error });
        if (exp.result !== undefined) r.checks.push(isRule(exp.result) ? matchOne('result', !error, result, exp.result) : { label: `result is ${show(exp.result)} (got ${show(result)})`, pass: same(result, exp.result) });
        if (exp.json && !error) r.checks.push(...matchChecks('result.', result, exp.json));
      } else if (type === 'tx' || type === 'swap') {
        const p = scenario ? (usedPractice = true, await deps.stressed!(scenario)) : needPractice(type);
        const before = await lastTakeId(p);
        const out = type === 'tx' ? await p.send(st.tx!.to, st.tx!.data, st.tx!.value) : await p.swap(st.swap!.from, st.swap!.to, st.swap!.amount, st.swap!.slippage);
        r.ms = Math.round(performance.now() - t0);
        const made = await takesSince(p, before);
        r.takes = takeRefs(made);
        r.artifacts.push(keep(`${prefix}.json`, 'application/json', enc({ request: type === 'tx' ? st.tx : st.swap, scenario: scenario ?? null, result: { ok: out.ok, text: out.text }, takes: takeDetail(made), ms: r.ms })));
        const want = String(exp.status ?? 'filled');
        const last = made[made.length - 1];
        const normal: { label: string; pass: boolean }[] = [];
        if (want === 'filled') normal.push({ label: `${made.length > 1 ? `all ${made.length} takes` : 'the take'} filled${out.ok ? '' : ` (${(last?.reason ?? out.text).split('\n')[0].slice(0, 160)})`}`, pass: out.ok && made.length > 0 && made.every((t) => t.status === 'filled') });
        else normal.push({ label: `the last take is ${want} (got ${last?.status ?? 'no take'})`, pass: last?.status === want });
        if (exp.contains !== undefined) normal.push({ label: `result mentions ${show(exp.contains)}`, pass: out.text.includes(exp.contains) });
        normal.push(...changeChecks(made, exp));
        if (!scenario) r.checks.push(...normal);
        else {
          // On a bad day a step may refuse to go through, as long as it loses nothing doing so.
          const works = normal.every((c) => c.pass);
          const safe = made.every((t) => t.status !== 'filled') && lostNothing(made);
          r.checks.push({ label: `on a ${scenario} day it ${works ? 'still works as expected' : safe ? 'stops safely, losing nothing but gas' : `neither works nor stops safely (${normal.filter((c) => !c.pass).map((c) => c.label).join('; ').slice(0, 200)})`}`, pass: works || safe });
        }
      } else if (type === 'trap') {
        const p = needPractice('trap');
        const tr = st.trap!;
        const quote = tr.quote ?? 'USDG';
        const amount = tr.amount ?? (quote.toUpperCase() === 'ETH' ? '0.002' : '5');
        const token = getAddress(tr.token);
        const before = await lastTakeId(p);
        const buy = await p.swap(quote, token, amount);
        const bought = await takesSince(p, before);
        const got = findToken(netChanges(bought), token);
        r.checks.push({ label: `can buy it with ${amount} ${quote}${buy.ok ? '' : ` (${buy.text.split('\n')[0].slice(0, 140)})`}`, pass: buy.ok && !!got && got.delta > 0n });
        const detail: Record<string, unknown> = { quote, amount, buy: takeDetail(bought) };
        if (got && got.delta > 0n) {
          // Send a tenth on to a fresh address: a transfer fee shows in the Transfer event it emits.
          const piece = got.delta / 10n || got.delta;
          const t1 = await lastTakeId(p);
          await p.send(token, encodeFunctionData({ abi: [{ type: 'function', name: 'transfer', stateMutability: 'nonpayable', inputs: [{ name: 'to', type: 'address' }, { name: 'amount', type: 'uint256' }], outputs: [{ type: 'bool' }] }], functionName: 'transfer', args: [TRAP_RECIPIENT, piece] }), '0');
          const sent = await takesSince(p, t1);
          const arrived = sent
            .flatMap((t) => t.logs ?? [])
            .filter((l) => l.address.toLowerCase() === token.toLowerCase() && l.topics[0] === TRANSFER_TOPIC && `0x${(l.topics[2] ?? '').slice(26)}`.toLowerCase() === TRAP_RECIPIENT.toLowerCase())
            .reduce((s, l) => s + BigInt(l.data === '0x' ? 0 : l.data), 0n);
          const feePct = piece > 0n ? Number(((piece - arrived) * 10_000n) / piece) / 100 : 0;
          r.checks.push({ label: `a transfer arrives in full (${feePct === 0 ? 'no fee' : `${feePct}% kept back`})`, pass: sent.some((t) => t.status === 'filled') && arrived === piece });
          detail.transfer = { amount: piece.toString(), arrived: arrived.toString(), takes: takeDetail(sent) };
          // Sell the rest back.
          const rest = got.delta - piece;
          const t2 = await lastTakeId(p);
          const sell = await p.swap(token, quote, formatUnits(rest, got.change.decimals));
          const sold = await takesSince(p, t2);
          const back = findToken(netChanges(sold), quote);
          r.checks.push({ label: `can sell it back${sell.ok ? '' : ` (${sell.text.split('\n')[0].slice(0, 140)})`}`, pass: sell.ok && !!back && back.delta > 0n });
          if (back && back.delta > 0n) {
            const spent = parseUnits(amount, back.change.decimals);
            // The rest is 90% of what was bought, so compare against 90% of what was spent.
            const fair = (spent * 9n) / 10n;
            const lossPct = Number(((fair - back.delta) * 10_000n) / fair) / 100;
            const max = exp.maxLossPct ?? 15;
            r.checks.push({ label: `buying and selling back loses at most ${max}% (lost ${Math.max(0, lossPct)}%, pool fees included)`, pass: lossPct <= max });
            detail.roundTripLossPct = lossPct;
          }
          detail.sell = takeDetail(sold);
          r.takes = takeRefs([...bought, ...sent, ...sold]);
        } else r.takes = takeRefs(bought);
        r.ms = Math.round(performance.now() - t0);
        r.checks.push(...changeChecks(await takesSince(p, before), { unlimitedApproval: exp.unlimitedApproval }));
        r.artifacts.push(keep(`${prefix}.json`, 'application/json', enc({ ...detail, ms: r.ms })));
      } else if (type === 'mcp') {
        const m = st.mcp!;
        const log: unknown[] = [];
        const rpc = await mcpExchange(fetcher, fillEnv(m.url, env), fillEnv(m.headers ?? {}, env), log);
        const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'stuntman-test', version: '1' } });
        const info = init.result as { protocolVersion?: string; serverInfo?: { name?: string } } | undefined;
        r.checks.push({ label: `handshake answers${info?.serverInfo?.name ? ` (${info.serverInfo.name}, protocol ${info.protocolVersion})` : init.error ? ` (got: ${init.error.message.slice(0, 120)})` : ''}`, pass: !!info?.protocolVersion });
        if (info?.protocolVersion) {
          await rpc('notifications/initialized', {}, true);
          const listed = await rpc('tools/list', {});
          const tools = ((listed.result as { tools?: { name?: string; description?: string; inputSchema?: { type?: string } }[] } | undefined)?.tools ?? []).filter(Boolean);
          r.checks.push({ label: `lists its tools (${tools.length})`, pass: tools.length > 0 });
          const described = tools.filter((t) => t.name && t.description && t.inputSchema?.type === 'object').length;
          r.checks.push({ label: `every tool has a description and an input schema (${described} of ${tools.length})`, pass: tools.length > 0 && described === tools.length });
          for (const want of exp.tools ?? []) r.checks.push({ label: `lists the tool ${want}`, pass: tools.some((t) => t.name === want) });
          const bad = await rpc('tools/call', { name: 'stuntman_no_such_tool', arguments: {} });
          r.checks.push({ label: 'refuses an unknown tool cleanly', pass: !!bad.error || (bad.result as { isError?: boolean } | undefined)?.isError === true });
          if (m.tool) {
            const called = await rpc('tools/call', { name: m.tool, arguments: fillEnv(m.args ?? {}, env) });
            const res = called.result as { isError?: boolean } | undefined;
            r.checks.push({ label: `the tool ${m.tool} answers without an error${called.error ? ` (got: ${called.error.message.slice(0, 120)})` : ''}`, pass: !!res && res.isError !== true });
            if (exp.json && res) r.checks.push(...matchChecks('result.', res, exp.json));
          }
        }
        r.ms = Math.round(performance.now() - t0);
        r.artifacts.push(keep(`${prefix}.json`, 'application/json', enc({ url: m.url, exchanges: log, ms: r.ms })));
      } else if (type === 'screenshot') {
        if (!deps.screenshot) {
          r.status = 'skipped';
          r.reason = deps.screenshotSkip ?? 'Playwright is not installed. Run "npm i -D playwright && npx playwright install chromium" to capture screenshots.';
        } else {
          const s = st.screenshot!;
          const shot = await deps.screenshot(fillEnv(s.url, env), { waitMs: s.waitMs ?? 1000, fullPage: s.fullPage ?? false });
          r.ms = Math.round(performance.now() - t0);
          r.artifacts.push(keep(`${prefix}.png`, 'image/png', shot.png));
          r.artifacts.push(keep(`${prefix}.txt`, 'text/plain', new TextEncoder().encode(shot.text.slice(0, 50_000))));
          if (exp.status !== undefined) r.checks.push({ label: `status is ${exp.status} (got ${shot.status ?? 'none'})`, pass: String(shot.status) === String(exp.status) });
          else r.checks.push({ label: `page loaded (status ${shot.status ?? 'none'})`, pass: shot.status === null || shot.status < 400 });
          if (exp.contains !== undefined) r.checks.push({ label: `page shows ${show(exp.contains)}`, pass: shot.text.includes(exp.contains) });
        }
      }
    } catch (e) {
      if (e instanceof SpecError) throw e;
      r.ms = Math.round(performance.now() - t0);
      r.checks.push({ label: `ran without an error (got: ${(e as Error).message.slice(0, 200)})`, pass: false });
      r.artifacts.push(keep(`${prefix}.error.json`, 'application/json', enc({ error: (e as Error).message, ms: r.ms })));
    }
    if (r.status !== 'skipped' && exp.maxMs !== undefined) r.checks.push({ label: `took at most ${exp.maxMs} ms (took ${r.ms})`, pass: r.ms <= exp.maxMs });
    if (r.status !== 'skipped') r.status = r.checks.length > 0 && r.checks.every((c) => c.pass) ? 'passed' : 'failed';
    steps.push(r);
  }

  const totals = { passed: 0, failed: 0, skipped: 0 };
  for (const s of steps) totals[s.status]++;
  const p = deps.practice;
  const body: Omit<RunManifest, 'root'> = {
    kind: RUN_KIND,
    v: 1,
    project: spec.project,
    suite: spec.suite ?? 'default',
    at,
    runner: deps.runner,
    chainId: p?.chainId ?? 4663,
    account: usedPractice && p ? p.account : null,
    witnessed: usedPractice && !!p?.witnessed,
    ...(block ? { block } : {}),
    steps,
    artifacts,
    totals,
  };
  const manifest: RunManifest = { ...body, root: runRoot(body) };
  if (outRoot === null) return { manifest, dir: '', files };
  const dir = join(outRoot, `${at.replace(/[:.]/g, '-')}-${manifest.root.slice(2, 10)}`);
  mkdirSync(dir, { recursive: true });
  for (const f of files) writeFileSync(join(dir, f.name), f.bytes);
  writeFileSync(join(dir, 'run.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return { manifest, dir, files };
}

export async function playwrightScreenshot(): Promise<RunnerDeps['screenshot']> {
  let pw: { chromium: { launch(o?: object): Promise<any> } };
  try {
    const name = 'playwright';
    pw = (await import(/* @vite-ignore */ name)) as typeof pw;
  } catch {
    return null;
  }
  return async (url, opts) => {
    const browser = await pw.chromium.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      const res = await page.goto(url, { waitUntil: 'load', timeout: 30_000 });
      await page.waitForTimeout(opts.waitMs);
      const png = new Uint8Array(await page.screenshot({ fullPage: opts.fullPage, type: 'png' }));
      const text = String(await page.evaluate('document.body ? document.body.innerText : ""'));
      return { png, text, status: res ? res.status() : null };
    } finally {
      await browser.close();
    }
  };
}

export function runText(m: RunManifest, dir: string): string {
  const mark = { passed: 'PASS', failed: 'FAIL', skipped: 'SKIP' } as const;
  const lines = [`${m.project} / ${m.suite}: ${m.totals.passed} passed, ${m.totals.failed} failed, ${m.totals.skipped} skipped`, ''];
  for (const s of m.steps) {
    lines.push(`${mark[s.status]}  ${s.name}  (${s.type}, ${s.ms} ms)`);
    for (const c of s.checks) if (!c.pass || s.status === 'failed') lines.push(`      ${c.pass ? 'ok ' : 'no '} ${c.label}`);
    if (s.reason) lines.push(`      ${s.reason}`);
    for (const t of s.takes) lines.push(`      take ${t.id}: ${t.status} ${t.txHash}`);
  }
  lines.push('', `Evidence: ${dir}`, `Run root: ${m.root}`);
  return lines.join('\n');
}
