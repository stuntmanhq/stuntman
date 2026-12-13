// Test-run evidence: the manifest "stuntman test" writes, how its root is built,
// and the checks the witness (or anyone) runs before trusting it.
//
// A run's root is the Merkle root (see merkle.ts) of:
//   leaf 0     keccak-256 of the manifest, canonical JSON, without "root"
//   leaf 1..n  keccak-256 of each artifact file, in manifest order
// So the root commits to every result, timing, take reference and file byte.
import { createHash } from 'node:crypto';
import { keccak256, type Hex } from 'viem';
import { merkleRoot } from './merkle.js';
import { canonicalJson } from './verify.js';

export const RUN_KIND = 'stuntman-test-run';
export const STEP_TYPES = ['http', 'rpc', 'tx', 'swap', 'trap', 'mcp', 'screenshot'] as const;
export type StepType = (typeof STEP_TYPES)[number];
export type StepStatus = 'passed' | 'failed' | 'skipped';

/** Artifact limits for publishing. Larger files keep their hashes but not their bytes. */
export const ARTIFACT_MAX_BYTES = 200_000;
/** Kept under the database's request size once base64-encoded. */
export const ARTIFACTS_MAX_BYTES = 600_000;
export const ARTIFACTS_MAX = 20;
export const STEPS_MAX = 200;

export interface ArtifactRef {
  /** File name inside the run folder. */
  name: string;
  type: string;
  bytes: number;
  sha256: Hex;
  keccak256: Hex;
}

export interface TakeRef {
  id: number;
  txHash: Hex;
  status: string;
}

export interface StepResult {
  name: string;
  type: StepType;
  status: StepStatus;
  ms: number;
  reason?: string;
  checks: { label: string; pass: boolean }[];
  /** Indexes into the manifest's artifacts. */
  artifacts: number[];
  takes: TakeRef[];
  /** The standard pack that added this step. */
  pack?: string;
  /** The bad day this step was repeated on. */
  scenario?: string;
}

export interface RunManifest {
  kind: typeof RUN_KIND;
  v: 1;
  project: string;
  suite: string;
  at: string;
  runner: string;
  chainId: number;
  /** The practice account tx and swap steps ran as, when any did. */
  account: string | null;
  witnessed: boolean;
  /** The chain block practice was at when the run started, to repeat it against. */
  block?: string;
  steps: StepResult[];
  artifacts: ArtifactRef[];
  totals: { passed: number; failed: number; skipped: number };
  root: Hex;
}

export const sha256Of = (bytes: Uint8Array): Hex => `0x${createHash('sha256').update(bytes).digest('hex')}`;

export function artifactRef(name: string, type: string, bytes: Uint8Array): ArtifactRef {
  return { name, type, bytes: bytes.length, sha256: sha256Of(bytes), keccak256: keccak256(bytes) };
}

export function manifestLeaf(m: Omit<RunManifest, 'root'> | RunManifest): Hex {
  const { root: _root, ...rest } = m as RunManifest;
  return keccak256(new TextEncoder().encode(canonicalJson(rest)));
}

export function runRoot(m: Omit<RunManifest, 'root'> | RunManifest): Hex {
  return merkleRoot([manifestLeaf(m), ...m.artifacts.map((a) => a.keccak256)]);
}

/** Project slugs: lowercase letters, digits and dashes. */
export const isSlug = (s: unknown): s is string => typeof s === 'string' && /^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/.test(s);

/** Shape and arithmetic checks on a manifest. Returns the first problem, or null. */
export function manifestProblem(m: unknown): string | null {
  const r = m as RunManifest;
  if (!r || typeof r !== 'object' || r.kind !== RUN_KIND || r.v !== 1) return 'Not a stuntman test run (kind stuntman-test-run, v 1).';
  if (!isSlug(r.project)) return 'project must be a slug: lowercase letters, digits and dashes.';
  if (!isSlug(r.suite)) return 'suite must be a slug: lowercase letters, digits and dashes.';
  if (typeof r.at !== 'string' || Number.isNaN(Date.parse(r.at))) return 'at must be a time.';
  if (!Array.isArray(r.steps) || r.steps.length === 0 || r.steps.length > STEPS_MAX) return `A run has 1 to ${STEPS_MAX} steps.`;
  if (!Array.isArray(r.artifacts) || r.artifacts.length > STEPS_MAX * 2) return 'Too many artifacts.';
  for (const a of r.artifacts) {
    if (!a || typeof a.name !== 'string' || !/^[\w.-]{1,80}$/.test(a.name)) return 'An artifact name is not a plain file name.';
    if (!/^0x[0-9a-f]{64}$/.test(a.sha256) || !/^0x[0-9a-f]{64}$/.test(a.keccak256)) return `Artifact ${a.name} has no sha256 and keccak256.`;
  }
  const totals = { passed: 0, failed: 0, skipped: 0 };
  for (const s of r.steps) {
    if (!s || typeof s.name !== 'string' || !STEP_TYPES.includes(s.type) || !['passed', 'failed', 'skipped'].includes(s.status)) return 'A step is missing its name, type or status.';
    if (!Array.isArray(s.checks) || !Array.isArray(s.artifacts) || !Array.isArray(s.takes)) return `Step "${s.name}" is missing checks, artifacts or takes.`;
    if (s.artifacts.some((i) => !Number.isInteger(i) || i < 0 || i >= r.artifacts.length)) return `Step "${s.name}" points at an artifact that is not listed.`;
    if (s.status === 'passed' && s.checks.some((c) => !c.pass)) return `Step "${s.name}" is marked passed with a failed check.`;
    totals[s.status as StepStatus]++;
  }
  if (!r.totals || r.totals.passed !== totals.passed || r.totals.failed !== totals.failed || r.totals.skipped !== totals.skipped) return 'The totals do not match the steps.';
  if (runRoot(r) !== r.root) return 'The root does not match the manifest and artifact hashes.';
  return null;
}
