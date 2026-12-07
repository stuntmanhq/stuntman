// Attesta GPU rentals. Offers and prices are real; launches and the Bull stream
// payments behind them are practiced, never sent to Attesta.
import { encodeAbiParameters, keccak256 } from 'viem';
import { DEFAULT_PORT } from '../config.js';
import { lower } from '../chain.js';
import { ATTESTA_URL, BULL_URL, PRACTICE_EXECUTOR, emptyBook, handleAttesta, localAttestaContext, type AttestaBook, type AttestaContext } from '../attesta.js';
import { BULL_STREAMS, USDG, decodeCreateStream, usdg } from '../bull.js';
import type { PartnerAdapter, PartnerContext } from '../partner.js';

function context(ctx: PartnerContext): AttestaContext {
  if (ctx.kind === 'local') return localAttestaContext(ctx.engine);
  const key = `w:attesta:${ctx.account}`;
  return {
    account: ctx.account,
    chainId: ctx.chainId,
    async readBook() {
      const raw = await ctx.kv.cmd<string | null>('GET', key);
      return raw ? { ...emptyBook(), ...(JSON.parse(raw) as AttestaBook) } : emptyBook();
    },
    async writeBook(book) {
      await ctx.kv.cmd('SET', key, JSON.stringify(book));
    },
    takes: (hashes) => ctx.takes(hashes),
    credit: (raw) => ctx.fund(USDG, raw),
    fetcher: ctx.fetcher,
  };
}

// The embed's practice renter: a fixed address with no real funds.
const EMBED_ACCOUNT = '0x5354554e544d414e0000000000000000000e3bed';
const EMBED_PROVIDER = '0x5354554e544d414e000000000000000000000909';
const usdgSlot = (holder: string) => keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [holder as `0x${string}`, 1n]));
const word = (v: bigint) => `0x${v.toString(16).padStart(64, '0')}`;

export const attesta: PartnerAdapter = {
  id: 'attesta',
  name: 'Attesta GPU rentals',
  mount: '/attesta',
  get realApi() {
    return (process.env.STUNTMAN_ATTESTA_URL ?? ATTESTA_URL).replace(/\/$/, '');
  },
  real: 'GPU offers, prices and availability come from the Attesta API, and the Bull stream steps come from Bull.',
  practiced: 'Sign-in, launches and the USDG Bull streams that pay for them. Nothing is rented or paid.',
  passthrough: (method) => method === 'GET',
  handle: (ctx, req) => handleAttesta(context(ctx), req.method, req.path, req.query, req.headers, req.method === 'GET' ? undefined : req.body),
  connectLines: (rpc, cli) =>
    [
      '# Attesta GPU rentals: launches and Bull stream payments are practiced, never sent to Attesta.',
      `# Local practice: run "${rpc}", then point the agent at:`,
      `#   Attesta base URL   http://127.0.0.1:${DEFAULT_PORT}/attesta`,
      `#   RPC for the Bull steps   http://127.0.0.1:${DEFAULT_PORT}`,
      `# Witnessed: run "${cli} witness" and use <endpoint>/attesta as the base URL, <endpoint> as the RPC.`,
      '',
      '# Sign in through the practice API (POST /v1/auth/challenge, then /v1/auth/login) for a practice key.',
      '# Your real Attesta key is never needed. Give the practice account ETH and USDG with "stuntman fund".',
    ].join('\n'),
  describeTake(take) {
    if (take.status !== 'filled' || /attesta/i.test(take.summary)) return null;
    const call = decodeCreateStream(take.request.to, take.request.data);
    if (!call || lower(call.arbiter) !== lower(PRACTICE_EXECUTOR) || lower(call.asset) !== USDG) return null;
    return `Opened a ${usdg(call.amount)} USDG Bull stream to Attesta`;
  },
  corsHeaders: ['idempotency-key'],
  contract: {
    reads: ['/v1/offers'],
    writes: [
      { method: 'POST', path: '/v1/auth/login', body: { address: '0x0000000000000000000000000000000000000001' } },
      { method: 'POST', path: '/v1/jobs', body: { offer_id: 'any' } },
    ],
  },
  internalError: (message) => ({ error: { code: 'internal', message } }),
  collaboration: 'Built with the Attesta team.',
  async embed(fetcher = fetch) {
    // Real stream steps from Bull for a practice renter, simulated in the browser.
    const bull = (process.env.STUNTMAN_BULL_URL ?? BULL_URL).replace(/\/$/, '');
    const res = await fetcher(`${bull}/api/v1/streams`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'user-agent': 'stuntman-embed' },
      body: JSON.stringify({ chain: 'robinhood', payer: EMBED_ACCOUNT, payee: EMBED_PROVIDER, arbiter: PRACTICE_EXECUTOR, amount: '5', token: 'usdg', durationSeconds: 3600 }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`Bull answered ${res.status}`);
    const { steps } = (await res.json()) as { steps: { name: string; transaction: { to: string; data: string; value: string | number } }[] };
    const calls = steps.map((s) => ({ from: EMBED_ACCOUNT, to: s.transaction.to, data: s.transaction.data, value: `0x${BigInt(s.transaction.value ?? 0).toString(16)}` }));
    if (!calls.some((c) => lower(c.to) === BULL_STREAMS)) throw new Error('Bull returned no createStream step');
    const funded = (raw: bigint) => ({ [EMBED_ACCOUNT]: { balance: word(10n ** 17n) }, [USDG]: { stateDiff: { [usdgSlot(EMBED_ACCOUNT)]: word(raw) } } });
    return {
      intro: 'An agent rents a GPU on Attesta and pays with a 5 USDG Bull stream over an hour. The stream steps come from Bull; each run is simulated at the latest block from your browser, with practice USDG. Nothing is rented or paid.',
      account: EMBED_ACCOUNT,
      steps: [
        { label: 'Pay for an hour of GPU time: a 5 USDG Bull stream to the provider', calls, overrides: funded(10_000_000n) },
        { label: 'The same rental with only 1 USDG in the wallet', calls, overrides: funded(1_000_000n) },
      ],
    };
  },
};

