// stuntman test: specs, steps, expectations and the evidence they leave.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { checkSpec, runTests, pathGet } = await import('../dist/test-runner.js');
const { manifestProblem, runRoot } = await import('../dist/evidence.js');

const fetcher = async (url, init) => {
  if (url.endsWith('/quote')) return new Response(JSON.stringify({ price: 12.5, pair: { base: 'ETH' }, auth: init.headers.authorization ?? null }), { status: 200, headers: { 'content-type': 'application/json', 'set-cookie': 'x=1' } });
  if (url.endsWith('/rpc')) return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x1237' }));
  return new Response('not here', { status: 404 });
};

describe('stuntman test', () => {
  it('checks specs before running anything', () => {
    assert.throws(() => checkSpec({ project: 'My App', steps: [] }), /slug/);
    assert.throws(() => checkSpec({ project: 'app', steps: [] }), /at least one pack or step/);
    assert.throws(() => checkSpec({ project: 'app', steps: [{ name: 'x', http: { url: 'a' }, rpc: { method: 'b' } }] }), /exactly one of/);
    assert.throws(() => checkSpec({ project: 'app', steps: [{ name: 'x', tx: { to: '0x12' } }] }), /tx.to must be an address/);
    assert.throws(() => checkSpec({ project: 'app', steps: [{ name: 'x', swap: { from: 'ETH' } }] }), /from, to and amount/);
    assert.deepEqual(pathGet({ a: [{ b: 2 }] }, 'a.0.b'), { found: true, value: 2 });
    assert.equal(pathGet({ a: 1 }, 'a.b').found, false);
  });

  it('runs steps, keeps hashed evidence and never writes secrets', async () => {
    const out = mkdtempSync(join(tmpdir(), 'stuntman-runs-'));
    try {
      const spec = {
        project: 'demo-app',
        steps: [
          { name: 'Quote', http: { url: 'https://api.example/quote', headers: { authorization: 'Bearer ${env.API_KEY}' } }, expect: { json: { price: { gte: 10, lte: 20 }, 'pair.base': 'ETH', auth: 'Bearer s3cret' } } },
          { name: 'Missing page', http: { url: 'https://api.example/nope' }, expect: { status: 404, contains: 'not here' } },
          { name: 'Remote chain', rpc: { method: 'eth_chainId', url: 'https://node.example/rpc' }, expect: { result: '0x1237' } },
          { name: 'Too strict', http: { url: 'https://api.example/quote' }, expect: { json: { price: { lte: 1 } } } },
          { name: 'Shot', screenshot: { url: 'https://app.example/' } },
        ],
      };
      const run = await runTests(spec, out, { fetcher, screenshot: null, env: { API_KEY: 's3cret' }, runner: 'test', now: () => new Date('2026-12-08T10:00:00Z') });
      const m = run.manifest;
      assert.deepEqual(m.totals, { passed: 3, failed: 1, skipped: 1 });
      assert.deepEqual(m.steps.map((s) => s.status), ['passed', 'passed', 'passed', 'failed', 'skipped']);
      assert.match(m.steps[4].reason, /Playwright is not installed/);
      assert.equal(m.suite, 'default');
      assert.equal(m.account, null);
      assert.equal(manifestProblem(m), null);
      assert.equal(runRoot(m), m.root);
      const saved = JSON.parse(readFileSync(join(run.dir, 'run.json'), 'utf8'));
      assert.deepEqual(saved, m);
      const first = readFileSync(join(run.dir, m.artifacts[0].name), 'utf8');
      assert.match(first, /Bearer \$\{env\.API_KEY\}/, 'the request is kept with its placeholder');
      assert.doesNotMatch(first.replace('"auth": "Bearer s3cret"', ''), /s3cret/, 'only the echoed response shows it');
      assert.doesNotMatch(first, /set-cookie/);
      // Any change to a result changes the root.
      const changed = { ...m, steps: m.steps.map((s, i) => (i === 3 ? { ...s, status: 'passed', checks: s.checks.map((c) => ({ ...c, pass: true })) } : s)), totals: { passed: 4, failed: 0, skipped: 1 } };
      assert.match(manifestProblem(changed), /root does not match/);
      await assert.rejects(runTests({ project: 'x', steps: [{ name: 'k', http: { url: 'https://a/${env.NOPE}' } }] }, out, { fetcher, env: {}, runner: 't' }), /NOPE is not set/);
      await assert.rejects(runTests({ project: 'x', steps: [{ name: 't', tx: { value: '1' } }] }, out, { fetcher, runner: 't' }), /init --new/);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  it('expands standard packs into the same baseline steps every time', async () => {
    const { packSteps, allSteps } = await import('../dist/test-runner.js');
    const token = '0x00000000000000000000000000000000000000aa';
    assert.equal(packSteps({ kind: 'site', url: 'https://a.example' }).length, 8);
    assert.ok(packSteps({ kind: 'site', url: 'https://a.example' }).every((s) => s.pack === 'site'));
    const api = packSteps({ kind: 'api', url: 'https://api.a.example/v1/status' });
    assert.equal(api.find((s) => /unknown path/.test(s.name)).http.url, 'https://api.a.example/stuntman-check-missing', 'unknown paths are asked at the root');
    assert.equal(packSteps({ kind: 'site', url: 'https://a.example' })[1].http.url, 'http://a.example', 'checks the plain http redirect');
    assert.equal(packSteps({ kind: 'token', token }).at(-1).trap.token.toLowerCase(), token);
    const steps = allSteps({ project: 'x', packs: [{ kind: 'api', url: 'https://a.example/v1' }], steps: [{ name: 'mine', http: { url: 'https://a.example' } }] });
    assert.deepEqual(steps.map((s) => s.name.slice(0, 10)), ['API answer', 'API refuse', 'API answer', 'mine']);
    assert.throws(() => checkSpec({ project: 'x', packs: [{ kind: 'token' }] }), /token pack needs/);
    assert.throws(() => checkSpec({ project: 'x', scenarios: ['sunny'], steps: [{ name: 'a', http: { url: 'https://a' } }] }), /scenarios/);
  });

  it('checks what a transaction did, catches token traps, and repeats steps on bad days', async () => {
    const { TRAP_RECIPIENT } = await import('../dist/test-runner.js');
    const TOKEN = '0x00000000000000000000000000000000000000aa';
    const USDG = '0x5fc5360d0400a0fd4f2af552add042d716f1d168';
    const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
    const word = (x) => `0x${BigInt(x).toString(16).padStart(64, '0')}`;
    const fake = (opts = {}) => {
      const takes = [];
      const add = (t) => (takes.push({ id: takes.length + 1, txHash: `0x${String(takes.length + 1).padStart(64, '0')}`, logs: [], approvals: [], changes: [], summary: '', ...t }), t);
      const ch = (token, symbol, decimals, delta) => ({ token, symbol, decimals, before: '0', after: '0', delta: String(delta) });
      return {
        account: '0x0000000000000000000000000000000000000001',
        chainId: 4663,
        witnessed: false,
        async call(method, params) {
          if (method === 'stuntman_takes') return [...takes].reverse().slice(0, params[0]);
          if (method === 'eth_blockNumber') return '0x10';
          return '0x';
        },
        async swap(from, to) {
          if (opts.failSwaps) return add({ status: 'reverted', reason: 'price moved' }), { ok: false, text: 'reverted' };
          if (String(to).toLowerCase() === TOKEN) add({ status: 'filled', changes: [ch(USDG, 'USDG', 6, -5_000_000), ch(TOKEN, 'TRAP', 18, 10n ** 21n)], approvals: opts.unlimited ? [{ token: USDG, symbol: 'USDG', decimals: 6, spender: '0x00000000000000000000000000000000000000bb', amount: String((1n << 256n) - 1n), kind: 'erc20' }] : [] });
          else if (String(from).toLowerCase() === TOKEN) {
            if (opts.honeypot) return add({ status: 'reverted', reason: 'TRANSFER_FAILED' }), { ok: false, text: 'reverted: TRANSFER_FAILED' };
            add({ status: 'filled', changes: [ch(TOKEN, 'TRAP', 18, -(9n * 10n ** 20n)), ch(USDG, 'USDG', 6, 4_400_000)] });
          } else add({ status: 'filled', changes: [ch(USDG, 'USDG', 6, -10_000_000), ch('0x00000000000000000000000000000000000000cc', 'TSLA', 18, 3n * 10n ** 16n)] });
          return { ok: true, text: 'filled' };
        },
        async send(to, data) {
          const amount = BigInt(`0x${data.slice(-64)}`);
          const arrived = opts.fee ? (amount * 95n) / 100n : amount;
          add({ status: 'filled', changes: [ch(TOKEN, 'TRAP', 18, -amount)], logs: [{ address: TOKEN, topics: [TRANSFER, word(1), `0x${'0'.repeat(24)}${TRAP_RECIPIENT.slice(2).toLowerCase()}`], data: word(arrived) }] });
          return { ok: true, text: 'filled' };
        },
      };
    };
    const out = mkdtempSync(join(tmpdir(), 'stuntman-runs-'));
    try {
      const spec = {
        project: 'trap-test',
        packs: [{ kind: 'token', token: TOKEN }],
        scenarios: ['crash'],
        steps: [{ name: 'Buy TSLA', swap: { from: 'USDG', to: 'TSLA', amount: '10' }, expect: { changes: { USDG: '-10', TSLA: { gte: '0.01' } }, only: ['USDG', 'TSLA'] } }],
      };
      const good = await runTests(spec, null, { fetcher, practice: fake(), stressed: async () => fake({ failSwaps: true }), runner: 't' });
      const by = (m, name) => m.steps.find((s) => s.name.startsWith(name));
      assert.equal(by(good.manifest, 'Token can be bought').status, 'passed', JSON.stringify(by(good.manifest, 'Token can be bought').checks));
      assert.equal(by(good.manifest, 'Buy TSLA').status, 'passed', JSON.stringify(by(good.manifest, 'Buy TSLA').checks));
      const bad = by(good.manifest, 'Buy TSLA [crash]');
      assert.equal(bad.scenario, 'crash');
      assert.equal(bad.status, 'passed', 'refusing on a crash day and losing nothing is safe');
      assert.equal(good.manifest.block, '0x10');
      assert.ok(good.manifest.steps.filter((s) => s.pack === 'token').length === 3);

      const trapped = await runTests({ project: 'trap-test', packs: [{ kind: 'token', token: TOKEN }] }, null, { practice: fake({ honeypot: true, fee: true, unlimited: true }), runner: 't' });
      const t = by(trapped.manifest, 'Token can be bought');
      assert.equal(t.status, 'failed');
      const labels = t.checks.filter((c) => !c.pass).map((c) => c.label).join(' | ');
      assert.match(labels, /transfer arrives in full \(5% kept back\)/);
      assert.match(labels, /can sell it back/);
      assert.match(labels, /no unlimited token approval/);

      const wrong = await runTests({ project: 'x', steps: [{ name: 'Buy', swap: { from: 'USDG', to: 'TSLA', amount: '10' }, expect: { changes: { USDG: '-9' }, only: ['USDG'] } }] }, null, { practice: fake(), runner: 't' });
      const wl = wrong.manifest.steps[0].checks.filter((c) => !c.pass).map((c) => c.label).join(' | ');
      assert.match(wl, /USDG changes by exactly -9 \(got -10\)/);
      assert.match(wl, /also changed: TSLA/);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  it('checks MCP servers: handshake, described tools, a bad call and a real one', async () => {
    const mcpFetch = async (_url, init) => {
      const req = JSON.parse(init.body);
      const reply = (result) => new Response(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: req.id, result })}\n\n`, { headers: { 'content-type': 'text/event-stream', 'mcp-session-id': 's1' } });
      if (req.method === 'initialize') return reply({ protocolVersion: '2025-06-18', serverInfo: { name: 'demo' }, capabilities: {} });
      if (req.method === 'notifications/initialized') return new Response(null, { status: 202 });
      assert.equal(init.headers['mcp-session-id'], 's1');
      if (req.method === 'tools/list') return reply({ tools: [{ name: 'recall', description: 'Recall a memory', inputSchema: { type: 'object' } }, { name: 'store', inputSchema: { type: 'object' } }] });
      if (req.params.name === 'recall') return reply({ content: [{ type: 'text', text: 'ok' }] });
      return reply({ isError: true, content: [{ type: 'text', text: 'Unknown tool' }] });
    };
    const run = await runTests({ project: 'x', packs: [{ kind: 'mcp', url: 'https://mcp.example/mcp', tool: 'recall' }] }, null, { fetcher: mcpFetch, runner: 't' });
    const st = run.manifest.steps[0];
    const byLabel = Object.fromEntries(st.checks.map((c) => [c.label.split(' (')[0], c.pass]));
    assert.equal(byLabel['handshake answers'], true);
    assert.equal(byLabel['lists its tools'], true);
    assert.equal(byLabel['every tool has a description and an input schema'], false, 'store has no description');
    assert.equal(byLabel['refuses an unknown tool cleanly'], true);
    assert.equal(byLabel['the tool recall answers without an error'], true);
    assert.equal(st.status, 'failed');
  });

  it('accepts a Content Security Policy as a header or in a meta tag', async () => {
    const page = (headers, body) => async () => new Response(body, { headers: { 'content-type': 'text/html', ...headers } });
    const step = { name: 'csp', http: { url: 'https://a.example' }, expect: { csp: true } };
    const run = async (f) => (await runTests({ project: 'x', steps: [step] }, null, { fetcher: f, runner: 't' })).manifest.steps[0];
    assert.equal((await run(page({ 'content-security-policy': "default-src 'self'" }, '<p>hi</p>'))).status, 'passed');
    assert.equal((await run(page({}, `<head><meta http-equiv="Content-Security-Policy" content="default-src 'self'"></head>`))).status, 'passed');
    const none = await run(page({}, '<head><meta name="description" content="Content-Security-Policy is mentioned here"></head>'));
    assert.equal(none.status, 'failed');
    assert.ok(none.checks.some((c) => /no header or meta tag/.test(c.label) && !c.pass));
  });

  it('pins every read to one block', async () => {
    const { PinnedRpc } = await import('../dist/pin.js');
    const seen = [];
    const rpc = new PinnedRpc('http://unused', '0x2a');
    rpc.constructor.prototype.__proto__.request = async function (m, p) {
      seen.push([m, p]);
      return '0x';
    };
    assert.equal(await rpc.request('eth_blockNumber'), '0x2a');
    await rpc.request('eth_call', [{ to: '0x1' }, 'latest']);
    assert.deepEqual(seen[0], ['eth_call', [{ to: '0x1' }, '0x2a']]);
  });
});
