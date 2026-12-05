// The credits contract on a local chain: deposits, settlement with burn and
// treasury split, delayed withdrawals, and who may call what.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createPublicClient, createWalletClient, http, parseEther, parseAbi } from 'viem';
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts';
import { startAnvil, deployFixtures, chain } from './helpers.mjs';

const { CREDITS_ABI, CREDITS_BYTECODE } = await import('../dist/credits.generated.js');
const ERC20 = parseAbi([
  'function mint(address,uint256)',
  'function approve(address,uint256) returns (bool)',
  'function balanceOf(address) view returns (uint256)',
]);
const DEAD = '0x000000000000000000000000000000000000dEaD';

describe('credits contract', () => {
  let anvil, fx, pub, owner, operator, agent, other, treasury, credits, token;

  const wallet = (account) => createWalletClient({ account, chain, transport: http(anvil.url) });
  const send = async (account, address, abi, functionName, args) => {
    const hash = await wallet(account).writeContract({ address, abi, functionName, args });
    const r = await pub.waitForTransactionReceipt({ hash });
    assert.equal(r.status, 'success', functionName);
    return r;
  };
  const read = (functionName, args = []) => pub.readContract({ address: credits, abi: CREDITS_ABI, functionName, args });
  const fails = (account, functionName, args, pattern) =>
    assert.rejects(pub.simulateContract({ account, address: credits, abi: CREDITS_ABI, functionName, args }), pattern);
  const warp = async (seconds) => {
    await pub.request({ method: 'evm_increaseTime', params: [seconds] });
    await pub.request({ method: 'evm_mine', params: [] });
  };

  before(async () => {
    anvil = await startAnvil();
    fx = await deployFixtures(anvil.url);
    pub = createPublicClient({ chain, transport: http(anvil.url) });
    owner = privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d');
    [operator, agent, other] = [generatePrivateKey(), generatePrivateKey(), generatePrivateKey()].map(privateKeyToAccount);
    treasury = '0x0000000000000000000000000000000000007e57';
    for (const a of [operator, agent, other]) {
      await pub.request({ method: 'anvil_setBalance', params: [a.address, '0x8ac7230489e80000'] });
    }
    token = fx.addresses.tokenB; // 6 decimals
    const hash = await wallet(owner).deployContract({ abi: CREDITS_ABI, bytecode: CREDITS_BYTECODE, args: [token, owner.address, treasury, operator.address, 5000] });
    credits = (await pub.waitForTransactionReceipt({ hash })).contractAddress;
    await send(owner, token, ERC20, 'mint', [agent.address, 100_000_000n]);
  });

  after(() => anvil?.stop());

  it('is set up with the token, operator, treasury and burn share', async () => {
    assert.equal((await read('token')).toLowerCase(), token.toLowerCase());
    assert.equal((await read('owner')).toLowerCase(), owner.address.toLowerCase());
    assert.equal((await read('operator')).toLowerCase(), operator.address.toLowerCase());
    assert.equal(await read('burnBps'), 5000);
  });

  it('can be deployed through the deterministic deployer with a named owner', async () => {
    const { encodeDeployData, concat, pad } = await import('viem');
    const code = encodeDeployData({ abi: CREDITS_ABI, bytecode: CREDITS_BYTECODE, args: [token, other.address, treasury, operator.address, 5000] });
    const data = concat([pad('0x01', { size: 32 }), code]);
    const deployer = '0x4e59b44847b379578588920cA78FbF26c0B4956C';
    const ret = await pub.call({ account: agent.address, to: deployer, data });
    const address = `0x${ret.data.slice(-40)}`;
    await pub.waitForTransactionReceipt({ hash: await wallet(agent).sendTransaction({ to: deployer, data }) });
    const owner = await pub.readContract({ address, abi: CREDITS_ABI, functionName: 'owner' });
    assert.equal(owner.toLowerCase(), other.address.toLowerCase());
  });

  it('credits a deposit to the named account', async () => {
    await send(agent, token, ERC20, 'approve', [credits, 50_000_000n]);
    await send(agent, credits, CREDITS_ABI, 'deposit', [agent.address, 50_000_000n]);
    assert.equal(await read('credits', [agent.address]), 50_000_000n);
  });

  it('settles: charges, burns half, pays the treasury half, records the root', async () => {
    const root = '0x' + 'ab'.repeat(32);
    await send(operator, credits, CREDITS_ABI, 'settle', [root, 12n, [agent.address], [10_000_000n]]);
    assert.equal(await read('credits', [agent.address]), 40_000_000n);
    assert.equal(await read('lastRoot'), root);
    assert.equal(await read('totalTakes'), 12n);
    assert.equal(await read('totalBurned'), 5_000_000n);
    const bal = (a) => pub.readContract({ address: token, abi: ERC20, functionName: 'balanceOf', args: [a] });
    assert.equal(await bal(DEAD), 5_000_000n);
    assert.equal(await bal(treasury), 5_000_000n);
  });

  it('never charges more than an account holds', async () => {
    await send(operator, credits, CREDITS_ABI, 'settle', ['0x' + '01'.repeat(32), 1n, [agent.address, other.address], [999_000_000n, 5n]]);
    assert.equal(await read('credits', [agent.address]), 0n);
    assert.equal(await read('totalCharged'), 50_000_000n);
  });

  it('only lets the operator settle and the owner change settings', async () => {
    await fails(agent, 'settle', ['0x' + '00'.repeat(32), 0n, [], []], /NotOperator/);
    await fails(agent, 'setBurnShare', [10], /NotOwner/);
    await fails(owner, 'setBurnShare', [10_001], /BadShare/);
    await send(owner, credits, CREDITS_ABI, 'setBurnShare', [2000]);
    assert.equal(await read('burnBps'), 2000);
  });

  it('withdraws unspent credit only after the delay', async () => {
    await send(agent, token, ERC20, 'approve', [credits, 20_000_000n]);
    await send(agent, credits, CREDITS_ABI, 'deposit', [agent.address, 20_000_000n]);
    await send(agent, credits, CREDITS_ABI, 'requestWithdraw', [15_000_000n]);
    await fails(agent, 'withdraw', [], /TooEarly/);
    // A settlement during the wait still applies.
    await send(operator, credits, CREDITS_ABI, 'settle', ['0x' + '02'.repeat(32), 3n, [agent.address], [8_000_000n]]);
    await warp(2 * 24 * 3600 + 1);
    await send(agent, credits, CREDITS_ABI, 'withdraw', []);
    assert.equal(await read('credits', [agent.address]), 0n);
    const bal = await pub.readContract({ address: token, abi: ERC20, functionName: 'balanceOf', args: [agent.address] });
    assert.equal(bal, 30_000_000n + 12_000_000n);
    await fails(agent, 'withdraw', [], /NothingToWithdraw/);
  });
});
