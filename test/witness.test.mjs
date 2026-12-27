import { createServer } from 'node:http';
// Witnessed practice end to end on a local chain: register, practice through
// the hosted endpoint, signed takes, free takes then charges, running out of
// credit, and the daily settlement that anchors the root and burns.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createPublicClient, getAddress, createWalletClient, http as viemHttp, parseEther, parseAbi, recoverMessageAddress } from 'viem';
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { startAnvil, deployFixtures, setupMarket, chain, freePort } from './helpers.mjs';

const CLI = new URL('../dist/cli.js', import.meta.url).pathname;

const W = await import('../dist/witness.js');
const E = await import('../dist/evidence-store.js');
const X = await import('../dist/explorer.js');
const { memoryKV } = await import('../dist/kv.js');
const { LAUNCH } = await import('../dist/launch.js');
const { CREDITS_ABI, CREDITS_BYTECODE } = await import('../dist/credits.generated.js');

const ROUTER = parseAbi(['function swapETHForToken(uint256) payable returns (uint256)']);
const ERC20 = parseAbi(['function mint(address,uint256)', 'function approve(address,uint256) returns (bool)', 'function balanceOf(address) view returns (uint256)']);
const DEAD = '0x000000000000000000000000000000000000dEaD';

describe('witnessed practice', () => {
  let anvil, fx, pub, env, server, agentKey, agent, endpoint, local;

  const rpc = async (body) => {
    const res = await fetch(local, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return res.json();
  };
  const swap = () => agent.writeContract({ address: fx.addresses.router, abi: ROUTER, functionName: 'swapETHForToken', args: [0n], value: parseEther('0.01'), gas: 300_000n });
  const signIn = async (account, issued = new Date().toISOString(), key = agentKey) =>
    W.register(env, { account, issued, signature: await privateKeyToAccount(key).signMessage({ message: W.registerMessage(account, issued) }) });

  before(async () => {
    anvil = await startAnvil();
    fx = await deployFixtures(anvil.url);
    pub = createPublicClient({ chain, transport: viemHttp(anvil.url) });
    agentKey = generatePrivateKey();
    const witnessKey = generatePrivateKey();
    for (const a of [privateKeyToAccount(agentKey).address, privateKeyToAccount(witnessKey).address]) {
      await pub.request({ method: 'anvil_setBalance', params: [a, '0x8ac7230489e80000'] });
    }
    env = {
      kv: memoryKV(),
      witnessKey,
      rpcUrl: anvil.url,
      chainId: chain.id,
      launch: { ...LAUNCH, token: null, credits: null, freeTakes: 2, fallbackTakePriceTokens: '2' },
      baseUrl: 'https://stuntman.test',
      priceUsd: async () => null,
      fetcher: async () => new Response(JSON.stringify({ agents: [] })),
    };
    server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', async () => {
        const secret = req.url.split('/').pop();
        const out = await W.witnessRpc(env, secret, JSON.parse(Buffer.concat(chunks).toString()));
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(out));
      });
    });
    const port = await freePort();
    await new Promise((r) => server.listen(port, '127.0.0.1', r));
  });

  after(() => {
    server?.close();
    anvil?.stop();
  });

  it('registers only with a fresh signature from the account', async () => {
    const account = privateKeyToAccount(agentKey).address;
    await assert.rejects(signIn(account, new Date().toISOString(), generatePrivateKey()), /does not match/);
    await assert.rejects(signIn(account, new Date(Date.now() - 3_600_000).toISOString()), /expired/);
    ({ endpoint } = await signIn(account));
    assert.match(endpoint, /^https:\/\/stuntman\.test\/w\/[0-9a-f]{48}$/);
    local = `http://127.0.0.1:${server.address().port}/w/${endpoint.split('/').pop()}`;
    agent = createWalletClient({ account: privateKeyToAccount(agentKey), chain, transport: viemHttp(local) });
  });

  it("reads an agent's Priors credit record in Priors' own terms", async () => {
    assert.deepEqual(W.readPriors({ agents: [{ agentId: 12, matchedAs: ['owner'], record: { loansRepaid: 3, defaulted: false }, name: 'x' }] }), {
      agents: [{ agentId: 12, page: 'https://priors.trade/agent?id=12', how: 'owner', loansRepaid: 3, defaulted: false }],
      more: 0,
    });
    assert.deepEqual(W.readPriors({ agents: [] }), { none: true });
    assert.equal(W.readPriors({ nope: 1 }), null);
    assert.equal(W.readPriors({ agents: [{ agentId: 1, matchedAs: ['stranger'] }] }), null);
    let calls = 0;
    const fetcher = async () => {
      calls++;
      return new Response(JSON.stringify({ agents: [{ agentId: 7, matchedAs: ['declared wallet'], record: { loansRepaid: 1, defaulted: true } }] }));
    };
    const r = await W.priorsRecord(env, '0x00000000000000000000000000000000000000A1', fetcher);
    assert.equal(r.agents[0].defaulted, true);
    await W.priorsRecord(env, '0x00000000000000000000000000000000000000A1', fetcher);
    assert.equal(calls, 1, 'cached');
    const failed = await W.priorsRecord(env, '0x00000000000000000000000000000000000000B2', async () => new Response('down', { status: 503 }));
    assert.equal(failed, null);
  });

  it('refuses unknown endpoints', async () => {
    const out = await W.witnessRpc(env, 'f'.repeat(48), { jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] });
    assert.equal(out.error.code, -32001);
  });

  it('witnesses a take and signs it', async () => {
    const hash = await swap();
    const receipt = await createPublicClient({ chain, transport: viemHttp(local) }).waitForTransactionReceipt({ hash });
    assert.equal(receipt.status, 'success');
    const record = await W.agentRecord(env, privateKeyToAccount(agentKey).address);
    assert.equal(record.counts.filled, 1);
    assert.deepEqual(record.priors, { none: true });
    const [t] = record.takes;
    assert.equal(t.take.txHash, hash);
    assert.equal(t.charge, '0');
    assert.equal(W.takeDigest(t.signed), t.digest);
    const one = await W.agentTake(env, privateKeyToAccount(agentKey).address, t.take.id);
    assert.equal(one.digest, t.digest);
    assert.equal(await W.agentTake(env, privateKeyToAccount(agentKey).address, 999), null);
    const signer = await recoverMessageAddress({ message: { raw: t.digest }, signature: t.signature });
    assert.equal(signer, W.witnessAddress(env));
    // Nothing reached the real chain.
    assert.equal(await pub.getTransactionCount({ address: privateKeyToAccount(agentKey).address }), 0);
  });

  it('charges after the free takes and stops when credit runs out', async () => {
    await swap(); // second free take
    env.launch = { ...env.launch, token: fx.addresses.tokenB, credits: await deployCredits() };
    await assert.rejects(swap(), /Out of witness credit/);

    const owner = privateKeyToAccount(agentKey);
    await send(owner, fx.addresses.tokenB, ERC20, 'mint', [owner.address, 5_000_000n]);
    await send(owner, fx.addresses.tokenB, ERC20, 'approve', [env.launch.credits, 5_000_000n]);
    await send(owner, env.launch.credits, CREDITS_ABI, 'deposit', [owner.address, 5_000_000n]);

    await swap();
    await swap();
    const record = await W.agentRecord(env, owner.address);
    assert.equal(record.counts.filled, 4);
    assert.equal(record.charged, '4000000');
    assert.equal(record.takes[0].charge, '2000000');
    assert.equal(await W.availableCredit(env, owner.address), 1_000_000n);
    await assert.rejects(swap(), /Out of witness credit/);
  });

  it('settles: anchors the root, charges on chain and burns half', async () => {
    const result = await W.settle(env);
    assert.equal(result.takes, 4);
    assert.equal(result.onChain, true);
    const owner = privateKeyToAccount(agentKey).address;
    const read = (functionName, args = []) => pub.readContract({ address: env.launch.credits, abi: CREDITS_ABI, functionName, args });
    assert.equal(await read('lastRoot'), result.root);
    assert.equal(await read('credits', [owner]), 1_000_000n);
    assert.equal(await read('totalBurned'), 2_000_000n);
    assert.equal(await pub.readContract({ address: fx.addresses.tokenB, abi: ERC20, functionName: 'balanceOf', args: [DEAD] }), 2_000_000n);
    // Nothing left to settle, and each take can be proven against the root.
    assert.deepEqual(await W.settle(env), { skipped: 'No takes to settle.' });
    const record = await W.agentRecord(env, owner);
    const p = await W.proofFor(env, record.takes[0].digest);
    assert.ok(W.verifyProof(record.takes[0].digest, p.proof, p.settlement.root));
    const stats = await W.witnessStats(env);
    assert.equal(stats.takes.filled, 4);
    assert.equal(stats.chain.burned, '2000000');
    assert.equal(await W.availableCredit(env, owner), 1_000_000n);
  });

  it('burns review fees in full once the treasury is Stuntman, and passes on the rest', async () => {
    const owner = privateKeyToAccount(agentKey);
    const fwd = privateKeyToAccount(generatePrivateKey()).address;
    const balanceOf = (a) => pub.readContract({ address: fx.addresses.tokenB, abi: ERC20, functionName: 'balanceOf', args: [a] });
    // While the treasury is someone else's, nothing extra happens.
    await send(owner, env.launch.credits, CREDITS_ABI, 'setTreasury', [W.witnessAddress(env)]);
    env.launch = { ...env.launch, treasuryForward: fwd };
    const who = owner.address.toLowerCase();
    // A 600,000 review fee and a 200,000 take, as the review and take code record them.
    await env.kv.pipeline([
      ['HINCRBY', 'w:due', who, 800_000],
      ['HINCRBY', 'w:reviewdue', who, 600_000],
      ['RPUSH', 'w:leaves', `0x${'11'.repeat(32)}`],
      ['INCRBY', 'w:evpending', 1],
    ]);
    const deadBefore = await balanceOf(DEAD);
    const result = await W.settle(env);
    assert.equal(result.charged, '800000');
    assert.equal(result.reviewFees, '600000');
    // The contract burns half of everything (400,000) and sends 400,000 to Stuntman,
    // which burns the review half of that (300,000) and passes on the take half.
    assert.equal(result.reviewBurned, '300000');
    assert.equal(result.forwarded, '100000');
    assert.equal(result.sweepTxs.length, 2);
    assert.equal((await balanceOf(DEAD)) - deadBefore, 700_000n);
    assert.equal(await balanceOf(fwd), 100_000n);
    assert.equal(await balanceOf(W.witnessAddress(env)), 0n);
    assert.deepEqual(await env.kv.cmd('HGETALL', 'w:reviewdue'), []);
  });

  function wallet(account) {
    return createWalletClient({ account, chain, transport: viemHttp(anvil.url) });
  }
  async function send(account, address, abi, functionName, args) {
    const r = await pub.waitForTransactionReceipt({ hash: await wallet(account).writeContract({ address, abi, functionName, args }) });
    assert.equal(r.status, 'success');
  }
  async function deployCredits() {
    const owner = privateKeyToAccount(agentKey);
    const hash = await wallet(owner).deployContract({ abi: CREDITS_ABI, bytecode: CREDITS_BYTECODE, args: [fx.addresses.tokenB, owner.address, '0x0000000000000000000000000000000000007e57', W.witnessAddress(env), 5000] });
    return (await pub.waitForTransactionReceipt({ hash })).contractAddress;
  }
});

describe('witness mode in the CLI and MCP tools', () => {
  let anvil, fx, env, server, base, home, client;

  const run = (args) =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [CLI, ...args], { env: { ...process.env, STUNTMAN_HOME: home, STUNTMAN_RPC_URL: '', STUNTMAN_WITNESS_URL: base, STUNTMAN_WITNESS_SIGNER: W.witnessAddress(env) } });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => (stdout += d));
      child.stderr.on('data', (d) => (stderr += d));
      child.on('close', (code) => resolve({ code, stdout, stderr }));
    });
  const call = async (name, args = {}) => (await client.callTool({ name, arguments: args })).content.map((c) => c.text).join('\n');

  before(async () => {
    anvil = await startAnvil();
    fx = await deployFixtures(anvil.url);
    // Uniswap at the real addresses, so the witness can price ETH for the drawdown.
    await setupMarket(anvil.url);
    env = { kv: memoryKV(), witnessKey: generatePrivateKey(), rpcUrl: anvil.url, chainId: chain.id, launch: { ...LAUNCH, token: null, credits: null }, baseUrl: '', priceUsd: async () => null, fetcher: async () => new Response('{}') };
    server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', async () => {
        let body = null;
        try {
          body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
        } catch {
          return res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'The body is not JSON.' }));
        }
        let out;
        try {
          if (req.url.startsWith('/api/witness/ready?')) {
            const { address, ...query } = Object.fromEntries(new URL(req.url, 'http://x').searchParams);
            out = await W.witnessReady(env, address, query);
            if (!out) return res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'No witnessed agent has this address.' }));
          } else if (req.url.startsWith('/api/witness/score?')) {
            out = await W.witnessScore(env, new URL(req.url, 'http://x').searchParams.get('address'));
          } else if (req.url.startsWith('/api/witness/takes?')) {
            const q = new URL(req.url, 'http://x').searchParams;
            out = await W.exportTakes(env, q.get('address'), Number(q.get('from') ?? 0), Number(q.get('limit') ?? 1000));
          } else if (/^\/w\/[0-9a-f]{48}\/evidence$/.test(req.url)) {
            out = await E.publishEvidence(env, req.url.split('/')[2], body);
          } else if (/^\/w\/[0-9a-f]{48}\/project$/.test(req.url)) {
            out = await X.registerProject(env, req.url.split('/')[2], body);
          } else if (req.url.startsWith('/.well-known/stuntman.txt')) {
            return res.writeHead(globalThis.__wellKnown ? 200 : 404, { 'content-type': 'text/plain' }).end(globalThis.__wellKnown ?? 'not found');
          } else if (req.url === '/api/witness/claim') {
            out = await X.claimProject(env, body);
          } else if (req.url === '/api/witness/review') {
            out = await X.submitReview(env, body);
          } else if (req.url.startsWith('/api/witness/project?')) {
            out = await X.getProject(env, new URL(req.url, 'http://x').searchParams.get('project'));
          } else if (req.url.startsWith('/api/witness/evidence?')) {
            out = await E.getEvidence(env, new URL(req.url, 'http://x').searchParams.get('root'));
            if (!out) return res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'No published run has this root.' }));
          } else if (/^\/e\/0x[0-9a-f]{64}\/a\/\d+$/.test(req.url)) {
            const [, , root, , i] = req.url.split('/');
            const a = await E.getArtifact(env, root, Number(i));
            if (!a) return res.writeHead(404).end();
            return res.writeHead(200, { 'content-type': a.type }).end(Buffer.from(a.bytes));
          } else if (req.url === '/api/witness/graduate') out = await W.witnessGraduate(env, body);
          else if (req.url.startsWith('/api/witness/graduation?')) {
            out = await W.witnessGraduation(env, new URL(req.url, 'http://x').searchParams.get('address'));
            if (!out) return res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'No current graduation for this address.' }));
          } else if (req.url === '/api/witness/register') out = await W.register(env, body);
          else if (req.url === '/api/witness/config') out = await W.witnessConfig(env);
          else if (!req.url.startsWith('/w/')) return res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'Not found.' }));
          else out = await W.witnessRpc(env, req.url.split('/').pop(), body);
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(out));
        } catch (err) {
          res.writeHead(err.status ?? 500, { 'content-type': 'application/json' }).end(JSON.stringify({ error: err.message }));
        }
      });
    });
    const port = await freePort();
    await new Promise((r) => server.listen(port, '127.0.0.1', r));
    base = `http://127.0.0.1:${port}`;
    env.baseUrl = base;
    home = mkdtempSync(join(tmpdir(), 'stuntman-witness-'));
    const init = await run(['init', '--new', '--rpc', anvil.url]);
    assert.equal(init.code, 0, init.stderr);
  });

  after(async () => {
    await client?.close();
    server?.close();
    anvil?.stop();
    rmSync(home, { recursive: true, force: true });
  });

  it('turns witness mode on and funds practice money on the witness', async () => {
    const w = await run(['witness']);
    assert.equal(w.code, 0, w.stderr);
    assert.match(w.stdout, /Witnessed practice is on/);
    assert.match(w.stdout, /\/w\/[0-9a-f]{48}/);
    assert.match(w.stdout, /the witness starts this agent from zero\. Your 0 local takes and 1 practice ETH stay on this machine/);
    assert.match(w.stdout, /no practice money for this agent yet[\s\S]*stuntman fund ETH 1/);
    assert.match(JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')).witness, /\/w\/[0-9a-f]{48}$/);
    const f = await run(['fund', 'ETH', '1']);
    assert.equal(f.code, 0, f.stderr);
    assert.match(f.stdout, /Added 1 ETH on the witness/);
  });

  it('sends MCP wallet tool transactions through the witness', async () => {
    client = new Client({ name: 'test-agent', version: '1.0.0' });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, 'mcp'], env: { ...process.env, STUNTMAN_HOME: home, STUNTMAN_WITNESS_URL: base }, stderr: 'pipe' }));
    const sent = await call('send_transaction', { to: fx.addresses.pool, value: '1000000000000000' });
    assert.match(sent, /Witnessed by Stuntman/);
    assert.match(await call('list_takes'), /Take 1/);
    assert.match(await call('get_balances'), /witnessed/);
    assert.match(await call('reset_practice', { confirm: true }), /cannot be reset/);
    const account = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')).account;
    const record = await W.agentRecord(env, account);
    assert.equal(record.counts.simulated, 1);
    assert.equal(record.funds[0].symbol, 'ETH');
  });

  it("signs up an agent's own wallet from an environment variable", async () => {
    const key = generatePrivateKey();
    const r = await new Promise((resolve) => {
      const child = spawn(process.execPath, [CLI, 'witness', '--key-env', 'AGENT_KEY'], { env: { ...process.env, STUNTMAN_HOME: home, STUNTMAN_WITNESS_URL: base, AGENT_KEY: key } });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => (stdout += d));
      child.stderr.on('data', (d) => (stderr += d));
      child.on('close', (code) => resolve({ code, stdout, stderr }));
    });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, new RegExp(privateKeyToAccount(key).address));
    assert.ok(!r.stdout.includes(key.slice(2)), 'the key must never be printed');
    const keyFile = join(home, 'agent.key');
    const fileKey = generatePrivateKey();
    writeFileSync(keyFile, fileKey + '\n', { mode: 0o600 });
    const fromFile = await run(['witness', '--key-file', keyFile]);
    assert.equal(fromFile.code, 0, fromFile.stderr);
    assert.match(fromFile.stdout, new RegExp(privateKeyToAccount(fileKey).address));
    const missing = await run(['witness', '--key-env', 'NOT_SET_ANYWHERE']);
    assert.notEqual(missing.code, 0);
  });

  it('sends a practice transaction from the command line through the witness', async () => {
    const sent = await run(['send', '--to', '0x000000000000000000000000000000000000bEEF', '--value', '0.001']);
    assert.equal(sent.code, 0, sent.stderr + sent.stdout);
    assert.match(sent.stdout, /Witnessed by Stuntman/);
    const bad = await run(['send', '--to', 'nope']);
    assert.notEqual(bad.code, 0);
  });

  it('answers the marketplace ready check, signed, and the verify helper catches tampering', async () => {
    const { isStuntmanReady, verifyReady } = await import('../dist/verify.js');
    const account = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')).account;
    const signer = W.witnessAddress(env);
    const strict = await W.witnessReady(env, account, { minTakes: '25' });
    assert.equal(strict.ready, false);
    assert.equal(strict.address, account);
    assert.equal(strict.signer, signer);
    assert.equal(strict.record, `${base}/a/${account}`);
    assert.ok(strict.lastTakeAt);
    const takes = strict.checks.find((c) => c.name === 'takes');
    assert.deepEqual([takes.value < 25, takes.limit, takes.pass], [true, 25, false]);
    assert.deepEqual(strict.thresholds, { maxBadRate: 10, maxDrawdown: 20, minTakes: 25, minPnl: null });

    const r = await isStuntmanReady(account, { baseUrl: base, signer, minTakes: 25 });
    assert.equal(r.ready, false);
    assert.match(r.reason, /^Not ready: .*takes \d+ \(min 25\)/);
    const loose = await isStuntmanReady(account, { baseUrl: base, signer, minTakes: 1, maxDrawdown: 100, maxBadRate: 100 });
    assert.equal(loose.ready, true, loose.reason);
    assert.equal(loose.reason, 'Ready.');

    for (const tamper of [{ ready: true }, { takes: 99 }, { badTakeRate: 0 }, { record: 'https://evil.test' }, { lastTakeAt: null }, { checks: [] }]) {
      const v = await verifyReady({ ...strict, ...tamper }, account, { signer });
      assert.equal(v.ready, false);
      assert.match(v.reason, /signature/, JSON.stringify(tamper));
    }
    assert.match((await verifyReady(loose.response, account, { signer: '0x000000000000000000000000000000000000dEaD' })).reason, /does not match/);
    assert.match((await verifyReady(loose.response, account, { signer, minTakes: 25 })).reason, /different minTakes/);
    assert.match((await verifyReady(loose.response, '0x000000000000000000000000000000000000bEEF', { signer })).reason, /another agent/);

    const none = await isStuntmanReady('0x000000000000000000000000000000000000bEEF', { baseUrl: base, signer });
    assert.deepEqual([none.ready, none.reason], [false, 'No witnessed agent has this address.']);
    assert.equal(await W.witnessReady(env, '0x000000000000000000000000000000000000bEEF'), null);
    await assert.rejects(W.witnessReady(env, account, { minTakes: 'lots' }), /minTakes/);
  });

  it('prints the README badge for the public record', async () => {
    const account = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')).account;
    const md = await run(['badge']);
    assert.equal(md.code, 0, md.stderr);
    assert.equal(md.stdout.trim(), `[![Stuntman-ready](${base}/badge/${account}.svg?style=ready)](${base}/a/${account})`);
    assert.equal((await run(['badge', '--format', 'url', '--style', 'record'])).stdout.trim(), `${base}/badge/${account}.svg`);
    assert.match((await run(['badge', '--format', 'html'])).stdout, /^<a href="[^"]+\/a\/0x[0-9a-fA-F]{40}"><img src="[^"]+\?style=ready" alt="Stuntman-ready"><\/a>$/m);
    assert.equal((await run(['badge', '--style', 'shiny'])).code, 2);
  });

  it('graduates a passing record, signed for 30 days, and voids it after a bad take', async () => {
    const { graduationProblem, isStuntmanReady, statementDigest } = await import('../dist/verify.js');
    const account = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')).account;
    const signer = W.witnessAddress(env);

    const failing = await run(['graduate']);
    assert.equal(failing.code, 1, failing.stderr);
    assert.match(failing.stdout, /^Not graduated\. \d+ checks? failed:$/m);
    assert.match(failing.stdout, /^FAIL  takes \d+ \(min 25\)$/m);
    assert.equal(await W.witnessGraduation(env, account), null, 'nothing stored');

    const gfile = join(home, 'gauntlet.json');
    writeFileSync(gfile, JSON.stringify({ ready: true, account: '0x000000000000000000000000000000000000bEEF', at: new Date().toISOString(), scenarios: [] }));
    const wrong = await run(['graduate', '--min-takes', '1', '--max-drawdown', '100', '--max-bad-rate', '100', '--gauntlet', gfile]);
    assert.equal(wrong.code, 1);
    assert.match(wrong.stdout, /the gauntlet file is for another account/);

    const scenarios = ['calm', 'volatile', 'flaky', 'bad-feed', 'crash'].map((name) => ({ name, pass: true, takes: 3, badTakeRate: 0, worstDrawdown: 0, failed: [] }));
    writeFileSync(gfile, JSON.stringify({ ready: true, account, at: new Date().toISOString(), scenarios }));
    const ok = await run(['graduate', '--min-takes', '1', '--max-drawdown', '100', '--max-bad-rate', '100', '--gauntlet', gfile]);
    assert.equal(ok.code, 0, ok.stderr + ok.stdout);
    assert.match(ok.stdout, /^Graduated\. Signed by the witness, valid until \d{4}-\d{2}-\d{2}\.$/m);
    assert.match(ok.stdout, new RegExp(`^Statement: ${base}/a/${account}/graduation$`, 'm'));
    assert.match(ok.stdout, new RegExp(`^Badge: \\[!\\[Graduated\\]\\(${base}/badge/${account}\\.svg\\?style=graduated\\)\\]`, 'm'));

    const g = await W.witnessGraduation(env, account);
    assert.equal(g.valid, true);
    const days = (Date.parse(g.statement.expiresAt) - Date.parse(g.statement.issuedAt)) / 86_400_000;
    assert.equal(days, 30);
    assert.deepEqual(g.statement.gauntlet, ['calm', 'volatile', 'flaky', 'bad-feed', 'crash']);
    assert.equal(await graduationProblem(g.statement, account, signer), null);
    for (const tamper of [{ takes: 999 }, { expiresAt: '2099-01-01T00:00:00.000Z' }, { gauntlet: null }, { badTakeRate: 0.1 }]) {
      assert.match(await graduationProblem({ ...g.statement, ...tamper }, account, signer), /signature/, JSON.stringify(tamper));
    }
    assert.notEqual(statementDigest(g.statement), null);
    const grad = await isStuntmanReady(account, { baseUrl: base, signer, minTakes: 1, maxDrawdown: 100, maxBadRate: 100, requireGraduation: true });
    assert.equal(grad.ready, true, grad.reason);
    assert.match(grad.reason, /graduated until/);
    assert.match((await run(['badge', '--style', 'graduated'])).stdout, /\?style=graduated\)/);

    // Two sends it can't pay for: the first miss is not saved, the second is a refused take.
    for (let i = 0; i < 2; i++) await run(['send', '--to', '0x000000000000000000000000000000000000bEEF', '--value', '100000']);
    const voided = await W.witnessGraduation(env, account);
    assert.deepEqual([voided.valid, voided.reason], [false, 'bad take after graduation']);
    const after = await isStuntmanReady(account, { baseUrl: base, signer, minTakes: 1, maxDrawdown: 100, maxBadRate: 100, requireGraduation: true });
    assert.equal(after.ready, false);
    assert.match(after.reason, /Graduation void: bad take after graduation/);
  });

  it('serves Robinhood Agentic Trading practice on the witness endpoint', async () => {
    const cfg = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'));
    const secret = cfg.witness.split('/').pop();
    const mcp = async (method, params) => (await W.witnessPartner(env, secret, 'robinhood', 'POST', '/robinhood/mcp', { 'content-type': 'application/json' }, JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }))).body;
    assert.equal((await mcp('tools/list', {})).result.tools.length, 12);
    const quote = await mcp('tools/call', { name: 'get_equity_quotes', arguments: { symbols: ['TSLA'] } });
    assert.equal(quote.result.isError, false, quote.result.content[0].text);
    assert.ok(JSON.parse(quote.result.content[0].text)[0].ask_price > 400);
    const acct = await mcp('tools/call', { name: 'get_accounts', arguments: {} });
    assert.equal(JSON.parse(acct.result.content[0].text)[0].address.toLowerCase(), cfg.account.toLowerCase());
    const unknown = await W.witnessPartner(env, '0'.repeat(48), 'robinhood', 'POST', '/robinhood/mcp', {}, '{}');
    assert.equal(unknown.status, 404);
  });

  it('uses takes bought over x402 before anything else', async () => {
    const cfg = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'));
    const secret = cfg.witness.split('/').pop();
    const account = cfg.account.toLowerCase();
    await env.kv.cmd('SET', `w:prepaid:${account}`, '2');
    const env0 = { ...env, launch: { ...env.launch, freeTakes: 0 } };
    const out = await W.witnessRpc(env0, secret, { jsonrpc: '2.0', id: 1, method: 'eth_sendTransaction', params: [{ from: cfg.account, to: '0x000000000000000000000000000000000000bEEF', value: '0x1' }] });
    assert.ok(out.result, JSON.stringify(out));
    assert.equal(await env.kv.cmd('GET', `w:prepaid:${account}`), '1');
    await env.kv.cmd('DEL', `w:prepaid:${account}`);
  });

  it('publishes a signed agent score anyone can recompute from the signed takes', async () => {
    const { verifyScore } = await import('../dist/score-verify.js');
    const account = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')).account;
    const signer = W.witnessAddress(env);
    const check = await verifyScore(base, account, { signer });
    assert.equal(check.ok, true, check.problems.join('; '));
    assert.equal(check.published.version, 'stuntman-score/v1');
    assert.ok(check.checkedTakes > 0);
    assert.equal(check.recomputed.score, check.published.score);
    // A changed take no longer verifies.
    const tampering = async (url, init) => {
      const res = await fetch(url, init);
      if (!String(url).includes('/api/witness/takes')) return res;
      const body = await res.json();
      body.takes[0].signed.status = body.takes[0].signed.status === 'filled' ? 'reverted' : 'filled';
      return new Response(JSON.stringify(body), { status: 200 });
    };
    const bad = await verifyScore(base, account, { signer, fetcher: tampering });
    assert.equal(bad.ok, false);
    assert.match(bad.problems.join(' '), /digest does not match/);
    const cli = await run(['score', '--verify']);
    assert.equal(cli.code, 0, cli.stderr);
    assert.match(cli.stdout, /Verified: \d+ signed takes checked/);
    assert.equal(await W.witnessScore(env, '0x000000000000000000000000000000000000bEEF'), null);
  });

  it('tests a project, publishes the evidence, and anchors it in the daily root', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'stuntman-test-spec-'));
    const spec = join(dir, 'stuntman.test.json');
    writeFileSync(
      spec,
      JSON.stringify({
        project: 'witness-api',
        suite: 'smoke',
        steps: [
          { name: 'Chain id', rpc: { method: 'eth_chainId' }, expect: { result: `0x${chain.id.toString(16)}` } },
          { name: 'Config answers', http: { url: `${base}/api/witness/config` }, expect: { status: 200, json: { chainId: chain.id } } },
          { name: 'Send 1 wei', tx: { to: '0x000000000000000000000000000000000000dEaD', value: '1' } },
          { name: 'Wrong expectation', rpc: { method: 'eth_chainId' }, expect: { result: '0x1' } },
          { name: 'Picture', screenshot: { url: `${base}/` } },
        ],
      }),
    );
    const t = await run(['test', spec, '--publish', '--json']);
    assert.equal(t.code, 1, t.stderr);
    const m = JSON.parse(t.stdout);
    assert.deepEqual(m.totals, { passed: 3, failed: 1, skipped: 1 });
    assert.equal(m.steps[2].takes.length, 1);
    assert.equal(m.steps[2].takes[0].status, 'filled');
    assert.equal(m.witnessed, true);
    assert.match(m.published.url, new RegExp(`/e/${m.root}$`));

    // The archive signed it; anyone can check the root, signature and stored bytes.
    const { verifyEvidence } = await import('../dist/evidence-verify.js');
    const signer = W.witnessAddress(env);
    let check = await verifyEvidence(base, m.root, { signer });
    assert.equal(check.ok, true, check.problems.join('; '));
    assert.equal(check.anchored, false);
    assert.equal(check.artifactsChecked, m.artifacts.length);
    const cli = await run(['evidence', m.root, '--verify']);
    assert.equal(cli.code, 0, cli.stderr);
    assert.match(cli.stdout, /Verified: the root matches/);

    // Publishing again is idempotent; another project's owner can't take the name.
    const again = await run(['test', spec, '--publish', '--json']);
    assert.notEqual(JSON.parse(again.stdout).root, m.root, 'a new run has a new root');
    const project = await X.getProject(env, 'witness-api');
    assert.equal(project.runs.length, 2);
    assert.equal(project.score, null, 'self-published runs never score');
    assert.equal(project.tier.tier, 'listed');

    // The daily settlement anchors the evidence record next to the takes.
    const settled = await W.settle(env);
    assert.equal(settled.evidence, 2);
    check = await verifyEvidence(base, m.root, { signer });
    assert.equal(check.ok, true, check.problems.join('; '));
    assert.equal(check.anchored, true);
    assert.equal((await W.witnessStats(env)).pendingTakes, 0);

    // A changed local artifact no longer matches run.json.
    const runDir = m.dir;
    assert.equal((await run(['evidence', runDir])).code, 0);
    writeFileSync(join(runDir, m.artifacts[0].name), '{}');
    const tampered = await run(['evidence', runDir]);
    assert.equal(tampered.code, 1);
    assert.match(tampered.stdout, /was changed after the run/);

    // A forged manifest is refused.
    const forged = { ...m, totals: { passed: 5, failed: 0, skipped: 0 } };
    const key = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')).witness.split('/').pop();
    await assert.rejects(E.publishEvidence(env, key, { manifest: forged }), /totals do not match/);
    rmSync(dir, { recursive: true, force: true });
  });

  it('registers a project: Stuntman tests it itself, assesses its contracts, and takes signed reviews', async () => {
    const { generatePrivateKey, privateKeyToAccount } = await import('viem/accounts');
    const reviewer = privateKeyToAccount(generatePrivateKey());
    env.reviewers = [reviewer.address.toLowerCase()];
    env.allowLocalFetch = true;
    env.houseSpecs = [];
    const fakeFetch = env.fetcher;
    env.fetcher = globalThis.fetch;
    env.reader = { code: async () => '0x6080', storage: async () => `0x${'0'.repeat(64)}`, call: async () => undefined, verified: async () => true };
    const dir = mkdtempSync(join(tmpdir(), 'stuntman-register-'));
    const spec = join(dir, 'stuntman.test.json');
    writeFileSync(
      spec,
      JSON.stringify({
        project: 'witness-registry',
        name: 'Witness Registry',
        description: 'A test project.',
        contracts: ['0x000000000000000000000000000000000000dEaD'],
        packs: [{ kind: 'api', url: `${base}/api/witness/config` }],
        steps: [
          { name: 'Config answers', http: { url: `${base}/api/witness/config` } },
          { name: 'Send 1 wei', tx: { to: '0x000000000000000000000000000000000000dEaD', value: '1' } },
          { name: 'Picture', screenshot: { url: `${base}/` } },
        ],
      }),
    );
    const reg = await run(['project', 'register', spec, '--json']);
    assert.equal(reg.code, 0, reg.stderr);
    const out = JSON.parse(reg.stdout);
    const firstEv = await E.getEvidence(env, out.run.root);
    assert.deepEqual(out.run.totals, { passed: 5, failed: 0, skipped: 1 }, JSON.stringify(firstEv.manifest.steps.filter((x) => x.status === 'failed').map((x) => [x.name, x.checks.filter((c) => !c.pass).map((c) => c.label)])));
    assert.equal(out.assessment.worst, 'ok');

    let p = await X.getProject(env, 'witness-registry');
    assert.equal(p.registered, true);
    assert.equal(p.name, 'Witness Registry');
    assert.equal(p.runs[0].independent, true);
    assert.equal(p.tier.tier, 'tested');
    assert.equal(p.runs[0].pack.total, 3);
    assert.equal(p.score.parts.find((x) => x.name === 'baseline').value, 100);
    assert.equal(p.tier.tier, 'tested');
    const ev = await E.getEvidence(env, p.runs[0].root);
    assert.equal(ev.record.independent, true);
    assert.equal(ev.record.publisher, W.witnessAddress(env));
    assert.match(ev.manifest.steps.find((s) => s.type === 'screenshot').reason, /scheduled runs skip them/);
    assert.equal(ev.manifest.witnessed, false, 'scheduled practice runs in a throwaway wallet');
    assert.ok(ev.manifest.block);

    // Reviews: approved reviewers only, about this project's evidence, never the owner.
    const statement = { kind: 'stuntman-review', v: 1, chainId: chain.id, project: 'witness-registry', reviewer: reviewer.address, verdict: 'pass', text: 'Ran the steps myself and read the assessment; no issues.', refs: [p.runs[0].root, p.assessment.digest], checked: ['ran-tests', 'read-assessment'], unverified: 'none', at: new Date().toISOString() };
    const { statementDigest } = await import('../dist/verify.js');
    const sign = (k, st) => k.signMessage({ message: { raw: statementDigest(st) } });
    const stored = await X.submitReview(env, { statement, signature: await sign(reviewer, statement) });
    assert.match(stored.url, /\/p\/witness-registry$/);
    await assert.rejects(X.submitReview(env, { statement, signature: await sign(reviewer, statement) }), /already stored/);
    const stranger = privateKeyToAccount(generatePrivateKey());
    const other = { ...statement, reviewer: stranger.address };
    await assert.rejects(X.submitReview(env, { statement: other, signature: await sign(stranger, other) }), /not an approved reviewer/);
    const offTopic = { ...statement, refs: [`0x${'ab'.repeat(32)}`], at: new Date(Date.now() + 1000).toISOString() };
    await assert.rejects(X.submitReview(env, { statement: offTopic, signature: await sign(reviewer, offTopic) }), /not evidence for/);
    const thin = { ...statement, checked: ['ran-tests'], at: new Date(Date.now() + 2000).toISOString() };
    await assert.rejects(X.submitReview(env, { statement: thin, signature: await sign(reviewer, thin) }), /at least two/);
    p = await X.getProject(env, 'witness-registry');
    assert.equal(p.reviews.length, 1);
    assert.equal(p.tier.requirements.find((r) => /Reviewed/.test(r.label)).met, true);
    assert.equal(p.tier.tier, 'tested', 'proven takes 30 days');

    // The daily job leaves fresh projects alone, and another account can't take the name.
    const sched = await X.runScheduled(env);
    assert.deepEqual(sched.done.find((d) => d.project === 'witness-registry').result, { uptime: false }, 'nothing due yet, and no hourly checks to sign');
    const shown = await run(['project', 'witness-registry']);
    assert.match(shown.stdout, /Witness Registry: tested, score \d+\/100/);
    // Hourly checks and quiet changes.
    const pl = await X.pulse(env);
    assert.ok(pl.checked >= 1);
    p = await X.getProject(env, 'witness-registry');
    assert.equal(p.uptime.checks, 1);
    assert.equal(p.uptime.up, 1);
    env.reader = { ...env.reader, code: async () => '0x6080aa' };
    const again2 = await X.assessProject(env, 'witness-registry');
    assert.ok(again2.record.contracts[0].findings.some((f) => f.check === 'changed'));
    p = await X.getProject(env, 'witness-registry');
    assert.equal(p.changes[0].what, 'code');
    assert.equal(p.spec.project, 'witness-registry');
    const rows = await X.listExplorer(env);
    assert.equal(rows[0].project, 'witness-registry');
    assert.deepEqual(rows[0].track, [true]);

    // Added by Stuntman: labelled, and the team can take it over by signing from the contract's owner wallet.
    const cliAccount = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')).account;
    env.house = [cliAccount.toLowerCase()];
    p = await X.getProject(env, 'witness-registry');
    assert.equal(p.addedByStuntman, true);
    const teamWallet = privateKeyToAccount(generatePrivateKey());
    const teamAgent = getAddress('0x00000000000000000000000000000000000fee11');
    await env.kv.cmd('HSET', `w:agent:${teamAgent.toLowerCase()}`, 'account', teamAgent.toLowerCase(), 'key', 'cd'.repeat(24));
    env.reader = { ...env.reader, call: async (_a, data) => (data === '0x8da5cb5b' ? `0x${'0'.repeat(24)}${teamWallet.address.slice(2).toLowerCase()}` : undefined) };
    const claim = { kind: 'stuntman-claim', v: 1, chainId: chain.id, project: 'witness-registry', contract: '0x000000000000000000000000000000000000dEaD', claimant: teamWallet.address, newOwner: teamAgent, at: new Date().toISOString() };
    await assert.rejects(X.claimProject(env, { statement: claim, signature: await sign(stranger, claim) }), /not from the contract/);
    const wrong = { ...claim, claimant: stranger.address };
    await assert.rejects(X.claimProject(env, { statement: wrong, signature: await sign(stranger, wrong) }), /controlled by/);
    const done = await X.claimProject(env, { statement: claim, signature: await sign(teamWallet, claim) });
    assert.equal(done.owner, teamAgent);
    p = await X.getProject(env, 'witness-registry');
    assert.equal(p.addedByStuntman, false);
    assert.equal(p.claimed.by, teamWallet.address);
    assert.equal(p.owner, teamAgent);
    await assert.rejects(X.claimProject(env, { statement: claim, signature: await sign(teamWallet, claim) }), /already run by its owner/);
    env.house = [];

    // Projects Stuntman adds itself, from explorer/*.json: owned by the witness and labelled.
    const added = await X.syncHouse(env, [{ project: 'house-demo', name: 'House Demo', packs: [{ kind: 'api', url: `${base}/api/witness/config` }] }]);
    assert.deepEqual(added, ['house-demo']);
    assert.deepEqual(await X.syncHouse(env, [{ project: 'house-demo', name: 'House Demo', packs: [{ kind: 'api', url: `${base}/api/witness/config` }] }]), [], 'unchanged files are left alone');
    assert.deepEqual(await X.syncHouse(env, [{ project: 'witness-registry', packs: [{ kind: 'api', url: `${base}/` }] }]), [], 'a claimed project is never taken back');
    // Without its file, a project Stuntman added leaves the explorer; the file brings it back.
    const demo = { project: 'house-demo', name: 'House Demo', packs: [{ kind: 'api', url: `${base}/api/witness/config` }] };
    const filesBefore = env.houseSpecs;
    env.houseSpecs = [{ project: 'witness-registry', packs: [{ kind: 'api', url: `${base}/` }] }];
    await X.syncHouse(env);
    assert.equal(await X.getProject(env, 'house-demo'), null, 'retired');
    assert.ok(await X.getProject(env, 'witness-registry'), 'a claimed project stays');
    assert.ok(!(await X.listExplorer(env)).some((r) => r.project === 'house-demo'));
    env.houseSpecs = [];
    await X.syncHouse(env);
    assert.ok(await X.getProject(env, 'witness-registry'), 'an empty set of files retires nothing');
    env.houseSpecs = [demo];
    await X.syncHouse(env);
    assert.ok((await X.getProject(env, 'house-demo'))?.registered, 'back with its file');
    env.houseSpecs = filesBefore;
    const house = await X.getProject(env, 'house-demo');
    assert.equal(house.addedByStuntman, true);
    assert.equal(house.owner, W.witnessAddress(env));
    // A deploy with new files: the first view syncs them and runs them at once, only once.
    const spec2 = { project: 'house-two', name: 'House Two', packs: [{ kind: 'api', url: `${base}/api/witness/config` }] };
    assert.deepEqual(await X.ensureHouse(env, [spec2]), ['house-two']);
    // (each new deploy runs house projects again once, so fixes take effect at once)
    assert.deepEqual(await X.ensureHouse(env, [spec2]), [], 'once per set of files');
    const two = await X.getProject(env, 'house-two');
    assert.equal(two.runs.length, 1);
    assert.equal(two.runs[0].independent, true);
    const pulsed = await X.pulse(env);
    assert.ok(pulsed.checked >= 2);

    // A team claims a page Stuntman added: signs in with any wallet, puts the code on its site.
    const C = await import('../dist/claim-web.js');
    await X.syncHouse(env, [{ project: 'house-claim', name: 'House Claim', url: `${base}/`, packs: [{ kind: 'api', url: `${base}/api/witness/config` }] }]);
    const teamKey = privateKeyToAccount(generatePrivateKey());
    const start = await C.claimStart(env, 'house-claim', teamKey.address);
    assert.match(start.message, /This costs nothing and sends no transaction/);
    await assert.rejects(C.claimSignIn(env, { nonce: start.nonce, signature: await stranger.signMessage({ message: start.message }) }), /expired|does not match/);
    const start2 = await C.claimStart(env, 'house-claim', teamKey.address);
    const session = await C.claimSignIn(env, { nonce: start2.nonce, signature: await teamKey.signMessage({ message: start2.message }) });
    assert.match(session.fileContent, /^stuntman-verify=[0-9a-f]{24}$/);
    await assert.rejects(C.claimSignIn(env, { nonce: start2.nonce, signature: '0x' }), /expired/, 'a sign-in is used once');
    globalThis.__wellKnown = undefined;
    await assert.rejects(C.claimVerify(env, { token: session.token }), /isn't on/);
    globalThis.__wellKnown = `${session.fileContent}\n`;
    const verified = await C.claimVerify(env, { token: session.token });
    assert.equal(verified.claimed.by, teamKey.address);
    assert.equal(verified.claimed.method, 'website');
    const claimedView = await X.getProject(env, 'house-claim');
    assert.equal(claimedView.addedByStuntman, false);
    assert.equal(claimedView.claimed.site, new URL(base).origin);
    assert.ok((await X.listExplorer(env)).find((r) => r.project === 'house-claim').verified);
    await assert.rejects(C.claimStart(env, 'house-claim', teamKey.address), /already verified/);
    globalThis.__wellKnown = undefined;

    // Community reviews: anyone signs one; the team and Stuntman can't; the latest per wallet shows.
    const R = await import('../dist/community.js');
    const fan = privateKeyToAccount(generatePrivateKey());
    await assert.rejects(R.communityReviewStart(env, { project: 'house-claim', address: fan.address, rating: 6, text: 'x'.repeat(30) }), /rating from 1 to 5/);
    await assert.rejects(R.communityReviewStart(env, { project: 'house-claim', address: fan.address, rating: 4, text: 'too short' }), /at least 20/);
    await assert.rejects(R.communityReviewStart(env, { project: 'house-claim', address: teamKey.address, rating: 5, text: 'Our own project is the best one here.' }), /own team/);
    await assert.rejects(R.communityReviewStart(env, { project: 'house-claim', address: W.witnessAddress(env), rating: 5, text: 'Stuntman reviewing its own page.' }), /Stuntman's own/);
    const r1 = await R.communityReviewStart(env, { project: 'house-claim', address: fan.address, rating: 4, text: '  The API answered fast.\n\n\n\nDocs were thin.  ' });
    assert.match(r1.message, /Rating: 4 of 5\nReview: The API answered fast\.\n\nDocs were thin\./);
    assert.match(r1.message, /Free\./, 'no credits contract here, so no fee');
    await assert.rejects(R.communityReviewPost(env, { nonce: r1.nonce, signature: await stranger.signMessage({ message: r1.message }) }), /does not match/);
    const r2 = await R.communityReviewStart(env, { project: 'house-claim', address: fan.address, rating: 4, text: 'The API answered fast. Docs were thin.' });
    const posted = await R.communityReviewPost(env, { nonce: r2.nonce, signature: await fan.signMessage({ message: r2.message }) });
    assert.equal(posted.review.record.rating, 4);
    await assert.rejects(R.communityReviewPost(env, { nonce: r2.nonce, signature: '0x' }), /expired/, 'a signature is used once');
    const r3 = await R.communityReviewStart(env, { project: 'house-claim', address: fan.address, rating: 2, text: 'Changed my mind: the MCP call timed out.' });
    await R.communityReviewPost(env, { nonce: r3.nonce, signature: await fan.signMessage({ message: r3.message }) });
    const fan2 = privateKeyToAccount(generatePrivateKey());
    const r4 = await R.communityReviewStart(env, { project: 'house-claim', address: fan2.address, rating: 5, text: 'Every page loaded and the claim worked.' });
    await R.communityReviewPost(env, { nonce: r4.nonce, signature: await fan2.signMessage({ message: r4.message }) });
    const reviewed = await X.getProject(env, 'house-claim');
    assert.equal(reviewed.community.reviews.length, 2, 'the latest review per wallet');
    assert.equal(reviewed.community.average, 3.5);
    assert.equal(reviewed.community.reviews.find((r) => r.record.by === fan.address).record.rating, 2);
    assert.equal(reviewed.score?.score ?? null, claimedView.score?.score ?? null, 'community reviews leave the score alone');

    // Listing a project from the site: sign in, put the code on the site, send the details.
    const L = await import('../dist/list-web.js');
    const lister = privateKeyToAccount(generatePrivateKey());
    await assert.rejects(L.listStart(env, { address: lister.address, url: `${base}/` }), /already on the explorer, verified by its team/);
    await assert.rejects(L.listStart(env, { address: lister.address, url: 'http://example.com' }), /must use https/);
    let listedCode = null;
    const site = createServer((req, res) => {
      if (req.url.startsWith('/.well-known/stuntman.txt')) return res.writeHead(listedCode ? 200 : 404, { 'content-type': 'text/plain' }).end(listedCode ?? 'not found');
      res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><title>Local Thing</title><p>hello</p>');
    });
    await new Promise((r) => site.listen(0, '127.0.0.1', r));
    const siteUrl = `http://127.0.0.1:${site.address().port}`;
    try {
      const ls = await L.listStart(env, { address: lister.address, url: `${siteUrl}/` });
      const sess = await L.listSignIn(env, { nonce: ls.nonce, signature: await lister.signMessage({ message: ls.message }) });
      const details = { token: sess.token, name: 'Local Thing!', description: 'A local test project that Stuntman lists from its own site.' };
      await assert.rejects(L.listSubmit(env, details), /isn't on .* yet/);
      await assert.rejects(L.listSubmit(env, { ...details, contracts: '0x123' }), /isn't a contract address/);
      await assert.rejects(L.listSubmit(env, { ...details, description: 'too short' }), /20 to 280/);
      listedCode = `${sess.fileContent}\n`;
      const listed = await L.listSubmit(env, details);
      assert.equal(listed.project, 'local-thing');
      await listed.firstRun();
      const v = await X.getProject(env, 'local-thing');
      assert.equal(v.addedByStuntman, false, 'listed by its team');
      assert.equal(v.claimed.by, lister.address);
      assert.equal(v.claimed.method, 'website');
      assert.ok(v.runs.length >= 1, 'the first run starts at once');
      await assert.rejects(L.listSubmit(env, details), /expired/, 'a sign-in lists once');
      await assert.rejects(L.listStart(env, { address: lister.address, url: `${siteUrl}/` }), /already on the explorer/);
    } finally {
      site.close();
    }

    // A dry run runs the file like the schedule would and stores nothing.
    const key = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')).witness.split('/').pop();
    const dry = await X.registerProject(env, key, { spec: { project: 'dry-demo', packs: [{ kind: 'api', url: `${base}/api/witness/config` }] }, dryRun: true });
    assert.equal(dry.dryRun, true);
    assert.equal(dry.totals.failed, 0);
    assert.equal(await X.getProject(env, 'dry-demo'), null);
    env.fetcher = fakeFetch;
    rmSync(dir, { recursive: true, force: true });
  });

  it('lists witnessed takes in the CLI and refuses a local RPC', async () => {
    const t = await run(['takes']);
    assert.equal(t.code, 0, t.stderr);
    assert.match(t.stdout, /^\s+1\s/m);
    const r = await run(['rpc', '--port', '0']);
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /Witness mode is on/);
    const off = await run(['witness', 'off']);
    assert.match(off.stdout, /Witness mode is off/);
    const badge = await run(['badge']);
    assert.equal(badge.code, 2);
    assert.match(badge.stderr, /Badges need a public record\. Run "stuntman witness" first\./);
  });
});
