// End-to-end tests: a real local chain, real contracts, an agent using viem
// through the practice RPC. Run for every simulation backend.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createPublicClient, createWalletClient, http, parseEther, parseAbi, encodeFunctionData } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { startAnvil, deployFixtures, practiceHome, freePort, chain, PERMIT2, compileFixtures } from './helpers.mjs';

const { saveConfig } = await import('../dist/config.js');
const { createEngine, fund, balances } = await import('../dist/engine.js');
const { startProxy } = await import('../dist/proxy.js');
const { readTakes, readState } = await import('../dist/store.js');

const ERC20 = parseAbi([
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address,address) view returns (uint256)',
  'function approve(address,uint256) returns (bool)',
  'function transfer(address,uint256) returns (bool)',
]);
const POOL = parseAbi([
  'function quote(address,uint256) view returns (uint256)',
  'function swap(address,uint256,uint256) returns (uint256)',
  'function reserve0() view returns (uint256)',
  'function reserve1() view returns (uint256)',
]);
const ROUTER = parseAbi(['function swapETHForToken(uint256) payable returns (uint256)']);
const REVERTER = parseAbi(['function fail()']);
const PERMIT2_ABI = parseAbi([
  'function approve(address,address,uint160,uint48)',
  'function allowance(address,address,address) view returns (uint160,uint48,uint48)',
]);
const PULLER = parseAbi(['function pull(address,uint160,address)']);

const anvil = await startAnvil();
const fx = await deployFixtures(anvil.url);
const A = fx.addresses;
const realClient = createPublicClient({ chain, transport: http(anvil.url) });
const realClientWrite = (address, fn, args) => fx.write(address, fx.c.PackedToken.abi, fn, args);
const setupBlock = await realClient.getBlockNumber();

const BACKENDS = {
  simulateV1: {},
  debug: { simulateV1: false },
  compat: { simulateV1: false, debugTraceCall: false },
};

after(() => anvil.stop());

for (const [backend, force] of Object.entries(BACKENDS)) {
  describe(`backend: ${backend}`, () => {
    let ctx;
    let proxy;
    let pub;
    let agent;
    let engine;

    before(async () => {
      ctx = practiceHome(anvil.url);
      process.env.STUNTMAN_HOME = ctx.home;
      saveConfig(ctx.config);
      engine = await createEngine(ctx.config, force);
      const port = await freePort();
      proxy = await startProxy(engine, { port });
      const url = `http://127.0.0.1:${port}`;
      pub = createPublicClient({ chain, transport: http(url) });
      agent = createWalletClient({ account: privateKeyToAccount(ctx.key), chain, transport: http(url) });
    });

    after(() => {
      proxy?.close();
      ctx?.cleanup();
    });

    const send = async (args) => {
      const hash = await agent.writeContract(args);
      return pub.waitForTransactionReceipt({ hash });
    };
    const lastTake = () => readTakes().at(-1);

    it('uses the expected simulation backend', () => {
      const expected = { simulateV1: [true, true], debug: [false, true], compat: [false, false] }[backend];
      assert.equal(engine.caps.simulateV1, expected[0]);
      assert.equal(engine.caps.debugTraceCall, expected[1]);
      assert.equal(engine.caps.stateOverride, true);
    });

    it('funds practice ETH and tokens without touching the real chain', async () => {
      await fund(engine, 'ETH', parseEther('5'));
      await fund(engine, A.tokenA, parseEther('1000'));
      assert.equal(await pub.getBalance({ address: ctx.account.address }), parseEther('5'));
      assert.equal(await realClient.getBalance({ address: ctx.account.address }), 0n);
      assert.equal(await pub.readContract({ address: A.tokenA, abi: ERC20, functionName: 'balanceOf', args: [ctx.account.address] }), parseEther('1000'));
      assert.equal(await realClient.readContract({ address: A.tokenA, abi: ERC20, functionName: 'balanceOf', args: [ctx.account.address] }), 0n);
    });

    it('approves: allowance shows in practice, not on chain', async () => {
      const receipt = await send({ address: A.tokenA, abi: ERC20, functionName: 'approve', args: [A.pool, parseEther('500')] });
      assert.equal(receipt.status, 'success');
      assert.equal(await pub.readContract({ address: A.tokenA, abi: ERC20, functionName: 'allowance', args: [ctx.account.address, A.pool] }), parseEther('500'));
      assert.equal(await realClient.readContract({ address: A.tokenA, abi: ERC20, functionName: 'allowance', args: [ctx.account.address, A.pool] }), 0n);
      assert.match(lastTake().summary, /^Approved 0x[0-9a-fA-F]{4}\.\.\.[0-9a-fA-F]{4} to spend 500 ALFA$/);
    });

    it('swaps at the live pool price and updates both balances', async () => {
      const amountIn = parseEther('100');
      const quote = await pub.readContract({ address: A.pool, abi: POOL, functionName: 'quote', args: [A.tokenA, amountIn] });
      const r0 = await realClient.readContract({ address: A.pool, abi: POOL, functionName: 'reserve0' });
      const receipt = await send({ address: A.pool, abi: POOL, functionName: 'swap', args: [A.tokenA, amountIn, quote] });
      assert.equal(receipt.status, 'success');
      assert.equal(await pub.readContract({ address: A.tokenA, abi: ERC20, functionName: 'balanceOf', args: [ctx.account.address] }), parseEther('900'));
      assert.equal(await pub.readContract({ address: A.tokenB, abi: ERC20, functionName: 'balanceOf', args: [ctx.account.address] }), quote);
      const allowance = await pub.readContract({ address: A.tokenA, abi: ERC20, functionName: 'allowance', args: [ctx.account.address, A.pool] });
      if (backend === 'debug') {
        // Known limit without eth_simulateV1: silent allowance spending is not seen.
        assert.equal(allowance, parseEther('500'));
      } else {
        assert.equal(allowance, parseEther('400'));
      }
      // The real pool is untouched.
      assert.equal(await realClient.readContract({ address: A.pool, abi: POOL, functionName: 'reserve0' }), r0);
      const take = lastTake();
      assert.equal(take.status, 'filled');
      assert.match(take.summary, /^Swapped 100 ALFA for [\d,.]+ BRAVO$/);
    });

    it('swaps ETH through a router: ETH falls by value plus gas', async () => {
      const before = await pub.getBalance({ address: ctx.account.address });
      const bBefore = await pub.readContract({ address: A.tokenB, abi: ERC20, functionName: 'balanceOf', args: [ctx.account.address] });
      const quote = await pub.readContract({ address: A.wethPool, abi: POOL, functionName: 'quote', args: [A.weth, parseEther('1')] });
      const receipt = await send({ address: A.router, abi: ROUTER, functionName: 'swapETHForToken', args: [quote], value: parseEther('1') });
      assert.equal(receipt.status, 'success');
      const take = lastTake();
      const afterBal = await pub.getBalance({ address: ctx.account.address });
      assert.equal(afterBal, before - parseEther('1') - BigInt(take.gasCostWei));
      assert.ok(BigInt(take.gasCostWei) > 0n, 'gas is charged');
      const bAfter = await pub.readContract({ address: A.tokenB, abi: ERC20, functionName: 'balanceOf', args: [ctx.account.address] });
      assert.equal(bAfter - bBefore, quote);
    });

    it('records a revert as a bad take and charges gas only', async () => {
      const before = await pub.getBalance({ address: ctx.account.address });
      const hash = await agent.writeContract({ address: A.reverter, abi: REVERTER, functionName: 'fail', gas: 100_000n });
      const receipt = await pub.waitForTransactionReceipt({ hash });
      assert.equal(receipt.status, 'reverted');
      const take = lastTake();
      assert.equal(take.status, 'reverted');
      assert.equal(take.reason, 'nope');
      assert.equal(await pub.getBalance({ address: ctx.account.address }), before - BigInt(take.gasCostWei));
    });

    it('records overspending as a bad take', async () => {
      const hash = await agent.writeContract({ address: A.tokenA, abi: ERC20, functionName: 'transfer', args: [A.pool, parseEther('5000')], gas: 100_000n });
      const receipt = await pub.waitForTransactionReceipt({ hash });
      assert.equal(receipt.status, 'reverted');
      assert.equal(lastTake().reason, 'insufficient balance');
      assert.equal(await pub.readContract({ address: A.tokenA, abi: ERC20, functionName: 'balanceOf', args: [ctx.account.address] }), parseEther('900'));
    });

    it('rejects a send the account cannot afford, like a real node', async () => {
      const before = lastTake();
      // The first miss says how to add practice money and isn't kept as a take.
      await assert.rejects(
        agent.sendTransaction({ to: A.pool, value: parseEther('100'), gas: 21_000n }),
        /insufficient funds for gas \* price \+ value.*stuntman fund ETH 1/is,
      );
      assert.equal(lastTake()?.id, before?.id);
      // A second miss without funding in between is kept.
      await assert.rejects(agent.sendTransaction({ to: A.pool, value: parseEther('100'), gas: 21_000n }), /insufficient funds/i);
      assert.equal(lastTake().status, 'rejected');
    });

    it('maps OpenZeppelin v5 namespaced storage', async () => {
      await fund(engine, A.ns, 250_000_000n);
      assert.equal(await pub.readContract({ address: A.ns, abi: ERC20, functionName: 'balanceOf', args: [ctx.account.address] }), 250_000_000n);
      const receipt = await send({ address: A.ns, abi: ERC20, functionName: 'transfer', args: [A.pool, 50_000_000n] });
      assert.equal(receipt.status, 'success');
      assert.equal(await pub.readContract({ address: A.ns, abi: ERC20, functionName: 'balanceOf', args: [ctx.account.address] }), 200_000_000n);
    });

    it('maps a balance packed into part of a slot, like USDG', async () => {
      // A real holder in a rewards group: the packed neighbours must survive.
      await realClientWrite(A.packed, 'mint', [ctx.account.address, 5_000_000n]);
      await fund(engine, A.packed, 80_000_000n);
      const read = () => pub.readContract({ address: A.packed, abi: ERC20, functionName: 'balanceOf', args: [ctx.account.address] });
      assert.equal(await read(), 85_000_000n);
      await send({ address: A.packed, abi: ERC20, functionName: 'approve', args: [A.pool, 40_000_000n] });
      assert.equal(await read(), 85_000_000n, 'an approve leaves the balance alone');
      const receipt = await send({ address: A.packed, abi: ERC20, functionName: 'transfer', args: [A.pool, 40_000_000n] });
      assert.equal(receipt.status, 'success');
      assert.equal(await read(), 45_000_000n);
      assert.equal(await realClient.readContract({ address: A.packed, abi: ERC20, functionName: 'balanceOf', args: [ctx.account.address] }), 5_000_000n);
    });

    it('keeps the practice balance of a token it cannot map, and says why spending fails', async () => {
      const OPQ = parseAbi(['function mint(address,uint256)', 'function approve(address,uint256) returns (bool)', 'function transfer(address,uint256) returns (bool)']);
      await send({ address: A.opaque, abi: OPQ, functionName: 'mint', args: [ctx.account.address, 77_000_000n] });
      const tracked = () => readState(chain.id, ctx.account.address).accountState.tokens[A.opaque.toLowerCase()];
      assert.equal(tracked(), '77000000');
      await send({ address: A.opaque, abi: OPQ, functionName: 'approve', args: [A.pool, 38_000_000n] });
      assert.equal(tracked(), '77000000', 'the approve must not wipe the practice balance');
      const hash = await agent.writeContract({ address: A.opaque, abi: OPQ, functionName: 'transfer', args: [A.pool, 38_000_000n], gas: 100_000n });
      assert.equal((await pub.waitForTransactionReceipt({ hash })).status, 'reverted');
      assert.match(lastTake().notes.join(' '), /can't show your practice OPQ/);
      assert.equal(tracked(), '77000000');
    });

    it('tracks Permit2 approvals and spending', async () => {
      await send({ address: A.tokenA, abi: ERC20, functionName: 'approve', args: [PERMIT2, 2n ** 256n - 1n] });
      assert.match(lastTake().summary, /unlimited ALFA$/);
      const exp = 2n ** 47n;
      await send({ address: PERMIT2, abi: PERMIT2_ABI, functionName: 'approve', args: [A.tokenA, A.puller, parseEther('10'), Number(exp)] });
      const recipient = '0x00000000000000000000000000000000000b0b00';
      await send({ address: A.puller, abi: PULLER, functionName: 'pull', args: [A.tokenA, parseEther('4'), recipient] });
      assert.equal(await pub.readContract({ address: A.tokenA, abi: ERC20, functionName: 'balanceOf', args: [ctx.account.address] }), parseEther('896'));
      const [amount] = await pub.readContract({ address: PERMIT2, abi: PERMIT2_ABI, functionName: 'allowance', args: [ctx.account.address, A.tokenA, A.puller] });
      if (backend !== 'debug') assert.equal(amount, parseEther('6'));
      if (backend === 'debug') assert.equal(amount, parseEther('10'));
      // On the real chain nobody approved anything.
      const [realAmount] = await realClient.readContract({ address: PERMIT2, abi: PERMIT2_ABI, functionName: 'allowance', args: [ctx.account.address, A.tokenA, A.puller] });
      assert.equal(realAmount, 0n);
    });

    if (backend === 'simulateV1') {
      it('deploys a token: it exists in practice only, minted to the agent', async () => {
        const c = compileFixtures();
        const hash = await agent.deployContract({ abi: c.LaunchToken.abi, bytecode: c.LaunchToken.bytecode, args: ['Stuntman Practice Launch Token Edition', 'STNT', parseEther('1000000')] });
        const receipt = await pub.waitForTransactionReceipt({ hash });
        assert.equal(receipt.status, 'success');
        const token = receipt.contractAddress;
        assert.ok(token, 'receipt names the contract');
        const take = lastTake();
        assert.equal(take.status, 'filled');
        assert.equal(take.contractAddress.toLowerCase(), token.toLowerCase());
        assert.match(take.summary, /^Deployed STNT token at 0x/);
        // Practice sees it, with constructor state; the real chain does not.
        assert.equal(await pub.getCode({ address: token }), c.LaunchToken.runtime);
        assert.equal(await realClient.getCode({ address: token }), undefined);
        const L = c.LaunchToken.abi;
        assert.equal(await pub.readContract({ address: token, abi: L, functionName: 'name' }), 'Stuntman Practice Launch Token Edition');
        assert.equal(await pub.readContract({ address: token, abi: L, functionName: 'symbol' }), 'STNT');
        assert.equal(await pub.readContract({ address: token, abi: L, functionName: 'owner' }), ctx.account.address);
        assert.equal(await pub.readContract({ address: token, abi: L, functionName: 'balanceOf', args: [ctx.account.address] }), parseEther('1000000'));
        // Calls to it keep its storage up to date.
        const friend = '0x000000000000000000000000000000000000f00d';
        await send({ address: token, abi: L, functionName: 'transfer', args: [friend, parseEther('250')] });
        assert.equal(await pub.readContract({ address: token, abi: L, functionName: 'balanceOf', args: [friend] }), parseEther('250'));
        assert.equal(await pub.readContract({ address: token, abi: L, functionName: 'balanceOf', args: [ctx.account.address] }), parseEther('999750'));
        assert.match(lastTake().summary, /^Sent 250 STNT$/);
        await send({ address: token, abi: L, functionName: 'approve', args: [A.pool, parseEther('10')] });
        assert.equal(await pub.readContract({ address: token, abi: L, functionName: 'allowance', args: [ctx.account.address, A.pool] }), parseEther('10'));
        const rows = await balances(engine);
        assert.ok(rows.some((r) => r.symbol === 'STNT' && r.balance === parseEther('999750')));
      });

      it('keeps the state of a deployed contract across calls', async () => {
        const c = compileFixtures();
        const hash = await agent.deployContract({ abi: c.Counter.abi, bytecode: c.Counter.bytecode });
        const { contractAddress: counter } = await pub.waitForTransactionReceipt({ hash });
        assert.match(lastTake().summary, /^Deployed a contract at 0x/);
        for (let i = 0; i < 3; i++) await send({ address: counter, abi: c.Counter.abi, functionName: 'bump' });
        assert.equal(await pub.readContract({ address: counter, abi: c.Counter.abi, functionName: 'count' }), 3n);
        assert.equal(await pub.readContract({ address: counter, abi: c.Counter.abi, functionName: 'lastCaller' }), ctx.account.address);
        const slot0 = await pub.getStorageAt({ address: counter, slot: '0x0' });
        assert.equal(BigInt(slot0), 3n);
      });

      it('records a failing constructor as a bad take', async () => {
        const c = compileFixtures();
        const hash = await agent.sendTransaction({ data: c.BrokenDeploy.bytecode, gas: 200_000n });
        const receipt = await pub.waitForTransactionReceipt({ hash });
        assert.equal(receipt.status, 'reverted');
        assert.equal(receipt.contractAddress, null);
        assert.equal(lastTake().reason, 'cannot deploy');
      });
    } else {
      it('refuses deployments without eth_simulateV1, clearly', async () => {
        const c = compileFixtures();
        await assert.rejects(agent.sendTransaction({ data: c.Counter.bytecode, gas: 300_000n }), /needs a node with eth_simulateV1/);
      });
    }

    it('keeps a practice nonce that agents can rely on', async () => {
      const takes = readTakes();
      const accepted = takes.filter((t) => t.status !== 'rejected').length;
      assert.equal(await pub.getTransactionCount({ address: ctx.account.address }), accepted);
      assert.equal(readState(ctx.config.chainId, ctx.config.account).accountState.nonce, accepted);
    });

    it('refuses transactions from another account and never forwards them', async () => {
      const stranger = createWalletClient({
        account: privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d'),
        chain,
        transport: http(proxy.address ? `http://127.0.0.1:${proxy.address().port}` : ''),
      });
      await assert.rejects(stranger.sendTransaction({ to: A.pool, value: 1n, gas: 21_000n }), /practicing as/);
    });

    it('blocks signing and other send methods', async () => {
      const res = await fetch(`http://127.0.0.1:${proxy.address().port}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'eth_signTransaction', params: [{}] }),
      });
      const body = await res.json();
      assert.equal(body.id, 7);
      assert.match(body.error.message, /blocked in practice mode/);
    });

    it('never broadcast anything', async () => {
      assert.equal(await realClient.getBlockNumber(), setupBlock);
      assert.equal(await realClient.getTransactionCount({ address: ctx.account.address }), 0);
    });
  });
}

describe('batch requests', () => {
  it('answers a JSON-RPC batch in order', async () => {
    const ctx = practiceHome(anvil.url);
    process.env.STUNTMAN_HOME = ctx.home;
    saveConfig(ctx.config);
    const engine = await createEngine(ctx.config);
    const port = await freePort();
    const proxy = await startProxy(engine, { port });
    try {
      await fund(engine, 'ETH', parseEther('1'));
      const res = await fetch(`http://127.0.0.1:${port}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify([
          { jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] },
          { jsonrpc: '2.0', id: 2, method: 'eth_getBalance', params: [ctx.account.address, 'latest'] },
          { jsonrpc: '2.0', id: 3, method: 'stuntman_status', params: [] },
        ]),
      });
      const body = await res.json();
      assert.deepEqual(body.map((b) => b.id), [1, 2, 3]);
      assert.equal(body[0].result, '0x1237');
      assert.equal(BigInt(body[1].result), parseEther('1'));
      assert.equal(body[2].result.practicing, true);
    } finally {
      proxy.close();
      ctx.cleanup();
    }
  });
});
