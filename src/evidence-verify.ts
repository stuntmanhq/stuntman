// Checks a published test run from the outside: the manifest's root, the witness
// signature, every stored artifact's bytes, and the Merkle proof into the daily root.
// Also checks a local run folder against its run.json.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getAddress, keccak256, recoverMessageAddress, type Hex } from 'viem';
import { manifestProblem, sha256Of, type RunManifest } from './evidence.js';
import type { getEvidence } from './evidence-store.js';
import { verifyProof } from './merkle.js';
import { statementDigest, WITNESS_SIGNER } from './verify.js';

type Published = NonNullable<Awaited<ReturnType<typeof getEvidence>>>;

export interface EvidenceCheck {
  ok: boolean;
  evidence: Published;
  problems: string[];
  artifactsChecked: number;
  anchored: boolean;
}

export async function verifyEvidence(base: string, root: string, opts: { signer?: string; fetcher?: typeof fetch } = {}): Promise<EvidenceCheck> {
  const fetcher = opts.fetcher ?? fetch;
  const trusted = getAddress(opts.signer ?? WITNESS_SIGNER);
  const res = await fetcher(`${base}/api/witness/evidence?root=${root.toLowerCase()}`, { signal: AbortSignal.timeout(20_000) });
  const ev = (await res.json().catch(() => null)) as Published & { error?: string };
  if (!res.ok || !ev) throw new Error(ev?.error ?? `The archive answered ${res.status}.`);
  const problems: string[] = [];
  const m = ev.manifest;
  const bad = manifestProblem(m);
  if (bad) problems.push(`Manifest: ${bad}`);
  if (m.root !== root.toLowerCase()) problems.push('The manifest is for another root.');
  if (ev.record.root !== m.root || ev.record.project !== m.project || ev.record.suite !== m.suite || JSON.stringify(ev.record.totals) !== JSON.stringify(m.totals)) problems.push('The signed record does not match the manifest.');
  if (statementDigest(ev.record) !== ev.digest) problems.push('The record digest does not match the record.');
  const who = await recoverMessageAddress({ message: { raw: ev.digest }, signature: ev.signature }).catch(() => null);
  if (who !== trusted) problems.push('The record is not signed by the witness.');
  let artifactsChecked = 0;
  for (const i of ev.record.stored) {
    const a = m.artifacts[i];
    const r = await fetcher(`${base}/e/${m.root}/a/${i}`, { signal: AbortSignal.timeout(20_000) });
    if (!r.ok) {
      problems.push(`${a?.name ?? `Artifact ${i}`} could not be fetched (${r.status}).`);
      continue;
    }
    const bytes = new Uint8Array(await r.arrayBuffer());
    if (!a || sha256Of(bytes) !== a.sha256 || keccak256(bytes) !== a.keccak256) problems.push(`${a?.name ?? `Artifact ${i}`} does not match its hashes.`);
    else artifactsChecked++;
  }
  let anchored = false;
  if (ev.anchor.settled) {
    if (!verifyProof(ev.digest, ev.anchor.proof as Hex[], ev.anchor.settlementRoot as Hex)) problems.push('The Merkle proof does not lead to the settlement root.');
    else anchored = true;
  }
  return { ok: problems.length === 0, evidence: ev, problems, artifactsChecked, anchored };
}

/** A local run folder: every file against run.json, and the root. */
export function verifyRunDir(dir: string): { ok: boolean; manifest: RunManifest; problems: string[] } {
  const manifest = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8')) as RunManifest;
  const problems: string[] = [];
  const bad = manifestProblem(manifest);
  if (bad) problems.push(bad);
  for (const a of manifest.artifacts) {
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(readFileSync(join(dir, a.name)));
    } catch {
      problems.push(`${a.name} is missing.`);
      continue;
    }
    if (sha256Of(bytes) !== a.sha256 || keccak256(bytes) !== a.keccak256) problems.push(`${a.name} was changed after the run.`);
  }
  return { ok: problems.length === 0, manifest, problems };
}

export * from './evidence.js';
export { verifyProof, merkleRoot } from './merkle.js';
