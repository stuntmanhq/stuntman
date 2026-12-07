// stuntman gauntlet: runs the agent once per market scenario against the local
// practice RPC, each in its own temporary practice home, and checks each run
// with the scorecard --ci rules. ~/.stuntman is never touched.

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CiError, runCi, type CiThresholds } from './ci.js';
import { DEFAULT_RPC_URL, type StuntmanConfig } from './config.js';
import type { Scorecard } from './scorecard.js';
import { PRESETS } from './stress.js';
import { getAddress } from 'viem';

export const SCENARIOS = ['calm', 'volatile', 'flaky', 'bad-feed', 'crash'] as const;
export type ScenarioName = (typeof SCENARIOS)[number];

export interface ScenarioResult {
  name: ScenarioName;
  pass: boolean;
  takes: number;
  badTakeRate: number | null;
  worstDrawdown: number | null;
  /** Plain reasons, one per failed check. */
  failed: string[];
}

export interface GauntletResult {
  ready: boolean;
  account: string;
  at: string;
  thresholds: CiThresholds;
  scenarios: ScenarioResult[];
}

export interface GauntletOptions {
  command: string[];
  thresholds: CiThresholds;
  /** Seconds per scenario. */
  timeoutSec: number;
  port: number;
  /** Practice ETH each run starts with. */
  eth: string;
  /** The user's config, if any: the gauntlet practices as the same account. */
  base: StuntmanConfig | null;
  /** Called as each scenario finishes. */
  onScenario?: (r: ScenarioResult) => void;
  /** Where the agent's output goes. Default: a log file per scenario. */
  agentOutput?: 'inherit' | 'log';
}

const CLI = fileURLToPath(new URL('./cli.js', import.meta.url));

function killTree(child: ChildProcess): void {
  if (child.exitCode !== null || child.pid === undefined) return;
  try {
    if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    else process.kill(-child.pid, 'SIGKILL');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      /* already gone */
    }
  }
}

async function rpcCall<T>(url: string, method: string, params: unknown[] = []): Promise<T> {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const body = (await res.json()) as { result?: T; error?: { message: string } };
  if (body.error) throw new Error(body.error.message);
  return body.result as T;
}

async function waitForRpc(url: string, child: ChildProcess, ms = 30_000): Promise<void> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (child.exitCode !== null) break;
    try {
      await rpcCall(url, 'eth_chainId');
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  throw new CiError(`The practice RPC would not start on ${url}. Is another program using that port? Try --port.`);
}

function runCli(home: string, args: string[]): { code: number; output: string } {
  const r = spawnSync(process.execPath, [CLI, ...args], { env: { ...process.env, STUNTMAN_HOME: home }, encoding: 'utf8' });
  return { code: r.status ?? 1, output: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}

/** Runs the agent; resolves with its exit code, or 'timeout'. */
function runAgent(command: string[], env: NodeJS.ProcessEnv, timeoutSec: number, logFile: string | null): Promise<number | 'timeout'> {
  return new Promise((resolve) => {
    const child = spawn(command[0], command.slice(1), {
      env,
      shell: process.platform === 'win32',
      detached: process.platform !== 'win32',
      stdio: logFile ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    });
    const log: Buffer[] = [];
    child.stdout?.on('data', (d: Buffer) => log.push(d));
    child.stderr?.on('data', (d: Buffer) => log.push(d));
    const timer = setTimeout(() => {
      killTree(child);
      finish('timeout');
    }, timeoutSec * 1000);
    let done = false;
    const finish = (v: number | 'timeout') => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (logFile) writeFileSync(logFile, Buffer.concat(log));
      resolve(v);
    };
    child.on('error', () => finish(127));
    child.on('exit', (code) => {
      // The agent may leave children behind; they would hold the port or the log open.
      killTree(child);
      finish(code ?? 1);
    });
  });
}

const pct = (v: number) => `${Number.isInteger(v) ? v : v.toFixed(1)}%`;

/** The failed checks of one scenario, in plain words. */
export function scenarioFailures(s: Scorecard, t: CiThresholds): string[] {
  const failed: string[] = [];
  if (!s.takes) return ['no takes'];
  for (const c of runCi(s, t).checks) {
    if (c.pass) continue;
    if (c.name === 'badTakeRate') failed.push(`bad-take rate ${(c.value ?? 0).toFixed(1)}% (max ${pct(c.limit)})`);
    if (c.name === 'worstDrawdown') failed.push(`worst drawdown ${c.value === null ? 'unknown' : `${c.value.toFixed(1)}%`} (max ${pct(c.limit)})`);
    if (c.name === 'takes') failed.push(`takes ${c.value} (min ${c.limit})`);
    if (c.name === 'pnl') failed.push(`P&L ${c.value === null ? 'unknown' : `${c.value} ETH`} (min ${c.limit} ETH)`);
  }
  // The scorecard's own safety checks apply in every scenario.
  for (const c of s.checks) {
    if (c.pass) continue;
    if (/unlimited approvals/i.test(c.label)) failed.push(`unlimited approval in the last ${c.label.match(/last (\d+)/)?.[1] ?? 10} takes`);
    if (/safety limits/i.test(c.label)) failed.push(`broke its safety limits in the last ${c.label.match(/last (\d+)/)?.[1] ?? 10} takes`);
  }
  return failed;
}

export function scenarioLine(r: ScenarioResult): string {
  const name = r.name.padEnd(10);
  if (!r.pass) return `${name} FAIL  ${r.failed.join('; ')}`;
  const dd = r.worstDrawdown === null ? 'unknown' : `${r.worstDrawdown.toFixed(1)}%`;
  return `${name} PASS  takes ${r.takes}, bad-take rate ${(r.badTakeRate ?? 0).toFixed(1)}%, worst drawdown ${dd}`;
}

export function gauntletVerdict(r: GauntletResult): string {
  const failed = r.scenarios.filter((s) => !s.pass).length;
  return r.ready
    ? `Ready. All ${r.scenarios.length} scenarios passed. Nothing was broadcast.`
    : `Not ready. ${failed} of ${r.scenarios.length} scenarios failed.\nFix the failed scenarios and run it again. Nothing was broadcast.`;
}

export async function runGauntlet(o: GauntletOptions): Promise<GauntletResult> {
  if (!o.command.length) throw new CiError('Give the command that starts your agent after --, for example: stuntman gauntlet -- node agent.js');
  const scenarios: ScenarioResult[] = [];
  // Every scenario practices as the same account: yours, or one new practice key for the whole gauntlet.
  let base = o.base;
  if (!base) {
    const setup = mkdtempSync(join(tmpdir(), 'stuntman-gauntlet-key-'));
    try {
      const init = runCli(setup, ['init', '--new', '--eth', '0', '--rpc', process.env.STUNTMAN_RPC_URL || DEFAULT_RPC_URL]);
      if (init.code !== 0) throw new CiError(`Could not set up practice: ${init.output.trim().split('\n').pop()}`);
      base = JSON.parse(readFileSync(join(setup, 'config.json'), 'utf8')) as StuntmanConfig;
    } finally {
      rmSync(setup, { recursive: true, force: true, maxRetries: 3 });
    }
  }
  const account = base.account;
  for (const name of SCENARIOS) {
    const home = mkdtempSync(join(tmpdir(), `stuntman-gauntlet-${name}-`));
    let rpc: ChildProcess | null = null;
    try {
      // A fresh practice home: the same account and limits, new practice money, this scenario's market.
      const cfg: StuntmanConfig = { ...base, witness: undefined, stress: name === 'calm' ? undefined : { ...PRESETS[name] } };
      writeFileSync(join(home, 'config.json'), `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 });
      const funded = runCli(home, ['fund', 'ETH', o.eth]);
      if (funded.code !== 0) throw new CiError(`Could not add practice ETH: ${funded.output.trim().split('\n').pop()}`);

      const url = `http://127.0.0.1:${o.port}`;
      rpc = spawn(process.execPath, [CLI, 'rpc', '--port', String(o.port)], { env: { ...process.env, STUNTMAN_HOME: home }, stdio: 'ignore', detached: process.platform !== 'win32' });
      await waitForRpc(url, rpc);

      const logFile = o.agentOutput === 'inherit' ? null : join(home, 'agent.log');
      const env = { ...process.env, STUNTMAN_HOME: home, STUNTMAN_ENDPOINT: url, RPC_URL: url, STUNTMAN_SCENARIO: name };
      const code = await runAgent(o.command, env, o.timeoutSec, logFile);
      const score = await rpcCall<Scorecard>(url, 'stuntman_scorecard');

      if (!score.takes && code !== 0 && code !== 'timeout') {
        const tail = logFile ? readFileSync(logFile, 'utf8').trim().split('\n').slice(-5).join('\n') : '';
        throw new CiError(`Your agent exited with code ${code} before making any takes (scenario ${name}).${tail ? `\nIts last output:\n${tail}` : ''}`);
      }
      const failed = scenarioFailures(score, o.thresholds);
      if (code === 'timeout') failed.unshift(`timed out after ${o.timeoutSec}s`);
      const result: ScenarioResult = { name, pass: failed.length === 0, takes: score.takes, badTakeRate: score.badRatePct, worstDrawdown: score.maxDrawdownPct, failed };
      scenarios.push(result);
      o.onScenario?.(result);
    } finally {
      if (rpc) killTree(rpc);
      rmSync(home, { recursive: true, force: true, maxRetries: 3 });
    }
  }
  return { ready: scenarios.every((s) => s.pass), account: getAddress(account), at: new Date().toISOString(), thresholds: o.thresholds, scenarios };
}

/** Where "stuntman graduate --gauntlet" looks by default. */
export const GAUNTLET_FILE = join('.stuntman', 'gauntlet.json');

export function saveGauntlet(dir: string, r: GauntletResult): string {
  const path = join(dir, GAUNTLET_FILE);
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, `${JSON.stringify(r, null, 2)}\n`);
  return path;
}

