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
