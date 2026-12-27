// The project explorer: registered projects, Stuntman's own scheduled test runs,
// safety assessments and reviews, and the tier each project holds.
//
// KV keys:
//   w:projspec:<slug>      the registered spec, owner and registration time
//   w:projstatus:<slug>    the last scheduled attempt and any note about it
//   w:assess:<slug>        the latest signed safety assessment
//   w:assessref:<digest>   which project an assessment belongs to
//   w:reviews:<slug>       signed reviews, oldest first
//   w:review:<digest>      marks a review as stored
//   w:changes:<slug>       code, implementation and control changes found, oldest first
//   w:pulse:<slug>         hourly up checks, oldest first (about 33 days kept)
//   w:uptime:<slug>        the latest signed uptime summary
import { getAddress, isAddress, keccak256, recoverMessageAddress, toBytes, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { assessContract, ASSESS_VERSION, chainReader, changesBetween, controllerOf, worstOf, type ContractAssessment, type ContractChange, type Severity } from './assess.js';
import { ARTIFACT_MAX_BYTES, ARTIFACTS_MAX, ARTIFACTS_MAX_BYTES, isSlug, type RunManifest } from './evidence.js';
import { archive, summaryOf } from './evidence-store.js';
import { projectScore, type ProjectScore, type RunSummary } from './score.js';
import { allSteps, checkSpec, runTests, SpecError, type Scenario, type TestSpec } from './test-runner.js';
import { sandboxPractice } from './sandbox.js';
import { tierOf, type Tier, type TierResult } from './tiers.js';
import { statementDigest } from './verify.js';
import { COMMUNITY_SHOWN, summarizeCommunity, type StoredCommunityReview } from './community-view.js';
import { availableCredit, microScale, takePrice, tokenMeta, WitnessError, type WitnessEnv } from './witness.js';

const EXPLORER = 'https://robinhoodchain.blockscout.com';
const RESCHEDULE_MS = 20 * 3600_000;
const SCREENSHOT_SKIP = 'Screenshots run on your own machine with "stuntman test"; Stuntman\'s scheduled runs skip them.';

export interface RegisteredProject {
  spec: TestSpec;
  owner: string;
  registeredAt: string;
  /** Set when the team claimed a project Stuntman added: by contract signature, wallet sign-in, or their website. */
  claimed?: { by: string; contract?: string; site?: string; method?: 'contract' | 'wallet' | 'website'; at: string; digest: Hex };
}

export interface ClaimStatement {
  kind: 'stuntman-claim';
  v: 1;
  chainId: number;
  project: string;
  /** One of the project's listed contracts. */
  contract: string;
  /** The wallet that controls that contract (owner or proxy admin), which signs. */
  claimant: string;
  /** The witnessed agent that will own the project from now on. */
  newOwner: string;
  at: string;
}

/** Stuntman's own: the witness itself, plus any STUNTMAN_HOUSE accounts. */
const isHouse = (env: WitnessEnv, a: string | null | undefined) => !!a && (a.toLowerCase() === privateKeyToAccount(env.witnessKey).address.toLowerCase() || (env.house ?? []).includes(a.toLowerCase()));

/**
 * Projects Stuntman adds itself, from explorer/*.json in the repo. They're owned
 * by the witness, tested only through public pages, APIs and contracts, and
 * labelled as added by Stuntman. A project its team has claimed is left alone.
 */
/** Runs declared void, with why (explorer/voided.json): for example a fault on Stuntman's side. */
const voidedRuns = async (): Promise<Record<string, string>> =>
  Object.fromEntries((((await import('./voided.js' as string).catch(() => ({ default: [] }))) as { default: { root: string; reason: string }[] }).default).map((v) => [v.root.toLowerCase(), v.reason]));

export interface Waiver {
  project: string;
  /** The step name, as it appears in runs. */
  check: string;
  reason: string;
  /** The last day it applies (YYYY-MM-DD). */
  until: string;
}

/** Checks waived for a while, with why (explorer/waivers.json). A waived step counts as neither passed nor failed. */
const waiversFor = async (slug: string, now: Date): Promise<Waiver[]> =>
  (((await import('./waivers.js' as string).catch(() => ({ default: [] }))) as { default: Waiver[] }).default).filter((w) => w.project === slug && now.toISOString().slice(0, 10) <= w.until);

/** Applies waivers to run summaries, reading each affected run's steps. */
async function applyWaivers(env: WitnessEnv, runs: RunSummary[], waivers: Waiver[]): Promise<RunSummary[]> {
  if (!waivers.length) return runs;
  const names = new Set(waivers.map((w) => w.check));
  return Promise.all(
    runs.map(async (r) => {
      if (r.failed === 0 || r.void) return r;
      const raw = await env.kv.cmd<string | null>('GET', `w:ev:${r.root}`).catch(() => null);
      if (!raw) return r;
      const steps = (JSON.parse(raw) as { manifest: RunManifest }).manifest.steps.filter((st) => st.status === 'failed' && names.has(st.name));
      if (!steps.length) return r;
      const packed = steps.filter((st) => st.pack).length;
      const sited = steps.filter((st) => st.pack === 'site').length;
      return {
        ...r,
        failed: r.failed - steps.length,
        skipped: r.skipped + steps.length,
        waived: steps.length,
        ...(r.pack && packed ? { pack: { passed: r.pack.passed, total: r.pack.total - packed } } : {}),
        ...(r.site && sited ? { site: { passed: r.site.passed, total: r.site.total - sited } } : {}),
      };
    }),
  );
}

/**
 * Takes a project off the explorer when Stuntman added it and its file is gone. Pages a
 * team claimed or listed are never retired this way. Its signed runs stay public.
 */
async function retireHouse(env: WitnessEnv, files: Set<string | undefined>) {
  const slugs = (await env.kv.cmd<string[]>('SMEMBERS', 'w:projects')) ?? [];
  for (const slug of slugs) {
    if (files.has(slug)) continue;
    const reg = await loadProject(env, slug).catch(() => null);
    if (!reg || reg.claimed || !isHouse(env, reg.owner)) continue;
    await env.kv.pipeline([
      ['SREM', 'w:projects', slug],
      ['SET', `w:projretired:${slug}`, new Date().toISOString()],
      ['DEL', 'w:explorer:rows'],
    ]);
  }
}

/**
 * Runs stored before summaries counted site-pack checks get the count from their
 * evidence, once. Each run's evidence is signed and unchanged; only the summary grows.
 */
async function backfillSiteCounts(env: WitnessEnv) {
  const slugs = (await env.kv.cmd<string[]>('SMEMBERS', 'w:projects')) ?? [];
  for (const slug of slugs) {
    const rows = (await env.kv.cmd<string[] | null>('LRANGE', `w:project:${slug}`, 0, -1)) ?? [];
    for (let i = 0; i < rows.length; i++) {
      const r = JSON.parse(rows[i]) as RunSummary & { siteChecked?: true };
      if (r.site || r.siteChecked) continue;
      const raw = await env.kv.cmd<string | null>('GET', `w:ev:${r.root}`).catch(() => null);
      if (!raw) continue;
      const fresh = summaryOf((JSON.parse(raw) as { manifest: RunManifest }).manifest);
      await env.kv.cmd('LSET', `w:project:${slug}`, i, JSON.stringify({ ...r, ...(fresh.site ? { site: fresh.site } : { siteChecked: true }) }));
    }
  }
}

const houseSpecs = async (env?: WitnessEnv): Promise<TestSpec[]> =>
  env?.houseSpecs ?? ((await import('./house-projects.js' as string).catch(() => ({ default: [] }))) as { default: TestSpec[] }).default;

/**
 * The first page view after each deploy syncs the house project files and runs
 * every house project once, so new ones appear right away and changes to the files
 * or to how Stuntman tests take effect at once. Once per deploy and set of files.
 */
export async function ensureHouse(env: WitnessEnv, specs?: TestSpec[]): Promise<string[]> {
  const list = specs ?? (await houseSpecs(env));
  if (!list.length) return [];
  const tag = keccak256(toBytes(JSON.stringify([process.env.VERCEL_DEPLOYMENT_ID ?? '', list])));
  if (!(await env.kv.cmd('SET', `w:housesync:${tag}`, new Date().toISOString(), 'NX', 'EX', 30 * 86400))) return [];
  // The full set of files (no list passed in) also retires projects whose file is gone.
  await syncHouse(env, specs);
  await backfillSiteCounts(env).catch((e) => console.error('site backfill', (e as Error).message));
  const ran = await Promise.all(
    list.map(async (spec) => {
      const reg = await loadProject(env, spec.project).catch(() => null);
      if (!reg || !isHouse(env, reg.owner)) return null;
      await runIndependent(env, spec.project).catch((e) => note(env, spec.project, `The run failed: ${(e as Error).message.slice(0, 200)}`));
      await assessProject(env, spec.project).catch(() => null);
      return spec.project;
    }),
  );
  return ran.filter((x): x is string => !!x);
}

export async function syncHouse(env: WitnessEnv, specs?: TestSpec[]): Promise<string[]> {
  const list = specs ?? (await houseSpecs(env));
  const witness = privateKeyToAccount(env.witnessKey).address;
  const fresh: string[] = [];
  // A project Stuntman added stays listed only while its file is in explorer/. Only the
  // full set of files retires anything, and never an empty set (a failed import).
  if (!specs && list.length) await retireHouse(env, new Set(list.map((x) => (x as { project?: string }).project)));
  for (const raw of list) {
    let spec: TestSpec;
    try {
      spec = checkSpec(raw);
    } catch {
      continue;
    }
    await env.kv.cmd('SET', `w:project:${spec.project}:owner`, witness.toLowerCase(), 'NX');
    const owner = await env.kv.cmd<string | null>('GET', `w:project:${spec.project}:owner`);
    if (!isHouse(env, owner)) continue;
    const prev = await loadProject(env, spec.project);
    const listed = Number(await env.kv.cmd('SISMEMBER', 'w:projects', spec.project)) === 1;
    if (prev && listed && JSON.stringify(prev.spec) === JSON.stringify(spec)) continue;
    const reg: RegisteredProject = { spec, owner: witness, registeredAt: prev?.registeredAt ?? new Date().toISOString(), ...(prev?.claimed ? { claimed: prev.claimed } : {}) };
    await env.kv.pipeline([
      ['SET', `w:projspec:${spec.project}`, JSON.stringify(reg)],
      ['SADD', 'w:projects', spec.project],
      ['DEL', `w:projretired:${spec.project}`],
      ['DEL', 'w:explorer:rows'],
    ]);
    fresh.push(spec.project);
  }
  return fresh;
}

export interface SignedAssessment {
  record: { kind: 'stuntman-assessment'; v: 1; version: string; chainId: number; project: string; at: string; contracts: ContractAssessment[]; worst: Severity };
  digest: Hex;
  signature: Hex;
  signer: string;
}

export interface ReviewStatement {
  kind: 'stuntman-review';
  v: 1;
  chainId: number;
  project: string;
  reviewer: string;
  verdict: 'pass' | 'concerns';
  text: string;
  /** Run roots and assessment digests the review is about. */
  refs: Hex[];
  /** What the reviewer did, from REVIEW_CHECKS: at least two. */
  checked: string[];
  /** What they could not verify ("none" if nothing). */
  unverified: string;
  at: string;
}

/** The reviewer checklist: every review says which of these it covered. */
export const REVIEW_CHECKS = {
  'ran-tests': 'Ran the project\'s tests themselves',
  'read-assessment': 'Read the safety assessment',
  'read-contracts': 'Read the contracts\' verified source',
  'used-product': 'Used the product as a user would',
  'read-docs': 'Checked the docs against what it does',
} as const;

export interface StoredReview {
  statement: ReviewStatement;
  signature: Hex;
  digest: Hex;
  witnessSignature: Hex;
}

const accountOf = async (env: WitnessEnv, secret: string) => {
  const a = /^[0-9a-f]{48}$/.test(secret) ? await env.kv.cmd<string | null>('GET', `w:key:${secret}`) : null;
  if (!a) throw new WitnessError(401, 'Unknown witness endpoint. Run "stuntman witness" to get one first.');
  return a;
};

export async function loadProject(env: WitnessEnv, slug: string): Promise<RegisteredProject | null> {
  const raw = isSlug(slug) ? await env.kv.cmd<string | null>('GET', `w:projspec:${slug}`) : null;
  return raw ? (JSON.parse(raw) as RegisteredProject) : null;
}

/** Scheduled runs reach only public hosts, never the server's own network. */
export function publicFetch(env: WitnessEnv): typeof fetch {
  const f = env.fetcher ?? fetch;
  if (env.allowLocalFetch) return f;
  const check = (raw: string) => {
    const u = new URL(raw);
    const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    const privateHost =
      h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal') || /^(127|10|0)\./.test(h) || /^169\.254\./.test(h) || /^192\.168\./.test(h) || /^172\.(1[6-9]|2\d|3[01])\./.test(h) || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(h) || h === '::1' || /^f[cd]/.test(h) || /^fe80/.test(h) || (!h.includes('.') && !h.includes(':'));
    if (!/^https?:$/.test(u.protocol) || privateHost) throw new Error(`Scheduled runs only reach public addresses (not ${u.protocol}//${u.hostname}).`);
  };
  return (async (input: string | URL | Request, init?: RequestInit) => {
    let url = typeof input === 'string' || input instanceof URL ? String(input) : input.url;
    let opts: RequestInit = { ...init };
    // Follow redirects by hand, so every hop is checked the same way (up to 5).
    for (let hop = 0; ; hop++) {
      check(url);
      const res = await f(url, { ...opts, redirect: 'manual' });
      if (init?.redirect === 'manual') return res;
      const to = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
      if (!to || hop >= 5) return res;
      await res.arrayBuffer().catch(() => null);
      url = new URL(to, url).toString();
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && (opts.method ?? 'GET').toUpperCase() === 'POST')) opts = { ...opts, method: 'GET', body: undefined };
    }
  }) as typeof fetch;
}

const note = (env: WitnessEnv, slug: string, text: string) => env.kv.cmd('SET', `w:projstatus:${slug}`, JSON.stringify({ at: new Date().toISOString(), note: text }));

/** Register (or update) a project for scheduled testing. Its first run and assessment happen now. */
export async function registerProject(env: WitnessEnv, secret: string, body: unknown) {
  const account = await accountOf(env, secret);
  let spec: TestSpec;
  try {
    spec = checkSpec((body as { spec?: unknown } | null)?.spec);
  } catch (e) {
    throw new WitnessError(400, (e as Error).message);
  }
  await env.kv.cmd('SET', `w:project:${spec.project}:owner`, account, 'NX');
  const owner = await env.kv.cmd<string | null>('GET', `w:project:${spec.project}:owner`);
  if (owner && owner.toLowerCase() !== account.toLowerCase()) throw new WitnessError(403, `The project "${spec.project}" belongs to ${getAddress(owner)}. Pick another project name.`);
  if ((body as { dryRun?: unknown }).dryRun === true) {
    // A dry run: Stuntman runs the file exactly as it would on schedule, and stores nothing.
    const out = await executeSpec(env, spec);
    return { project: spec.project, dryRun: true as const, totals: out.manifest.totals, steps: out.manifest.steps.map((st) => ({ name: st.name, status: st.status, reason: st.reason, failed: st.checks.filter((c) => !c.pass).map((c) => c.label) })) };
  }
  const prev = await loadProject(env, spec.project);
  const reg: RegisteredProject = { spec, owner: getAddress(account), registeredAt: prev?.registeredAt ?? new Date().toISOString(), ...(prev?.claimed ? { claimed: prev.claimed } : {}) };
  await env.kv.pipeline([
    ['SET', `w:projspec:${spec.project}`, JSON.stringify(reg)],
    ['SADD', 'w:projects', spec.project],
    ['DEL', 'w:explorer:rows'],
  ]);
  const assessment = spec.contracts?.length ? await assessProject(env, spec.project) : null;
  const run = await runIndependent(env, spec.project);
  return { project: spec.project, url: `${env.baseUrl}/p/${spec.project}`, assessment: assessment?.record ?? null, run };
}

/** Runs a spec the way Stuntman's schedule does: public addresses only, practice in throwaway wallets, no secrets. */
async function executeSpec(env: WitnessEnv, spec: TestSpec) {
  // Practice steps run in a throwaway wallet, so they touch nobody's record.
  const sandbox = (stress?: Scenario) => (env.sandbox ?? sandboxPractice)(env.rpcUrl, env.chainId, stress ? { stress } : {});
  const practice = allSteps(spec).some((st) => st.tx || st.swap || st.trap || (st.rpc && !st.rpc.url)) ? await sandbox() : undefined;
  return runTests(spec, null, {
    practice,
    stressed: (sc) => sandbox(sc),
    screenshot: null,
    screenshotSkip: SCREENSHOT_SKIP,
    fetcher: publicFetch(env),
    env: {},
    runner: 'stuntman-witness',
  });
}

/** Stuntman runs a registered project's tests itself, as the owner's witnessed agent, and archives the run. */
export async function runIndependent(env: WitnessEnv, slug: string): Promise<{ root: Hex; totals: RunManifest['totals'] } | { skipped: string }> {
  const reg = await loadProject(env, slug);
  if (!reg) throw new WitnessError(404, 'This project is not registered.');
  const owner = reg.owner.toLowerCase();
  const house = isHouse(env, owner);
  // A scheduled run costs the price of one take, paid from the owner's $STUNT credit. Stuntman pays for projects it added.
  const price = house ? { units: 0n } : await takePrice(env);
  if (price.units > 0n && env.launch.credits && (await availableCredit(env, owner)) < price.units) {
    await note(env, slug, 'Not enough $STUNT credit for a scheduled run. Top up with "stuntman credits".');
    return { skipped: 'Not enough $STUNT credit for a scheduled run.' };
  }
  let out;
  try {
    out = await executeSpec(env, reg.spec);
  } catch (e) {
    const why = e instanceof SpecError && /env\./.test(e.message) ? 'The spec needs secrets (${env.NAME}), which scheduled runs do not have. Use public endpoints for scheduled steps.' : (e as Error).message;
    await note(env, slug, why);
    return { skipped: why };
  }
  let total = 0;
  const stored = out.files
    .map((f, i) => ({ f, i: out.manifest.artifacts.findIndex((a) => a.name === f.name) }))
    .filter(({ f }) => {
      if (f.bytes.length > ARTIFACT_MAX_BYTES || total + f.bytes.length > ARTIFACTS_MAX_BYTES) return false;
      total += f.bytes.length;
      return true;
    })
    .slice(0, ARTIFACTS_MAX)
    .map(({ f, i }) => ({ i, b64: Buffer.from(f.bytes).toString('base64') }));
  try {
    await archive(env, out.manifest, stored, privateKeyToAccount(env.witnessKey).address, true, 0);
  } catch (e) {
    await note(env, slug, `The run could not be stored: ${(e as Error).message.slice(0, 200)}`);
    return { skipped: 'The run could not be stored.' };
  }
  if (price.units > 0n) {
    const meta = await tokenMeta(env);
    const micro = (price.units / microScale(meta?.decimals ?? 18)).toString();
    await env.kv.pipeline([
      ['HINCRBY', 'w:due', owner, micro],
      ['HINCRBY', `w:agent:${owner}`, 'charged', micro],
      ['HINCRBY', 'w:stats', 'charged', micro],
    ]);
  }
  await note(env, slug, '');
  return { root: out.manifest.root, totals: out.manifest.totals };
}

/** Assess the project's contracts from chain reads; signed and anchored like a run. */
export async function assessProject(env: WitnessEnv, slug: string): Promise<SignedAssessment | null> {
  const reg = await loadProject(env, slug);
  const list = reg?.spec.contracts ?? [];
  if (!list.length) return null;
  const reader = env.reader ?? chainReader(env.rpcUrl, EXPLORER, env.fetcher, env.blockscoutKey);
  const contracts: ContractAssessment[] = [];
  for (const c of list) contracts.push(await assessContract(reader, c));
  // Compare with the last assessment: a quiet code swap or change of control is flagged.
  const prevRaw = await env.kv.cmd<string | null>('GET', `w:assess:${slug}`);
  const at = new Date().toISOString();
  const changed = prevRaw ? changesBetween((JSON.parse(prevRaw) as SignedAssessment).record.contracts, contracts, at) : [];
  for (const ch of changed) {
    const c = contracts.find((x) => x.address === ch.contract)!;
    const what = ch.what === 'code' ? 'Its code changed' : ch.what === 'implementation' ? 'The code behind this proxy was replaced' : 'Control moved to another address';
    c.findings.push({ check: 'changed', severity: 'warn', detail: `${what} since the last assessment${ch.to && ch.what !== 'code' ? ` (now ${ch.to})` : ''}.` });
    if (c.worst !== 'risk') c.worst = 'warn';
  }
  const record: SignedAssessment['record'] = { kind: 'stuntman-assessment', v: 1, version: ASSESS_VERSION, chainId: env.chainId, project: slug, at, contracts, worst: worstOf(contracts) };
  const digest = statementDigest(record);
  const signer = privateKeyToAccount(env.witnessKey);
  const signed: SignedAssessment = { record, digest, signature: await signer.signMessage({ message: { raw: digest } }), signer: signer.address };
  await env.kv.pipeline([
    ['SET', `w:assess:${slug}`, JSON.stringify(signed)],
    ['SET', `w:assessref:${digest}`, slug],
    ['DEL', 'w:explorer:rows'],
    ...changed.map((ch) => ['RPUSH', `w:changes:${slug}`, JSON.stringify(ch)]),
    ['RPUSH', 'w:leaves', digest],
    ['INCRBY', 'w:evpending', 1],
  ]);
  return signed;
}

/** A review from an approved reviewer, signed with their own key, about specific evidence. */
export async function submitReview(env: WitnessEnv, body: unknown): Promise<StoredReview & { url: string }> {
  const { statement: st, signature } = (body ?? {}) as { statement?: ReviewStatement; signature?: Hex };
  if (!st || st.kind !== 'stuntman-review' || st.v !== 1 || typeof signature !== 'string') throw new WitnessError(400, 'Send { statement, signature } with a stuntman-review statement.');
  if (st.chainId !== env.chainId) throw new WitnessError(400, `Reviews here are for chain ${env.chainId}.`);
  if (!isAddress(st.reviewer)) throw new WitnessError(400, 'reviewer must be an address.');
  const who = await recoverMessageAddress({ message: { raw: statementDigest(st) }, signature }).catch(() => null);
  if (!who || who.toLowerCase() !== st.reviewer.toLowerCase()) throw new WitnessError(401, 'The signature is not the reviewer\'s.');
  if (!(env.reviewers ?? []).includes(who.toLowerCase())) throw new WitnessError(403, 'This address is not an approved reviewer.');
  const reg = await loadProject(env, st.project);
  if (!reg) throw new WitnessError(404, 'This project is not registered.');
  if (reg.owner.toLowerCase() === who.toLowerCase() || isHouse(env, who)) throw new WitnessError(403, 'Projects cannot review themselves, and Stuntman\'s own accounts do not review.');
  if (st.verdict !== 'pass' && st.verdict !== 'concerns') throw new WitnessError(400, 'verdict must be pass or concerns.');
  if (typeof st.text !== 'string' || st.text.trim().length < 20 || st.text.length > 1000) throw new WitnessError(400, 'text must be 20 to 1000 characters.');
  if (!Array.isArray(st.checked) || new Set(st.checked).size < 2 || st.checked.some((c) => !(c in REVIEW_CHECKS))) throw new WitnessError(400, `checked must list at least two of: ${Object.keys(REVIEW_CHECKS).join(', ')}.`);
  if (typeof st.unverified !== 'string' || !st.unverified.trim() || st.unverified.length > 500) throw new WitnessError(400, 'unverified must say what could not be checked ("none" if nothing), up to 500 characters.');
  const age = Date.now() - Date.parse(st.at);
  if (Number.isNaN(age) || age < -5 * 60_000 || age > 24 * 3600_000) throw new WitnessError(400, 'Submit a review within a day of signing it.');
  if (!Array.isArray(st.refs) || st.refs.length < 1 || st.refs.length > 10) throw new WitnessError(400, 'A review points at 1 to 10 run roots or assessment digests.');
  for (const ref of st.refs) {
    const r = String(ref).toLowerCase();
    if (!/^0x[0-9a-f]{64}$/.test(r)) throw new WitnessError(400, `${ref} is not a run root or assessment digest.`);
    const run = await env.kv.cmd<string | null>('GET', `w:ev:${r}`);
    const assessed = run ? null : await env.kv.cmd<string | null>('GET', `w:assessref:${r}`);
    const of = run ? (JSON.parse(run) as { manifest: RunManifest }).manifest.project : assessed;
    if (of !== st.project) throw new WitnessError(400, `${ref} is not evidence for ${st.project}.`);
  }
  const digest = statementDigest(st);
  if (!(await env.kv.cmd('SET', `w:review:${digest}`, '1', 'NX'))) throw new WitnessError(409, 'This review is already stored.');
  const witnessSignature = await privateKeyToAccount(env.witnessKey).signMessage({ message: { raw: digest } });
  const stored: StoredReview = { statement: { ...st, reviewer: getAddress(st.reviewer) }, signature, digest, witnessSignature };
  await env.kv.pipeline([
    ['RPUSH', `w:reviews:${st.project}`, JSON.stringify(stored)],
    ['DEL', 'w:explorer:rows'],
    ['RPUSH', 'w:leaves', digest],
    ['INCRBY', 'w:evpending', 1],
  ]);
  return { ...stored, url: `${env.baseUrl}/p/${st.project}` };
}

/**
 * The team takes over a project Stuntman added: the wallet that controls one of
 * its listed contracts signs a claim naming the witnessed agent that will own it.
 */
export async function claimProject(env: WitnessEnv, body: unknown) {
  const { statement: st, signature } = (body ?? {}) as { statement?: ClaimStatement; signature?: Hex };
  if (!st || st.kind !== 'stuntman-claim' || st.v !== 1 || typeof signature !== 'string') throw new WitnessError(400, 'Send { statement, signature } with a stuntman-claim statement.');
  if (st.chainId !== env.chainId) throw new WitnessError(400, `Claims here are for chain ${env.chainId}.`);
  if (!isAddress(st.contract) || !isAddress(st.claimant) || !isAddress(st.newOwner)) throw new WitnessError(400, 'contract, claimant and newOwner must be addresses.');
  const age = Date.now() - Date.parse(st.at);
  if (Number.isNaN(age) || age < -5 * 60_000 || age > 24 * 3600_000) throw new WitnessError(400, 'Submit a claim within a day of signing it.');
  const reg = await loadProject(env, st.project);
  if (!reg) throw new WitnessError(404, 'This project is not registered.');
  if (!isHouse(env, reg.owner) || reg.claimed?.method === 'contract') throw new WitnessError(403, 'Only projects Stuntman added can be claimed. This one is already run by its owner.');
  if (!(reg.spec.contracts ?? []).some((c) => c.toLowerCase() === st.contract.toLowerCase())) throw new WitnessError(400, 'That contract is not listed for this project.');
  const reader = env.reader ?? chainReader(env.rpcUrl, EXPLORER, env.fetcher, env.blockscoutKey);
  const controller = await controllerOf(reader, st.contract);
  if (!controller) throw new WitnessError(403, 'Nobody controls that contract on chain (no owner or admin), so it cannot prove a claim. Contact Stuntman.');
  if (controller.toLowerCase() !== st.claimant.toLowerCase()) throw new WitnessError(403, `That contract is controlled by ${controller}, so the claim must be signed by it.`);
  const digest = statementDigest(st);
  const ok = reader.verifySignature
    ? await reader.verifySignature(getAddress(st.claimant), digest, signature)
    : ((await recoverMessageAddress({ message: { raw: digest }, signature }).catch(() => null)) ?? '').toLowerCase() === st.claimant.toLowerCase();
  if (!ok) throw new WitnessError(401, 'The signature is not from the contract\'s controller.');
  const newOwner = st.newOwner.toLowerCase();
  if (!(await env.kv.cmd<string | null>('HGET', `w:agent:${newOwner}`, 'key'))) throw new WitnessError(400, 'newOwner must be a witnessed agent: run "stuntman witness" with it first, since scheduled runs go through it.');
  const at = new Date().toISOString();
  const witnessSignature = await privateKeyToAccount(env.witnessKey).signMessage({ message: { raw: digest } });
  const next: RegisteredProject = { ...reg, owner: getAddress(newOwner), claimed: { by: getAddress(st.claimant), contract: getAddress(st.contract), method: 'contract', at, digest } };
  await env.kv.pipeline([
    ['SET', `w:projspec:${st.project}`, JSON.stringify(next)],
    ['SET', `w:project:${st.project}:owner`, newOwner],
    ['DEL', 'w:explorer:rows'],
    ['RPUSH', `w:claims:${st.project}`, JSON.stringify({ statement: st, signature, digest, witnessSignature })],
    ['RPUSH', 'w:leaves', digest],
    ['INCRBY', 'w:evpending', 1],
  ]);
  return { project: st.project, owner: getAddress(newOwner), url: `${env.baseUrl}/p/${st.project}` };
}

/** The addresses an hourly check looks at: the project's site and its pack endpoints. */
function pulseUrls(spec: TestSpec): string[] {
  return [...new Set([spec.url, ...(spec.packs ?? []).map((p) => p.url)].filter((u): u is string => !!u))].slice(0, 5);
}

/** The hourly job: is each registered project's site and API up? */
export async function pulse(env: WitnessEnv) {
  // New or changed house projects get their first run now rather than at the next daily job.
  const fresh = await syncHouse(env).catch(() => [] as string[]);
  for (const slug of fresh) {
    await runIndependent(env, slug).catch(() => null);
    await assessProject(env, slug).catch(() => null);
  }
  const slugs = ((await env.kv.cmd<string[]>('SMEMBERS', 'w:projects')) ?? []).sort();
  const f = publicFetch(env);
  const done: { project: string; up: boolean }[] = [];
  await Promise.all(
    slugs.map(async (slug) => {
      const reg = await loadProject(env, slug);
      const urls = reg ? pulseUrls(reg.spec) : [];
      if (!urls.length) return;
      const t0 = Date.now();
      const down: string[] = [];
      for (const u of urls) {
        const ok = await f(u, { signal: AbortSignal.timeout(10_000) })
          .then(async (r) => {
            await r.arrayBuffer().catch(() => null);
            return r.status < 500;
          })
          .catch(() => false);
        if (!ok) down.push(u);
      }
      const sample = { at: new Date().toISOString(), up: down.length === 0, ms: Date.now() - t0, ...(down.length ? { down } : {}) };
      await env.kv.pipeline([
        ['RPUSH', `w:pulse:${slug}`, JSON.stringify(sample)],
        ['LTRIM', `w:pulse:${slug}`, -800, -1],
        ['DEL', 'w:explorer:rows'],
      ]);
      done.push({ project: slug, up: sample.up });
    }),
  );
  return { checked: done.length, down: done.filter((d) => !d.up).map((d) => d.project), added: fresh };
}

async function uptimeOf(env: WitnessEnv, slug: string, now = new Date()) {
  const rows = (await env.kv.cmd<string[]>('LRANGE', `w:pulse:${slug}`, 0, -1)) ?? [];
  const since = now.getTime() - 30 * 24 * 3600_000;
  const samples = rows.map((r) => JSON.parse(r) as { at: string; up: boolean; ms: number }).filter((x) => Date.parse(x.at) >= since);
  if (!samples.length) return null;
  return { checks: samples.length, up: samples.filter((x) => x.up).length, from: samples[0].at, to: samples[samples.length - 1].at, last: samples[samples.length - 1] };
}

/** Signs the last 30 days of hourly checks and queues them for the daily root. */
async function signUptime(env: WitnessEnv, slug: string) {
  const u = await uptimeOf(env, slug);
  if (!u) return null;
  const record = { kind: 'stuntman-uptime' as const, v: 1 as const, chainId: env.chainId, project: slug, from: u.from, to: u.to, checks: u.checks, up: u.up };
  const digest = statementDigest(record);
  const signature = await privateKeyToAccount(env.witnessKey).signMessage({ message: { raw: digest } });
  await env.kv.pipeline([
    ['SET', `w:uptime:${slug}`, JSON.stringify({ record, digest, signature })],
    ['RPUSH', 'w:leaves', digest],
    ['INCRBY', 'w:evpending', 1],
  ]);
  return record;
}

/** The daily job: rerun and reassess every registered project that is due, within a time budget. */
export async function runScheduled(env: WitnessEnv, budgetMs = 180_000) {
  const started = Date.now();
  await syncHouse(env).catch(() => []);
  const slugs = ((await env.kv.cmd<string[]>('SMEMBERS', 'w:projects')) ?? []).sort();
  const done: { project: string; result: unknown }[] = [];
  for (const slug of slugs) {
    if (Date.now() - started > budgetMs) break;
    const reg = await loadProject(env, slug);
    if (!reg) continue;
    try {
      const view = await getProject(env, slug);
      const lastOwn = view?.runs.find((r) => r.independent);
      const result: Record<string, unknown> = {};
      if (!lastOwn || Date.now() - Date.parse(lastOwn.at) >= RESCHEDULE_MS) result.run = await runIndependent(env, slug);
      if (reg.spec.contracts?.length && (!view?.assessment || Date.now() - Date.parse(view.assessment.record.at) >= RESCHEDULE_MS)) result.assessed = !!(await assessProject(env, slug));
      result.uptime = !!(await signUptime(env, slug));
      done.push({ project: slug, result });
    } catch (e) {
      done.push({ project: slug, result: { error: (e as Error).message } });
    }
  }
  return { projects: slugs.length, done };
}

export interface ProjectView {
  project: string;
  name: string;
  url: string | null;
  description: string | null;
  owner: string | null;
  registered: boolean;
  /** Stuntman added it from public endpoints and contracts; the team hasn't taken it over. */
  addedByStuntman: boolean;
  claimed: RegisteredProject['claimed'] | null;
  tier: TierResult;
  /** From Stuntman's own runs only; null until there is one. */
  score: ProjectScore | null;
  runs: RunSummary[];
  assessment: SignedAssessment | null;
  reviews: StoredReview[];
  status: { at: string; note: string } | null;
  changes: ContractChange[];
  uptime: { checks: number; up: number; from: string; to: string; last: { at: string; up: boolean; ms: number } } | null;
  /** The registered spec, public so anyone can rerun it. */
  spec: TestSpec | null;
  /** Checks waived for now, with why. */
  waivers: Waiver[];
  /** Reviews from anyone, paid in $STUNT: the latest per wallet. They don't change the score or tier. */
  community: { reviews: StoredCommunityReview[]; average: number | null; feeUsd: number };
}

export async function getProject(env: WitnessEnv, slug: string, now = new Date()): Promise<ProjectView | null> {
  if (!isSlug(slug)) return null;
  const [rows, owner, spec, assess, reviews, status, changeRows, communityRows, retired] = (await env.kv.pipeline([
    ['LRANGE', `w:project:${slug}`, -500, -1],
    ['GET', `w:project:${slug}:owner`],
    ['GET', `w:projspec:${slug}`],
    ['GET', `w:assess:${slug}`],
    ['LRANGE', `w:reviews:${slug}`, 0, -1],
    ['GET', `w:projstatus:${slug}`],
    ['LRANGE', `w:changes:${slug}`, -50, -1],
    ['LRANGE', `w:creviews:${slug}`, -COMMUNITY_SHOWN, -1],
    ['GET', `w:projretired:${slug}`],
  ])) as [string[] | null, string | null, string | null, string | null, string[] | null, string | null, string[] | null, string[] | null, string | null];
  if (!rows?.length && !spec) return null;
  // Taken off the explorer: its signed runs stay public at their own addresses.
  if (retired) return null;
  const voided = await voidedRuns();
  const waivers = await waiversFor(slug, now);
  const runs = await applyWaivers(
    env,
    (rows ?? []).map((r) => JSON.parse(r) as RunSummary).map((r) => (voided[r.root.toLowerCase()] ? { ...r, void: voided[r.root.toLowerCase()] } : r)),
    waivers,
  );
  const reg = spec ? (JSON.parse(spec) as RegisteredProject) : null;
  const assessment = assess ? (JSON.parse(assess) as SignedAssessment) : null;
  const revs = (reviews ?? []).map((r) => JSON.parse(r) as StoredReview);
  const own = runs.filter((r) => r.independent && !r.void);
  const st = status ? (JSON.parse(status) as { at: string; note: string }) : null;
  const changes = (changeRows ?? []).map((r) => JSON.parse(r) as ContractChange);
  const uptime = reg ? await uptimeOf(env, slug, now) : null;
  const practiceSteps = reg ? allSteps(reg.spec).filter((x) => x.tx || x.swap).length : 0;
  const contracts = reg?.spec.contracts?.length ?? 0;
  const lastReview = revs.length ? revs[revs.length - 1].statement.verdict : null;
  const safety = assessment ? { warnings: assessment.record.contracts.reduce((n, c) => n + c.findings.filter((f) => f.severity === 'warn').length, 0), risks: assessment.record.contracts.reduce((n, c) => n + c.findings.filter((f) => f.severity === 'risk').length, 0) } : null;
  return {
    project: slug,
    name: reg?.spec.name ?? slug,
    url: reg?.spec.url ?? null,
    description: reg?.spec.description ?? null,
    owner: owner && isAddress(owner) ? getAddress(owner) : null,
    registered: !!reg,
    addedByStuntman: !!reg && isHouse(env, reg.owner) && !reg.claimed,
    claimed: reg?.claimed ?? null,
    tier: tierOf({ runs, assessment: assessment ? { at: assessment.record.at, worst: assessment.record.worst } : null, reviews: revs.map((r) => ({ at: r.statement.at, verdict: r.statement.verdict })), changes, uptime, contracts, practiceSteps, now }),
    score: own.length ? projectScore(own, { uptime, safety, contracts, review: lastReview, practiceSteps, now }) : null,
    runs: [...runs].reverse(),
    assessment,
    reviews: [...revs].reverse(),
    status: st && st.note ? st : null,
    changes: [...changes].reverse(),
    uptime,
    spec: reg?.spec ?? null,
    waivers,
    community: { ...summarizeCommunity(communityRows ?? []), feeUsd: env.launch.credits ? (env.launch.reviewPriceUsd ?? 0) : 0 },
  };
}

export interface ExplorerRow {
  project: string;
  name: string;
  description: string | null;
  tier: Tier;
  score: number | null;
  /** Stuntman's last 30 runs, oldest first: true when every step passed. */
  track: boolean[];
  worst: Severity | null;
  reviews: number;
  last: string | null;
  addedByStuntman: boolean;
  /** Verified by its team through its site. */
  verified: boolean;
  /** Share of hourly checks up over 30 days, or null. */
  uptime: number | null;
}

const TIER_RANK: Record<Tier, number> = { proven: 2, tested: 1, listed: 0 };

export async function listExplorer(env: WitnessEnv, now = new Date()): Promise<ExplorerRow[]> {
  const slugs = ((await env.kv.cmd<string[]>('SMEMBERS', 'w:projects')) ?? []).slice(0, 500);
  const views = await Promise.all(slugs.map((s) => getProject(env, s, now).catch(() => null)));
  const out: ExplorerRow[] = [];
  for (const [i, s] of slugs.entries()) {
    const p = views[i];
    if (!p) continue;
    const own = p.runs.filter((r) => r.independent && !r.void).slice(0, 30).reverse();
    out.push({ project: s, name: p.name, description: p.description, tier: p.tier.tier, score: p.score?.score ?? null, track: own.map((r) => r.failed === 0 && r.passed > 0), worst: p.assessment?.record.worst ?? null, reviews: p.reviews.length, last: p.runs[0]?.at ?? null, addedByStuntman: p.addedByStuntman, verified: !!p.claimed, uptime: p.uptime ? p.uptime.up / p.uptime.checks : null });
  }
  return out.sort((a, b) => TIER_RANK[b.tier] - TIER_RANK[a.tier] || (b.score ?? -1) - (a.score ?? -1) || (b.last ?? '').localeCompare(a.last ?? ''));
}
