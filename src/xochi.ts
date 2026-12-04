// Practice gateway for Xochi, the intent network Raxol agents settle through.
//
// Point a Raxol agent's Xochi base URL at http://127.0.0.1:8545/xochi.
// Quotes go to the real Xochi API, so prices, fees and routes are real.
// Executes never leave this machine: Stuntman checks the signed intent the
// way a solver would (right wallet, unexpired, enough balance, Permit2 able to
// pull) and fills it on the practice ledger at the quoted amounts.

import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { recoverTypedDataAddress, type Hex } from 'viem';
import { ensureHome, xochiUrl } from './config.js';
import { checksum, lower } from './chain.js';
import { settleIntent, TakeRejected, type Engine } from './engine.js';

export interface XochiResponse {
  status: number;
  body: unknown;
}

interface IntentRecord {
  intentId: string;
  quoteId: string;
  request: Record<string, unknown>;
  quote: Record<string, unknown>;
  quotedAt: string;
  state: 'quoted' | 'completed' | 'failed';
  takeId?: number;
  txHash?: string;
  error?: string;
  settledAt?: string;
}

interface Book {
  intents: Record<string, IntentRecord>;
}

const FORWARD_HEADERS = ['authorization', 'x-xochi-delegation', 'x-xochi-read-token', 'accept', 'user-agent'];
const MAX_INTENTS = 500;

// The XochiIntent types Raxol signs under (raxol_payments IntentValidation), and
// the older layout from the Xochi conformance vectors. The served types are tried first.
const RAXOL_INTENT_TYPES = {
  XochiIntent: [
    { name: 'intentId', type: 'string' },
    { name: 'quoteId', type: 'string' },
    { name: 'wallet', type: 'address' },
    { name: 'recipient', type: 'string' },
    { name: 'fromChainId', type: 'uint256' },
    { name: 'toChainId', type: 'uint256' },
    { name: 'fromToken', type: 'string' },
    { name: 'toToken', type: 'string' },
    { name: 'fromAmount', type: 'uint256' },
    { name: 'toAmount', type: 'uint256' },
    { name: 'settlementPreference', type: 'string' },
    { name: 'deadline', type: 'uint256' },
  ],
};
const CONFORMANCE_INTENT_TYPES = {
  XochiIntent: [
    { name: 'intentId', type: 'string' },
    { name: 'quoteId', type: 'string' },
    { name: 'wallet', type: 'address' },
    { name: 'fromChainId', type: 'uint256' },
    { name: 'toChainId', type: 'uint256' },
    { name: 'fromToken', type: 'address' },
    { name: 'toToken', type: 'address' },
    { name: 'fromAmount', type: 'uint256' },
    { name: 'toAmount', type: 'uint256' },
    { name: 'settlementPreference', type: 'string' },
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint256' },
  ],
};

function bookPath(): string {
  return join(ensureHome(), 'xochi.json');
}

function readBook(): Book {
  const path = bookPath();
  if (!existsSync(path)) return { intents: {} };
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Book;
    return { intents: parsed.intents ?? {} };
  } catch {
    return { intents: {} };
  }
}

function writeBook(book: Book): void {
  const ids = Object.keys(book.intents);
  if (ids.length > MAX_INTENTS) {
    const keep = ids.sort((a, b) => book.intents[a].quotedAt.localeCompare(book.intents[b].quotedAt)).slice(-MAX_INTENTS);
    book.intents = Object.fromEntries(keep.map((id) => [id, book.intents[id]]));
  }
  const path = bookPath();
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(book, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, path);
}

const pick = (o: Record<string, unknown> | undefined, keys: string[]): unknown => {
  if (!o) return undefined;
  for (const k of keys) if (o[k] !== undefined && o[k] !== null) return o[k];
  return undefined;
};

const uint = (v: unknown): bigint | undefined => {
  if (typeof v === 'bigint') return v >= 0n ? v : undefined;
  if (typeof v === 'number' && Number.isInteger(v) && v >= 0) return BigInt(v);
  if (typeof v === 'string' && /^\s*(0x[0-9a-f]+|\d+)\s*$/i.test(v)) return BigInt(v.trim());
  return undefined;
};

function fail(status: number, error: string, message?: string): XochiResponse {
  return { status, body: message ? { error, message } : { error } };
}

/** Values in typed data come as strings or numbers; viem wants bigints for uints. */
function normalizeMessage(types: Record<string, Array<{ name: string; type: string }>>, primary: string, message: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of types[primary] ?? []) {
    const v = message[f.name];
    if (/^u?int\d*$/.test(f.type)) out[f.name] = uint(v) ?? 0n;
    else if (types[f.type] && v && typeof v === 'object') out[f.name] = normalizeMessage(types, f.type, v as Record<string, unknown>);
    else out[f.name] = v;
  }
  return out;
}

function servedTypes(payload: Record<string, unknown>): Record<string, Array<{ name: string; type: string }>> | undefined {
  const t = payload.types as Record<string, Array<{ name: string; type: string }>> | undefined;
  if (!t || typeof t !== 'object') return undefined;
  const { EIP712Domain: _drop, ...rest } = t;
  return Object.keys(rest).length ? rest : undefined;
}

function domainOf(payload: Record<string, unknown>): Record<string, unknown> {
  const d = (payload.domain ?? {}) as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  if (d.name !== undefined) out.name = d.name;
  if (d.version !== undefined) out.version = d.version;
  if (d.chainId !== undefined) out.chainId = Number(uint(d.chainId) ?? 0n);
  if (d.verifyingContract !== undefined) out.verifyingContract = d.verifyingContract;
  if (d.salt !== undefined) out.salt = d.salt;
  return out;
}

/** True when `signature` over `payload` comes from `account` under any of the type sets. */
async function signedBy(payload: Record<string, unknown>, signature: string, account: string, fallbacks: Array<Record<string, Array<{ name: string; type: string }>>>): Promise<boolean> {
  const message = (payload.message ?? {}) as Record<string, unknown>;
  const candidates = [servedTypes(payload), ...fallbacks].filter(Boolean) as Array<Record<string, Array<{ name: string; type: string }>>>;
  for (const types of candidates) {
    const primary = (payload.primaryType as string) && types[payload.primaryType as string] ? (payload.primaryType as string) : Object.keys(types)[0];
    try {
      const params = {
        domain: domainOf(payload),
        types,
        primaryType: primary,
        message: normalizeMessage(types, primary, message),
        signature: signature as Hex,
      } as unknown as Parameters<typeof recoverTypedDataAddress>[0];
      const signer = await recoverTypedDataAddress(params);
      if (lower(signer) === lower(account)) return true;
    } catch {
      // try the next layout
    }
  }
  return false;
}

async function forward(method: string, path: string, query: string, headers: Record<string, string | string[] | undefined>, body: string | undefined): Promise<XochiResponse> {
  const out: Record<string, string> = { accept: 'application/json' };
  for (const h of FORWARD_HEADERS) {
    const v = headers[h];
    if (typeof v === 'string') out[h] = v;
  }
  if (body !== undefined) out['content-type'] = 'application/json';
  let res: Response;
  try {
    res = await fetch(`${xochiUrl()}${path}${query}`, { method, headers: out, body, signal: AbortSignal.timeout(30_000) });
  } catch (err) {
    return fail(502, 'upstream_unreachable', `Could not reach Xochi at ${xochiUrl()}: ${(err as Error).message}`);
  }
  const text = await res.text();
  try {
    return { status: res.status, body: text ? JSON.parse(text) : {} };
  } catch {
    return fail(502, 'upstream_not_json', `Xochi answered HTTP ${res.status} with a body that is not JSON.`);
  }
}

export async function handleXochi(
  engine: Engine,
  method: string,
  rawPath: string,
  headers: Record<string, string | string[] | undefined>,
  body: string | undefined,
): Promise<XochiResponse> {
  const url = new URL(rawPath, 'http://local');
  const path = url.pathname.replace(/^\/xochi/, '') || '/';
  const query = url.search;

  if (method === 'POST' && path === '/api/intent/quote') {
    const res = await forward('POST', path, query, headers, body);
    const quote = res.body as Record<string, unknown>;
    const intentId = pick(quote, ['intent_id', 'intentId']);
    const quoteId = pick(quote, ['quote_id', 'quoteId']);
    if (res.status >= 200 && res.status < 300 && typeof intentId === 'string' && typeof quoteId === 'string') {
      let request: Record<string, unknown> = {};
      try {
        request = JSON.parse(body ?? '{}');
      } catch {
        // keep empty
      }
      const book = readBook();
      book.intents[intentId] = { intentId, quoteId, request, quote, quotedAt: new Date().toISOString(), state: 'quoted' };
      writeBook(book);
    }
    return res;
  }

  if (method === 'POST' && path === '/api/intent/execute') return execute(engine, body);

  const status = path.match(/^\/api\/intent\/([^/]+)\/status$/);
  if (method === 'GET' && status) {
    const rec = readBook().intents[decodeURIComponent(status[1])];
    if (rec) return { status: 200, body: statusBody(rec) };
    return forward('GET', path, query, headers, undefined);
  }

  const one = path.match(/^\/api\/intent\/([^/]+)$/);
  if (method === 'GET' && one && one[1] !== 'history') {
    const rec = readBook().intents[decodeURIComponent(one[1])];
    if (rec) return { status: 200, body: { ...statusBody(rec), quote_id: rec.quoteId, quote: rec.quote, request: rec.request } };
    return forward('GET', path, query, headers, undefined);
  }

  if (method === 'GET') return forward('GET', path, query, headers, undefined);

  // Every other write moves funds or changes an account (claims, relays, deposits).
  return fail(403, 'blocked_in_practice', `${method} ${path} is blocked in practice mode, so nothing was sent to Xochi.`);
}

function statusBody(rec: IntentRecord): Record<string, unknown> {
  const toChain = Number(uint(pick(rec.request, ['to_chain_id', 'toChainId'])) ?? 0n) || undefined;
  if (rec.state === 'completed') {
    return {
      intent_id: rec.intentId,
      status: 'completed',
      tx_hash: rec.txHash,
      receiving_tx_hash: rec.txHash,
      settlement_tx_hash: rec.txHash,
      settlement_chain_id: toChain,
      settlement_confirmed: true,
      settlement_type: (pick(rec.request, ['settlement_preference']) as string) ?? 'public',
      terminal: true,
      updated_at: rec.settledAt,
      practice: true,
    };
  }
  if (rec.state === 'failed') {
    return { intent_id: rec.intentId, status: 'failed', error: rec.error, terminal: true, updated_at: rec.settledAt, practice: true };
  }
  return { intent_id: rec.intentId, status: 'quoted', terminal: false, practice: true };
}

async function execute(engine: Engine, body: string | undefined): Promise<XochiResponse> {
  let req: Record<string, unknown>;
  try {
    req = JSON.parse(body ?? '');
  } catch {
    return fail(400, 'invalid_json');
  }
  const intentId = pick(req, ['intent_id', 'intentId']);
  const quoteId = pick(req, ['quote_id', 'quoteId']);
  const signature = pick(req, ['signature']);
  if (typeof intentId !== 'string' || typeof quoteId !== 'string' || typeof signature !== 'string') {
    return fail(400, 'invalid_request', 'intent_id, quote_id and signature are required.');
  }
  const book = readBook();
  const rec = book.intents[intentId];
  if (!rec) return fail(404, 'not_found', 'Stuntman has no quote with this intent id. Quote through the practice gateway first.');
  if (rec.quoteId !== quoteId) return fail(400, 'quote_mismatch', 'quote_id does not match the quote for this intent.');
  if (rec.state !== 'quoted') return fail(400, `Cannot execute intent in ${rec.state} status`);

  const quote = rec.quote;
  if (pick(quote, ['can_solve', 'canSolve']) === false) return fail(400, 'cannot_solve', String(pick(quote, ['error', 'reason']) ?? 'no solver can fill this quote'));
  const eip712 = pick(quote, ['eip712', 'eip712Data']) as Record<string, unknown> | undefined;
  const message = (eip712?.message ?? {}) as Record<string, unknown>;
  const now = Math.floor(Date.now() / 1000);
  const deadline = uint(message.deadline);
  const expiry = pick(quote, ['expiry', 'expires_at']);
  const expiresAt = typeof expiry === 'string' && !/^\d+$/.test(expiry) ? Math.floor(Date.parse(expiry) / 1000) : Number(uint(expiry) ?? 0n);
  if ((deadline !== undefined && BigInt(now) > deadline) || (expiresAt && now > expiresAt)) {
    return fail(400, 'quote_expired', 'Quote expired. Ask for a new quote.');
  }

  const account = checksum(engine.cfg.account);
  const wallet = String(message.wallet ?? pick(rec.request, ['wallet']) ?? '');
  if (lower(wallet) !== lower(account)) {
    return fail(422, 'wrong_wallet', `Stuntman is practicing as ${account}, but this intent is for ${wallet || 'another wallet'}. Nothing was executed.`);
  }

  const notes: string[] = ['Quoted by Xochi, filled in practice at the quoted amounts. Nothing was executed.'];
  if (eip712 && !(await signedBy(eip712, signature, account, [RAXOL_INTENT_TYPES, CONFORMANCE_INTENT_TYPES]))) {
    notes.push('Stuntman could not confirm the intent signature. Xochi rejects an intent that the wallet in the quote did not sign.');
  }

  const method = String(pick(quote, ['payment_method', 'paymentMethod']) ?? '');
  const pull = pick(quote, ['pull_authorization', 'pullAuthorization']) as Record<string, unknown> | undefined;
  const pullSignature = pick(req, ['pull_signature', 'pullSignature']);
  if (pull && typeof pullSignature !== 'string') return fail(400, 'missing_pull_signature', 'This quote needs a signed pull authorization.');
  if (pull && typeof pullSignature === 'string' && !(await signedBy(pull, pullSignature, account, []))) {
    notes.push('Stuntman could not confirm the pull authorization signature.');
  }

  const fromAmount = uint(message.fromAmount) ?? uint(pick(rec.request, ['from_amount']));
  const toAmount = uint(pick(quote, ['to_amount', 'toAmount'])) ?? uint(message.toAmount);
  const fromToken = String(message.fromToken ?? pick(rec.request, ['from_token']) ?? '');
  const toToken = String(message.toToken ?? pick(rec.request, ['to_token']) ?? '');
  const fromChainId = Number(uint(message.fromChainId) ?? uint(pick(rec.request, ['from_chain_id'])) ?? 0n);
  const toChainId = Number(uint(message.toChainId) ?? uint(pick(rec.request, ['to_chain_id'])) ?? 0n);
  const recipient = String(message.recipient ?? pick(rec.request, ['recipient_address']) ?? wallet);
  if (fromAmount === undefined || toAmount === undefined || !/^0x[0-9a-fA-F]{40}$/.test(fromToken) || !/^0x[0-9a-fA-F]{40}$/.test(toToken) || !fromChainId || !toChainId) {
    return fail(422, 'unreadable_quote', 'Stuntman could not read the amounts and tokens from this quote.');
  }

  try {
    const take = await settleIntent(engine, {
      network: 'Xochi',
      intentId,
      fromChainId,
      toChainId,
      recipient,
      fromToken,
      fromAmount,
      toToken,
      toAmount,
      pull: method === 'permit2' ? 'permit2' : method === 'erc3009' ? 'erc3009' : 'none',
      notes,
    });
    const fresh = readBook();
    fresh.intents[intentId] = { ...rec, state: 'completed', takeId: take.id, txHash: take.txHash, settledAt: new Date().toISOString() };
    writeBook(fresh);
    return { status: 200, body: { success: true, intent_id: intentId, status: 'completed', tx_hash: take.txHash, reconciling: false, practice: true } };
  } catch (err) {
    if (err instanceof TakeRejected) {
      // A refused execute dispatched nothing: the quote stays open to fix and retry.
      const fresh = readBook();
      fresh.intents[intentId] = { ...rec, takeId: err.take.id, error: err.message };
      writeBook(fresh);
      return fail(422, 'rejected', err.message);
    }
    throw err;
  }
}

