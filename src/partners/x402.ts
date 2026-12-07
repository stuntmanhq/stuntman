// x402 payments, practiced. Paid APIs on Robinhood Chain answer 402 and take USDG
// over x402. Through this gateway an agent hits the real service, gets its real
// price, signs a real payment, and Stuntman checks it like a facilitator would and
// settles it with practice USDG: USDG's own transferWithAuthorization, simulated,
// as a practice take. The real service is never paid, so it returns nothing paid.
//
//   <rpc>/x402/demo                          a practice paid endpoint, 0.01 USDG
//   <rpc>/x402/https://api.example.com/data  a real x402 service, paid in practice
import { getAddress } from 'viem';
import { DEFAULT_PORT } from '../config.js';
import type { PartnerAdapter, PartnerContext, PartnerRequest, PartnerResponse } from '../partner.js';
import type { Take } from '../store.js';
import { USDG } from '../swap.js';
import {
  asRequirement,
  checkPayment,
  isRobinhoodUsdg,
  paymentRequiredResponse,
  paymentResponseHeader,
  readPayment,
  readPaymentRequired,
  settlementCall,
  TRANSFER_WITH_AUTHORIZATION,
  usd,
  usdgRequirement,
  type Payment,
  type PaymentRequired,
  type Requirement,
} from '../x402.js';

/** Who the practice demo endpoint is paid to: an address with no key. */
export const DEMO_PAY_TO = '0x5354554e544d414e000000000000000000000402';
const DEMO_PRICE = 10_000n; // 0.01 USDG
const UPSTREAM_TIMEOUT_MS = 12_000;
const MAX_UPSTREAM_BYTES = 1_000_000;

/** Headers that carry the agent's credentials or payment. They never go to the service. */
const PRIVATE_HEADERS = /^(authorization|cookie|proxy-authorization|x-api-key|api-key|payment-signature|x-payment|host|content-length|connection|origin|referer|x-forwarded-.*|x-real-ip|x-vercel-.*)$/i;

/** Only public https services: never a local or private address (the witness runs on a server). */
export function publicHttpsUrl(raw: string): URL | null {
  const fixed = raw.replace(/^(https?):\/+/i, '$1://');
  let u: URL;
  try {
    u = new URL(fixed);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || u.username || u.password) return null;
  const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!h.includes('.') || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return null;
  if (/^(127\.|10\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(h)) return null;
  if (h.includes(':')) return null; // IPv6 literals
  return u;
}

async function upstreamFetch(url: URL, req: PartnerRequest, fetcher: typeof fetch): Promise<{ status: number; headers: Headers; text: string; contentType: string }> {
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined || PRIVATE_HEADERS.test(k)) continue;
    headers[k] = Array.isArray(v) ? v.join(', ') : v;
  }
  headers['user-agent'] = 'stuntman-x402-practice';
  const method = ['GET', 'HEAD', 'POST'].includes(req.method) ? req.method : 'GET';
  const res = await fetcher(url, { method, headers, body: method === 'POST' ? req.body : undefined, redirect: 'manual', signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) });
  const text = (await res.text()).slice(0, MAX_UPSTREAM_BYTES);
  return { status: res.status, headers: res.headers, text, contentType: res.headers.get('content-type') ?? 'text/plain' };
}

interface Book {
  nonces: string[];
}

async function settle(ctx: PartnerContext, p: Payment): Promise<{ take: Take | null; error: string | null }> {
  if (!ctx.call) return { take: null, error: 'This Stuntman server cannot run x402 practice. Update Stuntman.' };
  const account = (await ctx.call<{ account: string }>('stuntman_status')).account;
  if (getAddress(p.authorization.from) !== getAddress(account)) {
    return { take: null, error: `The payment is signed by ${p.authorization.from}, but this agent practices as ${getAddress(account)}. Sign with the practice account.` };
  }
  const state = ctx.state?.('x402');
  const book = (await state?.load<Book>({ nonces: [] })) ?? { nonces: [] };
  const nonce = p.authorization.nonce.toLowerCase();
  if (book.nonces.includes(nonce)) return { take: null, error: 'This payment was already used (its nonce was settled before). Nothing was paid twice.' };
  const before = new Set((await ctx.call<{ txHash: string }[]>('stuntman_takes', [20])).map((t) => t.txHash));
  try {
    await ctx.call('eth_sendTransaction', [{ from: account, to: USDG, data: settlementCall(p), gas: '0x30d40' }]);
  } catch {
    /* a failed settlement is still a take; read it below */
  }
  const take = (await ctx.call<Take[]>('stuntman_takes', [20])).find((t) => !before.has(t.txHash)) ?? null;
  if (take?.status === 'filled') {
    book.nonces = [...book.nonces.slice(-999), nonce];
    await state?.save(book);
    return { take, error: null };
  }
  return { take, error: take?.reason ? `Settlement failed: ${take.reason}` : 'Settlement failed: the practice transferWithAuthorization did not go through.' };
}

/** A payment answer: settle in practice, then the paid response. */
async function pay(ctx: PartnerContext, p: Payment, requirement: Requirement, pr: PaymentRequired, paidBody: (take: Take) => unknown): Promise<PartnerResponse> {
  const problem = await checkPayment(p, requirement);
  if (problem) return { ...paymentRequiredResponse({ ...pr, error: problem }) };
  const { take, error } = await settle(ctx, p);
  if (error || !take) {
    const failed = paymentRequiredResponse({ ...pr, error: error ?? 'Settlement failed.' });
    return { ...failed, headers: { ...failed.headers, ...paymentResponseHeader(p.version, { success: false, transaction: take?.txHash ?? '', payer: p.authorization.from, errorReason: 'settlement_failed' }) } };
  }
  return { status: 200, headers: paymentResponseHeader(p.version, { success: true, transaction: take.txHash, payer: getAddress(p.authorization.from) }), body: paidBody(take) };
}

async function handle(ctx: PartnerContext, req: PartnerRequest): Promise<PartnerResponse> {
  const payment = readPayment(req.headers);
  if (payment && 'error' in payment) return { status: 400, body: { error: payment.error } };

  // The practice demo endpoint: priced, paid to an address with no key.
  if (req.path === '/demo' || req.path.startsWith('/demo/')) {
    const url = `stuntman-practice${req.url.split('?')[0]}`;
    const requirement = usdgRequirement(DEMO_PRICE, DEMO_PAY_TO, 120);
    const pr: PaymentRequired = { x402Version: 2, error: 'PAYMENT-SIGNATURE header is required', resource: { url, description: 'Stuntman practice endpoint: 0.01 USDG on Robinhood Chain', mimeType: 'application/json', serviceName: 'Stuntman practice' }, accepts: [requirement] };
    if (!payment) return paymentRequiredResponse(pr);
    return pay(ctx, payment, requirement, pr, (take) => ({ practice: true, paid: `${usd(DEMO_PRICE)} USDG`, take: take.id, data: { message: 'Paid content from the Stuntman practice endpoint.' } }));
  }

  // A real service: its real price, a practice payment.
  const target = publicHttpsUrl(`${req.path.slice(1)}${req.query}`);
  if (!target) return { status: 400, body: { error: 'Put the service URL after /x402/, for example /x402/https://api.example.com/data. Only public https services. Or practice on /x402/demo.' } };
  let upstream;
  try {
    upstream = await upstreamFetch(target, req, ctx.kind === 'witness' && ctx.fetcher ? ctx.fetcher : fetch);
  } catch (e) {
    return { status: 502, body: { error: `Could not reach ${target.host}: ${(e as Error).message}` } };
  }
  if (upstream.status !== 402) {
    // Not a paid request (or the service is down): pass its answer through as it is.
    return { status: upstream.status, body: undefined, raw: { contentType: upstream.contentType, text: upstream.text } };
  }
  const asked = readPaymentRequired(upstream.headers, upstream.text);
  const usable = asked.requirements.filter(isRobinhoodUsdg).map(asRequirement);
  const resource = { url: target.toString(), description: asked.resource?.description ?? `Paid ${target.host} resource, practiced on Stuntman`, mimeType: asked.resource?.mimeType ?? 'application/json' };
  if (!usable.length) {
    const offered = [...new Set(asked.requirements.map((r) => `${String(r.network)} ${String(r.asset ?? '')}`.trim()))].join(', ') || 'nothing readable';
    return { status: 402, body: { error: `${target.host} doesn't take USDG on Robinhood Chain, so its payment can't be practiced here. It asks for: ${offered}.` } };
  }
  const pr: PaymentRequired = { x402Version: 2, error: 'PAYMENT-SIGNATURE header is required', resource, accepts: usable };
  if (!payment) return paymentRequiredResponse(pr);
  // Pay the option the client chose (v2 echoes it); otherwise the one going to its payee.
  const chosen =
    usable.find((r) => payment.accepted.payTo && getAddress(String(payment.accepted.payTo)) === r.payTo && (!payment.accepted.amount || String(payment.accepted.amount) === r.amount)) ??
    usable.find((r) => getAddress(payment.authorization.to) === r.payTo) ??
    usable[0];
  return pay(ctx, payment, chosen, pr, (take) => ({
    practice: true,
    paid: `${usd(BigInt(chosen.amount))} USDG to ${chosen.payTo}`,
    take: take.id,
    service: target.toString(),
    note: `Paid in practice with ${target.host}'s real price. The real service was not paid, so it sent nothing paid back. Nothing was broadcast.`,
  }));
}

export const x402: PartnerAdapter = {
  id: 'x402',
  name: 'x402 payments',
  mount: '/x402',
  realApi: 'https://x402.org',
  real: "Each service's real price and payee, from its own 402 answer. Your agent's x402 client and signature, unchanged.",
  practiced: "The USDG payment: checked like a facilitator would, then settled with practice USDG as USDG's own transferWithAuthorization. The service is never paid.",
  passthrough: () => false,
  handle: (ctx, req) => handle(ctx, req),
  connectLines: (rpc, cli) =>
    [
      '# x402 payments on Robinhood Chain (USDG), practiced. Your agent pays like it will live;',
      '# Stuntman checks the payment and settles it with practice USDG. No real USDG moves.',
      `# 1. Run "${rpc}" and give the practice account USDG: "${cli} fund USDG 100".`,
      '# 2. Send x402 requests through the gateway: put the service URL after /x402/.',
      `#    http://127.0.0.1:${DEFAULT_PORT}/x402/https://api.example.com/data`,
      `#    Or try the practice endpoint: http://127.0.0.1:${DEFAULT_PORT}/x402/demo (0.01 USDG).`,
      "#    In code: import { practiceFetch } from 'stuntman/x402'; wrap fetch before your x402 client.",
      '# 3. Sign with the practice account (eth_signTypedData_v4 on the practice RPC, or its key).',
      `# Witnessed, on your public record: run "${cli} witness" and use <endpoint>/x402/...`,
    ].join('\n'),
  describeTake(take) {
    if (take.request.to?.toLowerCase() !== USDG || !take.request.data?.startsWith(TRANSFER_WITH_AUTHORIZATION)) return null;
    const d = take.request.data.slice(10);
    const to = `0x${d.slice(64 + 24, 128)}`;
    const value = BigInt(`0x${d.slice(128, 192)}`);
    return `${take.status === 'filled' ? 'Paid' : 'Tried to pay'} ${usd(value)} USDG to ${getAddress(to)} over x402`;
  },
  witnessed: true,
  corsHeaders: ['payment-signature', 'x-payment'],
};
