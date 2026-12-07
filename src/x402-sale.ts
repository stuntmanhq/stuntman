// Witnessed takes, sold over x402 in USDG. Any x402 agent can buy takes for an
// agent's public record by address, with no account and no setup:
//
//   GET /api/witness/buy?address=0x...&takes=100   402, then pay, then 200
//
// Payments settle through an x402 facilitator (default: the Priors facilitator,
// which serves Robinhood Chain USDG). Off until STUNTMAN_X402_PAY_TO is set.
import { getAddress, isAddress } from 'viem';
import type { WitnessEnv } from './witness.js';
import { checkPayment, paymentRequiredResponse, paymentResponseHeader, readPayment, usd, usdgRequirement, type PaymentRequired } from './x402.js';

export const DEFAULT_FACILITATOR = 'https://facilitator.priors.trade';
export const DEFAULT_TAKE_PRICE = 10_000n; // 0.01 USDG a take
const MIN_TAKES = 10;
const MAX_TAKES = 10_000;

export interface SaleConfig {
  payTo: string;
  pricePerTake: bigint;
  facilitator: string;
  /** The facilitator's merchant key, when it asks for one (Priors: POST /merchants/register). */
  facilitatorKey?: string;
}

/** The sale's settings from the environment, or null while it's off. */
export function saleConfig(env: Record<string, string | undefined> = process.env): SaleConfig | null {
  const payTo = (env.STUNTMAN_X402_PAY_TO ?? '').trim();
  if (!isAddress(payTo)) return null;
  const price = (env.STUNTMAN_X402_TAKE_PRICE ?? '').trim();
  return {
    payTo: getAddress(payTo),
    pricePerTake: /^\d+$/.test(price) && BigInt(price) > 0n ? BigInt(price) : DEFAULT_TAKE_PRICE,
    facilitator: (env.STUNTMAN_X402_FACILITATOR || DEFAULT_FACILITATOR).replace(/\/+$/, ''),
    ...(env.STUNTMAN_X402_FACILITATOR_KEY ? { facilitatorKey: env.STUNTMAN_X402_FACILITATOR_KEY.trim() } : {}),
  };
}

export interface SaleResponse {
  status: number;
  headers?: Record<string, string>;
  body: unknown;
}

const BAZAAR_SCHEMA = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  type: 'object',
  properties: {
    input: { type: 'object', properties: { type: { const: 'http' }, method: { const: 'GET' }, queryParams: { type: 'object' } }, required: ['type', 'method'] },
    output: { type: 'object' },
  },
  required: ['input'],
};

/** How many witnessed takes this agent has prepaid in USDG. */
export async function prepaidTakes(env: WitnessEnv, address: string): Promise<number> {
  return Number((await env.kv.cmd<string | null>('GET', `w:prepaid:${address.toLowerCase()}`)) ?? '0');
}

export async function buyTakes(env: WitnessEnv, sale: SaleConfig | null, query: Record<string, unknown>, headers: Record<string, string | string[] | undefined>, fetcher: typeof fetch = fetch): Promise<SaleResponse> {
  if (!sale) return { status: 503, body: { error: 'Buying witnessed takes over x402 is not open on this server yet.' } };
  const address = String(query.address ?? '').trim();
  if (!isAddress(address)) return { status: 400, body: { error: 'address must be the agent address whose record gets the takes.' } };
  const account = address.toLowerCase();
  if (!(await env.kv.cmd<string | null>('HGET', `w:agent:${account}`, 'account'))) return { status: 404, body: { error: 'No witnessed agent has this address. Run "stuntman witness" first.' } };
  const takes = query.takes === undefined || query.takes === '' ? 100 : Number(query.takes);
  if (!Number.isInteger(takes) || takes < MIN_TAKES || takes > MAX_TAKES) return { status: 400, body: { error: `takes must be a whole number from ${MIN_TAKES} to ${MAX_TAKES}.` } };

  const requirement = usdgRequirement(sale.pricePerTake * BigInt(takes), sale.payTo, 300);
  // No secret in the URL: takes are bought for an address, so a listing can show it.
  const url = `${env.baseUrl}/api/witness/buy?address=${getAddress(address)}&takes=${takes}`;
  const pr: PaymentRequired = {
    x402Version: 2,
    error: 'PAYMENT-SIGNATURE header is required',
    resource: { url, description: `${takes} witnessed practice takes for an AI trading agent on Stuntman (Robinhood Chain)`, mimeType: 'application/json', serviceName: 'Stuntman', tags: ['ai-agents', 'trading', 'practice', 'robinhood-chain'] },
    accepts: [requirement],
    extensions: {
      bazaar: {
        info: {
          input: { type: 'http', method: 'GET', queryParams: { address: '0x... (the agent address)', takes: String(takes) } },
          output: { type: 'json', example: { address: getAddress(address), takes_added: takes, prepaid_takes: takes, transaction: '0x...' } },
        },
        schema: BAZAAR_SCHEMA,
      },
    },
  };
  const payment = readPayment(headers);
  if (!payment) return paymentRequiredResponse(pr);
  if ('error' in payment) return { status: 400, body: { error: payment.error } };
  const problem = await checkPayment(payment, requirement);
  if (problem) return paymentRequiredResponse({ ...pr, error: problem });

  // One payment, one purchase: hold the nonce before settling.
  const nonceKey = `w:x402:${payment.authorization.from.toLowerCase()}:${payment.authorization.nonce.toLowerCase()}`;
  if ((await env.kv.cmd<string | null>('SET', nonceKey, 'pending', 'NX', 'EX', 86_400)) !== 'OK') return paymentRequiredResponse({ ...pr, error: 'This payment was already used.' });

  const paymentPayload = payment.version === 2 ? payment.raw : { x402Version: 2, accepted: requirement, payload: (payment.raw as { payload: unknown }).payload };
  const ask = async (path: 'verify' | 'settle') => {
    const res = await fetcher(`${sale.facilitator}/${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(sale.facilitatorKey ? { authorization: `Bearer ${sale.facilitatorKey}` } : {}) }, body: JSON.stringify({ x402Version: 2, paymentPayload, paymentRequirements: requirement }), signal: AbortSignal.timeout(30_000) });
    return (await res.json().catch(() => ({}))) as { isValid?: boolean; invalidReason?: string; invalidMessage?: string; success?: boolean; transaction?: string; errorReason?: string; errorMessage?: string; payer?: string };
  };
  try {
    const verified = await ask('verify');
    if (!verified.isValid) {
      await env.kv.cmd('DEL', nonceKey);
      return paymentRequiredResponse({ ...pr, error: `The facilitator refused the payment: ${verified.invalidMessage ?? verified.invalidReason ?? 'invalid'}.` });
    }
    const settled = await ask('settle');
    if (!settled.success) {
      if (settled.errorReason !== 'settlement_pending') await env.kv.cmd('DEL', nonceKey);
      const failed = paymentRequiredResponse({ ...pr, error: `Settlement failed: ${settled.errorMessage ?? settled.errorReason ?? 'unknown'}.` });
      return { ...failed, headers: { ...failed.headers, ...paymentResponseHeader(payment.version, { success: false, transaction: settled.transaction ?? '', payer: payment.authorization.from, errorReason: settled.errorReason ?? 'settlement_failed' }) } };
    }
    const prepaid = Number(await env.kv.cmd<number>('INCRBY', `w:prepaid:${account}`, takes));
    await env.kv.cmd('SET', nonceKey, settled.transaction ?? 'settled', 'EX', 86_400 * 30);
    await env.kv.cmd('RPUSH', 'w:x402:sales', JSON.stringify({ address: account, takes, amount: requirement.amount, transaction: settled.transaction, payer: payment.authorization.from.toLowerCase(), at: new Date().toISOString() }));
    return {
      status: 200,
      headers: paymentResponseHeader(payment.version, { success: true, transaction: settled.transaction ?? '', payer: getAddress(payment.authorization.from) }),
      body: { address: getAddress(address), takes_added: takes, prepaid_takes: prepaid, paid: `${usd(BigInt(requirement.amount))} USDG`, transaction: settled.transaction },
    };
  } catch (e) {
    await env.kv.cmd('DEL', nonceKey);
    return { status: 502, body: { error: `Could not reach the facilitator: ${(e as Error).message}. Nothing was paid.` } };
  }
}
