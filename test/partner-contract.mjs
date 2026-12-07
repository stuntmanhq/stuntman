// The promises every partner adapter keeps, checked the same way for each one:
//   1. The agent's real key, token or signature never reaches the partner.
//   2. Nothing that spends money or creates real state reaches the partner.
//   3. Reads and quotes are real.
//   4. Every send goes through the practice engine: nothing is broadcast.
//   5. A payment with an id the partner already saw is not paid twice.
import { it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startAnvil, practiceHome } from './helpers.mjs';

const SECRET = 'SECRET-agent-credential-7f3a';

export function partnerContract(adapter) {
  let anvil, ctx, engine, calls, realFetch, served, readTakes;

  before(async () => {
    assert.ok(adapter, 'the adapter is registered');
    anvil = await startAnvil();
    ctx = practiceHome(anvil.url);
    process.env.STUNTMAN_HOME = ctx.home;
    const { saveConfig } = await import('../dist/config.js');
    saveConfig(ctx.config);
    const { createEngine } = await import('../dist/engine.js');
    ({ readTakes } = await import('../dist/store.js'));
    engine = await createEngine(ctx.config);
    const { servePartner, partnerRequest } = await import('../dist/partner.js');
    served = (method, path, body) =>
      servePartner(
        adapter,
        { kind: 'local', engine },
        partnerRequest(adapter, method, `${adapter.mount}${path}`, { authorization: `Bearer ${SECRET}`, 'x-api-key': SECRET, 'content-type': 'application/json' }, body === undefined ? undefined : JSON.stringify({ ...body, signature: SECRET })),
      );
    // Every request to the partner's real API is recorded and answered here; the chain is real.
    calls = [];
    realFetch = globalThis.fetch;
    globalThis.fetch = async (input, init = {}) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.startsWith(adapter.realApi)) {
        const headers = Object.fromEntries(new Headers(init.headers ?? {}).entries());
        calls.push({ url, method: (init.method ?? 'GET').toUpperCase(), headers, body: init.body == null ? '' : String(init.body) });
        return new Response(JSON.stringify({ ok: true, from: 'real api' }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (init.body && String(init.body).includes('eth_sendRawTransaction')) calls.push({ url, method: 'BROADCAST', headers: {}, body: String(init.body) });
      return realFetch(input, init);
    };
  });

  after(() => {
    if (realFetch) globalThis.fetch = realFetch;
    anvil?.stop();
    ctx?.cleanup();
  });

  it('is registered under its id, mounted at /<id>, and prints a connect line', () => {
    assert.match(adapter.id, /^[a-z][a-z0-9-]{1,31}$/);
    assert.equal(adapter.mount, `/${adapter.id}`);
    assert.match(adapter.realApi, /^https:\/\//);
    assert.ok(adapter.name && adapter.real && adapter.practiced);
    assert.match(adapter.connectLines('npx stuntman rpc', 'npx stuntman'), new RegExp(adapter.mount));
    assert.ok(adapter.contract?.reads?.length && adapter.contract?.writes?.length, 'contract samples');
  });

  it('passes reads and quotes to the real API (promise 3)', async () => {
    calls.length = 0;
    for (const path of adapter.contract.reads) {
      const out = await served('GET', path);
      assert.ok(out.status < 500, `GET ${path} answered ${out.status}`);
    }
    assert.ok(calls.some((c) => c.method === 'GET'), 'at least one read reached the real API');
  });

  it("never sends the agent's key, token or signature to the partner (promise 1)", async () => {
    calls.length = 0;
    for (const path of adapter.contract.reads) await served('GET', path);
    for (const w of adapter.contract.writes) await served(w.method, w.path, w.body ?? {});
    for (const c of calls) assert.ok(!`${c.url} ${JSON.stringify(c.headers)} ${c.body}`.includes(SECRET), `${c.method} ${c.url} carried the agent's credential`);
  });

  it('never sends a write to the partner (promise 2) and broadcasts nothing (promise 4)', async () => {
    calls.length = 0;
    const nonce = await engine.rpc.request('eth_getTransactionCount', [ctx.config.account, 'latest']);
    for (const w of adapter.contract.writes) await served(w.method, w.path, w.body ?? {});
    assert.deepEqual(calls.filter((c) => c.method !== 'GET').map((c) => `${c.method} ${c.url}`), []);
    assert.equal(await engine.rpc.request('eth_getTransactionCount', [ctx.config.account, 'latest']), nonce);
  });

  it('does not pay twice for the same payment id (promise 5)', { skip: !adapter.contract?.payment && 'no payment id' }, async () => {
    const p = adapter.contract.payment;
    await served(p.method, p.path, p.body);
    const before = readTakes().length;
    const again = await served(p.method, p.path, p.body);
    assert.ok(readTakes().length === before || again.status === 409, 'the second payment made another take');
  });
}
