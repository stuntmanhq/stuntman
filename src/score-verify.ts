// Recomputes an agent's score from its public signed takes and checks it against
// the witness's answer. Anyone can run this: "stuntman score <address> --verify".
import { getAddress, recoverMessageAddress, type Hex } from 'viem';
import { agentScore, AGENT_WINDOW, digestOf, type AgentScore, type SignedTakeRecord } from './score.js';
import { statementDigest, WITNESS_SIGNER } from './verify.js';

export interface PublishedScore extends AgentScore {
  kind: 'stuntman-agent-score';
  address: string;
  chainId: number;
  at: string;
  signature: Hex;
  signer: string;
}

export interface ScoreCheck {
  ok: boolean;
  published: PublishedScore;
  recomputed: AgentScore;
  problems: string[];
  checkedTakes: number;
}

async function getJson<T>(url: string, fetcher: typeof fetch): Promise<T> {
  const res = await fetcher(url, { signal: AbortSignal.timeout(20_000) });
  const body = (await res.json().catch(() => null)) as T & { error?: string };
  if (!res.ok) throw new Error(body?.error ?? `${url} answered ${res.status}`);
  return body;
}

export async function fetchScore(base: string, address: string, fetcher: typeof fetch = fetch): Promise<PublishedScore> {
  return getJson<PublishedScore>(`${base}/api/witness/score?address=${getAddress(address)}`, fetcher);
}

export async function verifyScore(base: string, address: string, opts: { signer?: string; fetcher?: typeof fetch } = {}): Promise<ScoreCheck> {
  const fetcher = opts.fetcher ?? fetch;
  const trusted = getAddress(opts.signer ?? WITNESS_SIGNER);
  const published = await fetchScore(base, address, fetcher);
  const problems: string[] = [];

  const { signature, signer, takes: _link, ...fields } = published as PublishedScore & { takes?: string };
  const recoveredScore = await recoverMessageAddress({ message: { raw: statementDigest(fields) }, signature }).catch(() => null);
  if (recoveredScore !== trusted || getAddress(signer) !== trusted) problems.push('The score is not signed by the witness.');

  // Every signed take, page by page; then the same window the score uses.
  const all: SignedTakeRecord[] = [];
  for (let from: number | null = 0; from !== null; ) {
    const page: { takes: (SignedTakeRecord & { signature: Hex })[]; next: number | null } = await getJson(`${base}/api/witness/takes?address=${getAddress(address)}&from=${from}&limit=1000`, fetcher);
    all.push(...page.takes);
    from = page.next;
  }
  const window = all.sort((a, b) => a.signed.id - b.signed.id).slice(-AGENT_WINDOW);
  for (const t of window) {
    if (digestOf(t.signed) !== t.digest) {
      problems.push(`Take ${t.signed.id}: its digest does not match its signed fields.`);
      continue;
    }
    const who = await recoverMessageAddress({ message: { raw: t.digest }, signature: t.signature as Hex }).catch(() => null);
    if (who !== trusted) problems.push(`Take ${t.signed.id}: not signed by the witness.`);
  }
  const recomputed = agentScore(window);
  if (recomputed.score !== published.score) problems.push(`The published score is ${published.score}; the takes give ${recomputed.score}.`);
  if (recomputed.inputs.takesRoot !== published.inputs.takesRoot) problems.push('The published takes root does not match the takes.');
  return { ok: problems.length === 0, published, recomputed, problems, checkedTakes: window.length };
}
export * from './score.js';
