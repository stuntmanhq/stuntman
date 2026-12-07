// stuntman/verify: check that an agent is Stuntman-ready before you list it, rent to it
// or let it trade. Asks the witness and checks the witness's signature on the answer.
import { getAddress, isAddress, keccak256, recoverMessageAddress, toBytes, type Hex } from 'viem';

/** The witness that signs records on stuntmanhq.xyz. */
export const WITNESS_SIGNER = '0x1Bf66088421E5F50A7A99212C246CBc85192DaD4';
export const DEFAULT_WITNESS_URL = 'https://stuntmanhq.xyz';

export interface ReadyThresholds {
  /** Highest bad-take rate, in percent. Default 10. */
  maxBadRate?: number;
  /** Deepest drawdown, in percent of practice money. Default 20. */
  maxDrawdown?: number;
  /** Fewest takes. Default 25. */
  minTakes?: number;
  /** Lowest P&L in ETH. Off unless set. */
  minPnl?: number;
}

export interface ReadyCheck {
  name: 'badTakeRate' | 'worstDrawdown' | 'takes' | 'pnl';
  value: number | null;
  limit: number;
  pass: boolean;
}

/** What GET /api/witness/ready answers, signed by the witness. */
export interface ReadyResponse {
  v: 1;
  kind: 'stuntman-ready';
  chainId: number;
  address: string;
  at: string;
  ready: boolean;
  takes: number;
  badTakeRate: number;
  worstDrawdown: number | null;
  pnl: number | null;
  lastTakeAt: string | null;
  thresholds: { maxBadRate: number | null; maxDrawdown: number | null; minTakes: number | null; minPnl: number | null };
  checks: ReadyCheck[];
  record: string;
  signature: Hex;
  signer: string;
}

export type ReadyFields = Omit<ReadyResponse, 'signature' | 'signer'>;

/** JSON with object keys sorted at every level, so any client can rebuild the signed text. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const o = value as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

/** The hash the witness signs (as an EIP-191 message of these 32 bytes): every field but signature and signer. */
export function readyDigest(fields: ReadyFields): Hex {
  return keccak256(toBytes(canonicalJson(fields)));
}

export interface VerifyOptions extends ReadyThresholds {
  /** Witness base URL. Default https://stuntmanhq.xyz. */
  baseUrl?: string;
  /** The witness address to trust. Default WITNESS_SIGNER. */
  signer?: string;
  /** Oldest answer to accept, in seconds. Default 3600. */
  maxAgeSeconds?: number;
  fetch?: typeof fetch;
}

export interface ReadyResult {
  ready: boolean;
  reason: string;
  takes: number;
  record: string | null;
  checks: ReadyCheck[];
  response: ReadyResponse | null;
}

const LABEL: Record<ReadyCheck['name'], string> = { badTakeRate: 'bad-take rate', worstDrawdown: 'worst drawdown', takes: 'takes', pnl: 'P&L' };

function describe(c: ReadyCheck): string {
  const v = c.value === null ? 'unknown' : c.name === 'takes' ? String(c.value) : c.name === 'pnl' ? `${c.value} ETH` : `${c.value.toFixed(1)}%`;
  const limit = c.name === 'takes' ? `min ${c.limit}` : c.name === 'pnl' ? `min ${c.limit} ETH` : `max ${c.limit}%`;
  return `${LABEL[c.name]} ${v} (${limit})`;
}

const not = (reason: string, r: ReadyResponse | null = null): ReadyResult => ({ ready: false, reason, takes: r?.takes ?? 0, record: r?.record ?? null, checks: r?.checks ?? [], response: r });

/**
 * Checks a signed answer from the witness: the signature, the address, the
 * thresholds asked for and its age. Use it on an answer you fetched yourself.
 */
export async function verifyReady(response: ReadyResponse, address: string, opts: VerifyOptions = {}): Promise<ReadyResult> {
  const { signature, signer, ...fields } = response;
  const trusted = getAddress(opts.signer ?? WITNESS_SIGNER);
  let recovered: string;
  try {
    recovered = await recoverMessageAddress({ message: { raw: readyDigest(fields as ReadyFields) }, signature });
  } catch {
    return not('The witness signature is not valid.', response);
  }
  if (recovered !== trusted || getAddress(signer) !== trusted) return not('The witness signature does not match.', response);
  if (fields.kind !== 'stuntman-ready' || getAddress(fields.address) !== getAddress(address)) return not('The answer is for another agent.', response);
  const want = { maxBadRate: opts.maxBadRate, maxDrawdown: opts.maxDrawdown, minTakes: opts.minTakes, minPnl: opts.minPnl };
  for (const [k, v] of Object.entries(want)) {
    if (v !== undefined && fields.thresholds[k as keyof typeof want] !== v) return not(`The answer used a different ${k}.`, response);
  }
  const age = (Date.now() - Date.parse(fields.at)) / 1000;
  if (!(age < (opts.maxAgeSeconds ?? 3600))) return not('The answer is too old.', response);
  const failed = fields.checks.filter((c) => !c.pass);
  return {
    ready: fields.ready && failed.length === 0,
    reason: fields.ready && !failed.length ? 'Ready.' : `Not ready: ${failed.map(describe).join('; ')}.`,
    takes: fields.takes,
    record: fields.record,
    checks: fields.checks,
    response,
  };
}

/**
 * Is this agent Stuntman-ready? Asks the witness for its signed answer, with the
 * same thresholds and defaults as "stuntman scorecard --ci", and checks the signature.
 */
export async function isStuntmanReady(address: string, opts: VerifyOptions = {}): Promise<ReadyResult> {
  if (!isAddress(address)) throw new Error('address must be an address');
  const url = new URL('/api/witness/ready', opts.baseUrl ?? DEFAULT_WITNESS_URL);
  url.searchParams.set('address', address);
  for (const k of ['minTakes', 'maxBadRate', 'maxDrawdown', 'minPnl'] as const) {
    if (opts[k] !== undefined) url.searchParams.set(k, String(opts[k]));
  }
  const res = await (opts.fetch ?? fetch)(url);
  if (res.status === 404) return not('No witnessed agent has this address.');
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new Error(body?.error ?? `The witness answered ${res.status}.`);
  }
  return verifyReady((await res.json()) as ReadyResponse, address, opts);
}
