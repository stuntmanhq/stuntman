// Stuntman's Virtuals GAME worker, driven against a witness endpoint on a local chain.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { startAnvil, deployFixtures, chain, freePort } from './helpers.mjs';

const W = await import('../dist/witness.js');
const { memoryKV } = await import('../dist/kv.js');
const { LAUNCH } = await import('../dist/launch.js');
const { stuntmanWorker } = await import('stuntman/game');
const { stuntmanPlugin, createStuntmanPlugin, parseSend, parseFund } = await import('stuntman/eliza');

describe('Virtuals GAME worker', () => {
  let anvil, fx, env, server, worker, agentKey;
  const fn = (name) => worker.functions.find((f) => f.name === name);
  const run = (name, args = {}) => fn(name).executable(args, () => {});

  before(async () => {
    anvil = await startAnvil();
    fx = await deployFixtures(anvil.url);
    env = { kv: memoryKV(), witnessKey: generatePrivateKey(), rpcUrl: anvil.url, chainId: chain.id, launch: { ...LAUNCH, token: null, credits: null }, baseUrl: '', priceUsd: async () => null, fetcher: async () => new Response('{}') };
    server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', async () => {
        const out = await W.witnessRpc(env, req.url.split('/').pop(), JSON.parse(Buffer.concat(chunks).toString()));
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(out));
      });
    });
    const port = await freePort();
    await new Promise((r) => server.listen(port, '127.0.0.1', r));
    env.baseUrl = `http://127.0.0.1:${port}`;
    agentKey = generatePrivateKey();
    const account = privateKeyToAccount(agentKey).address;
    const issued = new Date().toISOString();
    const signature = await privateKeyToAccount(agentKey).signMessage({ message: W.registerMessage(account, issued) });
    const { endpoint } = await W.register(env, { account, issued, signature });
    env.lastEndpoint = endpoint;
    worker = await stuntmanWorker({ endpoint });
  });

  after(() => {
    server?.close();
    anvil?.stop();
  });

  it('is a GAME worker with the practice functions', () => {
    assert.equal(worker.id, 'stuntman_practice');
    assert.deepEqual(
      worker.functions.map((f) => f.name),
      ['practice_status', 'practice_balances', 'send_practice_transaction', 'practice_swap', 'practice_scorecard', 'list_practice_takes', 'add_practice_money'],
    );
  });

  it('adds practice money, sends a practice transaction and lists it', async () => {
    const funded = await run('add_practice_money', { asset: 'ETH', amount: '1' });
    assert.equal(funded.status, 'done', funded.feedback);
    assert.match((await run('practice_balances')).feedback, /ETH: 1/);
    const sent = await run('send_practice_transaction', { to: '0x000000000000000000000000000000000000bEEF', value: '10000000000000000' });
    assert.equal(sent.status, 'done', sent.feedback);
    assert.match(sent.feedback, /Nothing was broadcast/);
    assert.match((await run('list_practice_takes')).feedback, /Take 1/);
    assert.match((await run('practice_status')).feedback, /Witnessed/);
    const record = await W.agentRecord(env, privateKeyToAccount(agentKey).address);
    assert.equal(record.counts.simulated, 1);
  });

  it('reports bad input and failed takes as failed', async () => {
    assert.equal((await run('send_practice_transaction', { to: 'nope' })).status, 'failed');
    const tooMuch = await run('send_practice_transaction', { to: '0x000000000000000000000000000000000000bEEF', value: '5000000000000000000' });
    assert.equal(tooMuch.status, 'failed');
  });

  it('ElizaOS plugin: reads sends and practice money out of plain text', () => {
    assert.deepEqual(parseSend('practice sending 0.05 ETH to 0x000000000000000000000000000000000000bEEF'), {
      to: '0x000000000000000000000000000000000000bEEF',
      value: '50000000000000000',
      data: undefined,
    });
    assert.equal(parseSend('call 0x000000000000000000000000000000000000bEEF with 0xa9059cbb0000000000000000000000000000000000000000000000000000000000000001').data.slice(0, 10), '0xa9059cbb');
    assert.deepEqual(parseFund('add 2.5 eth please'), { asset: 'ETH', amount: '2.5' });
    assert.equal(stuntmanPlugin.name, 'stuntman');
  });

  it('ElizaOS plugin: actions run against the endpoint', async () => {
    const record = await W.agentRecord(env, privateKeyToAccount(agentKey).address);
    const plugin = createStuntmanPlugin({ endpoint: env.lastEndpoint });
    const runtime = { getSetting: () => undefined };
    const action = (name) => plugin.actions.find((a) => a.name === name);
    const said = [];
    const callback = async (r) => said.push(r.text);
    const msg = (text) => ({ content: { text } });
    assert.equal(await action('STUNTMAN_PRACTICE_TRANSACTION').validate(runtime, msg('send to 0x000000000000000000000000000000000000bEEF')), true);
    assert.equal(await action('STUNTMAN_PRACTICE_TRANSACTION').validate(runtime, msg('hello')), false);
    const sent = await action('STUNTMAN_PRACTICE_TRANSACTION').handler(runtime, msg('practice sending 0.01 ETH to 0x000000000000000000000000000000000000bEEF'), undefined, undefined, callback);
    assert.equal(sent.success, true, sent.text);
    assert.match(said.at(-1), /Nothing was broadcast/);
    const takes = await action('STUNTMAN_PRACTICE_TAKES').handler(runtime, msg('last 5 takes'), undefined, undefined, callback);
    assert.match(takes.text, /Take 2/);
    const provided = await plugin.providers[0].get(runtime, msg(''), {});
    assert.match(provided.text, /practice mode/);
    assert.ok(record.counts.simulated >= 1);
  });
});
