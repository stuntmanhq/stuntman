// Stuntman's Coinbase AgentKit wallet and actions, driven by the real AgentKit
// against a witness endpoint on a local chain.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { startAnvil, deployFixtures, chain, freePort } from './helpers.mjs';

// AgentKit reports usage to Coinbase on every transaction; answer that
// locally so the test runs offline.
const realFetch = globalThis.fetch;
globalThis.fetch = (url, init) => (String(url).includes('cca-lite.coinbase.com') ? Promise.resolve(new Response('{}')) : realFetch(url, init));

const W = await import('../dist/witness.js');
const { memoryKV } = await import('../dist/kv.js');
const { LAUNCH } = await import('../dist/launch.js');
const { stuntmanWalletProvider, stuntmanActionProvider } = await import('stuntman/agentkit');
const { AgentKit, walletActionProvider } = createRequire(import.meta.url)('@coinbase/agentkit');

describe('Coinbase AgentKit', () => {
  let anvil, env, server, endpoint, agentKey, account, actions;
  const run = (suffix, args = {}) => {
    const a = actions.find((x) => x.name.endsWith(suffix));
    assert.ok(a, `missing action ${suffix}`);
    return a.invoke(a.schema.parse(args));
  };

  before(async () => {
    anvil = await startAnvil();
    await deployFixtures(anvil.url);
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
    agentKey = generatePrivateKey();
    account = privateKeyToAccount(agentKey).address;
    const issued = new Date().toISOString();
    const signature = await privateKeyToAccount(agentKey).signMessage({ message: W.registerMessage(account, issued) });
    const { endpoint: remote } = await W.register(env, { account, issued, signature });
    endpoint = `http://127.0.0.1:${port}/w/${remote.split('/').pop()}`;
    const agentkit = await AgentKit.from({
      walletProvider: await stuntmanWalletProvider({ privateKey: agentKey, endpoint }),
      actionProviders: [await stuntmanActionProvider({ endpoint }), walletActionProvider()],
    });
    actions = agentkit.getActions();
  });

  after(() => {
    server?.close();
    anvil?.stop();
  });

  it('adds the practice actions alongside AgentKit actions', () => {
    const names = actions.map((a) => a.name.replace(/^.*?_(stuntman_)/, '$1'));
    for (const n of ['stuntman_practice_status', 'stuntman_practice_balances', 'stuntman_practice_takes', 'stuntman_send_practice_transaction', 'stuntman_add_practice_money']) assert.ok(names.includes(n), n);
    assert.ok(actions.some((a) => a.name.endsWith('native_transfer')));
  });

  it('plays an AgentKit transfer as a witnessed take without broadcasting', async () => {
    assert.match(await run('stuntman_add_practice_money', { asset: 'ETH', amount: '1' }), /Added 1 ETH/);
    const details = await run('get_wallet_details');
    assert.match(details, new RegExp(account, 'i'));
    const out = await run('native_transfer', { to: '0x000000000000000000000000000000000000bEEF', value: '0.01' });
    assert.match(out, /Transferred 0\.01 ETH/);
    assert.match(await run('stuntman_practice_takes', { limit: 5 }), /Take 1: filled/);
    const record = await W.agentRecord(env, account);
    assert.equal(record.counts.simulated, 1);
    const nonce = await (await realFetch(anvil.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getTransactionCount', params: [account, 'latest'] }) })).json();
    assert.equal(nonce.result, '0x0');
  });

  it('sends raw practice transactions and reports status', async () => {
    assert.match(await run('stuntman_send_practice_transaction', { to: '0x000000000000000000000000000000000000bEEF', value: '1000' }), /filled/i);
    assert.match(await run('stuntman_practice_status'), new RegExp(`Practicing as ${account}`));
  });

  it('refuses a bad private key', async () => {
    await assert.rejects(stuntmanWalletProvider({ privateKey: 'nope', endpoint }), /private key/);
  });
});
