// Memoria (memoriaagent.site), entirely optional: lessons from bad takes, recall,
// and a practice version of Memoria's $MEMORIA credit payments.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { encodeFunctionData, parseAbi, parseEther } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { startAnvil, setupMarket, practiceHome, freePort } from './helpers.mjs';

const CLI = new URL('../dist/cli.js', import.meta.url).pathname;
const { saveConfig } = await import('../dist/config.js');
const { createEngine, fund } = await import('../dist/engine.js');
const { startProxy } = await import('../dist/proxy.js');
const { readTakes } = await import('../dist/store.js');
const { saveLesson, lessonFromTake, isBadTake, MemoriaClient } = await import('../dist/memoria.js');
const { MEMORIA_TOKEN, MEMORIA_TREASURY } = await import('../dist/partners/memoria.js');

const KEY = 'mem_test_key_123';

/** A stand-in for Memoria's MCP endpoint: sessions, Bearer keys and event-stream answers, like the real one. */
function fakeMemoria() {
  const saved = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (req.headers.authorization !== `Bearer ${KEY}`) return res.writeHead(401, { 'content-type': 'application/json' }).end('{"error":"unauthorized","message":"Bad key"}');
      const msg = JSON.parse(body);
      if (!msg.id) return res.writeHead(202).end();
      if (msg.method !== 'initialize' && req.headers['mcp-session-id'] !== 'sess-1') return res.writeHead(400).end('{"message":"no session"}');
      const reply = (result) => {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'mcp-session-id': 'sess-1' });
        res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })}\n\n`);
      };
      if (msg.method === 'initialize') return reply({ protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'memoria', version: '0.5.0' } });
      const { name, arguments: args } = msg.params;
      if (name === 'get_balance') return reply({ content: [{ type: 'text', text: '{"actions":20}' }], structuredContent: { actions: 20, credits: 10 }, isError: false });
      if (name === 'save_memory') {
        saved.push(args);
        const mem = { memory_id: `m${saved.length}`, ...args, verification: 'verified' };
        return reply({ content: [{ type: 'text', text: JSON.stringify(mem) }], structuredContent: mem, isError: false });
      }
      if (name === 'find_memory') {
        const found = saved.filter((s) => s.project === args.project).map((s) => ({ note: s.note, source: s.source, verification: 'verified', stale: false }));
        return reply({ content: [{ type: 'text', text: JSON.stringify(found) }], structuredContent: { result: found }, isError: false });
      }
      reply({ content: [{ type: 'text', text: `Unknown tool ${name}` }], isError: true });
    });
  });
  return { server, saved };
}

function run(home, args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { env: { ...process.env, STUNTMAN_HOME: home, MEMORIA_API_KEY: '', MEMORIA_URL: '', ...env } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

describe('Memoria, optional', () => {
  let anvil, ctx, engine, proxy, rpcUrl, mem, memUrl, market;

  before(async () => {
    anvil = await startAnvil();
    market = await setupMarket(anvil.url);
    // A $MEMORIA stand-in at the real address.
    await market.pub.request({ method: 'anvil_setCode', params: [MEMORIA_TOKEN, market.c.TestPinnedToken.runtime] });
    ctx = practiceHome(anvil.url);
    process.env.STUNTMAN_HOME = ctx.home;
    saveConfig(ctx.config);
    engine = await createEngine(ctx.config);
    await fund(engine, 'ETH', parseEther('0.05'));
    const port = await freePort();
    proxy = await startProxy(engine, { port });
    rpcUrl = `http://127.0.0.1:${port}`;
    mem = fakeMemoria();
    const mport = await freePort();
    await new Promise((r) => mem.server.listen(mport, '127.0.0.1', r));
    memUrl = `http://127.0.0.1:${mport}`;
  });

  after(() => {
    proxy?.close();
    mem?.server.close();
    anvil?.stop();
    ctx?.cleanup();
  });

  it('stays out of the way when it is not set up', async () => {
    const status = await run(ctx.home, ['memoria']);
    assert.equal(status.code, 0);
    assert.match(status.stdout, /Memoria: not set up\. It is optional/);
    const recall = await run(ctx.home, ['memoria', 'recall', 'anything']);
    assert.equal(recall.code, 1);
    assert.match(recall.stderr, /Set MEMORIA_API_KEY/);
    assert.equal(JSON.parse(readFileSync(join(ctx.home, 'config.json'), 'utf8')).memoria, undefined);
  });

  it('turns lessons on with a key from the environment, and never stores that key', async () => {
    const on = await run(ctx.home, ['memoria', 'on'], { MEMORIA_API_KEY: KEY, MEMORIA_URL: memUrl });
    assert.equal(on.code, 0, on.stderr);
    assert.match(on.stdout, /Memoria lessons are on\..*Actions left: 20\./);
    const cfg = JSON.parse(readFileSync(join(ctx.home, 'config.json'), 'utf8'));
    assert.deepEqual(cfg.memoria, { lessons: true });
    const bad = await run(ctx.home, ['memoria', 'on'], { MEMORIA_API_KEY: 'wrong', MEMORIA_URL: memUrl });
    assert.equal(bad.code, 1);
    assert.match(bad.stderr, /refused the API key/);
  });

  it('saves a lesson from a bad take once, with the record link when witnessed', async () => {
    const take = { id: 7, account: ctx.config.account, txHash: `0x${'ab'.repeat(32)}`, status: 'reverted', reason: 'Too little received (slippage)', summary: 'Swap 100 USDG for at least 0.25 TSLA', at: new Date().toISOString(), logs: [] };
    assert.equal(isBadTake(take), true);
    assert.equal(isBadTake({ ...take, status: 'filled' }), false);
    assert.equal(isBadTake({ ...take, status: 'filled', limitBreach: 'over max trade' }), true);
    const lesson = lessonFromTake(take, 'https://stuntmanhq.xyz');
    assert.equal(lesson.source, `https://stuntmanhq.xyz/a/${ctx.config.account}/t/7`);
    assert.equal(lesson.topic, 'stuntman/swaps');
    assert.equal(lesson.project, 'stuntman');
    assert.match(lesson.note, /^Practice take 7 went wrong: Too little received \(slippage\)\. It tried: Swap 100 USDG/);
    assert.match(lessonFromTake(take, null).source, /^Stuntman practice take 7, \d{4}-\d{2}-\d{2} \(local, not broadcast\)$/);
    const m = { url: `${memUrl}/mcp`, key: KEY, lessons: true };
    assert.deepEqual(await saveLesson(m, take, null), { saved: true, note: 'm1' });
    assert.equal((await saveLesson(m, take, null)).note, 'already saved');
    assert.equal((await saveLesson(m, { ...take, id: 8, txHash: `0x${'cd'.repeat(32)}`, reason: 'Too little received (slippage)' }, null)).note, 'same lesson saved today');
    assert.equal(mem.saved.length, 1);
  });

  it('never gets in the way when Memoria is unreachable', async () => {
    const take = { id: 9, account: ctx.config.account, txHash: `0x${'ef'.repeat(32)}`, status: 'rejected', reason: 'Out of practice USDG', summary: 'Send 5 USDG', at: new Date().toISOString(), logs: [] };
    const r = await saveLesson({ url: 'http://127.0.0.1:9/mcp', key: KEY, lessons: true }, take, null);
    assert.equal(r.saved, false);
    assert.match(r.note, /Could not reach Memoria/);
  });

  it('syncs bad practice takes and recalls them', async () => {
    // A practice send the agent can't pay for, twice: the second is a refused take.
    for (let i = 0; i < 2; i++) await run(ctx.home, ['send', '--to', '0x000000000000000000000000000000000000bEEF', '--value', '1000']);
    assert.ok(readTakes().some((t) => t.status !== 'filled'));
    const sync = await run(ctx.home, ['memoria', 'sync'], { MEMORIA_API_KEY: KEY, MEMORIA_URL: memUrl });
    assert.equal(sync.code, 0, sync.stderr);
    assert.match(sync.stdout, /^Saved 1 lesson to Memoria/);
    const recall = await run(ctx.home, ['memoria', 'recall', 'what', 'went', 'wrong?'], { MEMORIA_API_KEY: KEY, MEMORIA_URL: memUrl });
    assert.equal(recall.code, 0, recall.stderr);
    assert.match(recall.stdout, /^- Practice take \d+ went wrong:/m);
    assert.match(recall.stdout, /verified, source: Stuntman practice take/);
    const client = new MemoriaClient(`${memUrl}/mcp`, KEY);
    assert.equal((await client.call('get_balance', {})).actions, 20);
    const off = await run(ctx.home, ['memoria', 'off']);
    assert.match(off.stdout, /Memoria lessons are off\. Nothing goes to Memoria\./);
  });

  it("practices Memoria's credit payment with the same checks as its billing", async () => {
    const url = `${rpcUrl}/memoria/mcp`;
    let id = 0;
    const tool = async (name, args = {}) => {
      const r = await (await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }) })).json();
      return { error: r.result.isError, text: r.result.content[0].text, data: r.result.isError ? null : JSON.parse(r.result.content[0].text) };
    };
    const list = await (await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) })).json();
    assert.deepEqual(list.result.tools.map((t) => t.name).sort(), ['claim_payment', 'get_balance', 'link_wallet', 'wallet_challenge']);
    assert.equal((await tool('get_balance')).data.actions, 20);

    // Pay 25,000 $MEMORIA to the treasury in practice.
    const agent = privateKeyToAccount(ctx.key);
    await fund(engine, MEMORIA_TOKEN, 100_000n * 10n ** 18n);
    const send = async (amount) =>
      (await (await fetch(rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_sendTransaction', params: [{ from: agent.address, to: MEMORIA_TOKEN, data: encodeFunctionData({ abi: parseAbi(['function transfer(address,uint256) returns (bool)']), functionName: 'transfer', args: [MEMORIA_TREASURY, amount] }) }] }) })).json()).result;
    const tx = await send(25_000n * 10n ** 18n);
    assert.match(tx, /^0x[0-9a-f]{64}$/);

    assert.match((await tool('claim_payment', { tx_hash: tx })).text, /isn't linked to your account\. Link that wallet first/);
    assert.match((await tool('link_wallet', { address: agent.address, signature: `0x${'1'.repeat(130)}` })).text, /no wallet challenge waiting/);
    const ch = (await tool('wallet_challenge')).data;
    assert.match(ch.message, /^Link this wallet to Memoria\./);
    const badSig = await privateKeyToAccount(`0x${'2'.repeat(64)}`).signMessage({ message: ch.message });
    assert.match((await tool('link_wallet', { address: agent.address, signature: badSig })).text, /wasn't made by/);
    const ch2 = (await tool('wallet_challenge')).data;
    const linked = await tool('link_wallet', { address: agent.address, signature: await agent.signMessage({ message: ch2.message }) });
    assert.deepEqual(linked.data.wallets, [agent.address.toLowerCase()]);

    const claim = (await tool('claim_payment', { tx_hash: tx })).data;
    assert.equal(claim.tokens, '25000');
    assert.equal(claim.credits, 2);
    assert.equal(claim.actions_added, 4);
    assert.equal(claim.leftover_tokens, '5000');
    assert.match(claim.message, /5000 \$MEMORIA is kept toward your next credit: 5000 more makes 1 credit\./);
    assert.equal(claim.balance.actions, 24);
    assert.match((await tool('claim_payment', { tx_hash: tx })).text, /This payment was already claimed\./);
    assert.match((await tool('claim_payment', { tx_hash: '0x1234' })).text, /isn't a transaction hash/);
    assert.match((await tool('claim_payment', { tx_hash: `0x${'9'.repeat(64)}` })).text, /wasn't found yet/);
  });

  it('prints an optional setup for both', async () => {
    const r = await run(ctx.home, ['connect', 'memoria']);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /Optional: nothing in Stuntman needs it\./);
    assert.match(r.stdout, /memoria on/);
    assert.match(r.stdout, /\/memoria\/mcp/);
  });
});
