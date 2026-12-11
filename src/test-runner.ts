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
//   screenshot  a page captured with Playwright, when it is installed
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isAddress } from 'viem';
import { artifactRef, isSlug, RUN_KIND, runRoot, STEP_TYPES, type ArtifactRef, type RunManifest, type StepResult, type StepType, type TakeRef } from './evidence.js';
import type { Take } from './store.js';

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

export interface Expect {
  status?: number | string;
  contains?: string;
  json?: Record<string, Matcher>;
  result?: unknown;
  error?: boolean;
  maxMs?: number;
}

export interface StepSpec {
  name: string;
  http?: { url: string; method?: string; headers?: Record<string, string>; body?: unknown };
  rpc?: { method: string; params?: unknown[]; url?: string };
  tx?: { to?: string; data?: string; value?: string };
  swap?: { from: string; to: string; amount: string; slippage?: number };
  screenshot?: { url: string; waitMs?: number; fullPage?: boolean };
  expect?: Expect;
}

export interface TestSpec {
  project: string;
  suite?: string;
  /** For the explorer: the project's name, site, a line about it and its contracts. */
  name?: string;
  url?: string;
  description?: string;
  contracts?: string[];
  steps: StepSpec[];
}

export type Call = <T>(method: string, params?: unknown[]) => Promise<T>;

export interface RunnerDeps {
  fetcher?: typeof fetch;
  /** Practice JSON-RPC. Needed for rpc (without url), tx and swap steps. */
  practice?: {
    call: Call;
    account: string;
    chainId: number;
    witnessed: boolean;
    send(to: string | undefined, data: string | undefined, value: string | undefined): Promise<{ ok: boolean; text: string }>;
    swap(from: string, to: string, amount: string, slippage?: number): Promise<{ ok: boolean; text: string }>;
  };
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

/** Plain checks on a spec, so mistakes show before anything runs. */
export function checkSpec(spec: unknown): TestSpec {
  const s = spec as TestSpec;
  if (!s || typeof s !== 'object') throw new SpecError('The test spec must be a JSON object.');
  if (!isSlug(s.project)) throw new SpecError('"project" must be a slug: lowercase letters, digits and dashes, for example "my-dex".');
  if (s.suite !== undefined && !isSlug(s.suite)) throw new SpecError('"suite" must be a slug: lowercase letters, digits and dashes.');
  if (s.name !== undefined && (typeof s.name !== 'string' || !s.name.trim() || s.name.length > 60)) throw new SpecError('"name" must be text, up to 60 characters.');
  if (s.url !== undefined && !/^https:\/\/[^\s]{3,200}$/.test(String(s.url))) throw new SpecError('"url" must start with https://.');
  if (s.description !== undefined && (typeof s.description !== 'string' || s.description.length > 280)) throw new SpecError('"description" must be text, up to 280 characters.');
  if (s.contracts !== undefined && (!Array.isArray(s.contracts) || s.contracts.length > 10 || s.contracts.some((c) => !isAddress(c)))) throw new SpecError('"contracts" must list up to 10 contract addresses.');
  if (!Array.isArray(s.steps) || s.steps.length === 0) throw new SpecError('"steps" must list at least one step.');
  if (s.steps.length > 50) throw new SpecError('A run has at most 50 steps.');
  s.steps.forEach((st, i) => {
    const where = `Step ${i + 1}${st?.name ? ` ("${st.name}")` : ''}`;
    if (!st || typeof st.name !== 'string' || !st.name.trim()) throw new SpecError(`${where} needs a "name".`);
    const t = stepType(st);
    if (!t) throw new SpecError(`${where} needs exactly one of: ${STEP_TYPES.join(', ')}.`);
    if (t === 'http' && !/^https?:\/\//.test(String(st.http!.url ?? ''))) throw new SpecError(`${where}: http.url must start with http:// or https://.`);
    if (t === 'rpc' && typeof st.rpc!.method !== 'string') throw new SpecError(`${where}: rpc.method is required, for example "eth_chainId".`);
    if (t === 'tx' && st.tx!.to !== undefined && !isAddress(st.tx!.to)) throw new SpecError(`${where}: tx.to must be an address.`);
    if (t === 'swap' && !(st.swap!.from && st.swap!.to && st.swap!.amount)) throw new SpecError(`${where}: swap needs from, to and amount, for example ETH, USDG and "0.01".`);
    if (t === 'screenshot' && !/^https?:\/\//.test(String(st.screenshot!.url ?? ''))) throw new SpecError(`${where}: screenshot.url must start with http:// or https://.`);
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

function matchChecks(prefix: string, data: unknown, json: Record<string, Matcher>): { label: string; pass: boolean }[] {
  return Object.entries(json).map(([path, m]) => {
    const { found, value } = pathGet(data, path);
    const at = `${prefix}${path}`;
    const isMatcher = m !== null && typeof m === 'object' && !Array.isArray(m) && Object.keys(m as object).some((k) => ['exists', 'equals', 'gte', 'lte', 'matches', 'contains'].includes(k));
    if (!isMatcher) return { label: `${at} is ${show(m)} (got ${found ? show(value) : 'nothing'})`, pass: found && same(value, m) };
    const mm = m as MatchRule;
    const parts: string[] = [];
    let pass = true;
    if (mm.exists !== undefined) {
      parts.push(mm.exists ? 'exists' : 'is absent');
      pass &&= found === mm.exists;
    }
    if (mm.equals !== undefined) {
      parts.push(`is ${show(mm.equals)}`);
      pass &&= found && same(value, mm.equals);
    }
    if (typeof mm.gte === 'number') {
      parts.push(`>= ${mm.gte}`);
      pass &&= found && Number(value) >= mm.gte;
    }
    if (typeof mm.lte === 'number') {
      parts.push(`<= ${mm.lte}`);
      pass &&= found && Number(value) <= mm.lte;
    }
    if (typeof mm.matches === 'string') {
      parts.push(`matches /${mm.matches}/`);
      pass &&= found && new RegExp(mm.matches).test(String(value));
    }
    if (typeof mm.contains === 'string') {
      parts.push(`contains ${show(mm.contains)}`);
      pass &&= found && String(typeof value === 'string' ? value : JSON.stringify(value)).includes(mm.contains);
    }
    return { label: `${at} ${parts.join(', ')} (got ${found ? show(value) : 'nothing'})`.slice(0, 300), pass };
  });
}

const enc = (v: unknown) => new TextEncoder().encode(`${JSON.stringify(v, null, 2)}\n`);
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'step';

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

  for (const [i, st] of spec.steps.entries()) {
    const type = stepType(st)!;
    const prefix = `${String(i + 1).padStart(2, '0')}-${slug(st.name)}`;
    const exp = st.expect ?? {};
    const r: StepResult = { name: st.name, type, status: 'passed', ms: 0, checks: [], artifacts: [], takes: [] };
    const t0 = performance.now();
    try {
      if (type === 'http') {
        const h = st.http!;
        const method = (h.method ?? (h.body === undefined ? 'GET' : 'POST')).toUpperCase();
        const headers: Record<string, string> = { ...(h.headers ?? {}) };
        if (h.body !== undefined && typeof h.body !== 'string' && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) headers['content-type'] = 'application/json';
        const body = h.body === undefined ? undefined : typeof h.body === 'string' ? h.body : JSON.stringify(h.body);
        const res = await fetcher(fillEnv(h.url, env), { method, headers: fillEnv(headers, env), body: body === undefined ? undefined : fillEnv(body, env), redirect: 'follow', signal: AbortSignal.timeout(30_000) });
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
        if (exp.status !== undefined) r.checks.push({ label: `status is ${exp.status} (got ${res.status})`, pass: String(res.status) === String(exp.status) });
        else r.checks.push({ label: `status is 2xx (got ${res.status})`, pass: res.ok });
        if (exp.contains !== undefined) r.checks.push({ label: `body contains ${show(exp.contains)}`, pass: text.includes(exp.contains) });
        if (exp.json) r.checks.push(...(json === undefined ? [{ label: 'body is JSON', pass: false }] : matchChecks('body.', json, exp.json)));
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
          if (!deps.practice) throw new SpecError('This rpc step goes to practice, and there is no practice record here. Run "npx stuntman init --new", or give rpc.url.');
          usedPractice = true;
          try {
            result = await deps.practice.call(q.method, q.params ?? []);
          } catch (e) {
            error = { message: (e as Error).message };
          }
        }
        r.ms = Math.round(performance.now() - t0);
        r.artifacts.push(keep(`${prefix}.json`, 'application/json', enc({ request: { url: q.url ?? 'practice', method: q.method, params: q.params ?? [] }, response: error ? { error } : { result }, ms: r.ms })));
        if (exp.error) r.checks.push({ label: `answers with an error${error ? ` (${error.message.slice(0, 120)})` : ' (got a result)'}`, pass: !!error });
        else r.checks.push({ label: error ? `answers without an error (got: ${error.message.slice(0, 160)})` : 'answers without an error', pass: !error });
        if (exp.result !== undefined) r.checks.push({ label: `result is ${show(exp.result)} (got ${show(result)})`, pass: same(result, exp.result) });
        if (exp.json && !error) r.checks.push(...matchChecks('result.', result, exp.json));
      } else if (type === 'tx' || type === 'swap') {
        if (!deps.practice) throw new SpecError(`${type} steps run in practice, and there is no practice record here. Run "npx stuntman init --new" first.`);
        usedPractice = true;
        const p = deps.practice;
        const before = (await p.call<Take[]>('stuntman_takes', [1]).catch(() => []))[0]?.id ?? 0;
        const out = type === 'tx' ? await p.send(st.tx!.to, st.tx!.data, st.tx!.value) : await p.swap(st.swap!.from, st.swap!.to, st.swap!.amount, st.swap!.slippage);
        r.ms = Math.round(performance.now() - t0);
        const made = (await p.call<Take[]>('stuntman_takes', [20]).catch(() => [])).filter((t) => t.id > before).sort((a, b) => a.id - b.id);
        r.takes = made.map((t): TakeRef => ({ id: t.id, txHash: t.txHash, status: t.status }));
        r.artifacts.push(
          keep(`${prefix}.json`, 'application/json', enc({ request: type === 'tx' ? st.tx : st.swap, result: { ok: out.ok, text: out.text }, takes: made.map((t) => ({ id: t.id, txHash: t.txHash, status: t.status, summary: t.summary, reason: t.reason ?? null, changes: t.changes, approvals: t.approvals })), ms: r.ms })),
        );
        const want = String(exp.status ?? 'filled');
        const last = made[made.length - 1];
        if (want === 'filled') r.checks.push({ label: `${made.length > 1 ? `all ${made.length} takes` : 'the take'} filled${out.ok ? '' : ` (${(last?.reason ?? out.text).split('\n')[0].slice(0, 160)})`}`, pass: out.ok && made.length > 0 && made.every((t) => t.status === 'filled') });
        else r.checks.push({ label: `the last take is ${want} (got ${last?.status ?? 'no take'})`, pass: last?.status === want });
        if (exp.contains !== undefined) r.checks.push({ label: `result mentions ${show(exp.contains)}`, pass: out.text.includes(exp.contains) });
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
    if (r.status !== 'skipped') r.status = r.checks.every((c) => c.pass) ? 'passed' : 'failed';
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

/** Screenshots through Playwright, if the project has it. */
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
