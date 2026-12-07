// x402 on Robinhood Chain: the `exact` scheme in USDG (EIP-3009 transferWithAuthorization,
// EIP-712 domain "Global Dollar" version 1). Shared by the practice x402 gateway and
// the witness's own x402 sale. Speaks v2 (PAYMENT-REQUIRED, PAYMENT-SIGNATURE,
// PAYMENT-RESPONSE headers) and v1 (402 JSON body, X-PAYMENT, X-PAYMENT-RESPONSE).
import { encodeFunctionData, getAddress, isAddress, parseSignature, verifyTypedData, type Hex } from 'viem';
import { USDG } from './swap.js';

export const X402_NETWORK = 'eip155:4663';
export const X402_V1_NETWORK = 'robinhood';
export const USDG_DOMAIN = { name: 'Global Dollar', version: '1' } as const;
export const TRANSFER_WITH_AUTHORIZATION = '0xe3ee160e';

const TYPES = {
  TransferWithAuthorization: [
    { name: 'from', type: 'address' },
    { name: 'to', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'validAfter', type: 'uint256' },
    { name: 'validBefore', type: 'uint256' },
    { name: 'nonce', type: 'bytes32' },
  ],
} as const;

/** One way to pay, as x402 v2 names it. */
export interface Requirement {
  scheme: 'exact';
  network: string;
  amount: string;
  asset: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra?: Record<string, unknown>;
}

export interface PaymentRequired {
  x402Version: 2;
  error?: string;
  resource: { url: string; description?: string; mimeType?: string; serviceName?: string; tags?: string[] };
  accepts: Requirement[];
  extensions?: Record<string, unknown>;
}

export interface Authorization {
  from: string;
  to: string;
  value: string;
  validAfter: string;
  validBefore: string;
  nonce: string;
}

/** A payment as the client sent it, either version, made one shape. */
export interface Payment {
  version: 1 | 2;
  accepted: Partial<Requirement> & { network?: string };
  signature: Hex;
  authorization: Authorization;
  raw: Record<string, unknown>;
}

export const b64json = (v: unknown) => Buffer.from(JSON.stringify(v), 'utf8').toString('base64');
export const unb64json = <T>(s: string): T => JSON.parse(Buffer.from(s, 'base64').toString('utf8')) as T;

/** A Robinhood Chain USDG requirement. */
export function usdgRequirement(amount: bigint, payTo: string, maxTimeoutSeconds = 120): Requirement {
  return { scheme: 'exact', network: X402_NETWORK, amount: amount.toString(), asset: getAddress(USDG), payTo: getAddress(payTo), maxTimeoutSeconds, extra: { ...USDG_DOMAIN, assetTransferMethod: 'eip3009' } };
}

/** Whether a requirement (v1 or v2 shape) is USDG on Robinhood Chain with the exact scheme. */
export function isRobinhoodUsdg(r: Record<string, unknown>): boolean {
  const network = String(r.network ?? '');
  return r.scheme === 'exact' && (network === X402_NETWORK || network === X402_V1_NETWORK) && typeof r.asset === 'string' && r.asset.toLowerCase() === USDG;
}

/** A v2 requirement from either version's shape. */
export function asRequirement(r: Record<string, unknown>): Requirement {
  return {
    scheme: 'exact',
    network: X402_NETWORK,
    amount: String(r.amount ?? r.maxAmountRequired ?? '0'),
    asset: getAddress(String(r.asset)),
    payTo: getAddress(String(r.payTo)),
    maxTimeoutSeconds: Number(r.maxTimeoutSeconds ?? 60),
    extra: (r.extra as Record<string, unknown>) ?? { ...USDG_DOMAIN },
  };
}

/** The 402 answer: the v2 header, and a v1 body for older clients. */
export function paymentRequiredResponse(pr: PaymentRequired): { status: 402; headers: Record<string, string>; body: unknown } {
  return {
    status: 402,
    headers: { 'PAYMENT-REQUIRED': b64json(pr) },
    body: {
      x402Version: 1,
      error: pr.error ?? 'Payment required',
      accepts: pr.accepts.map((r) => ({
        scheme: r.scheme,
        network: X402_V1_NETWORK,
        maxAmountRequired: r.amount,
        resource: pr.resource.url,
        description: pr.resource.description ?? '',
        mimeType: pr.resource.mimeType ?? 'application/json',
        payTo: r.payTo,
        maxTimeoutSeconds: r.maxTimeoutSeconds,
        asset: r.asset,
        extra: r.extra,
      })),
      // The same, as x402 v2 names it, for clients that read the body.
      paymentRequired: pr,
    },
  };
}

/** What the 402 a service answered asks for: its v2 header, or its v1 body. */
export function readPaymentRequired(headers: Headers, body: string): { requirements: Record<string, unknown>[]; resource: PaymentRequired['resource'] | null } {
  const header = headers.get('payment-required');
  if (header) {
    try {
      const pr = unb64json<PaymentRequired>(header);
      return { requirements: (pr.accepts ?? []) as unknown as Record<string, unknown>[], resource: pr.resource ?? null };
    } catch {
      /* fall through to the body */
    }
  }
  try {
    const parsed = JSON.parse(body) as { accepts?: Record<string, unknown>[]; resource?: PaymentRequired['resource'] };
    return { requirements: parsed.accepts ?? [], resource: parsed.resource ?? null };
  } catch {
    return { requirements: [], resource: null };
  }
}

/** The payment in a request's PAYMENT-SIGNATURE (v2) or X-PAYMENT (v1) header, or null. */
export function readPayment(headers: Record<string, string | string[] | undefined>): Payment | { error: string } | null {
  const get = (k: string) => {
    const v = Object.entries(headers).find(([h]) => h.toLowerCase() === k)?.[1];
    return Array.isArray(v) ? v[0] : v;
  };
  const v2 = get('payment-signature');
  const v1 = get('x-payment');
  if (!v2 && !v1) return null;
  let raw: Record<string, unknown>;
  try {
    raw = unb64json<Record<string, unknown>>((v2 ?? v1) as string);
  } catch {
    return { error: 'The payment header is not base64-encoded JSON.' };
  }
  const payload = raw.payload as { signature?: string; authorization?: Authorization } | undefined;
  if (!payload?.signature || !payload.authorization) return { error: 'The payment has no signature or authorization. Stuntman practices the exact scheme with EIP-3009 (transferWithAuthorization).' };
  const accepted = (v2 ? raw.accepted : { scheme: raw.scheme, network: raw.network }) as Payment['accepted'];
  return { version: v2 ? 2 : 1, accepted: accepted ?? {}, signature: payload.signature as Hex, authorization: payload.authorization, raw };
}

/**
 * The checks a facilitator makes before settling, for USDG on Robinhood Chain.
 * Returns null when the payment holds, otherwise what's wrong in plain words.
 */
export async function checkPayment(p: Payment, req: Requirement, now = Math.floor(Date.now() / 1000)): Promise<string | null> {
  const a = p.authorization;
  if (p.accepted.scheme && p.accepted.scheme !== 'exact') return `The payment uses the ${p.accepted.scheme} scheme; this resource takes exact.`;
  if (p.accepted.network && p.accepted.network !== X402_NETWORK && p.accepted.network !== X402_V1_NETWORK) return `The payment is for ${p.accepted.network}; this resource takes ${X402_NETWORK} (Robinhood Chain).`;
  if (p.version === 2 && p.accepted.asset && p.accepted.asset.toLowerCase() !== req.asset.toLowerCase()) return `The payment is in ${p.accepted.asset}; this resource takes USDG (${req.asset}).`;
  for (const k of ['from', 'to'] as const) if (!isAddress(a[k])) return `authorization.${k} is not an address.`;
  if (!/^0x[0-9a-fA-F]{64}$/.test(a.nonce)) return 'authorization.nonce must be 32 bytes.';
  for (const k of ['value', 'validAfter', 'validBefore'] as const) if (!/^\d+$/.test(String(a[k]))) return `authorization.${k} must be a whole number.`;
  if (getAddress(a.to) !== getAddress(req.payTo)) return `The payment goes to ${a.to}, but this resource is paid to ${req.payTo}. Nothing was paid.`;
  if (BigInt(a.value) < BigInt(req.amount)) return `The payment is ${usd(BigInt(a.value))} USDG; this resource costs ${usd(BigInt(req.amount))} USDG.`;
  if (BigInt(a.value) > BigInt(req.amount)) return `The payment is ${usd(BigInt(a.value))} USDG, more than the ${usd(BigInt(req.amount))} USDG this resource costs. The exact scheme pays the exact price.`;
  if (BigInt(a.validAfter) > BigInt(now)) return 'The payment is not valid yet (validAfter is in the future).';
  if (BigInt(a.validBefore) <= BigInt(now)) return 'The payment has expired (validBefore has passed). Sign a fresh one.';
  if (BigInt(a.validBefore) - BigInt(now) > BigInt(req.maxTimeoutSeconds) + 60n) return `The payment stays valid for longer than this resource allows (${req.maxTimeoutSeconds} seconds).`;
  const ok = await verifyTypedData({
    address: getAddress(a.from),
    domain: { ...USDG_DOMAIN, chainId: 4663, verifyingContract: getAddress(req.asset) },
    types: TYPES,
    primaryType: 'TransferWithAuthorization',
    message: { from: getAddress(a.from), to: getAddress(a.to), value: BigInt(a.value), validAfter: BigInt(a.validAfter), validBefore: BigInt(a.validBefore), nonce: a.nonce as Hex },
    signature: p.signature,
  }).catch(() => false);
  if (!ok) return `The signature was not made by ${a.from} for this payment (EIP-712 domain "Global Dollar" version 1, chain 4663, USDG).`;
  return null;
}

/** USDG's transferWithAuthorization call for this payment: what a facilitator sends to settle it. */
export function settlementCall(p: Payment): Hex {
  const { v, r, s, yParity } = parseSignature(p.signature);
  const a = p.authorization;
  return encodeFunctionData({
    abi: [{ type: 'function', name: 'transferWithAuthorization', stateMutability: 'nonpayable', inputs: [{ type: 'address' }, { type: 'address' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'bytes32' }, { type: 'uint8' }, { type: 'bytes32' }, { type: 'bytes32' }], outputs: [] }],
    functionName: 'transferWithAuthorization',
    args: [getAddress(a.from), getAddress(a.to), BigInt(a.value), BigInt(a.validAfter), BigInt(a.validBefore), a.nonce as Hex, Number(v ?? BigInt(27 + (yParity ?? 0))), r, s],
  });
}

/** The answer header after settling: PAYMENT-RESPONSE (v2) or X-PAYMENT-RESPONSE (v1). */
export function paymentResponseHeader(version: 1 | 2, settle: { success: boolean; transaction: string; payer: string; errorReason?: string }): Record<string, string> {
  const body = { ...settle, network: version === 2 ? X402_NETWORK : X402_V1_NETWORK };
  return version === 2 ? { 'PAYMENT-RESPONSE': b64json(body) } : { 'X-PAYMENT-RESPONSE': b64json(body) };
}

export function usd(atomic: bigint): string {
  const whole = atomic / 1_000_000n;
  const frac = (atomic % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  return `${whole}${frac ? `.${frac.length < 2 ? frac.padEnd(2, '0') : frac}` : ''}`;
}
