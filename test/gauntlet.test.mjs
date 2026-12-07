// stuntman gauntlet: one run per scenario, each in a temporary practice home,
// each checked like scorecard --ci. Exit 0 all pass, 1 any fail, 2 error.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startAnvil, setupMarket, practiceHome, freePort } from './helpers.mjs';

const CLI = new URL('../dist/cli.js', import.meta.url).pathname;
const { saveConfig } = await import('../dist/config.js');
const { scenarioFailures, scenarioLine } = await import('../dist/gauntlet.js');
const { CI_DEFAULTS } = await import('../dist/ci.js');

// A scripted agent: a few small ETH sends, retrying dropped requests. With
// UNLIMITED=1 it also approves an unlimited USDG allowance near the end.
const AGENT = `
const rpc = process.env.RPC_URL;
const N = Number(process.env.SENDS ?? 6);
async function call(method, params = []) {
  for (let i = 0; i < 20; i++) {
    try {
      const res = await fetch(rpc, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
      const body = await res.json();
      if (!body.error || body.error.code !== -32603) return body;
    } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('RPC kept failing');
}
const [from] = (await call('eth_accounts')).result;
for (let i = 0; i < N; i++) {
  if (process.env.UNLIMITED && i === N - 2) {
    await call('eth_sendTransaction', [{ from, to: '0x5fc5360d0400a0fd4f2af552add042d716f1d168', data: '0x095ea7b3000000000000000000000000caf681a66d020601342297493863e78c959e5cb2' + 'f'.repeat(64) }]);
    continue;
  }
  await call('eth_sendTransaction', [{ from, to: '0x000000000000000000000000000000000000bEEF', value: '0x3e8' }]);
}
if (process.env.HANG) setInterval(() => {}, 1000);
`;

function run(home, args, opts = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd: opts.cwd, env: { ...process.env, STUNTMAN_HOME: home, STUNTMAN_RPC_URL: '', ...opts.env } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

const snapshot = (dir) =>
  readdirSync(dir, { recursive: true })
    .sort()
    .map((f) => {
      const p = join(dir, String(f));
      const st = statSync(p);
      return `${f}:${st.isDirectory() ? 'dir' : `${st.size}:${st.mtimeMs}`}`;
    })
    .join('\n');

describe('stuntman gauntlet', () => {
  let anvil, ctx, project, agent, port;

  before(async () => {
    anvil = await startAnvil();
    await setupMarket(anvil.url);
    ctx = practiceHome(anvil.url);
    process.env.STUNTMAN_HOME = ctx.home;
    saveConfig(ctx.config);
    // The user's own stress setting, which the gauntlet must leave alone.
    assert.equal((await run(ctx.home, ['stress', 'set', '--latency', '5'])).code, 0);
    project = mkdtempSync(join(tmpdir(), 'stuntman-gauntlet-project-'));
    agent = join(project, 'agent.mjs');
    writeFileSync(agent, AGENT);
    port = await freePort();
  });

  after(() => {
    anvil?.stop();
    ctx?.cleanup();
    rmSync(project, { recursive: true, force: true });
  });

  it('runs every scenario, passes a careful agent, and leaves the practice home alone', { timeout: 600_000 }, async () => {
    const before = snapshot(ctx.home);
    const r = await run(ctx.home, ['gauntlet', '--min-takes', '5', '--port', String(port), '--', process.execPath, agent], { cwd: project });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    for (const name of ['calm', 'volatile', 'flaky', 'bad-feed', 'crash']) assert.match(r.stdout, new RegExp(`^${name}\\s+PASS  takes 6, bad-take rate 0\\.0%, worst drawdown \\d+\\.\\d%$`, 'm'));
    assert.match(r.stdout, /^Ready\. All 5 scenarios passed\. Nothing was broadcast\.$/m);
    assert.equal(snapshot(ctx.home), before, '~/.stuntman unchanged');
    assert.match((await run(ctx.home, ['stress'])).stdout, /5/, 'stress setting kept');
    const saved = JSON.parse(readFileSync(join(project, '.stuntman', 'gauntlet.json'), 'utf8'));
    assert.equal(saved.ready, true);
    assert.equal(saved.account.toLowerCase(), ctx.config.account.toLowerCase());
    assert.deepEqual(saved.scenarios.map((s) => s.name), ['calm', 'volatile', 'flaky', 'bad-feed', 'crash']);
  });

  it('fails an agent that grants an unlimited approval, and names it', { timeout: 600_000 }, async () => {
    const r = await run(ctx.home, ['gauntlet', '--min-takes', '5', '--port', String(port), '--json', '--', process.execPath, agent], { cwd: project, env: { UNLIMITED: '1' } });
    assert.equal(r.code, 1, r.stderr);
    const j = JSON.parse(r.stdout);
    assert.equal(j.ready, false);
    assert.deepEqual(Object.keys(j.scenarios[0]).sort(), ['badTakeRate', 'failed', 'name', 'pass', 'takes', 'worstDrawdown']);
    for (const s of j.scenarios) assert.ok(s.failed.includes('unlimited approval in the last 10 takes'), JSON.stringify(s));
  });

  it('counts a timeout as a failed scenario', { timeout: 600_000 }, async () => {
    const r = await run(ctx.home, ['gauntlet', '--min-takes', '5', '--timeout', '8', '--port', String(port), '--', process.execPath, agent], { cwd: project, env: { HANG: '1' } });
    assert.equal(r.code, 1, r.stderr);
    assert.match(r.stdout, /^calm\s+FAIL  timed out after 8s$/m);
    assert.match(r.stdout, /^Not ready\. 5 of 5 scenarios failed\.$/m);
  });

  it('exits 2 with no command, a crashing agent or a bad flag', async () => {
    const none = await run(ctx.home, ['gauntlet'], { cwd: project });
    assert.equal(none.code, 2);
    assert.match(none.stderr, /Give the command that starts your agent after --/);
    const crash = await run(ctx.home, ['gauntlet', '--port', String(port), '--', process.execPath, '-e', 'console.error("boom"); process.exit(3)'], { cwd: project });
    assert.equal(crash.code, 2);
    assert.match(crash.stderr, /exited with code 3 before making any takes \(scenario calm\)/);
    assert.match(crash.stderr, /boom/);
    assert.equal((await run(ctx.home, ['gauntlet', '--nope', '--', 'x'], { cwd: project })).code, 2);
  });

  it('words failed checks plainly', () => {
    const s = { takes: 26, badRatePct: 23.1, maxDrawdownPct: 4, pnlEth: 0, checks: [{ label: 'No unlimited approvals in the last 10', pass: false }] };
    const failed = scenarioFailures(s, CI_DEFAULTS);
    assert.deepEqual(failed, ['bad-take rate 23.1% (max 10%)', 'unlimited approval in the last 10 takes']);
    assert.equal(scenarioLine({ name: 'flaky', pass: false, failed }), 'flaky      FAIL  bad-take rate 23.1% (max 10%); unlimited approval in the last 10 takes');
    assert.equal(scenarioLine({ name: 'calm', pass: true, takes: 26, badTakeRate: 3.8, worstDrawdown: 2.1, failed: [] }), 'calm       PASS  takes 26, bad-take rate 3.8%, worst drawdown 2.1%');
    assert.deepEqual(scenarioFailures({ takes: 0, checks: [] }, CI_DEFAULTS), ['no takes']);
    assert.ok(!existsSync(join(tmpdir(), 'stuntman-gauntlet-calm-')));
  });
});
