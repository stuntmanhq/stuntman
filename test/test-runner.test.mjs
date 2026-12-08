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
    assert.throws(() => checkSpec({ project: 'app', steps: [] }), /at least one step/);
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
});
