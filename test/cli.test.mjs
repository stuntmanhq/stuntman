// The command line and the MCP server, run as real child processes against a
// local chain, the way people and agents will use them.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPublicClient, createWalletClient, encodeFunctionData, http, parseAbi, parseEther } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { startAnvil, deployFixtures, freePort, chain } from './helpers.mjs';

const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'cli.js');
const ERC20 = parseAbi([
  'function approve(address,uint256) returns (bool)',
  'function balanceOf(address) view returns (uint256)',
]);
const POOL = parseAbi(['function swap(address,uint256,uint256) returns (uint256)']);

const anvil = await startAnvil();
const fx = await deployFixtures(anvil.url);
const A = fx.addresses;
const real = createPublicClient({ chain, transport: http(anvil.url) });
const startBlock = await real.getBlockNumber();

function run(home, args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env: { ...process.env, STUNTMAN_HOME: home, STUNTMAN_RPC_URL: '', ...env },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

function textOf(result) {
  return result.content.map((c) => c.text).join('\n');
}

after(() => anvil.stop());

describe('cli', () => {
  let home;
  before(() => {
    home = mkdtempSync(join(tmpdir(), 'stuntman-cli-'));
  });
  after(() => rmSync(home, { recursive: true, force: true }));

  it('prints the version and help', async () => {
    const v = await run(home, ['--version']);
    assert.equal(v.code, 0);
    assert.equal(v.stdout.trim(), JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
    const h = await run(home, ['help']);
    assert.equal(h.code, 0);
    assert.match(h.stdout, /stuntman init --address/);
    const bare = await run(home, []);
    assert.equal(bare.code, 0);
    assert.match(bare.stdout, /Practice mode for AI agents/);
  });

  it('explains what to do before setup', async () => {
    const r = await run(home, ['takes']);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /stuntman init/);
  });

  it('refuses init without an account', async () => {
    const r = await run(home, ['init', '--rpc', anvil.url]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /--address/);
  });

  it('reports an unreachable RPC clearly', async () => {
    const r = await run(home, ['init', '--new', '--rpc', 'http://127.0.0.1:9']);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /Could not reach/);
  });

  it('sets up a watch-only practice account', async () => {
    const wallet = '0x00000000000000000000000000000000000cafe1';
    const r = await run(home, ['init', '--address', wallet, '--rpc', anvil.url, '--eth', '3']);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /Practicing as\s+0x00000000000000000000000000000000000CAFE1/i);
    assert.match(r.stdout, /Chain\s+4663/);
    assert.match(r.stdout, /Practice ETH set to 3/);
    assert.match(r.stdout, /claude mcp add stuntman/);
    const mode = statSync(join(home, 'config.json')).mode & 0o777;
    assert.equal(mode, 0o600);
  });

  it('funds and lists balances', async () => {
    const f = await run(home, ['fund', A.tokenA, '250']);
    assert.equal(f.code, 0, f.stderr);
    assert.match(f.stdout, /Added 250 ALFA/);
    const b = await run(home, ['balances']);
    assert.equal(b.code, 0, b.stderr);
    assert.match(b.stdout, /ETH\s+3\b/);
    assert.match(b.stdout, /ALFA\s+250\b/);
  });

  it('rejects bad fund input', async () => {
    const r = await run(home, ['fund', 'nonsense', '1']);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /not ETH, USDG or a token address/);
  });

  it('shows status and the go-live checklist', async () => {
    const r = await run(home, ['status']);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /Ready to go live: not yet/);
    assert.match(r.stdout, /No takes yet/);
  });

  it('runs doctor', async () => {
    const r = await run(home, ['doctor']);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /eth_simulateV1 yes/);
    assert.match(r.stdout, /Permit2\s+deployed/);
  });

  it('prints connect lines', async () => {
    const r = await run(home, ['connect', 'json']);
    assert.equal(r.code, 0);
    assert.deepEqual(JSON.parse(r.stdout).mcpServers.stuntman.args, ['-y', 'stuntman', 'mcp']);
    const v = await run(home, ['connect', 'virtuals']);
    assert.match(v.stdout, /stuntmanWorker/);
    const e = await run(home, ['connect', 'eliza']);
    assert.match(e.stdout, /stuntmanPlugin/);
    const o = await run(home, ['connect', 'openclaw']);
    assert.match(o.stdout, /openclaw\/skills/);
    const p = await run(home, ['connect', 'priors']);
    assert.match(p.stdout, /PRIORS_RPC=/);
    assert.match(p.stdout, /PRIORS_MAX_SPEND_USD=0/);
    assert.match((await run(home, ['connect', 'openai'])).stdout, /stuntman\/openai/);
    assert.match((await run(home, ['connect', 'langchain'])).stdout, /stuntman\/langchain/);
    assert.match((await run(home, ['connect', 'agentkit'])).stdout, /stuntman\/agentkit/);
    assert.match((await run(home, ['connect', 'attesta'])).stdout, /\/attesta/);
    const bad = await run(home, ['connect', 'nonsense']);
    assert.equal(bad.code, 1);
    assert.match(bad.stderr, /Unknown connect target "nonsense"/);
    assert.match(bad.stderr, /cursor, vscode, windsurf, cline, gemini/);
  });

  it('prints editor configs as valid JSON, lists targets, and keeps the docs and server.json in step', async () => {
    const { CONNECT_TARGET_NAMES } = await import('../dist/connect-targets.js');
    const where = { cursor: /~\/\.cursor\/mcp\.json/, vscode: /\.vscode\/mcp\.json/, windsurf: /~\/\.codeium\/windsurf\/mcp_config\.json/, cline: /cline_mcp_settings\.json/, gemini: /~\/\.gemini\/settings\.json/ };
    for (const [target, file] of Object.entries(where)) {
      const r = await run(home, ['connect', target]);
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout.split('\n')[0], file);
      const cfg = JSON.parse(r.stdout.split('\n').filter((l) => !l.startsWith('#')).join('\n'));
      const server = target === 'vscode' ? cfg.servers.stuntman : cfg.mcpServers.stuntman;
      assert.deepEqual(server.args, ['-y', 'stuntman', 'mcp']);
      if (target === 'vscode') assert.equal(server.type, 'stdio');
    }
    const list = await run(home, ['connect']);
    assert.equal(list.code, 0);
    for (const t of CONNECT_TARGET_NAMES) assert.match(list.stdout, new RegExp(`stuntman connect ${t}\\b`));
    assert.doesNotMatch(list.stdout, /"command"/, 'the list, not every config');
    const root = join(dirname(fileURLToPath(import.meta.url)), '..');
    const line = `stuntman connect [${CONNECT_TARGET_NAMES.join('|')}]`;
    assert.ok(readFileSync(join(root, 'site', 'docs.html'), 'utf8').includes(line), 'docs command list');
    assert.ok(readFileSync(join(root, 'README.md'), 'utf8').includes(line), 'README command list');
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    const server = JSON.parse(readFileSync(join(root, 'server.json'), 'utf8'));
    assert.equal(server.name, pkg.mcpName);
    assert.equal(server.version, pkg.version);
    assert.equal(server.packages[0].version, pkg.version);
    assert.equal(server.packages[0].identifier, pkg.name);
    assert.ok(server.description.length <= 100);
  });

  it('starts a new practice key with 1 practice ETH', async () => {
    const fresh = mkdtempSync(join(tmpdir(), 'stuntman-new-'));
    try {
      const r = await run(fresh, ['init', '--new', '--rpc', anvil.url]);
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /Practice ETH set to 1\b/);
    } finally {
      rmSync(fresh, { recursive: true, force: true });
    }
  });

  it('sends a practice transaction from the command line', async () => {
    const ok = await run(home, ['send', '--to', '0x000000000000000000000000000000000000bEEF', '--value', '0.1']);
    assert.equal(ok.code, 0, ok.stderr + ok.stdout);
    assert.match(ok.stdout, /Nothing was broadcast/);
    const tooMuch = await run(home, ['send', '--to', '0x000000000000000000000000000000000000bEEF', '--value', '999']);
    assert.notEqual(tooMuch.code, 0);
    assert.match(tooMuch.stdout + tooMuch.stderr, /afford|enough|insufficient/i);
  });

  it('needs --yes to reset', async () => {
    const r = await run(home, ['reset']);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /--yes/);
    const ok = await run(home, ['reset', '--yes']);
    assert.equal(ok.code, 0);
    const b = await run(home, ['balances']);
    assert.match(b.stdout, /ETH\s+0\b/);
  });

  it('rejects an unknown command', async () => {
    const r = await run(home, ['launch']);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /Unknown command "launch"/);
  });
});

describe('rpc command', () => {
  let home;
  let child;
  let url;
  before(async () => {
    home = mkdtempSync(join(tmpdir(), 'stuntman-rpc-'));
    const init = await run(home, ['init', '--new', '--rpc', anvil.url, '--eth', '2']);
    assert.equal(init.code, 0, init.stderr);
    const port = await freePort();
    url = `http://127.0.0.1:${port}`;
    child = spawn(process.execPath, [CLI, 'rpc', '--port', String(port)], { env: { ...process.env, STUNTMAN_HOME: home } });
    child.stderrText = '';
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('rpc did not start')), 15000);
      child.stderr.on('data', (d) => {
        child.stderrText += d;
        if (child.stderrText.includes('Press Ctrl+C')) {
          clearTimeout(timer);
          resolve();
        }
      });
    });
  });
  after(() => {
    child.kill();
    rmSync(home, { recursive: true, force: true });
  });

  it('serves practice sends from a separate process and logs the take', async () => {
    const config = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'));
    const agent = createWalletClient({ account: privateKeyToAccount(config.practiceKey), chain, transport: http(url) });
    const pub = createPublicClient({ chain, transport: http(url) });
    const hash = await agent.sendTransaction({ to: '0x00000000000000000000000000000000000b0b01', value: parseEther('0.5') });
    const receipt = await pub.waitForTransactionReceipt({ hash });
    assert.equal(receipt.status, 'success');
    const bal = await pub.getBalance({ address: config.account });
    assert.ok(bal < parseEther('1.5') && bal > parseEther('1.49'));
    await new Promise((r) => setTimeout(r, 100));
    assert.match(child.stderrText, /Take 1\s+filled\s+Sent 0.5 ETH/);
    // The CLI reads the same takes the RPC wrote.
    const takes = await run(home, ['takes']);
    assert.match(takes.stdout, /Sent 0.5 ETH/);
  });

  it('refuses requests from websites and rebound hostnames', async () => {
    const { request } = await import('node:http');
    const port = Number(new URL(url).port);
    const ask = (headers) =>
      new Promise((resolve, reject) => {
        const req = request({ host: '127.0.0.1', port, method: 'POST', path: '/', headers: { 'content-type': 'application/json', ...headers } }, (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode));
        });
        req.on('error', reject);
        req.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }));
      });
    assert.equal(await ask({ origin: 'https://evil.example' }), 403);
    assert.equal(await ask({ host: 'evil.example:8545' }), 403);
    assert.equal(await ask({ origin: 'http://localhost:3000' }), 200);
    assert.equal(await ask({}), 200);
  });

  it('answers GET with a short status page', async () => {
    const res = await fetch(url);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.name, 'stuntman');
    assert.equal(body.practicing, true);
  });

  it('serves local take pages linked from its log', async () => {
    assert.match(child.stderrText, new RegExp(`Your takes: ${url}/takes`));
    assert.match(child.stderrText, new RegExp(`Sent 0.5 ETH\\s+${url}/takes/1`));
    const list = await fetch(`${url}/takes`);
    assert.equal(list.status, 200);
    assert.match(await list.text(), /href="\/takes\/1"[\s\S]*Sent 0\.5 ETH/);
    const one = await fetch(`${url}/takes/1`);
    assert.equal(one.status, 200);
    assert.match(await one.text(), /Take 1: Filled/);
    assert.equal((await fetch(`${url}/takes/99`)).status, 404);
    const viaCli = await run(home, ['take', '1']);
    assert.match(viaCli.stdout, /\/takes\/1/);
  });
});

describe('mcp server', () => {
  let home;
  let client;
  let account;
  before(async () => {
    home = mkdtempSync(join(tmpdir(), 'stuntman-mcp-'));
    const init = await run(home, ['init', '--new', '--rpc', anvil.url, '--eth', '5']);
    assert.equal(init.code, 0, init.stderr);
    account = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')).account;
    client = new Client({ name: 'test-agent', version: '1.0.0' });
    await client.connect(
      new StdioClientTransport({ command: process.execPath, args: [CLI, 'mcp'], env: { ...process.env, STUNTMAN_HOME: home }, stderr: 'pipe' }),
    );
  });
  after(async () => {
    await client.close();
    rmSync(home, { recursive: true, force: true });
  });

  const call = (name, args = {}) => client.callTool({ name, arguments: args });

  it('lists the practice wallet tools', async () => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    assert.deepEqual(names, [
      'fund_practice',
      'get_balances',
      'get_take',
      'list_takes',
      'practice_status',
      'reset_practice',
      'scorecard',
      'send_transaction',
      'sign_message',
      'sign_typed_data',
      'swap',
      'wallet_address',
    ]);
    assert.match(client.getInstructions() ?? '', /PRACTICE wallet/);
  });

  it('gives the wallet address', async () => {
    const r = await call('wallet_address');
    const info = JSON.parse(textOf(r));
    assert.equal(info.address, account);
    assert.equal(info.chainId, 4663);
    assert.equal(info.practice, true);
  });

  it('funds a token in whole units', async () => {
    const r = await call('fund_practice', { asset: A.tokenA, amount: '1000' });
    assert.ok(!r.isError, textOf(r));
    assert.match(textOf(r), /Added 1000 ALFA/);
  });

  it('approves and swaps through send_transaction', async () => {
    const approve = await call('send_transaction', {
      to: A.tokenA,
      data: encodeFunctionData({ abi: ERC20, functionName: 'approve', args: [A.pool, parseEther('100')] }),
    });
    assert.ok(!approve.isError, textOf(approve));
    assert.match(textOf(approve), /Approved .* to spend 100 ALFA/);
    assert.match(textOf(approve), /Nothing was broadcast/);
    const swap = await call('send_transaction', {
      to: A.pool,
      data: encodeFunctionData({ abi: POOL, functionName: 'swap', args: [A.tokenA, parseEther('100'), 0n] }),
      value: '0',
    });
    assert.ok(!swap.isError, textOf(swap));
    assert.match(textOf(swap), /Swapped 100 ALFA for [\d.]+ BRAVO/);
    const balances = textOf(await call('get_balances'));
    assert.match(balances, /ALFA\s+900\b/);
    assert.match(balances, /BRAVO\s+[\d.]+/);
  });

  it('deploys a contract when "to" is left out', async () => {
    const { compileFixtures } = await import('./helpers.mjs');
    const c = compileFixtures();
    const r = await call('send_transaction', { data: c.Counter.bytecode });
    assert.ok(!r.isError, textOf(r));
    assert.match(textOf(r), /Deployed a contract at 0x/);
    assert.match(textOf(r), /Contract address: 0x[0-9a-fA-F]{40}/);
    const empty = await call('send_transaction', {});
    assert.ok(empty.isError);
  });

  it('marks a bad take as an error with the reason', async () => {
    const r = await call('send_transaction', { to: A.reverter, data: '0xa9cc4718' });
    assert.ok(!r.isError);
    assert.match(textOf(r), /nope/);
  });

  it('validates input', async () => {
    const r = await call('send_transaction', { to: 'pool', data: '0x' });
    assert.ok(r.isError);
    assert.match(textOf(r), /not an address/);
    const odd = await call('send_transaction', { to: A.pool, data: '0xabc' });
    assert.ok(odd.isError);
    const v = await call('send_transaction', { to: A.pool, value: '1.5' });
    assert.ok(v.isError);
  });

  it('lists and shows takes', async () => {
    const list = textOf(await call('list_takes', { limit: 5 }));
    assert.match(list, /Take 2\s+filled\s+Swapped/);
    const one = textOf(await call('get_take', { id: 2 }));
    assert.match(one, /Swapped 100 ALFA/);
    const missing = await call('get_take', { id: 99 });
    assert.ok(missing.isError);
  });

  it('signs with the practice key only', async () => {
    const sig = textOf(await call('sign_message', { message: 'hello' }));
    assert.match(sig, /^0x[0-9a-f]{130}$/);
  });

  it('reports status', async () => {
    const s = textOf(await call('practice_status'));
    assert.match(s, /Takes: 4 \(3 filled, 1 bad\)/);
    assert.match(s, /eth_simulateV1/);
  });

  it('never broadcast anything', async () => {
    assert.equal(await real.getBlockNumber(), startBlock);
    assert.equal(await real.readContract({ address: A.tokenA, abi: ERC20, functionName: 'balanceOf', args: [account] }), 0n);
  });

  it('resets only when confirmed', async () => {
    const bad = await client.callTool({ name: 'reset_practice', arguments: {} }).catch((e) => ({ isError: true, content: [{ text: e.message }] }));
    assert.ok(bad.isError);
    const ok = await call('reset_practice', { confirm: true });
    assert.match(textOf(ok), /Practice reset/);
    assert.match(textOf(await call('list_takes')), /No takes yet/);
  });
});

describe('mcp server in watch-only mode', () => {
  it('does not offer signing tools', async () => {
    const home = mkdtempSync(join(tmpdir(), 'stuntman-mcp-shadow-'));
    try {
      const init = await run(home, ['init', '--address', '0x00000000000000000000000000000000000cafe2', '--rpc', anvil.url]);
      assert.equal(init.code, 0, init.stderr);
      const client = new Client({ name: 'test-agent', version: '1.0.0' });
      await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, 'mcp'], env: { ...process.env, STUNTMAN_HOME: home }, stderr: 'pipe' }));
      const { tools } = await client.listTools();
      assert.ok(!tools.some((t) => t.name.startsWith('sign_')));
      await client.close();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
