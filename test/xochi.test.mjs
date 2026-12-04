// Raxol agents settle through Xochi intents: quote, sign, execute, poll.
// A stand-in Xochi API serves quotes shaped like the real one (raxol_payments
// schemas); executes must never reach it.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createPublicClient, createWalletClient, http as viemHttp, keccak256, parseAbi, parseEther, toHex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { startAnvil, deployFixtures, practiceHome, freePort, chain, PERMIT2 } from './helpers.mjs';

const { saveConfig } = await import('../dist/config.js');
const { createEngine, fund } = await import('../dist/engine.js');
const { startProxy } = await import('../dist/proxy.js');
const { readTakes } = await import('../dist/store.js');

const ERC20 = parseAbi(['function balanceOf(address) view returns (uint256)', 'function approve(address,uint256) returns (bool)', 'function allowance(address,address) view returns (uint256)']);
const INTENT_TYPES = {
  XochiIntent: [
    { name: 'intentId', type: 'string' },
    { name: 'quoteId', type: 'string' },
    { name: 'wallet', type: 'address' },
    { name: 'recipient', type: 'string' },
    { name: 'fromChainId', type: 'uint256' },
    { name: 'toChainId', type: 'uint256' },
    { name: 'fromToken', type: 'string' },
    { name: 'toToken', type: 'string' },
    { name: 'fromAmount', type: 'uint256' },
    { name: 'toAmount', type: 'uint256' },
    { name: 'settlementPreference', type: 'string' },
    { name: 'deadline', type: 'uint256' },
  ],
};
const PULL_TYPES = {
  PermitWitnessTransferFrom: [
    { name: 'permitted', type: 'TokenPermissions' },
    { name: 'spender', type: 'address' },
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint256' },
    { name: 'witness', type: 'OriginPullWitness' },
  ],
  TokenPermissions: [
    { name: 'token', type: 'address' },
    { name: 'amount', type: 'uint256' },
  ],
  OriginPullWitness: [{ name: 'orderId', type: 'bytes32' }],
};
const SOLVER = '0x00000000000000000000000000000000005017e5';

const anvil = await startAnvil();
const fx = await deployFixtures(anvil.url);
const A = fx.addresses;
const real = createPublicClient({ chain, transport: viemHttp(anvil.url) });
const startBlock = await real.getBlockNumber();

// Stand-in Xochi.
const upstream = { quotes: 0, executes: 0, posts: [], lastAuth: undefined, lastDelegation: undefined, rate: 2n };
let seq = 0;
const xochi = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const send = (status, json) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(json));
    };
    if (req.method === 'POST') upstream.posts.push(req.url);
    if (req.method === 'POST' && req.url === '/api/intent/quote') {
      upstream.quotes++;
      upstream.lastAuth = req.headers.authorization;
      upstream.lastDelegation = req.headers['x-xochi-delegation'];
      const q = JSON.parse(body);
      if (!req.headers.authorization) return send(401, { error: 'unauthorized' });
      const id = `int_${++seq}`;
      const quoteId = `q_${seq}`;
      const now = Math.floor(Date.now() / 1000);
      const deadline = q.deadline_override ?? now + 300;
      // ALFA has 18 decimals, BRAVO 6: two BRAVO per ALFA.
      const toAmount = ((BigInt(q.from_amount) * upstream.rate) / 10n ** 12n).toString();
      const wallet = q.wallet_override ?? q.wallet;
      return send(200, {
        intent_id: id,
        quote_id: quoteId,
        can_solve: true,
        to_amount: toAmount,
        min_to_amount: toAmount,
        xochi_fee: '1000',
        expiry: deadline,
        payment_method: 'permit2',
        eip712: {
          domain: { name: 'Xochi', version: '3', chainId: q.from_chain_id, salt: keccak256(toHex('3')) },
          types: { EIP712Domain: [{ name: 'name', type: 'string' }], ...INTENT_TYPES },
          primaryType: 'XochiIntent',
          message: {
            intentId: id,
            quoteId,
            wallet,
            recipient: q.recipient_address ?? q.wallet,
            fromChainId: q.from_chain_id,
            toChainId: q.to_chain_id,
            fromToken: q.from_token,
            toToken: q.to_token,
            fromAmount: q.from_amount,
            toAmount,
            settlementPreference: q.settlement_preference,
            deadline,
          },
        },
        pull_authorization: {
          domain: { name: 'Permit2', chainId: q.from_chain_id, verifyingContract: PERMIT2 },
          types: PULL_TYPES,
          primaryType: 'PermitWitnessTransferFrom',
          message: { permitted: { token: q.from_token, amount: q.from_amount }, spender: SOLVER, nonce: String(seq), deadline, witness: { orderId: keccak256(toHex(id)) } },
        },
      });
    }
    if (req.method === 'POST' && req.url === '/api/intent/execute') {
      upstream.executes++;
      return send(200, { success: true, intent_id: 'real', status: 'executing' });
    }
    if (req.method === 'GET' && req.url === '/api/intent/history?wallet=x') return send(200, { intents: [] });
    send(404, { error: 'not_found' });
  });
});
await new Promise((r) => xochi.listen(0, '127.0.0.1', r));
process.env.STUNTMAN_XOCHI_URL = `http://127.0.0.1:${xochi.address().port}`;

after(() => {
  xochi.close();
  anvil.stop();
});

describe('xochi practice gateway', () => {
  let ctx;
  let proxy;
  let base;
  let agent;
  let pub;
  let signer;

  before(async () => {
    ctx = practiceHome(anvil.url);
    process.env.STUNTMAN_HOME = ctx.home;
    saveConfig(ctx.config);
    const engine = await createEngine(ctx.config);
    const port = await freePort();
    proxy = await startProxy(engine, { port });
    base = `http://127.0.0.1:${port}`;
    signer = privateKeyToAccount(ctx.key);
    agent = createWalletClient({ account: signer, chain, transport: viemHttp(base) });
    pub = createPublicClient({ chain, transport: viemHttp(base) });
    await fund(engine, 'ETH', parseEther('1'));
    await fund(engine, A.tokenA, parseEther('1000'));
  });
  after(() => {
    proxy?.close();
    ctx?.cleanup();
  });

  const api = async (method, path, body, headers = {}) => {
    const res = await fetch(`${base}/xochi${path}`, {
      method,
      headers: { 'content-type': 'application/json', authorization: 'Bearer member-token', ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json() };
  };
  const quote = (over = {}) =>
    api(
      'POST',
      '/api/intent/quote',
      {
        wallet: signer.address,
        from_chain_id: 4663,
        to_chain_id: 4663,
        from_token: A.tokenA,
        to_token: A.tokenB,
        from_amount: parseEther('100').toString(),
        settlement_preference: 'public',
        slippage_bps: 50,
        ...over,
      },
      { 'x-xochi-delegation': 'mandate-envelope' },
    );
  // What raxol_payments does: sign the served intent and pull, then execute.
  const signAndExecute = async (q, { badSignature = false } = {}) => {
    const e = q.eip712;
    const msg = Object.fromEntries(Object.entries(e.message).map(([k, v]) => [k, ['fromChainId', 'toChainId', 'fromAmount', 'toAmount', 'deadline'].includes(k) ? BigInt(v) : v]));
    const signature = await signer.signTypedData({ domain: e.domain, types: INTENT_TYPES, primaryType: 'XochiIntent', message: badSignature ? { ...msg, quoteId: 'forged' } : msg });
    const p = q.pull_authorization;
    const pull_signature = await signer.signTypedData({
      domain: p.domain,
      types: PULL_TYPES,
      primaryType: 'PermitWitnessTransferFrom',
      message: { ...p.message, permitted: { token: p.message.permitted.token, amount: BigInt(p.message.permitted.amount) }, nonce: BigInt(p.message.nonce), deadline: BigInt(p.message.deadline) },
    });
    return api('POST', '/api/intent/execute', { intent_id: q.intent_id, quote_id: q.quote_id, signature, nonce: 0, pull_signature });
  };
  const balanceOf = (t) => pub.readContract({ address: t, abi: ERC20, functionName: 'balanceOf', args: [signer.address] });

  it('passes quotes through to Xochi with the agent credentials', async () => {
    const q = await quote();
    assert.equal(q.status, 200);
    assert.equal(q.body.can_solve, true);
    assert.equal(upstream.lastAuth, 'Bearer member-token');
    assert.equal(upstream.lastDelegation, 'mandate-envelope');
  });

  it('refuses when Permit2 cannot pull the input, and keeps the quote open', async () => {
    const q = (await quote()).body;
    const r = await signAndExecute(q);
    assert.equal(r.status, 422);
    assert.equal(r.body.error, 'rejected');
    assert.match(r.body.message, /approve Permit2/);
    assert.equal(readTakes().at(-1).status, 'rejected');
    // Fix it, then the same quote fills.
    const hash = await agent.writeContract({ address: A.tokenA, abi: ERC20, functionName: 'approve', args: [PERMIT2, parseEther('500')] });
    await pub.waitForTransactionReceipt({ hash });
    const again = await signAndExecute(q);
    assert.equal(again.status, 200, JSON.stringify(again.body));
  });

  it('fills an intent at the quoted amounts on the practice ledger', async () => {
    const aBefore = await balanceOf(A.tokenA);
    const bBefore = await balanceOf(A.tokenB);
    const q = (await quote()).body;
    const r = await signAndExecute(q);
    assert.equal(r.status, 200);
    assert.equal(r.body.success, true);
    assert.equal(r.body.status, 'completed');
    assert.equal(r.body.reconciling, false);
    assert.equal(await balanceOf(A.tokenA), aBefore - parseEther('100'));
    assert.equal(await balanceOf(A.tokenB), bBefore + 200_000_000n);
    // Permit2 spent its ERC-20 allowance.
    const allowance = await pub.readContract({ address: A.tokenA, abi: ERC20, functionName: 'allowance', args: [signer.address, PERMIT2] });
    assert.equal(allowance, parseEther('300'));
    const take = readTakes().at(-1);
    assert.equal(take.source, 'xochi');
    assert.equal(take.status, 'filled');
    assert.match(take.summary, /^Swapped 100 ALFA for 200 BRAVO via Xochi$/);
    assert.equal(take.intent.id, q.intent_id);
    const st = await api('GET', `/api/intent/${q.intent_id}/status`);
    assert.equal(st.body.status, 'completed');
    assert.equal(st.body.terminal, true);
    assert.equal(st.body.settlement_confirmed, true);
    assert.equal(st.body.tx_hash, take.txHash);
    // A second execute is refused like the real API refuses it.
    const twice = await signAndExecute(q);
    assert.equal(twice.status, 400);
    assert.equal(twice.body.error, 'Cannot execute intent in completed status');
  });

  it('notes an intent signature it cannot confirm', async () => {
    const q = (await quote()).body;
    const r = await signAndExecute(q, { badSignature: true });
    assert.equal(r.status, 200);
    assert.ok(readTakes().at(-1).notes.some((n) => /could not confirm the intent signature/.test(n)));
  });

  it('refuses an intent bigger than the practice balance', async () => {
    const q = (await quote({ from_amount: parseEther('100000').toString() })).body;
    const r = await signAndExecute(q);
    assert.equal(r.status, 422);
    assert.match(r.body.message, /insufficient ALFA balance/);
  });

  it('refuses an expired quote', async () => {
    const q = (await quote({ deadline_override: Math.floor(Date.now() / 1000) - 5 })).body;
    const r = await signAndExecute(q);
    assert.equal(r.status, 400);
    assert.equal(r.body.error, 'quote_expired');
  });

  it('refuses an intent for another wallet', async () => {
    const q = (await quote({ wallet_override: '0x00000000000000000000000000000000000b0b02' })).body;
    const r = await signAndExecute(q);
    assert.equal(r.status, 422);
    assert.match(r.body.message, /practicing as/);
  });

  it('takes only the input for a cross-chain intent', async () => {
    const before = await balanceOf(A.tokenA);
    const q = (await quote({ to_chain_id: 8453, to_token: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' })).body;
    const r = await signAndExecute(q);
    assert.equal(r.status, 200);
    assert.equal(await balanceOf(A.tokenA), before - parseEther('100'));
    const take = readTakes().at(-1);
    assert.match(take.summary, /^Sent 100 ALFA on chain 8453 via Xochi$/);
    assert.ok(take.notes.some((n) => /outside this practice ledger/.test(n)));
  });

  it('answers unknown intents with not_found and blocks other writes', async () => {
    const r = await api('POST', '/api/intent/execute', { intent_id: 'nope', quote_id: 'q', signature: '0x00', nonce: 0 });
    assert.equal(r.status, 404);
    assert.equal(r.body.error, 'not_found');
    const claim = await api('POST', '/api/stealth/claim', { to: '0x1' });
    assert.equal(claim.status, 403);
    assert.equal(claim.body.error, 'blocked_in_practice');
    const history = await api('GET', '/api/intent/history?wallet=x');
    assert.equal(history.status, 200);
  });

  it('never sent an execute or a claim to Xochi, and never touched the chain', async () => {
    assert.equal(upstream.executes, 0);
    assert.deepEqual([...new Set(upstream.posts)], ['/api/intent/quote']);
    assert.ok(upstream.quotes >= 8);
    assert.equal(await real.getBlockNumber(), startBlock);
  });

  it('passes an upstream refusal through', async () => {
    const res = await fetch(`${base}/xochi/api/intent/quote`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(res.status, 401);
  });
});
