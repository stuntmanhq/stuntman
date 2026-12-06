// Practice API for Attesta, the GPU rental market for agents on Robinhood Chain.
//
// Point an agent's Attesta base URL at the practice API instead of
// https://api.attestagpu.xyz:
//   local practice   http://127.0.0.1:8545/attesta
//   witnessed        https://stuntmanhq.xyz/w/<key>/attesta
//
// Catalog reads and quotes come from the real Attesta API, so GPUs and prices
// are real. Everything that would spend is answered here and never reaches
// Attesta: sign-in gives a practice key, previews use Attesta's default spend
// policy, and a launch builds the real Bull stream transactions (from Bull's
// own API) for the agent to send through Stuntman, where they are played out
// with practice USDG. No GPU is held and no real job is created. The agent's
// real Attesta key is never asked for and never forwarded.

import { randomBytes } from 'node:crypto';
import { keccak256, toHex, verifyMessage, type Hex } from 'viem';
import { checksum, lower } from './chain.js';
import { BULL_STREAMS, USDG, nameAddress, streamsCreated, usdg, usdgRaw } from './bull.js';
import type { Take } from './store.js';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ensureHome } from './config.js';
import { fund, type Engine } from './engine.js';
import { findTakeByHash, readTakes } from './store.js';

export const ATTESTA_URL = 'https://api.attestagpu.xyz';
export const BULL_URL = 'https://www.bull.family';

/** Stand-ins for Attesta's treasury and executor, whose live addresses aren't published. */
export const PRACTICE_TREASURY = '0x5354554e544d414e00000000000000000000a77e';
export const PRACTICE_EXECUTOR = '0x5354554e544d414e00000000000000000000e1ec';
nameAddress(PRACTICE_TREASURY, 'Attesta (practice fee stream)');

const DEFAULT_POLICY = {
  hourly_cap_usdg: '100',
  session_cap_usdg: '1000',
  daily_cap_usdg: '1000',
  max_hours_per_job: 24,
  max_mutations_per_hour: 10,
  allow_skus: ['H100', 'H200'],
  allow_trust_classes: ['aggregated', 'bonded_attested', 'confidential'],
};
const MIN_JOB = usdgRaw('10');
const MAX_JOB = usdgRaw('1000');
const FUNDING_GRACE_MS = 15 * 60_000;
const PREVIEW_TTL_MS = 5 * 60_000;
const RESERVE_MS = 5 * 60_000;
const MAX_ENTRIES = 200;

export interface AttestaResponse {
  status: number;
  body: unknown;
}

interface BullStep {
  name: string;
  transaction: { chainId: number; from: string; to: string; value: string | number; data: string };
}

interface PracticeStream {
  key: string;
  kind: 'fee' | 'provider';
  intervalIndex?: number;
  payee: string;
  amountUsdg: string;
  durationSeconds: number;
  steps: BullStep[];
  bullFeeUsd: string;
  deadline: number;
  status: 'awaiting_funding' | 'active' | 'cancelled' | 'completed';
  streamId?: string;
  txHashes?: string[];
  start?: number;
  end?: number;
}

interface PracticeJob {
  id: string;
  state: string;
  quote: Record<string, any>;
  workload: Record<string, unknown>;
  plannedIntervals: number;
  intervalSeconds: number;
  netPerIntervalUsdg: string;
  authorizedUsdg: string;
  creditsUsdg: string;
  streams: PracticeStream[];
  history: { at: string; from: string | null; to: string; reason: string }[];
  closeReason?: string;
  createdAt: number;
  updatedAt: number;
}

export interface AttestaBook {
  challenges: Record<string, { wallet: string; role: string; message: string; expiresAt: number }>;
  keys: Record<string, { wallet: string; role: string; at: number }>;
  quotes: Record<string, { view: Record<string, any>; savedAt: number }>;
  previews: Record<string, { action: string; quoteId?: string; jobId?: string; extraHours?: number; allowed: boolean; used: boolean; expiresAt: number; amount: string }>;
  reserves: Record<string, { quoteId: string; until: number }>;
  jobs: Record<string, PracticeJob>;
  usedStreams: Record<string, string>;
  mutations: number[];
  idem: Record<string, { at: number; status: number; body: unknown }>;
}

export function emptyBook(): AttestaBook {
  return { challenges: {}, keys: {}, quotes: {}, previews: {}, reserves: {}, jobs: {}, usedStreams: {}, mutations: [], idem: {} };
}

export interface AttestaContext {
  /** The practice account: the only wallet that can sign in. */
  account: string;
  chainId: number;
  readBook(): Promise<AttestaBook>;
  writeBook(book: AttestaBook): Promise<void>;
  /** Practice takes with these hashes, plus the recent ones. */
  takes(hashes: string[]): Promise<Take[]>;
  /** Returns practice USDG to the account, for closing a practice job early. */
  credit(rawUsdg: bigint): Promise<void>;
  attestaUrl?: string;
  bullUrl?: string;
  fetcher?: typeof fetch;
  now?: () => number;
}

const err = (status: number, code: string, message: string): AttestaResponse => ({ status, body: { error: { code, message } } });
const iso = (ms: number) => new Date(ms).toISOString();
const id = (prefix: string) => `${prefix}_practice_${randomBytes(9).toString('hex')}`;

function trim<T>(rec: Record<string, T>, at: (v: T) => number): void {
  const keys = Object.keys(rec);
  if (keys.length <= MAX_ENTRIES) return;
  keys.sort((a, b) => at(rec[a]) - at(rec[b])).slice(0, keys.length - MAX_ENTRIES).forEach((k) => delete rec[k]);
}

/** Handles one request to the practice API. `path` starts at /v1. */
export async function handleAttesta(
  ctx: AttestaContext,
  method: string,
  path: string,
  query: string,
  headers: Record<string, string | string[] | undefined>,
  rawBody: string | undefined,
): Promise<AttestaResponse> {
  const now = (ctx.now ?? Date.now)();
  const fetcher = ctx.fetcher ?? fetch;
  const attesta = (ctx.attestaUrl ?? process.env.STUNTMAN_ATTESTA_URL ?? ATTESTA_URL).replace(/\/$/, '');
  const head = (name: string) => {
    const v = headers[name];
    return Array.isArray(v) ? v[0] : v;
  };
  let body: Record<string, any> = {};
  if (rawBody) {
    try {
      body = JSON.parse(rawBody) ?? {};
    } catch {
      return err(400, 'bad_json', 'body is not JSON');
    }
  }

  // Public reads go to the real Attesta API. Nothing identifying is forwarded.
  const forward = async (): Promise<AttestaResponse> => {
    let res: Response;
    try {
      res = await fetcher(`${attesta}${path}${query}`, {
        method,
        headers: { 'content-type': 'application/json', accept: 'application/json', 'user-agent': 'stuntman-practice' },
        body: method === 'GET' ? undefined : rawBody,
        signal: AbortSignal.timeout(20_000),
      });
    } catch (e) {
      return err(502, 'attesta_unreachable', `Could not reach Attesta at ${attesta}: ${(e as Error).message}`);
    }
    const text = await res.text();
    let parsed: unknown = text;
    try {
      parsed = JSON.parse(text);
    } catch {
      /* keep text */
    }
    return { status: res.status, body: parsed };
  };

  if (method === 'GET' && (path === '/v1/health' || path === '/v1/skus' || path === '/v1/offers' || /^\/v1\/providers\/[^/]+$/.test(path) || /^\/v1\/credits\/[^/]+$/.test(path))) {
    const out = await forward();
    if (path === '/v1/health' && out.status === 200 && out.body && typeof out.body === 'object') {
      return { status: 200, body: { ...(out.body as object), practice: true, note: 'Stuntman practice API: spending is practiced, never sent to Attesta.' } };
    }
    return out;
  }

  const book = await ctx.readBook();
  const save = async () => {
    trim(book.challenges, (v) => v.expiresAt);
    trim(book.quotes, (v) => v.savedAt);
    trim(book.previews, (v) => v.expiresAt);
    trim(book.jobs, (v) => v.updatedAt);
    trim(book.idem, (v) => v.at);
    book.mutations = book.mutations.filter((t) => now - t < 3_600_000);
    await ctx.writeBook(book);
  };

  if (method === 'POST' && path === '/v1/quotes') {
    const out = await forward();
    const q = out.body as Record<string, any> | undefined;
    if (out.status < 300 && q && typeof q.quote_id === 'string') {
      book.quotes[q.quote_id] = { view: q, savedAt: now };
      await save();
    }
    return out;
  }

  // ---- sign-in: practice keys only
  if (method === 'POST' && path === '/v1/auth/challenge') {
    const wallet = String(body.wallet ?? '');
    if (!/^0x[0-9a-fA-F]{40}$/.test(wallet)) return err(400, 'bad_wallet', 'wallet is required');
    if (lower(wallet) !== lower(ctx.account)) return err(403, 'not_practice_wallet', `This practice API is for ${checksum(ctx.account)}, the wallet Stuntman practices as.`);
    const role = body.role === 'provider' ? 'provider' : 'buyer';
    if (role !== 'buyer') return err(400, 'practice_unsupported', 'Practice covers renting GPUs (role buyer).');
    const nonce = randomBytes(16).toString('hex');
    const message = `Attesta sign-in (Stuntman practice)\nWallet: ${checksum(wallet)}\nRole: ${role}\nChain ID: ${ctx.chainId}\nNonce: ${nonce}\nIssued At: ${iso(now)}`;
    book.challenges[nonce] = { wallet: checksum(wallet), role, message, expiresAt: now + 10 * 60_000 };
    await save();
    return { status: 200, body: { nonce, message } };
  }
  if (method === 'POST' && path === '/v1/auth/login') {
    const ch = book.challenges[String(body.nonce ?? '')];
    if (!ch || ch.expiresAt < now) return err(400, 'challenge_expired', 'sign-in challenge missing or expired');
    const signature = String(body.signature ?? '');
    let ok = false;
    try {
      ok = /^0x[0-9a-fA-F]+$/.test(signature) && (await verifyMessage({ address: ch.wallet as Hex, message: ch.message, signature: signature as Hex }));
    } catch {
      ok = false;
    }
    if (!ok) return err(403, 'bad_signature', 'signature does not match wallet');
    delete book.challenges[String(body.nonce)];
    const key = `atk_practice_${randomBytes(24).toString('hex')}`;
    book.keys[keccak256(toHex(key))] = { wallet: ch.wallet, role: ch.role, at: now };
    await save();
    return { status: 201, body: { api_key: key, wallet: ch.wallet, kind: ch.role, practice: true } };
  }

  // ---- everything below needs a practice key
  const bearer = (head('authorization') ?? '').replace(/^Bearer\s+/i, '').trim();
  const caller = bearer ? book.keys[keccak256(toHex(bearer))] : undefined;
  const keyed = /^\/v1\/(spend|jobs|policy)/.test(path) || path === '/v1/receipts' || /^\/v1\/receipts\/job_practice_/.test(path);
  if (method === 'GET' && /^\/v1\/receipts\/[^/]+$/.test(path) && !/job_practice_/.test(path)) return forward();
  if (!keyed) return err(404, 'not_found', `${method} ${path} is not part of the practice API.`);
  if (!caller) {
    return err(
      401,
      'practice_key_required',
      bearer.startsWith('atk_') && !bearer.startsWith('atk_practice_')
        ? 'That is a real Attesta key. The practice API never uses it: sign in here (POST /v1/auth/challenge, then /v1/auth/login) for a practice key.'
        : 'Sign in first: POST /v1/auth/challenge with your wallet, sign the message, then POST /v1/auth/login.',
    );
  }

  // Idempotency, like the real API: a repeated key replays the first answer.
  const idemKey = head('idempotency-key');
  if (method === 'POST') {
    if (!idemKey || idemKey.length < 8) return err(400, 'idempotency_key_required', 'send an Idempotency-Key header (8+ characters, new per action) on every signed-in POST');
    const seen = book.idem[`${path}:${idemKey}`];
    if (seen) return { status: seen.status, body: seen.body };
  }
  const answer = async (status: number, out: unknown): Promise<AttestaResponse> => {
    if (method === 'POST' && idemKey && status < 300) book.idem[`${path}:${idemKey}`] = { at: now, status, body: out };
    await save();
    return { status, body: out };
  };

  const bull = (ctx.bullUrl ?? process.env.STUNTMAN_BULL_URL ?? BULL_URL).replace(/\/$/, '');
  const prepareStream = async (key: string, kind: 'fee' | 'provider', payee: string, amountUsdg: string, durationSeconds: number, intervalIndex?: number): Promise<PracticeStream> => {
    const res = await fetcher(`${bull}/api/v1/streams`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'user-agent': 'stuntman-practice' },
      body: JSON.stringify({ chain: 'robinhood', payer: checksum(ctx.account), payee, arbiter: PRACTICE_EXECUTOR, amount: amountUsdg, token: 'usdg', durationSeconds }),
      signal: AbortSignal.timeout(20_000),
    });
    const text = await res.text();
    if (!res.ok) throw Object.assign(new Error(`Bull could not prepare the stream (${res.status}): ${text.slice(0, 200)}`), { code: 'bull_error' });
    const r = JSON.parse(text) as { steps: BullStep[]; feeUsd: string; quoteExpiresAt: number };
    for (const s of r.steps ?? []) {
      if (Number(s.transaction.chainId) !== ctx.chainId || lower(s.transaction.from) !== lower(ctx.account)) throw Object.assign(new Error(`Bull returned a ${s.name} step for another chain or wallet`), { code: 'bull_safe_send_failed' });
      if (s.name === 'createStream' && lower(s.transaction.to) !== BULL_STREAMS) throw Object.assign(new Error('Bull returned a createStream step for an unexpected contract'), { code: 'bull_safe_send_failed' });
      if (s.name === 'approve' && lower(s.transaction.to) !== USDG) throw Object.assign(new Error('Bull returned an approve step on an unexpected token'), { code: 'bull_safe_send_failed' });
    }
    if (!r.steps?.some((s) => s.name === 'createStream')) throw Object.assign(new Error('Bull returned no createStream step'), { code: 'bull_safe_send_failed' });
    return {
      key,
      kind,
      ...(intervalIndex !== undefined ? { intervalIndex } : {}),
      payee,
      amountUsdg,
      durationSeconds,
      steps: r.steps,
      bullFeeUsd: String(r.feeUsd ?? ''),
      deadline: Math.min((Number(r.quoteExpiresAt) || Infinity) * 1000, now + FUNDING_GRACE_MS),
      status: 'awaiting_funding',
    };
  };
  const providerPayee = (job: PracticeJob) => {
    const who = String(job.quote.offer_id ?? 'provider').split(':')[0];
    const addr = `0x5354554e544d414e${keccak256(toHex(who)).slice(-24)}`;
    nameAddress(addr, `GPU provider ${who} (practice)`);
    return addr;
  };
  const move = (job: PracticeJob, to: string, reason: string) => {
    job.history.push({ at: iso(now), from: job.state, to, reason });
    job.state = to;
    job.updatedAt = now;
  };

  // Bring a practice job up to date: next slices, finished streams, the end of the job.
  const advance = async (job: PracticeJob) => {
    if (!['running', 'streaming'].includes(job.state)) return;
    const slices = job.streams.filter((s) => s.kind === 'provider');
    const last = slices.at(-1)!;
    for (const s of job.streams) if (s.status === 'active' && s.end !== undefined && s.end * 1000 <= now) s.status = 'completed';
    const lastIndex = last.intervalIndex ?? 0;
    if (last.status === 'awaiting_funding') {
      if (last.deadline < now) move(job, 'paused', `interval ${lastIndex} was not funded in time`);
      return;
    }
    const endsAt = (last.end ?? 0) * 1000;
    if (lastIndex + 1 >= job.plannedIntervals) {
      if (endsAt <= now) move(job, 'settled', 'all intervals done');
      return;
    }
    if (endsAt - now <= 5 * 60_000) {
      job.streams.push(await prepareStream(`slice:${lastIndex + 1}`, 'provider', providerPayee(job), job.netPerIntervalUsdg, job.intervalSeconds, lastIndex + 1));
      job.updatedAt = now;
    }
  };

  const view = (job: PracticeJob) => {
    const slices = job.streams.filter((s) => s.kind === 'provider' && s.status !== 'awaiting_funding');
    const cur = slices.at(-1);
    return {
      id: job.id,
      state: job.state,
      practice: true,
      sku: job.quote.sku,
      gpus: job.quote.gpus,
      trust_class: job.quote.trust_class,
      region: job.quote.region,
      provider_id: String(job.quote.offer_id ?? '').split(':')[0] || null,
      buyer: checksum(ctx.account),
      interval_seconds: job.intervalSeconds,
      planned_intervals: job.plannedIntervals,
      verified_intervals: slices.filter((s) => s.status === 'completed').length,
      current_interval: cur ? { index: cur.intervalIndex, state: cur.status === 'completed' ? 'verified' : 'running', start: cur.start ? iso(cur.start * 1000) : null, end: cur.end ? iso(cur.end * 1000) : null, net_usdg: cur.amountUsdg, metered: false } : null,
      authorized_usdg: job.authorizedUsdg,
      credits_usdg: job.creditsUsdg,
      policy_hash: 'practice',
      streams: job.streams.map((s) => ({ key: s.key, kind: s.kind, status: s.status, stream_id: s.streamId ?? null, amount_usdg: s.amountUsdg, payee: s.payee })),
      next_actions: job.streams
        .filter((s) => s.status === 'awaiting_funding')
        .map((s) => ({ kind: 'fund', stream_key: s.key, amount_usdg: s.amountUsdg, bull_fee_usd: s.bullFeeUsd, deadline: iso(s.deadline), steps: s.steps, why: s.kind === 'fee' ? 'Attesta fee stream (practice)' : `provider stream for interval ${s.intervalIndex} (practice)` })),
      access: null,
      backend: null,
      backend_error: null,
      close_reason: job.closeReason ?? null,
      receipt_url: `/v1/receipts/${job.id}`,
      history: job.history,
      created_at: iso(job.createdAt),
      updated_at: iso(job.updatedAt),
      note: 'Practice job: the Bull transactions are played out by Stuntman with practice USDG and never broadcast. No GPU is started.',
    };
  };
  const jobOf = (jobId: string) => book.jobs[jobId];

  try {
    // ---- spend preview, with Attesta's default policy
    if (method === 'POST' && path === '/v1/spend/preview') {
      const action = String(body.action ?? '');
      if (!['launch', 'reserve', 'extend', 'close'].includes(action)) return err(400, 'bad_action', 'action must be launch, reserve, extend or close');
      const denials: string[] = [];
      let amount = 0n;
      let lineItems: unknown = null;
      let summary = '';
      let maxExposure = '0';
      let quoteId: string | undefined;
      let jobId: string | undefined;
      let extraHours: number | undefined;
      const spent = Object.values(book.jobs).filter((j) => now - j.createdAt < 86_400_000 && !['expired', 'blocked'].includes(j.state)).reduce((s, j) => s + usdgRaw(j.authorizedUsdg), 0n);
      if (action === 'launch' || action === 'reserve') {
        quoteId = String(body.quote_id ?? '');
        const q = book.quotes[quoteId]?.view;
        if (!q) return err(404, 'not_found', 'quote not found. Create quotes through the practice API so it knows them.');
        if (Date.parse(q.expires_at) < now) return err(400, 'quote_expired', 'quote expired; create a new one');
        amount = usdgRaw(q.line_items?.totalUsdg ?? '0');
        lineItems = q.line_items;
        maxExposure = String(q.max_exposure_usdg ?? '');
        const hours = (Number(q.planned_intervals) * Number(q.interval_minutes)) / 60;
        const perHour = hours ? (amount * 3600n) / BigInt(Math.round(hours * 3600)) : 0n;
        if (!DEFAULT_POLICY.allow_skus.includes(q.sku)) denials.push(`policy_denied: sku ${q.sku} not allowed by policy`);
        if (hours > DEFAULT_POLICY.max_hours_per_job) denials.push(`policy_denied: ${hours}h exceeds max_hours_per_job ${DEFAULT_POLICY.max_hours_per_job}`);
        if (perHour > usdgRaw(DEFAULT_POLICY.hourly_cap_usdg)) denials.push(`policy_denied: ${usdg(perHour)} USDG/hour exceeds hourly cap ${DEFAULT_POLICY.hourly_cap_usdg}`);
        if (amount > MAX_JOB) denials.push(`job_cap_exceeded: job total ${usdg(amount)} exceeds cap ${usdg(MAX_JOB)} USDG`);
        if (action === 'launch' && amount < MIN_JOB) denials.push(`below_min_job: ${usdg(amount)} is below the minimum job of ${usdg(MIN_JOB)} USDG`);
        summary = `${action === 'launch' ? 'Launch' : 'Reserve'} ${q.gpus}x ${q.sku} (${q.trust_class}) for ${q.planned_intervals} x ${q.interval_minutes} min: up to ${usdg(amount)} USDG (provider ${q.line_items?.providerNetUsdg} + Attesta fee ${q.line_items?.attestaFeeUsdg}), plus about $${q.line_items?.bullFeeEstimateUsd} Bull fees in ETH. Practice: nothing is sent to Attesta.`;
      } else {
        jobId = String(body.job_id ?? '');
        const job = jobOf(jobId);
        if (!job) return err(404, 'not_found', 'job not found');
        if (action === 'extend') {
          extraHours = Number(body.extra_hours);
          if (!Number.isFinite(extraHours) || extraHours <= 0) return err(400, 'bad_hours', 'extra_hours must be a positive number');
          const perInterval = usdgRaw(job.netPerIntervalUsdg) + usdgRaw(String(job.quote.line_items?.attestaFeeUsdg ?? '0')) / BigInt(job.plannedIntervals);
          amount = perInterval * BigInt(Math.ceil((extraHours * 3600) / job.intervalSeconds));
          const hours = (job.plannedIntervals * job.intervalSeconds) / 3600 + extraHours;
          if (hours > DEFAULT_POLICY.max_hours_per_job) denials.push(`policy_denied: ${hours}h exceeds max_hours_per_job ${DEFAULT_POLICY.max_hours_per_job}`);
          if (usdgRaw(job.authorizedUsdg) + amount > MAX_JOB) denials.push(`job_cap_exceeded: job total ${usdg(usdgRaw(job.authorizedUsdg) + amount)} exceeds cap ${usdg(MAX_JOB)} USDG`);
          summary = `Extend ${job.id} by ${extraHours} h: up to ${usdg(amount)} more USDG. Practice.`;
        } else {
          summary = `Close ${job.id} early and recover unvested USDG. Practice.`;
        }
      }
      if (action !== 'close') {
        if (spent + amount > usdgRaw(DEFAULT_POLICY.daily_cap_usdg)) denials.push(`policy_denied: daily cap ${DEFAULT_POLICY.daily_cap_usdg} USDG would be exceeded`);
      }
      if (book.mutations.filter((t) => now - t < 3_600_000).length >= DEFAULT_POLICY.max_mutations_per_hour) denials.push(`rate_limited: ${DEFAULT_POLICY.max_mutations_per_hour} confirmed spend actions per hour`);
      const pid = id('pv');
      book.previews[pid] = { action, quoteId, jobId, extraHours, allowed: denials.length === 0, used: false, expiresAt: now + PREVIEW_TTL_MS, amount: usdg(amount) };
      return answer(201, { preview_id: pid, action, allowed: denials.length === 0, denials, summary, line_items: lineItems, max_exposure_usdg: maxExposure, policy_hash: 'practice', expires_at: iso(now + PREVIEW_TTL_MS), practice: true });
    }

    const usePreview = (previewId: unknown, action: string, match: { quoteId?: string; jobId?: string }): AttestaResponse | null => {
      const p = book.previews[String(previewId ?? '')];
      if (!p || p.action !== action) return err(400, 'preview_required', `POST /v1/spend/preview with action ${action} first`);
      if (p.used) return err(409, 'preview_used', 'this preview was already used');
      if (p.expiresAt < now) return err(400, 'preview_expired', 'preview expired; make a new one');
      if ((match.quoteId && p.quoteId !== match.quoteId) || (match.jobId && p.jobId !== match.jobId)) return err(400, 'preview_mismatch', 'preview is for a different quote or job');
      if (!p.allowed) return err(403, 'policy_denied', 'the preview was denied by the spend policy');
      p.used = true;
      book.mutations.push(now);
      return null;
    };

    if (method === 'POST' && path === '/v1/jobs/reserve') {
      const quoteId = String(body.quote_id ?? '');
      const bad = usePreview(body.preview_id, 'reserve', { quoteId });
      if (bad) return bad;
      book.reserves[quoteId] = { quoteId, until: now + RESERVE_MS };
      return answer(201, { reserve_id: quoteId, quote_id: quoteId, held_until: iso(now + RESERVE_MS), practice: true });
    }

    if (method === 'POST' && path === '/v1/jobs') {
      const quoteId = String(body.quote_id ?? body.reserve_id ?? '');
      if (!quoteId) return err(400, 'quote_required', 'quote_id or reserve_id is required');
      const q = book.quotes[quoteId]?.view;
      if (!q) return err(404, 'not_found', 'quote not found. Create quotes through the practice API so it knows them.');
      const held = book.reserves[quoteId]?.until ?? 0;
      if (Date.parse(q.expires_at) < now && held < now) return err(400, 'quote_expired', 'quote expired; create a new one');
      const bad = usePreview(body.preview_id, 'launch', { quoteId });
      if (bad) return bad;
      const planned = Number(q.planned_intervals);
      const intervalSeconds = Number(q.interval_minutes) * 60;
      if (!planned || !intervalSeconds) return err(502, 'bad_quote', 'the quote has no interval plan');
      const job: PracticeJob = {
        id: id('job'),
        state: 'reserved',
        quote: q,
        workload: (body.workload as Record<string, unknown>) ?? {},
        plannedIntervals: planned,
        intervalSeconds,
        netPerIntervalUsdg: usdg(usdgRaw(String(q.line_items?.providerNetUsdg ?? '0')) / BigInt(planned)),
        authorizedUsdg: String(q.line_items?.totalUsdg ?? '0'),
        creditsUsdg: '0',
        streams: [],
        history: [{ at: iso(now), from: null, to: 'reserved', reason: 'launch (practice)' }],
        createdAt: now,
        updatedAt: now,
      };
      move(job, 'bond_ready', 'provider bond assumed in practice');
      job.streams.push(await prepareStream('fee', 'fee', PRACTICE_TREASURY, String(q.line_items?.attestaFeeUsdg ?? '0'), planned * intervalSeconds));
      job.streams.push(await prepareStream('slice:0', 'provider', providerPayee(job), job.netPerIntervalUsdg, intervalSeconds, 0));
      book.jobs[job.id] = job;
      delete book.reserves[quoteId];
      return answer(201, view(job));
    }

    if (method === 'GET' && path === '/v1/jobs') {
      for (const j of Object.values(book.jobs)) await advance(j);
      await save();
      return { status: 200, body: { jobs: Object.values(book.jobs).map((j) => ({ ...view(j), next_actions: [] })) } };
    }

    const one = path.match(/^\/v1\/jobs\/([^/]+)(\/(funded|close|extend))?$/);
    const receipt = path.match(/^\/v1\/receipts\/(job_practice_[0-9a-f]+)$/);
    if (receipt && method === 'GET') {
      const job = jobOf(receipt[1]);
      if (!job) return err(404, 'not_found', 'receipt not found');
      return { status: 200, body: { job_id: job.id, practice: true, state: job.state, authorized_usdg: job.authorizedUsdg, credits_usdg: job.creditsUsdg, streams: view(job).streams, history: job.history } };
    }
    if (one) {
      const job = jobOf(decodeURIComponent(one[1]));
      if (!job) return err(404, 'not_found', 'job not found');
      const action = one[3];

      if (!action && method === 'GET') {
        await advance(job);
        await save();
        return { status: 200, body: view(job) };
      }

      if (action === 'funded' && method === 'POST') {
        const s = job.streams.find((x) => x.key === body.stream_key);
        if (!s) return err(400, 'unknown_stream', `no stream ${body.stream_key} on this job`);
        const streamId = String(body.stream_id ?? '');
        if (!/^[A-Za-z0-9_-]{1,80}$/.test(streamId)) return err(400, 'bad_stream_id', 'stream_id is required');
        if (s.status !== 'awaiting_funding') return err(409, 'already_funded', 'stream already confirmed');
        if (s.deadline < now) return err(409, 'funding_deadline_passed', 'funding window closed');
        const hashes = Array.isArray(body.tx_hashes) ? body.tx_hashes.map(String) : [];
        const takes = await ctx.takes(hashes);
        // Practice streams are played out at the latest block, so Bull's id counter
        // never moves and two practice streams can share an id. The take that
        // created a stream tells them apart.
        const given = new Set(hashes.map((h: string) => lower(h)));
        const created = takes
          .filter((t) => t.status === 'filled' && (!given.size || given.has(lower(t.txHash))))
          .flatMap((t) => streamsCreated(t.logs).map((c) => ({ c, t })))
          .filter((x) => x.c.id === streamId);
        if (!created.length) {
          return err(400, 'stream_not_found', `no practice stream ${streamId} yet. Send the createStream step for ${s.key} through Stuntman, then report the stream id from its StreamCreated event.`);
        }
        const fresh = created.filter((x) => !book.usedStreams[lower(x.t.txHash)]);
        if (!fresh.length) return err(409, 'stream_reused', 'stream id already used');
        const mismatch = (c: (typeof created)[number]['c']) =>
          lower(c.payer) !== lower(ctx.account)
            ? 'payer mismatch'
            : lower(c.payee) !== lower(s.payee)
              ? 'payee mismatch'
              : lower(c.arbiter) !== lower(PRACTICE_EXECUTOR)
                ? 'arbiter is not the Attesta executor'
                : lower(c.asset) !== USDG
                  ? 'asset is not USDG'
                  : c.amount !== usdgRaw(s.amountUsdg)
                    ? 'deposit mismatch'
                    : c.end - c.start !== s.durationSeconds
                      ? 'duration mismatch'
                      : null;
        const hit = fresh.find((x) => !mismatch(x.c));
        if (!hit) return err(400, 'stream_mismatch', `stream ${streamId} does not match: ${mismatch(fresh[0].c)}`);
        const c = hit.c;
        book.usedStreams[lower(hit.t.txHash)] = job.id;
        s.status = 'active';
        s.streamId = streamId;
        s.txHashes = [hit.t.txHash];
        s.start = c.start;
        s.end = c.end;
        s.steps = [];
        const fee = job.streams.find((x) => x.key === 'fee');
        const first = job.streams.find((x) => x.key === 'slice:0');
        if (job.state === 'bond_ready' && fee?.status === 'active' && first?.status === 'active') {
          move(job, 'funded', 'fee stream and first interval confirmed (practice)');
          move(job, 'running', 'practice: no GPU is started');
        } else if (job.state === 'paused' && s.kind === 'provider') {
          move(job, 'running', `interval ${s.intervalIndex} funded (practice)`);
        }
        return answer(202, view(job));
      }

      if (action === 'extend' && method === 'POST') {
        const bad = usePreview(body.preview_id, 'extend', { jobId: job.id });
        if (bad) return bad;
        const extra = Number(body.extra_hours);
        const added = Math.ceil((extra * 3600) / job.intervalSeconds);
        const feePerInterval = usdgRaw(String(job.quote.line_items?.attestaFeeUsdg ?? '0')) / BigInt(job.plannedIntervals);
        const feeKey = `fee:${job.streams.filter((x) => x.kind === 'fee').length}`;
        job.streams.push(await prepareStream(feeKey, 'fee', PRACTICE_TREASURY, usdg(feePerInterval * BigInt(added)), added * job.intervalSeconds));
        job.plannedIntervals += added;
        job.authorizedUsdg = usdg(usdgRaw(job.authorizedUsdg) + (usdgRaw(job.netPerIntervalUsdg) + feePerInterval) * BigInt(added));
        job.updatedAt = now;
        return answer(200, view(job));
      }

      if (action === 'close' && method === 'POST') {
        const bad = usePreview(body.preview_id, 'close', { jobId: job.id });
        if (bad) return bad;
        let back = 0n;
        for (const s of job.streams) {
          if (s.status === 'awaiting_funding') {
            s.status = 'cancelled';
            continue;
          }
          if (s.status !== 'active' || s.start === undefined || s.end === undefined) continue;
          const left = Math.max(0, s.end - Math.floor(now / 1000));
          const total = Math.max(1, s.end - s.start);
          back += (usdgRaw(s.amountUsdg) * BigInt(Math.min(left, total))) / BigInt(total);
          s.status = 'cancelled';
        }
        if (back > 0n) await ctx.credit(back);
        job.creditsUsdg = usdg(back);
        job.closeReason = String(body.reason ?? 'buyer early close');
        move(job, 'closing', job.closeReason);
        move(job, 'refunded', `practice: ${usdg(back)} unvested USDG returned to the practice balance`);
        return answer(202, { ...view(job), note: `Practice: ${usdg(back)} unvested USDG went back to the practice balance. Live, next_actions would hold the Bull cancel transactions to send.` });
      }
    }

    if (path === '/v1/policy') {
      if (method === 'GET') return { status: 200, body: { wallet: checksum(ctx.account), policy: DEFAULT_POLICY, practice: true, note: "Attesta's default spend policy. Practice doesn't change your real policy." } };
      return err(400, 'practice_unsupported', 'Policy changes apply to your real Attesta account. Practice uses the default policy.');
    }
    return err(404, 'not_found', `${method} ${path} is not part of the practice API.`);
  } catch (e) {
    const code = (e as { code?: string }).code;
    if (code === 'bull_error' || code === 'bull_safe_send_failed') return err(502, code, (e as Error).message);
    if (e instanceof Error && /fetch failed|timeout|aborted/i.test(e.message)) return err(502, 'bull_unreachable', `Could not reach Bull to prepare the stream: ${e.message}`);
    throw e;
  }
}

// ---- local practice: the book lives next to the practice ledger


export function localAttestaContext(engine: Engine): AttestaContext {
  const path = join(ensureHome(), 'attesta.json');
  const account = lower(engine.cfg.account);
  return {
    account: engine.cfg.account,
    chainId: engine.cfg.chainId,
    async readBook() {
      if (!existsSync(path)) return emptyBook();
      try {
        const parsed = JSON.parse(readFileSync(path, 'utf8')) as { account?: string; book?: AttestaBook };
        return parsed.account === account && parsed.book ? { ...emptyBook(), ...parsed.book } : emptyBook();
      } catch {
        return emptyBook();
      }
    },
    async writeBook(book) {
      const tmp = `${path}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify({ account, book }) + '\n', { mode: 0o600 });
      renameSync(tmp, path);
    },
    async takes(hashes) {
      const found = hashes.map((h) => findTakeByHash(h)).filter((t): t is Take => !!t);
      return [...found, ...readTakes().slice(-50)];
    },
    async credit(raw) {
      await fund(engine, USDG as Hex, raw);
    },
  };
}
