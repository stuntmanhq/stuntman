// The public evidence archive. A witnessed agent publishes a test run; the witness
// checks the manifest, the artifact hashes and every practice take it cites,
// signs a record of it, and adds that record's digest to the next daily root.
//
// KV keys:
//   w:ev:<root>            the signed record and manifest
//   w:evart:<root>:<i>     artifact i, base64 (when it was uploaded)
//   w:project:<slug>       run summaries, oldest first
//   w:project:<slug>:owner the account that first published the project
//   w:projects             every project slug
//   w:evpending            evidence digests waiting in w:leaves
import { getAddress, isAddress, keccak256, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

const base64ToBytes = (b64: string): Uint8Array => new Uint8Array(Buffer.from(b64, 'base64'));
import {
  ARTIFACT_MAX_BYTES,
  ARTIFACTS_MAX,
  ARTIFACTS_MAX_BYTES,
  isSlug,
  manifestProblem,
  sha256Of,
  type RunManifest,
} from './evidence.js';
import type { RunSummary } from './score.js';
import { statementDigest } from './verify.js';
import { agentTake, proofFor, WitnessError, type WitnessEnv } from './witness.js';

export const EVIDENCE_KIND = 'stuntman-evidence';
const MAX_AGE_MS = 7 * 24 * 3600_000;
const DAILY_RUNS = 200;

export interface EvidenceRecord {
  kind: typeof EVIDENCE_KIND;
  v: 1;
  chainId: number;
  root: Hex;
  project: string;
  suite: string;
  at: string;
  publishedAt: string;
  publisher: string;
  totals: RunManifest['totals'];
  /** Practice takes the run cites, checked against the witnessed record. */
  takes: { checked: number; witnessed: boolean };
  /** Artifacts whose bytes the archive keeps (the rest keep their hashes only). */
  stored: number[];
  /** Run by Stuntman itself on its schedule, not by the project. Only these count toward a tier. */
  independent?: true;
}

export interface StoredEvidence {
  record: EvidenceRecord;
  digest: Hex;
  signature: Hex;
  signer: string;
  manifest: RunManifest;
}

export const summaryOf = (m: RunManifest): RunSummary => {
  const count = (pick: (st: RunManifest['steps'][number]) => boolean) => {
    const xs = m.steps.filter((st) => pick(st) && st.status !== 'skipped');
    return xs.length ? { passed: xs.filter((st) => st.status === 'passed').length, total: xs.length } : undefined;
  };
  const pack = count((st) => !!st.pack);
  const site = count((st) => st.pack === 'site');
  const scenario = count((st) => !!st.scenario);
  // Median answer time of the steps that call the project (http and mcp).
  const times = m.steps.filter((st) => (st.type === 'http' || st.type === 'mcp') && st.status !== 'skipped').map((st) => st.ms).sort((a, b) => a - b);
  const latency = times.length ? times[Math.floor((times.length - 1) / 2)] : undefined;
  return { root: m.root, suite: m.suite, at: m.at, ...m.totals, ...(pack ? { pack } : {}), ...(site ? { site } : {}), ...(scenario ? { scenario } : {}), ...(latency !== undefined ? { latency } : {}) };
};

/** Publish a test run from a witnessed agent (its witness key is the secret). */
export async function publishEvidence(env: WitnessEnv, secret: string, body: unknown): Promise<StoredEvidence & { url: string; existing: boolean }> {
  const account = /^[0-9a-f]{48}$/.test(secret) ? await env.kv.cmd<string | null>('GET', `w:key:${secret}`) : null;
  if (!account) throw new WitnessError(401, 'Unknown witness endpoint. Run "stuntman witness" to get one, then publish again.');
  const { manifest, files } = (body ?? {}) as { manifest?: RunManifest; files?: { name?: unknown; base64?: unknown }[] };
  const problem = manifestProblem(manifest);
  if (problem) throw new WitnessError(400, problem);
  const m = manifest!;
  if (m.chainId !== env.chainId) throw new WitnessError(400, `This run is for chain ${m.chainId}; the witness is on ${env.chainId}.`);
  const age = Date.now() - Date.parse(m.at);
  if (age < -5 * 60_000 || age > MAX_AGE_MS) throw new WitnessError(400, 'Publish a run within 7 days of running it.');

  const url = `${env.baseUrl}/e/${m.root}`;
  const existing = await env.kv.cmd<string | null>('GET', `w:ev:${m.root}`);
  if (existing) return { ...(JSON.parse(existing) as StoredEvidence), url, existing: true };

  const day = new Date().toISOString().slice(0, 10);
  const count = Number(await env.kv.cmd('INCRBY', `w:evcount:${account}:${day}`, 1));
  if (count > DAILY_RUNS) throw new WitnessError(429, `At most ${DAILY_RUNS} runs a day per agent.`);

  // Projects belong to the account that first publishes them.
  await env.kv.cmd('SET', `w:project:${m.project}:owner`, account, 'NX');
  const owner = await env.kv.cmd<string | null>('GET', `w:project:${m.project}:owner`);
  if (owner && owner.toLowerCase() !== account.toLowerCase()) throw new WitnessError(403, `The project "${m.project}" is published by ${getAddress(owner)}. Pick another project name.`);

  // Every take a witnessed run cites must be on this agent's witnessed record, unchanged.
  const cited = m.steps.flatMap((s) => s.takes);
  if (cited.length && m.witnessed) {
    if (!m.account || m.account.toLowerCase() !== account.toLowerCase()) throw new WitnessError(403, 'This run cites takes by another agent. Publish it with that agent\'s witness key.');
    for (const t of cited.slice(0, 200)) {
      const found = await agentTake(env, account, t.id);
      if (!found || found.take.txHash.toLowerCase() !== String(t.txHash).toLowerCase() || found.take.status !== t.status) throw new WitnessError(400, `Take ${t.id} is not on the witnessed record as cited.`);
    }
  }

  // Uploaded artifact bytes must hash to what the manifest says.
  const stored: { i: number; b64: string }[] = [];
  let total = 0;
  for (const f of Array.isArray(files) ? files : []) {
    const i = m.artifacts.findIndex((a) => a.name === f?.name);
    if (i < 0 || typeof f.base64 !== 'string') throw new WitnessError(400, `${String(f?.name)} is not an artifact of this run.`);
    if (stored.some((s) => s.i === i)) continue;
    const bytes = base64ToBytes(f.base64);
    const ref = m.artifacts[i];
    if (bytes.length !== ref.bytes || sha256Of(bytes) !== ref.sha256 || keccak256(bytes) !== ref.keccak256) throw new WitnessError(400, `${ref.name} does not match its hashes.`);
    if (bytes.length > ARTIFACT_MAX_BYTES) continue;
    if (stored.length >= ARTIFACTS_MAX || total + bytes.length > ARTIFACTS_MAX_BYTES) continue;
    total += bytes.length;
    stored.push({ i, b64: f.base64 });
  }

  const out = await archive(env, m, stored, getAddress(account), false, m.witnessed ? cited.length : 0);
  return { ...out, url, existing: false };
}

/** Signs a run record, stores it with its artifacts and queues its digest for the daily root. */
export async function archive(env: WitnessEnv, m: RunManifest, stored: { i: number; b64: string }[], publisher: string, independent: boolean, takesChecked: number): Promise<StoredEvidence> {
  const record: EvidenceRecord = {
    kind: EVIDENCE_KIND,
    v: 1,
    chainId: env.chainId,
    root: m.root,
    project: m.project,
    suite: m.suite,
    at: m.at,
    publishedAt: new Date().toISOString(),
    publisher,
    totals: m.totals,
    takes: { checked: takesChecked, witnessed: m.witnessed },
    stored: stored.map((s) => s.i).sort((a, b) => a - b),
    ...(independent ? { independent: true as const } : {}),
  };
  const digest = statementDigest(record);
  const signer = privateKeyToAccount(env.witnessKey);
  const out: StoredEvidence = { record, digest, signature: await signer.signMessage({ message: { raw: digest } }), signer: signer.address, manifest: m };
  // Artifacts one at a time, each well under the database's request size; then the record.
  for (const a of stored) await env.kv.cmd('SET', `w:evart:${m.root}:${a.i}`, a.b64);
  await env.kv.pipeline([
    ['SET', `w:ev:${m.root}`, JSON.stringify(out)],
    ['RPUSH', `w:project:${m.project}`, JSON.stringify({ ...summaryOf(m), ...(independent ? { independent: true } : {}) })],
    ['SADD', 'w:projects', m.project],
    ['DEL', 'w:explorer:rows'],
    ['RPUSH', 'w:leaves', digest],
    ['INCRBY', 'w:evpending', 1],
  ]);
  return out;
}

/** A published run, with where its record sits in the daily roots. */
export async function getEvidence(env: WitnessEnv, root: string) {
  if (!/^0x[0-9a-f]{64}$/.test(root)) return null;
  const raw = await env.kv.cmd<string | null>('GET', `w:ev:${root}`);
  if (!raw) return null;
  const ev = JSON.parse(raw) as StoredEvidence;
  const proof = await proofFor(env, ev.digest).catch(() => null);
  return {
    ...ev,
    anchor: proof
      ? { settled: true as const, settlement: proof.settlement.id, settlementRoot: proof.settlement.root, txs: proof.settlement.txs, at: proof.settlement.at, index: proof.index, proof: proof.proof }
      : { settled: false as const, note: 'Waiting for the next daily settlement.' },
  };
}

export async function getArtifact(env: WitnessEnv, root: string, index: number): Promise<{ bytes: Uint8Array; type: string; name: string } | null> {
  if (!/^0x[0-9a-f]{64}$/.test(root) || !Number.isInteger(index) || index < 0) return null;
  const [raw, b64] = (await env.kv.pipeline([
    ['GET', `w:ev:${root}`],
    ['GET', `w:evart:${root}:${index}`],
  ])) as [string | null, string | null];
  if (!raw || !b64) return null;
  const ref = (JSON.parse(raw) as StoredEvidence).manifest.artifacts[index];
  return ref ? { bytes: base64ToBytes(b64), type: ref.type, name: ref.name } : null;
}
