// x402 payments, practiced: the demo endpoint, real services' terms, and the checks
// a facilitator makes, settled with practice USDG through USDG's transferWithAuthorization.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { parseEther } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { startAnvil, setupMarket, practiceHome, freePort } from './helpers.mjs';

const { saveConfig } = await import('../dist/config.js');
const { createEngine, fund } = await import('../dist/engine.js');
const { startProxy } = await import('../dist/proxy.js');
const { readTakes } = await import('../dist/store.js');
const { DEMO_PAY_TO, publicHttpsUrl } = await import('../dist/partners/x402.js');
const { practiceFetch, practiceUrl } = await import('../dist/x402-client.js');

const USDG = '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168';
const MERCHANT = '0x000000000000000000000000000000000000cafe';
const b64 = (v) => Buffer.from(JSON.stringify(v)).toString('base64');
const unb64 = (s) => JSON.parse(Buffer.from(s, 'base64').toString());

describe('x402 practice', () => {
  let anvil, ctx, engine, proxy, base, agent, realFetch, seen;

  const sign = async (requirement, over = {}, signer = agent) => {
    const now = Math.floor(Date.now() / 1000);
    const authorization = { from: agent.address, to: requirement.payTo, value: requirement.amount, validAfter: String(now - 60), validBefore: String(now + 100), nonce: `0x${randomBytes(32).toString('hex')}`, ...over };
    const signature = await signer.signTypedData({
      domain: { name: 'Global Dollar', version: '1', chainId: 4663, verifyingContract: USDG },
      types: { TransferWithAuthorization: [{ name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' }] },
      primaryType: 'TransferWithAuthorization',
      message: { ...authorization, value: BigInt(authorization.value), validAfter: BigInt(authorization.validAfter), validBefore: BigInt(authorization.validBefore) },
    });
    return { x402Version: 2, accepted: requirement, payload: { signature, authorization } };
  };
  const get = (path, headers = {}) => fetch(`${base}${path}`, { headers });
  const terms = async (path) => unb64((await get(path)).headers.get('payment-required'));

  before(async () => {
    anvil = await startAnvil();
    await setupMarket(anvil.url);
    ctx = practiceHome(anvil.url);
    process.env.STUNTMAN_HOME = ctx.home;
    saveConfig(ctx.config);
    engine = await createEngine(ctx.config);
    await fund(engine, 'ETH', parseEther('0.05'));
    agent = privateKeyToAccount(ctx.key);
    const port = await freePort();
    proxy = await startProxy(engine, { port });
    base = `http://127.0.0.1:${port}`;
    // Stand-ins for real x402 services, reached over "https".
    seen = [];
    realFetch = globalThis.fetch;
    globalThis.fetch = async (input, init = {}) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!url.startsWith('https://')) return realFetch(input, init);
      seen.push({ url, headers: init.headers ?? {} });
      const u = new URL(url);
      if (u.host === 'paid.example.com') {
        const pr = { x402Version: 2, resource: { url, description: 'Premium data' }, accepts: [
          { scheme: 'exact', network: 'eip155:8453', amount: '50000', asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', payTo: MERCHANT, maxTimeoutSeconds: 60, extra: { name: 'USD Coin', version: '2' } },
          { scheme: 'exact', network: 'eip155:4663', amount: '50000', asset: USDG, payTo: MERCHANT, maxTimeoutSeconds: 60, extra: { name: 'Global Dollar', version: '1' } },
        ] };
        return new Response('{}', { status: 402, headers: { 'payment-required': b64(pr), 'content-type': 'application/json' } });
      }
      if (u.host === 'base-only.example.com') return new Response(JSON.stringify({ x402Version: 1, accepts: [{ scheme: 'exact', network: 'base', maxAmountRequired: '1000', asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', payTo: MERCHANT }] }), { status: 402 });
      if (u.host === 'free.example.com') return new Response('free data', { status: 200, headers: { 'content-type': 'text/plain' } });
      return new Response('not found', { status: 404 });
    };
  });

  after(() => {
    globalThis.fetch = realFetch;
    proxy?.close();
    anvil?.stop();
    ctx?.cleanup();
  });

  it('answers 402 with the demo terms, v2 header and v1 body', async () => {
    const res = await get('/x402/demo');
    assert.equal(res.status, 402);
    const pr = unb64(res.headers.get('payment-required'));
    assert.equal(pr.x402Version, 2);
    const { payTo, ...rest } = pr.accepts[0];
    assert.equal(payTo.toLowerCase(), DEMO_PAY_TO.toLowerCase());
    assert.deepEqual(rest, { scheme: 'exact', network: 'eip155:4663', amount: '10000', asset: USDG, maxTimeoutSeconds: 120, extra: { name: 'Global Dollar', version: '1', assetTransferMethod: 'eip3009' } });
    const body = await res.json();
    assert.equal(body.x402Version, 1);
    assert.equal(body.accepts[0].network, 'robinhood');
    assert.equal(body.accepts[0].maxAmountRequired, '10000');
  });

  it('fails settlement plainly when the agent has no practice USDG', async () => {
    const pr = await terms('/x402/demo');
    const res = await get('/x402/demo', { 'payment-signature': b64(await sign(pr.accepts[0])) });
    assert.equal(res.status, 402);
    assert.match(unb64(res.headers.get('payment-required')).error, /Settlement failed: .*insufficient balance/);
    assert.equal(unb64(res.headers.get('payment-response')).success, false);
    assert.notEqual(readTakes().at(-1).status, 'filled');
  });

  it('pays the demo in practice, as a take, and refuses the same payment twice', async () => {
    await fund(engine, USDG, 5_000_000n);
    const pr = await terms('/x402/demo');
    const payment = await sign(pr.accepts[0]);
    const res = await get('/x402/demo', { 'payment-signature': b64(payment) });
    assert.equal(res.status, 200, JSON.stringify(unb64(res.headers.get('payment-required') ?? b64({}))));
    const receipt = unb64(res.headers.get('payment-response'));
    assert.equal(receipt.success, true);
    assert.equal(receipt.network, 'eip155:4663');
    const take = readTakes().at(-1);
    assert.equal(take.status, 'filled');
    assert.equal(receipt.transaction, take.txHash);
    const body = await res.json();
    assert.equal(body.practice, true);
    assert.equal(body.paid, '0.01 USDG');
    const again = await get('/x402/demo', { 'payment-signature': b64(payment) });
    assert.equal(again.status, 402);
    assert.match(unb64(again.headers.get('payment-required')).error, /already used/);
  });

  it('checks a payment like a facilitator would', async () => {
    const pr = await terms('/x402/demo');
    const r = pr.accepts[0];
    const now = Math.floor(Date.now() / 1000);
    const cases = [
      [await sign(r, { value: '5000' }), /costs 0\.01 USDG/],
      [await sign(r, { value: '20000' }), /more than the 0\.01 USDG/],
      [await sign(r, { to: MERCHANT }), /goes to .* but this resource is paid to/],
      [await sign(r, { validBefore: String(now - 5) }), /expired/],
      [await sign(r, { validBefore: String(now + 3600) }), /longer than this resource allows/],
      [await sign(r, {}, privateKeyToAccount(`0x${'3'.repeat(64)}`)), /signature was not made by/],
      [{ ...(await sign(r)), accepted: { ...r, network: 'eip155:8453' } }, /is for eip155:8453/],
    ];
    const before = readTakes().length;
    for (const [payment, want] of cases) {
      const res = await get('/x402/demo', { 'payment-signature': b64(payment) });
      assert.equal(res.status, 402);
      assert.match(unb64(res.headers.get('payment-required')).error, want);
    }
    assert.equal(readTakes().length, before, 'nothing settled');
    assert.equal((await get('/x402/demo', { 'payment-signature': 'not base64 json' })).status, 400);
  });

  it('takes v1 clients too (X-PAYMENT and X-PAYMENT-RESPONSE)', async () => {
    const body = await (await get('/x402/demo')).json();
    const r = body.accepts[0];
    const signed = await sign({ payTo: r.payTo, amount: r.maxAmountRequired });
    const res = await get('/x402/demo', { 'x-payment': b64({ x402Version: 1, scheme: 'exact', network: 'robinhood', payload: signed.payload }) });
    assert.equal(res.status, 200);
    assert.equal(unb64(res.headers.get('x-payment-response')).success, true);
  });

  it("uses a real service's own terms, pays in practice, and never forwards the agent's keys", async () => {
    seen.length = 0;
    const pr = await terms('/x402/https://paid.example.com/data?x=1');
    assert.deepEqual(pr.accepts.map((a) => a.network), ['eip155:4663'], 'only the Robinhood Chain USDG option');
    assert.equal(pr.accepts[0].amount, '50000');
    assert.equal(pr.resource.url, 'https://paid.example.com/data?x=1');
    const payment = await sign(pr.accepts[0]);
    const res = await get('/x402/https://paid.example.com/data?x=1', { 'payment-signature': b64(payment), authorization: 'Bearer agent-secret' });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.match(body.note, /real service was not paid/);
    assert.equal(body.paid.toLowerCase(), `0.05 usdg to ${MERCHANT}`);
    for (const s of seen) {
      const h = JSON.stringify(s.headers).toLowerCase();
      assert.ok(!h.includes('agent-secret') && !h.includes('payment-signature'), 'no keys or payments reach the service');
    }
  });

  it('passes free answers through and refuses services that take no Robinhood Chain USDG', async () => {
    const free = await get('/x402/https://free.example.com/thing');
    assert.equal(free.status, 200);
    assert.equal(await free.text(), 'free data');
    const other = await get('/x402/https://base-only.example.com/x');
    assert.equal(other.status, 402);
    assert.match((await other.json()).error, /doesn't take USDG on Robinhood Chain.*base/);
    assert.equal((await get('/x402/http://127.0.0.1:9/x')).status, 400);
  });

  it('only reaches public https services', () => {
    for (const bad of ['http://example.com', 'https://localhost/x', 'https://127.0.0.1/x', 'https://10.0.0.2/x', 'https://192.168.1.1/x', 'https://169.254.169.254/latest', 'https://box.internal/x', 'https://user:pw@example.com/']) assert.equal(publicHttpsUrl(bad), null, bad);
    assert.equal(publicHttpsUrl('https:/api.example.com/x?y=1').toString(), 'https://api.example.com/x?y=1');
  });

  it('points x402 clients at the gateway', async () => {
    assert.equal(practiceUrl('https://api.example.com/a', 'http://127.0.0.1:8545/'), 'http://127.0.0.1:8545/x402/https://api.example.com/a');
    const calls = [];
    const f = practiceFetch(async (u) => (calls.push(String(u instanceof Request ? u.url : u)), new Response('ok')), 'http://127.0.0.1:8545');
    await f('https://api.example.com/a');
    await f('http://127.0.0.1:3000/local');
    assert.deepEqual(calls, ['http://127.0.0.1:8545/x402/https://api.example.com/a', 'http://127.0.0.1:3000/local']);
  });
});

const { memoryKV } = await import('../dist/kv.js');
const { buyTakes, saleConfig, prepaidTakes, DEFAULT_FACILITATOR } = await import('../dist/x402-sale.js');

describe('witnessed takes sold over x402', () => {
  const buyer = privateKeyToAccount(`0x${'4'.repeat(64)}`);
  const AGENT = '0x1111111111111111111111111111111111111111';
  const PAY_TO = '0x2222222222222222222222222222222222222222';

  const payFor = async (requirement, over = {}) => {
    const now = Math.floor(Date.now() / 1000);
    const authorization = { from: buyer.address, to: requirement.payTo, value: requirement.amount, validAfter: String(now - 60), validBefore: String(now + 200), nonce: `0x${randomBytes(32).toString('hex')}`, ...over };
    const signature = await buyer.signTypedData({
      domain: { name: 'Global Dollar', version: '1', chainId: 4663, verifyingContract: USDG },
      types: { TransferWithAuthorization: [{ name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' }] },
      primaryType: 'TransferWithAuthorization',
      message: { ...authorization, value: BigInt(authorization.value), validAfter: BigInt(authorization.validAfter), validBefore: BigInt(authorization.validBefore) },
    });
    return b64({ x402Version: 2, accepted: requirement, payload: { signature, authorization } });
  };

  it('is off until a payee is set, and reads its settings', () => {
    assert.equal(saleConfig({}), null);
    const sale = saleConfig({ STUNTMAN_X402_PAY_TO: PAY_TO, STUNTMAN_X402_TAKE_PRICE: '20000' });
    assert.equal(sale.pricePerTake, 20000n);
    assert.equal(sale.facilitator, DEFAULT_FACILITATOR);
  });

  it('sells takes for an agent address, through the facilitator, once per payment', async () => {
    const env = { kv: memoryKV(), baseUrl: 'https://stuntman.test' };
    await env.kv.cmd('HSET', `w:agent:${AGENT}`, 'account', AGENT);
    const sale = saleConfig({ STUNTMAN_X402_PAY_TO: PAY_TO });
    const asked = [];
    const facilitator = async (url, init) => {
      asked.push({ url, body: JSON.parse(init.body) });
      return new Response(JSON.stringify(url.endsWith('/verify') ? { isValid: true, payer: buyer.address } : { success: true, transaction: `0x${'ab'.repeat(32)}`, network: 'eip155:4663', payer: buyer.address }));
    };
    assert.equal((await buyTakes(env, null, { address: AGENT }, {})).status, 503);
    assert.equal((await buyTakes(env, sale, { address: '0x3333333333333333333333333333333333333333' }, {})).status, 404);
    assert.equal((await buyTakes(env, sale, { address: AGENT, takes: '5' }, {})).status, 400);

    const first = await buyTakes(env, sale, { address: AGENT, takes: '100' }, {}, facilitator);
    assert.equal(first.status, 402);
    const pr = unb64(first.headers['PAYMENT-REQUIRED']);
    assert.equal(pr.accepts[0].amount, '1000000', '100 takes at 0.01 USDG');
    assert.equal(pr.accepts[0].payTo.toLowerCase(), PAY_TO);
    assert.equal(pr.resource.serviceName, 'Stuntman');
    assert.ok(pr.extensions.bazaar.info.input.queryParams, 'discoverable');
    assert.ok(!pr.resource.url.includes('key='), 'no secret in the listed URL');

    const header = await payFor(pr.accepts[0]);
    const paid = await buyTakes(env, sale, { address: AGENT, takes: '100' }, { 'payment-signature': header }, facilitator);
    assert.equal(paid.status, 200, JSON.stringify(paid.body));
    assert.equal(paid.body.prepaid_takes, 100);
    assert.equal(unb64(paid.headers['PAYMENT-RESPONSE']).success, true);
    assert.deepEqual(asked.map((a) => a.url), [`${DEFAULT_FACILITATOR}/verify`, `${DEFAULT_FACILITATOR}/settle`]);
    assert.equal(asked[1].body.paymentRequirements.amount, '1000000');
    assert.equal(await prepaidTakes(env, AGENT), 100);

    const twice = await buyTakes(env, sale, { address: AGENT, takes: '100' }, { 'payment-signature': header }, facilitator);
    assert.equal(twice.status, 402);
    assert.match(unb64(twice.headers['PAYMENT-REQUIRED']).error, /already used/);
    const cheap = await buyTakes(env, sale, { address: AGENT, takes: '100' }, { 'payment-signature': await payFor(pr.accepts[0], { value: '1' }) }, facilitator);
    assert.match(unb64(cheap.headers['PAYMENT-REQUIRED']).error, /costs 1 USDG/);
    assert.equal(asked.length, 2, 'bad payments never reach the facilitator');

    const refused = async (url) => new Response(JSON.stringify(url.endsWith('/verify') ? { isValid: false, invalidReason: 'insufficient_funds' } : {}));
    const no = await buyTakes(env, sale, { address: AGENT, takes: '10' }, { 'payment-signature': await payFor({ ...pr.accepts[0], amount: '100000' }) }, refused);
    assert.match(unb64(no.headers['PAYMENT-REQUIRED']).error, /facilitator refused the payment: insufficient_funds/);
    assert.equal(await prepaidTakes(env, AGENT), 100);
  });
});
