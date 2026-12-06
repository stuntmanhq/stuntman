// Attesta GPU rentals in practice: an agent signs in, quotes, launches and funds
// the Bull streams through Stuntman. Stand-ins serve the Attesta catalog and
// Bull's stream builder; USDG and Bull Streams stand-ins sit at their real
// addresses on a local chain. Nothing that spends may reach Attesta.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createPublicClient, createWalletClient, encodeFunctionData, http as viemHttp, parseAbi, parseEther, pad, toHex, concat } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { startAnvil, deployFixtures, practiceHome, freePort, chain } from './helpers.mjs';

const { saveConfig } = await import('../dist/config.js');
const { createEngine, fund } = await import('../dist/engine.js');
const { startProxy } = await import('../dist/proxy.js');
const { readTakes } = await import('../dist/store.js');
const { BULL_STREAMS, USDG, streamsCreated } = await import('../dist/bull.js');
const W = await import('../dist/witness.js');
const { memoryKV } = await import('../dist/kv.js');
const { LAUNCH } = await import('../dist/launch.js');

const ERC20 = parseAbi(['function approve(address,uint256) returns (bool)', 'function balanceOf(address) view returns (uint256)']);

const anvil = await startAnvil();
const fx = await deployFixtures(anvil.url);
await fx.pub.request({ method: 'anvil_setCode', params: [USDG, fx.c.TestUSDG.runtime] });
await fx.pub.request({ method: 'anvil_setCode', params: [BULL_STREAMS, fx.c.TestBullStreams.runtime] });
const real = createPublicClient({ chain, transport: viemHttp(anvil.url) });

const listen = async (handler) => {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => handler(req, body, (status, json) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(json))));
  });
  const port = await freePort();
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  return { server, url: `http://127.0.0.1:${port}` };
};

// Stand-in Attesta: catalog and quotes only. Anything else is a leak.
const upstream = { leaks: [], quotes: 0, auth: [] };
let qseq = 0;
const attesta = await listen((req, body, send) => {
  upstream.auth.push(req.headers.authorization);
  if (req.method === 'GET' && req.url === '/v1/health') return send(200, { status: 'ok', chainId: 4663 });
  if (req.method === 'GET' && req.url.startsWith('/v1/offers')) return send(200, { offers: [{ offer_id: 'prov_1:node_1', sku: 'H100', gpus: 1, usd_per_hour: '3' }] });
  if (req.method === 'POST' && req.url === '/v1/quotes') {
    upstream.quotes++;
    const q = JSON.parse(body);
    return send(201, {
      quote_id: `q_${++qseq}`,
      expires_at: new Date(Date.now() + 60_000).toISOString(),
      offer_id: 'prov_1:node_1',
      sku: q.sku,
      gpus: q.gpus,
      trust_class: q.trust_class,
      region: 'us-east',
      hours: q.hours,
      interval_minutes: 15,
      planned_intervals: q.hours * 4,
      line_items: { providerNetUsdg: '11.4', attestaFeeUsdg: '0.6', totalUsdg: '12', bullFeeEstimateUsd: '0.1' },
      max_exposure_usdg: '3.45',
    });
  }
  upstream.leaks.push(`${req.method} ${req.url}`);
  send(500, { error: { code: 'leak', message: 'practice must not reach Attesta for this' } });
});

// Stand-in Bull stream builder with the live createStream word layout.
const FEE_WEI = 10n ** 12n;
const bull = await listen((req, body, send) => {
  if (req.method !== 'POST' || req.url !== '/api/v1/streams') return send(404, {});
  const r = JSON.parse(body);
  const amountRaw = BigInt(Math.round(Number(r.amount) * 1e6));
  const expiry = BigInt(Math.floor(Date.now() / 1000) + 600);
  const w = (v) => pad(toHex(v), { size: 32 });
  const a = (addr) => pad(addr, { size: 32 });
  const data = concat(['0x7257808e', a(r.payee), a(r.arbiter), a(USDG), w(amountRaw), w(0n), w(BigInt(r.durationSeconds)), w(0x120n), w(FEE_WEI), w(expiry), w(65n), pad('0x11', { size: 96, dir: 'right' })]);
  send(200, {
    steps: [
      { name: 'approve', transaction: { chainId: 4663, from: r.payer, to: USDG, value: '0', data: encodeFunctionData({ abi: ERC20, functionName: 'approve', args: [BULL_STREAMS, amountRaw] }) } },
      { name: 'createStream', transaction: { chainId: 4663, from: r.payer, to: BULL_STREAMS, value: FEE_WEI.toString(), data } },
    ],
    amountRaw: amountRaw.toString(),
    feeUsd: '0.05',
    feeWei: FEE_WEI.toString(),
    quoteExpiresAt: Number(expiry),
  });
});
process.env.STUNTMAN_ATTESTA_URL = attesta.url;
process.env.STUNTMAN_BULL_URL = bull.url;

describe('Attesta practice API (local)', () => {
  let ctx, proxy, base, wallet, key, job;
  const call = async (method, path, body, extra = {}) => {
    const headers = { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}), ...extra };
    if (method === 'POST' && key && !('idempotency-key' in extra)) headers['idempotency-key'] = `k-${Math.random().toString(36).slice(2)}`;
    const res = await fetch(`${base}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json() };
  };
  const sendStep = async (step, gas) => {
    const hash = await wallet.sendTransaction({ to: step.transaction.to, data: step.transaction.data, value: BigInt(step.transaction.value ?? 0), ...(gas ? { gas } : {}) });
    return hash;
  };
  const fundStream = async (action) => {
    let streamHash;
    for (const step of action.steps) {
      const hash = await sendStep(step);
      if (step.name === 'createStream') streamHash = hash;
    }
    const take = readTakes().find((t) => t.txHash === streamHash);
    assert.equal(take.status, 'filled', take.reason);
    const [created] = streamsCreated(take.logs);
    return { hash: streamHash, id: created.id, take };
  };

  before(async () => {
    ctx = practiceHome(anvil.url);
    process.env.STUNTMAN_HOME = ctx.home;
    saveConfig(ctx.config);
    const engine = await createEngine(ctx.config);
    await fund(engine, 'ETH', parseEther('1'));
    await fund(engine, USDG, 100_000_000n);
    const port = await freePort();
    proxy = await startProxy(engine, { port });
    base = `http://127.0.0.1:${port}/attesta`;
    wallet = createWalletClient({ account: ctx.account, chain, transport: viemHttp(`http://127.0.0.1:${port}`) });
  });

  after(() => {
    proxy?.close();
    ctx?.cleanup();
  });

  it('passes catalog reads through and signs in with a practice key only', async () => {
    assert.equal((await call('GET', '/v1/offers?sku=H100')).body.offers[0].sku, 'H100');
    assert.equal((await call('GET', '/v1/health')).body.practice, true);
    const other = privateKeyToAccount(generatePrivateKey()).address;
    assert.equal((await call('POST', '/v1/auth/challenge', { wallet: other, role: 'buyer' })).status, 403);
    const ch = await call('POST', '/v1/auth/challenge', { wallet: ctx.account.address, role: 'buyer' });
    assert.match(ch.body.message, /Stuntman practice/);
    const login = await call('POST', '/v1/auth/login', { nonce: ch.body.nonce, signature: await ctx.account.signMessage({ message: ch.body.message }) });
    assert.equal(login.status, 201);
    assert.match(login.body.api_key, /^atk_practice_/);
    key = 'atk_live_abc';
    assert.equal((await call('GET', '/v1/jobs')).status, 401);
    key = login.body.api_key;
    assert.ok(upstream.auth.every((a) => a === undefined), 'no key was ever forwarded to Attesta');
  });

  it('launches a practice job from a real quote, with real-shaped Bull steps', async () => {
    const quote = await call('POST', '/v1/quotes', { sku: 'H100', gpus: 1, trust_class: 'aggregated', hours: 1 });
    assert.equal(quote.status, 201);
    assert.equal((await call('POST', '/v1/spend/preview', { action: 'launch', quote_id: quote.body.quote_id }, { 'idempotency-key': '' })).status, 400);
    const preview = await call('POST', '/v1/spend/preview', { action: 'launch', quote_id: quote.body.quote_id });
    assert.equal(preview.body.allowed, true, JSON.stringify(preview.body.denials));
    const launched = await call('POST', '/v1/jobs', { preview_id: preview.body.preview_id, quote_id: quote.body.quote_id, workload: { image: 'pytorch/pytorch:latest' } });
    assert.equal(launched.status, 201, JSON.stringify(launched.body));
    job = launched.body;
    assert.equal(job.practice, true);
    assert.deepEqual(job.next_actions.map((a) => a.stream_key), ['fee', 'slice:0']);
    assert.equal(job.next_actions[1].amount_usdg, '2.85');
    assert.equal((await call('POST', '/v1/jobs', { preview_id: preview.body.preview_id, quote_id: quote.body.quote_id })).status, 409);
  });

  it('funds both streams in practice and runs the job', async () => {
    const [feeAction, sliceAction] = job.next_actions;
    const fee = await fundStream(feeAction);
    assert.match(fee.take.summary, /Opened a 0\.6 USDG Bull stream to Attesta \(practice fee stream\) over 1 h/);
    const slice = await fundStream(sliceAction);
    assert.match(slice.take.summary, /Opened a 2\.85 USDG Bull stream to GPU provider prov_1 \(practice\) over 15 min/);

    const wrong = await call('POST', `/v1/jobs/${job.id}/funded`, { stream_key: 'slice:0', stream_id: fee.id, tx_hashes: [fee.hash] });
    assert.equal(wrong.status, 400);
    assert.match(wrong.body.error.message, /payee mismatch|deposit mismatch/);

    assert.equal((await call('POST', `/v1/jobs/${job.id}/funded`, { stream_key: 'fee', stream_id: fee.id, tx_hashes: [fee.hash] })).status, 202);
    const done = await call('POST', `/v1/jobs/${job.id}/funded`, { stream_key: 'slice:0', stream_id: slice.id, tx_hashes: [slice.hash] });
    assert.equal(done.status, 202, JSON.stringify(done.body));
    assert.equal(done.body.state, 'running');
    assert.deepEqual(done.body.next_actions, []);
    assert.equal((await call('POST', `/v1/jobs/${job.id}/funded`, { stream_key: 'slice:0', stream_id: slice.id, tx_hashes: [slice.hash] })).status, 409);
    assert.equal((await call('GET', `/v1/jobs/${job.id}`)).body.state, 'running');
  });

  it('refuses to open the same stream twice', async () => {
    const createStep = job.next_actions[0].steps.find((s) => s.name === 'createStream');
    await assert.rejects(sendStep(createStep, 500_000n), /repeats take/);
  });

  it('closes early and returns unvested practice USDG', async () => {
    const before = readTakes().length;
    const preview = await call('POST', '/v1/spend/preview', { action: 'close', job_id: job.id });
    const closed = await call('POST', `/v1/jobs/${job.id}/close`, { preview_id: preview.body.preview_id });
    assert.equal(closed.status, 202, JSON.stringify(closed.body));
    assert.equal(closed.body.state, 'refunded');
    assert.ok(Number(closed.body.credits_usdg) > 3.3 && Number(closed.body.credits_usdg) <= 3.45, closed.body.credits_usdg);
    assert.equal(readTakes().length, before);
  });

  it('never broadcast and never asked Attesta to spend', async () => {
    assert.equal(await real.getTransactionCount({ address: ctx.account.address }), 0);
    assert.deepEqual(upstream.leaks, []);
  });
});

describe('Attesta practice API (witnessed)', () => {
  let env, secret, account, key;
  const call = async (method, path, body) => {
    const headers = { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}), 'idempotency-key': `k-${Math.random().toString(36).slice(2)}` };
    return W.witnessAttesta(env, secret, method, path, '', headers, body ? JSON.stringify(body) : undefined);
  };
  const rpc = async (method, params) => {
    const out = await W.witnessRpc(env, secret, { jsonrpc: '2.0', id: 1, method, params });
    if (out.error) throw new Error(out.error.message);
    return out.result;
  };

  before(async () => {
    env = { kv: memoryKV(), witnessKey: generatePrivateKey(), rpcUrl: anvil.url, chainId: chain.id, launch: { ...LAUNCH, token: null, credits: null }, baseUrl: 'https://stuntmanhq.xyz', priceUsd: async () => null, fetcher: (u, i) => fetch(u, i) };
    const agentKey = generatePrivateKey();
    const agent = privateKeyToAccount(agentKey);
    account = agent.address;
    const issued = new Date().toISOString();
    const { endpoint } = await W.register(env, { account, issued, signature: await agent.signMessage({ message: W.registerMessage(account, issued) }) });
    secret = endpoint.split('/').pop();
    await rpc('stuntman_fund', ['ETH', parseEther('1').toString()]);
    await rpc('stuntman_fund', [USDG, '50000000']);
    const ch = (await call('POST', '/v1/auth/challenge', { wallet: account, role: 'buyer' })).body;
    key = (await call('POST', '/v1/auth/login', { nonce: ch.nonce, signature: await agent.signMessage({ message: ch.message }) })).body.api_key;
  });

  it('runs a practice rental whose takes land on the public record', async () => {
    const quote = (await call('POST', '/v1/quotes', { sku: 'H100', gpus: 1, trust_class: 'aggregated', hours: 1 })).body;
    const preview = (await call('POST', '/v1/spend/preview', { action: 'launch', quote_id: quote.quote_id })).body;
    const job = (await call('POST', '/v1/jobs', { preview_id: preview.preview_id, quote_id: quote.quote_id })).body;
    for (const action of job.next_actions) {
      let hash;
      for (const step of action.steps) hash = await rpc('eth_sendTransaction', [{ from: account, to: step.transaction.to, data: step.transaction.data, value: toHex(BigInt(step.transaction.value ?? 0)) }]);
      const receipt = await rpc('eth_getTransactionReceipt', [hash]);
      const id = BigInt(receipt.logs.find((l) => l.address.toLowerCase() === BULL_STREAMS).topics[1]).toString();
      const out = await call('POST', `/v1/jobs/${job.id}/funded`, { stream_key: action.stream_key, stream_id: id, tx_hashes: [hash] });
      assert.equal(out.status, 202, JSON.stringify(out.body));
    }
    assert.equal((await call('GET', `/v1/jobs/${job.id}`)).body.state, 'running');
    const record = await W.agentRecord(env, account);
    assert.equal(record.counts.simulated, 4);
    assert.ok(record.takes.some((t) => /Bull stream to Attesta/.test(t.take.summary)), JSON.stringify(record.takes.map((t) => t.take.summary)));
    assert.equal((await W.witnessAttesta(env, 'f'.repeat(48), 'GET', '/v1/jobs', '', {}, undefined)).status, 404);
  });
});

after(() => {
  anvil.stop();
  attesta.server.close();
  bull.server.close();
});
