// Shared test setup: compile fixtures, run a local chain, deploy, configure Stuntman.
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import net from 'node:net';
import {
  createPublicClient,
  createWalletClient,
  http,
  parseEther,
  defineChain,
  encodeAbiParameters,
  keccak256,
} from 'viem';
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts';

const require = createRequire(import.meta.url);

export const CHAIN_ID = 4663;
export const PERMIT2 = '0x000000000022D473030F116dDEE9F6B43aC78BA3';
// Anvil's well-known first dev account. Local test chain only.
const DEPLOYER_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';

let compiled;
export function compileFixtures() {
  if (compiled) return compiled;
  const solc = require('solc');
  const source = readFileSync(new URL('./contracts/Fixtures.sol', import.meta.url), 'utf8');
  const output = JSON.parse(
    solc.compile(
      JSON.stringify({
        language: 'Solidity',
        sources: { 'Fixtures.sol': { content: source } },
        settings: {
          optimizer: { enabled: true, runs: 200 },
          evmVersion: 'paris',
          outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object', 'evm.deployedBytecode.object'] } },
        },
      }),
    ),
  );
  const errors = (output.errors ?? []).filter((e) => e.severity === 'error');
  if (errors.length) throw new Error(errors.map((e) => e.formattedMessage).join('\n'));
  compiled = {};
  for (const [name, c] of Object.entries(output.contracts['Fixtures.sol'])) {
    compiled[name] = { abi: c.abi, bytecode: `0x${c.evm.bytecode.object}`, runtime: `0x${c.evm.deployedBytecode.object}` };
  }
  return compiled;
}

function anvilBinary() {
  const platform = process.platform === 'win32' ? 'win32' : process.platform;
  const arch = process.arch === 'x64' ? 'amd64' : process.arch;
  const pkg = require.resolve(`@foundry-rs/anvil-${platform}-${arch}/package.json`);
  return join(dirname(pkg), 'bin', process.platform === 'win32' ? 'anvil.exe' : 'anvil');
}

export function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

export async function startAnvil() {
  const port = await freePort();
  const proc = spawn(anvilBinary(), ['--port', String(port), '--chain-id', String(CHAIN_ID), '--silent', '--base-fee', '100000000'], {
    stdio: 'ignore',
  });
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    try {
      const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }) });
      if (res.ok) break;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  return { url, stop: () => proc.kill('SIGKILL') };
}

export const chain = defineChain({
  id: CHAIN_ID,
  name: 'Robinhood Chain (local test)',
  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: { default: { http: ['http://127.0.0.1'] } },
});

export async function deployFixtures(url) {
  const c = compileFixtures();
  const deployer = privateKeyToAccount(DEPLOYER_KEY);
  const wallet = createWalletClient({ account: deployer, chain, transport: http(url) });
  const pub = createPublicClient({ chain, transport: http(url) });

  async function deploy(name, args = []) {
    const hash = await wallet.deployContract({ abi: c[name].abi, bytecode: c[name].bytecode, args });
    const receipt = await pub.waitForTransactionReceipt({ hash });
    return receipt.contractAddress;
  }
  async function write(address, abi, functionName, args, value) {
    const hash = await wallet.writeContract({ address, abi, functionName, args, value });
    await pub.waitForTransactionReceipt({ hash });
  }

  const tokenA = await deploy('TestToken', ['ALFA', 18]);
  const tokenB = await deploy('TestToken', ['BRAVO', 6]);
  const ns = await deploy('NamespacedToken');
  const packed = await deploy('PackedToken');
  const opaque = await deploy('OpaqueToken');
  const weth = await deploy('TestWETH');
  const pool = await deploy('TestPool', [tokenA, tokenB]);
  const wethPool = await deploy('TestPool', [weth, tokenB]);
  const router = await deploy('TestRouter', [weth, wethPool]);
  const reverter = await deploy('TestReverter');

  // Permit2 stand-in at the canonical address.
  await pub.request({ method: 'anvil_setCode', params: [PERMIT2, c.TestPermit2.runtime] });
  const puller = await deploy('TestPermit2Puller', [PERMIT2]);

  // Liquidity: 1,000,000 ALFA / 500,000 BRAVO; 100 WETH / 300,000 BRAVO.
  const tok = c.TestToken.abi;
  await write(tokenA, tok, 'mint', [deployer.address, parseEther('1000000')]);
  await write(tokenB, tok, 'mint', [deployer.address, 1_000_000_000_000n]);
  await write(tokenA, tok, 'approve', [pool, 2n ** 256n - 1n]);
  await write(tokenB, tok, 'approve', [pool, 2n ** 256n - 1n]);
  await write(pool, c.TestPool.abi, 'seed', [parseEther('1000000'), 500_000_000_000n]);
  await write(weth, c.TestWETH.abi, 'deposit', [], parseEther('100'));
  await write(weth, c.TestWETH.abi, 'approve', [wethPool, 2n ** 256n - 1n]);
  await write(tokenB, tok, 'approve', [wethPool, 2n ** 256n - 1n]);
  await write(wethPool, c.TestPool.abi, 'seed', [parseEther('100'), 300_000_000_000n]);

  return { c, pub, write, addresses: { tokenA, tokenB, ns, packed, opaque, weth, pool, wethPool, router, reverter, puller } };
}

/** A temporary STUNTMAN_HOME with a config for a fresh practice key. */
export function practiceHome(rpcUrl) {
  const home = mkdtempSync(join(tmpdir(), 'stuntman-test-'));
  const key = generatePrivateKey();
  const account = privateKeyToAccount(key);
  return {
    home,
    key,
    account,
    config: { version: 1, rpcUrl, chainId: CHAIN_ID, account: account.address, mode: 'practice-key', practiceKey: key, createdAt: new Date().toISOString() },
    cleanup: () => rmSync(home, { recursive: true, force: true }),
  };
}

/**
 * A small Robinhood Chain market at the real addresses: WETH, USDG, the TSLA
 * stock token, and Uniswap's QuoterV2 and SwapRouter02 stand-ins.
 * 1 ETH = 3000 USDG (0.05% pool), 1 TSLA = 400 USDG (0.3% pool), no ETH/TSLA pool.
 */
export const MARKET = {
  weth: '0x0bd7d308f8e1639fab988df18a8011f41eacad73',
  usdg: '0x5fc5360d0400a0fd4f2af552add042d716f1d168',
  tsla: '0x322f0929c4625ed5bad873c95208d54e1c003b2d',
  router: '0xcaf681a66d020601342297493863e78c959e5cb2',
  quoter: '0x33e885ed0ec9bf04ecfb19341582aadcb4c8a9e7',
};
export async function setupMarket(url) {
  const c = compileFixtures();
  const deployer = privateKeyToAccount(DEPLOYER_KEY);
  const wallet = createWalletClient({ account: deployer, chain, transport: http(url) });
  const pub = createPublicClient({ chain, transport: http(url) });
  const write = async (address, abi, functionName, args) => pub.waitForTransactionReceipt({ hash: await wallet.writeContract({ address, abi, functionName, args }) });
  const setCode = (a, code) => pub.request({ method: 'anvil_setCode', params: [a, code] });
  await setCode(MARKET.weth, c.TestWETH.runtime);
  await setCode(MARKET.usdg, c.TestUSDG.runtime);
  await setCode(MARKET.tsla, c.TestPinnedToken.runtime);
  await write(MARKET.tsla, c.TestPinnedToken.abi, 'setMeta', ['TSLA', 18]);
  const e18 = 10n ** 18n;
  const e6 = 10n ** 6n;
  for (const at of [MARKET.router, MARKET.quoter]) {
    await setCode(at, c.TestUniswap.runtime);
    const u = c.TestUniswap.abi;
    await write(at, u, 'setWeth', [MARKET.weth]);
    await write(at, u, 'setPool', [MARKET.weth, MARKET.usdg, 500, 3000n * e6, e18, 100n * e18]);
    await write(at, u, 'setPool', [MARKET.usdg, MARKET.weth, 500, e18, 3000n * e6, 300_000n * e6]);
    await write(at, u, 'setPool', [MARKET.usdg, MARKET.tsla, 3000, e18, 400n * e6, 400_000n * e6]);
    await write(at, u, 'setPool', [MARKET.tsla, MARKET.usdg, 3000, 400n * e6, e18, 1000n * e18]);
  }
  await write(MARKET.quoter, c.TestUniswap.abi, 'setSource', [MARKET.router]);
  // Router inventory: USDG and TSLA minted, WETH written straight into its balance with ETH behind it.
  await write(MARKET.usdg, c.TestUSDG.abi, 'mint', [MARKET.router, 10_000_000n * e6]);
  await write(MARKET.tsla, c.TestPinnedToken.abi, 'mint', [MARKET.router, 100_000n * e18]);
  const slot = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [MARKET.router, 0n]));
  await pub.request({ method: 'anvil_setStorageAt', params: [MARKET.weth, slot, `0x${(1000n * e18).toString(16).padStart(64, '0')}`] });
  await pub.request({ method: 'anvil_setBalance', params: [MARKET.weth, `0x${(1000n * e18).toString(16)}`] });
  // Moves a pool's price, as other traders would between a quote and a swap.
  const movePool = (a, b, fee, num, den, depth) => write(MARKET.router, c.TestUniswap.abi, 'setPool', [a, b, fee, num, den, depth]);
  return { c, pub, movePool };
}
