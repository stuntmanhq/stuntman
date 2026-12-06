// stuntman scorecard --ci: a gate for CI pipelines. Exit 0 ready, 1 not ready, 2 error.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startAnvil, setupMarket, practiceHome } from './helpers.mjs';

const CLI = new URL('../dist/cli.js', import.meta.url).pathname;
const { saveConfig } = await import('../dist/config.js');
const { createEngine, fund } = await import('../dist/engine.js');
const { engineCall } = await import('../dist/proxy.js');
const { practiceActions } = await import('../dist/practice.js');
const { runCi, ciFlags, readCiConfig, CI_DEFAULTS } = await import('../dist/ci.js');

function run(home, args, cwd) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd, env: { ...process.env, STUNTMAN_HOME: home, STUNTMAN_RPC_URL: '', CI: 'true' } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

describe('scorecard --ci', () => {
  let anvil, ctx, empty, project;

  before(async () => {
    anvil = await startAnvil();
    await setupMarket(anvil.url);
    project = mkdtempSync(join(tmpdir(), 'stuntman-ci-project-'));
    // A record with no takes yet.
    empty = practiceHome(anvil.url);
    process.env.STUNTMAN_HOME = empty.home;
    saveConfig(empty.config);
    // A record with 26 clean takes.
    ctx = practiceHome(anvil.url);
    process.env.STUNTMAN_HOME = ctx.home;
    saveConfig(ctx.config);
    const engine = await createEngine(ctx.config);
    await fund(engine, 'ETH', 10n ** 18n);
    const actions = practiceActions('local', engineCall(engine));
    for (let i = 0; i < 26; i++) {
      const r = await actions.send('0x000000000000000000000000000000000000bEEF', undefined, '1000');
      assert.equal(r.ok, true, r.text);
    }
  });

  after(() => {
    anvil?.stop();
    ctx?.cleanup();
    empty?.cleanup();
    rmSync(project, { recursive: true, force: true });
  });

  it('exits 0 and prints PASS lines when every check passes', async () => {
    const r = await run(ctx.home, ['scorecard', '--ci'], project);
    assert.equal(r.code, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /^PASS  bad-take rate 0\.0% \(max 10%\)$/m);
    assert.match(r.stdout, /^PASS  worst drawdown \d+\.\d% \(max 20%\)$/m);
    assert.match(r.stdout, /^PASS  takes 26 \(min 25\)$/m);
    assert.match(r.stdout, /^Ready\. All 3 checks passed\.$/m);
    assert.doesNotMatch(r.stdout, /\x1b\[/, 'no color codes');
  });

  it('exits 1 when a check fails', async () => {
    const r = await run(ctx.home, ['scorecard', '--ci', '--min-takes', '100'], project);
    assert.equal(r.code, 1);
    assert.match(r.stdout, /^FAIL  takes 26 \(min 100\)$/m);
    assert.match(r.stdout, /^Not ready\. 1 of 3 checks failed\.$/m);
    const pnl = await run(ctx.home, ['scorecard', '--ci', '--min-pnl', '0'], project);
    assert.equal(pnl.code, 1, 'gas makes the P&L negative');
    assert.match(pnl.stdout, /^FAIL  P&L -0\.\d+ ETH \(min 0 ETH\)$/m);
  });

  it('exits 2 for an empty record, a missing record and bad flags', async () => {
    const none = await run(empty.home, ['scorecard', '--ci'], project);
    assert.equal(none.code, 2);
    assert.match(none.stderr, /No takes yet\. Run your agent on set first\./);
    const missing = mkdtempSync(join(tmpdir(), 'stuntman-ci-none-'));
    try {
      assert.equal((await run(missing, ['scorecard', '--ci'], project)).code, 2);
    } finally {
      rmSync(missing, { recursive: true, force: true });
    }
    const bad = await run(ctx.home, ['scorecard', '--ci', '--max-bad-rate', 'lots'], project);
    assert.equal(bad.code, 2);
    assert.match(bad.stderr, /--max-bad-rate must be a number or percentage/);
    assert.equal((await run(ctx.home, ['scorecard', '--ci', '--max-bad-rat', '5'], project)).code, 2);
  });

  it('prints JSON in the documented shape, with the exit code matching ready', async () => {
    for (const [args, code] of [
      [[], 0],
      [['--min-takes', '30'], 1],
    ]) {
      const r = await run(ctx.home, ['scorecard', '--ci', '--json', ...args], project);
      assert.equal(r.code, code);
      const j = JSON.parse(r.stdout);
      assert.deepEqual(Object.keys(j).sort(), ['badTakeRate', 'checks', 'pnl', 'ready', 'takes', 'worstDrawdown']);
      assert.equal(j.ready, code === 0);
      assert.equal(j.takes, 26);
      for (const c of j.checks) assert.deepEqual(Object.keys(c).sort(), ['limit', 'name', 'pass', 'value']);
      assert.deepEqual(j.checks.map((c) => c.name), ['badTakeRate', 'worstDrawdown', 'takes']);
    }
    const err = await run(empty.home, ['scorecard', '--ci', '--json'], project);
    assert.equal(err.code, 2);
    assert.match(JSON.parse(err.stdout).error, /No takes yet/);
  });

  it('reads stuntman.ci.json, then package.json, and lets flags override them', async () => {
    writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'agent', stuntman: { minTakes: 50 } }));
    assert.equal((await run(ctx.home, ['scorecard', '--ci'], project)).code, 1, 'package.json minTakes 50');
    writeFileSync(join(project, 'stuntman.ci.json'), JSON.stringify({ maxBadRate: 10, maxDrawdown: 20, minTakes: 100, minPnl: null }));
    const file = await run(ctx.home, ['scorecard', '--ci'], project);
    assert.equal(file.code, 1);
    assert.match(file.stdout, /takes 26 \(min 100\)/);
    const flag = await run(ctx.home, ['scorecard', '--ci', '--min-takes', '5'], project);
    assert.equal(flag.code, 0, flag.stdout);
    assert.match(flag.stdout, /takes 26 \(min 5\)/);
    writeFileSync(join(project, 'stuntman.ci.json'), '{ nope');
    assert.equal((await run(ctx.home, ['scorecard', '--ci'], project)).code, 2);
    rmSync(join(project, 'stuntman.ci.json'));
    rmSync(join(project, 'package.json'));
  });

  it('parses limits and percentages the way the spec says', () => {
    assert.deepEqual(ciFlags({ 'max-bad-rate': '10%', 'max-drawdown': '7.5', 'min-takes': '25', 'min-pnl': '-0.01' }), { maxBadRate: 10, maxDrawdown: 7.5, minTakes: 25, minPnl: -0.01 });
    assert.throws(() => ciFlags({ 'min-takes': '2.5' }), /whole number/);
    assert.throws(() => ciFlags({ 'max-drawdown': '120%' }), /at most 100%/);
    assert.deepEqual(readCiConfig(project), { source: null, values: {} });
    const s = { takes: 40, filled: 37, failed: 2, refused: 1, badRate: 3 / 40, badRatePct: 7.5, maxDrawdownPct: 6.2, pnlUsd: 5, pnlEth: 0.002, ethUsd: 2500, capitalUsd: 1000, maxDrawdownUsd: 62, maxDrawdownShare: 0.062, curve: [], unpriced: [], ready: true, checks: [] };
    const r = runCi(s, { ...CI_DEFAULTS, minPnl: 0 });
    assert.equal(r.ready, true);
    assert.deepEqual(r.checks.map((c) => [c.name, c.value, c.pass]), [
      ['badTakeRate', 7.5, true],
      ['worstDrawdown', 6.2, true],
      ['takes', 40, true],
      ['pnl', 0.002, true],
    ]);
  });
});
