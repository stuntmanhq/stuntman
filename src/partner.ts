// Partner adapters: practice versions of real apps' APIs (Xochi intents, Attesta
// GPU rentals, ...). A new adapter is one file in src/partners/ plus one line in
// src/partners/index.ts; the practice RPC, the witness and "stuntman connect"
// pick it up from this registry.
//
// Every adapter keeps the same promises, checked by test/partner-contract.mjs:
//   1. The agent's real key, token or signature never reaches the partner.
//   2. Nothing that spends money or creates real state reaches the partner.
//   3. Reads and quotes are real.
//   4. Every send goes through the practice engine.
//   5. A payment with an id the partner already saw is not paid twice.

import type { Engine } from './engine.js';
import type { KV } from './kv.js';
import type { Take } from './store.js';

export type PartnerHeaders = Record<string, string | string[] | undefined>;

export interface PartnerRequest {
  method: string;
  /** The path after the adapter's mount, starting with "/": "/v1/offers". */
  path: string;
  /** "?a=1", or "". */
  query: string;
  headers: PartnerHeaders;
  body: string | undefined;
  /** The full request path as it arrived, mount included: "/attesta/v1/offers?a=1". */
  url: string;
}

export interface PartnerResponse {
  status: number;
  body: unknown;
  /** Extra response headers (x402's PAYMENT-REQUIRED and PAYMENT-RESPONSE, for example). */
  headers?: Record<string, string>;
  /** Send the body as it is, not as JSON (a passed-through read). */
  raw?: { contentType: string; text: string };
}

/** A JSON-RPC call into practice: the same methods the practice RPC answers. */
export type PracticeCall = <T>(method: string, params?: unknown[]) => Promise<T>;

/** Small saved state for one adapter and one agent (open orders, watchlists). */
export interface PartnerState {
  load<T>(fallback: T): Promise<T>;
  save(value: unknown): Promise<void>;
}

/** Where a request is practiced: the local practice RPC, or a witness endpoint. */
export type PartnerContext =
  | { kind: 'local'; engine: Engine; call?: PracticeCall; state?: (id: string) => PartnerState }
  | {
      kind: 'witness';
      call?: PracticeCall;
      state?: (id: string) => PartnerState;
      /** The agent's account, lower case. */
      account: string;
      chainId: number;
      kv: KV;
      /** Practice takes with these hashes, plus the recent ones. */
      takes(hashes: string[]): Promise<Take[]>;
      /** Adds practice money on the witness. */
      fund(asset: string, raw: bigint): Promise<void>;
      fetcher?: typeof fetch;
    };

/** One step of the hosted Simulate embed: calls simulated together in one eth_simulateV1 block. */
export interface EmbedStep {
  label: string;
  calls: { from: string; to: string; data: string; value?: string }[];
  /** eth_simulateV1 state overrides: the practice balances for this step. */
  overrides: Record<string, unknown>;
}

export interface EmbedFlow {
  intro: string;
  account: string;
  steps: EmbedStep[];
}

export interface PartnerAdapter {
  /** "attesta", "xochi". Lower case, used in URLs. */
  id: string;
  /** "Attesta GPU rentals". */
  name: string;
  /** "/attesta": served on the practice RPC and at /w/<key>/<id> on the witness. */
  mount: string;
  /** The partner's real API, which reads and quotes come from. */
  realApi: string;
  /** What stays real, in one line, for the /partners page. */
  real: string;
  /** What is practiced, in one line. */
  practiced: string;
  /** Requests that go to the real API as they are: reads and quotes. */
  passthrough: (method: string, path: string) => boolean;
  /** Practices the request. Return null to pass it through (only when passthrough() allows it). */
  handle: (ctx: PartnerContext, req: PartnerRequest) => Promise<PartnerResponse | null>;
  /** The text "stuntman connect <id>" prints. `rpc` starts the practice RPC, `cli` runs Stuntman. */
  connectLines: (rpc: string, cli: string) => string;
  /** A plain-words summary for a take on the public record, when the take belongs to this partner. */
  describeTake?: (take: Take) => string | null;
  /** Served on witness endpoints too. Default true. */
  witnessed?: boolean;
  /** Extra request headers browsers may send (CORS). */
  corsHeaders?: string[];
  /** The scripted flow for the hosted Simulate embed at /embed/<id>, simulated in the visitor's browser. */
  embed?: (fetcher?: typeof fetch) => Promise<EmbedFlow>;
  /** The JSON body of a 500, in the partner's own error shape. */
  internalError?: (message: string) => unknown;
  /** Who built it with Stuntman, when it was built together. Never claim more than that. */
  collaboration?: string;
  /** Sample requests for the shared contract test (test/partner-contract.mjs). */
  contract?: {
    reads: string[];
    writes: { method: string; path: string; body?: unknown }[];
    /** A write that carries a payment id: sent twice, it must not pay twice. */
    payment?: { method: string; path: string; body: unknown };
  };
}

const registry = new Map<string, PartnerAdapter>();

export function registerPartner(adapter: PartnerAdapter): void {
  if (!/^[a-z][a-z0-9-]{1,31}$/.test(adapter.id)) throw new Error(`Partner id "${adapter.id}" must be lower case letters, digits and dashes.`);
  if (adapter.mount !== `/${adapter.id}`) throw new Error(`Partner "${adapter.id}" must mount at /${adapter.id}.`);
  if (registry.has(adapter.id)) throw new Error(`Partner "${adapter.id}" is already registered.`);
  registry.set(adapter.id, adapter);
}

export function partners(): PartnerAdapter[] {
  return [...registry.values()];
}

export function partnerById(id: string): PartnerAdapter | undefined {
  return registry.get(id.toLowerCase());
}

/** The adapter mounted at the start of this path ("/attesta/v1/..."), if any. */
export function partnerForPath(url: string): PartnerAdapter | undefined {
  const path = url.split('?')[0];
  for (const a of registry.values()) if (path === a.mount || path.startsWith(`${a.mount}/`)) return a;
  return undefined;
}

/** Splits a request path into the adapter's request. */
export function partnerRequest(adapter: PartnerAdapter, method: string, url: string, headers: PartnerHeaders, body: string | undefined): PartnerRequest {
  const u = new URL(url, 'http://local');
  const path = u.pathname.slice(adapter.mount.length) || '/';
  return { method: method.toUpperCase(), path, query: u.search, headers, body: method.toUpperCase() === 'GET' ? undefined : body, url };
}

/** Headers that carry the agent's credentials. They never leave Stuntman. */
const SECRET_HEADERS = /^(authorization|cookie|proxy-authorization|x-api-key|api-key|x-auth-token|x-access-token|x-signature|x-.*-signature|x-.*-token|x-.*-key|x-.*-delegation)$/i;

/** Sends a read to the real API with the agent's credentials taken off. */
export async function forwardRead(adapter: PartnerAdapter, req: PartnerRequest, fetcher: typeof fetch = fetch): Promise<PartnerResponse> {
  const headers: Record<string, string> = { accept: 'application/json' };
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined || SECRET_HEADERS.test(k) || /^(host|content-length|connection|origin|referer)$/i.test(k)) continue;
    headers[k] = Array.isArray(v) ? v.join(', ') : v;
  }
  const res = await fetcher(`${adapter.realApi.replace(/\/+$/, '')}${req.path}${req.query}`, { method: 'GET', headers });
  const text = await res.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* not JSON: pass it on as text */
  }
  return { status: res.status, body };
}

/** Runs a request through an adapter: practiced, passed through as a read, or refused. */
export async function servePartner(adapter: PartnerAdapter, ctx: PartnerContext, req: PartnerRequest): Promise<PartnerResponse> {
  const out = await adapter.handle(ctx, req);
  if (out) return out;
  if (req.method === 'GET' && adapter.passthrough(req.method, req.path)) return forwardRead(adapter, req, ctx.kind === 'witness' ? ctx.fetcher : undefined);
  return { status: 501, body: { error: { code: 'not_practiced', message: `Stuntman does not practice ${req.method} ${req.path} for ${adapter.name} yet. Nothing was sent.` } } };
}

/** A plain-words summary from whichever adapter claims the take. */
export function describePartnerTake(take: Take): string | null {
  for (const a of registry.values()) {
    const s = a.describeTake?.(take);
    if (s) return s;
  }
  return null;
}
