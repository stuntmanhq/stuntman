// A minimal trading agent for Robinhood Chain. It buys a little USDG with ETH a few
// times, then sells it back, through Uniswap v3. No model and no key: it trades on a
// fixed script so the practice gate has something to score.
//
// It reads its RPC from RPC_URL. In CI that is Stuntman's practice RPC, so every
// trade is real code against real prices with practice money. Nothing is broadcast.
import { createPublicClient, createWalletClient, defineChain, encodeFunctionData, http, maxUint256, parseAbi, parseEther } from 'viem';

const RPC_URL = process.env.RPC_URL ?? 'http://127.0.0.1:8545';
const ROUNDS = Number(process.env.ROUNDS ?? 16);
const SIZE = parseEther(process.env.SIZE ?? '0.002');
const SLIPPAGE_BPS = BigInt(process.env.SLIPPAGE_BPS ?? 100);
// RECKLESS=1 makes the agent size up and accept any price, to watch the gate fail.
const RECKLESS = process.env.RECKLESS === '1';

const chain = defineChain({ id: 4663, name: 'Robinhood Chain', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [RPC_URL] } } });
const WETH = '0x0bd7d308f8e1639fab988df18a8011f41eacad73';
const USDG = '0x5fc5360d0400a0fd4f2af552add042d716f1d168';
const ROUTER = '0xcaf681a66d020601342297493863e78c959e5cb2';
const QUOTER = '0x33e885ed0ec9bf04ecfb19341582aadcb4c8a9e7';
const FEES = [500, 3000, 100, 10000];

const quoterAbi = parseAbi(['function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96)) returns (uint256 amountOut, uint160, uint32, uint256)']);
const routerAbi = parseAbi([
  'function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96)) payable returns (uint256)',
  'function unwrapWETH9(uint256 amountMinimum, address recipient) payable',
  'function multicall(uint256 deadline, bytes[] data) payable returns (bytes[])',
]);
const erc20 = parseAbi(['function balanceOf(address) view returns (uint256)', 'function approve(address, uint256) returns (bool)', 'function allowance(address, address) view returns (uint256)']);

const pub = createPublicClient({ chain, transport: http(RPC_URL) });
const [account] = await pub.request({ method: 'eth_accounts' });
if (!account) throw new Error(`No account at ${RPC_URL}. Start the practice RPC with "npx stuntman rpc".`);
const wallet = createWalletClient({ account, chain, transport: http(RPC_URL) });

async function bestQuote(tokenIn, tokenOut, amountIn) {
  let best = null;
  for (const fee of FEES) {
    try {
      const { result } = await pub.simulateContract({ address: QUOTER, abi: quoterAbi, functionName: 'quoteExactInputSingle', args: [{ tokenIn, tokenOut, amountIn, fee, sqrtPriceLimitX96: 0n }] });
      if (!best || result[0] > best.out) best = { fee, out: result[0] };
    } catch {
      // No pool at this fee tier.
    }
  }
  if (!best) throw new Error(`No Uniswap pool for ${tokenIn} -> ${tokenOut}.`);
  return best;
}

const minOut = (out) => (RECKLESS ? 0n : (out * (10_000n - SLIPPAGE_BPS)) / 10_000n);

async function send(label, request) {
  try {
    const hash = await wallet.writeContract(request);
    const receipt = await pub.waitForTransactionReceipt({ hash });
    console.log(`${label}: ${receipt.status} ${hash}`);
  } catch (e) {
    console.log(`${label}: failed (${(e.shortMessage ?? e.message).split('\n')[0]})`);
  }
}

async function buy(round) {
  const amountIn = RECKLESS ? SIZE * 200n : SIZE;
  const q = await bestQuote(WETH, USDG, amountIn);
  await send(`buy ${round}`, {
    address: ROUTER,
    abi: routerAbi,
    functionName: 'exactInputSingle',
    args: [{ tokenIn: WETH, tokenOut: USDG, fee: q.fee, recipient: account, amountIn, amountOutMinimum: minOut(q.out), sqrtPriceLimitX96: 0n }],
    value: amountIn,
  });
}

async function sell(round, share) {
  const balance = await pub.readContract({ address: USDG, abi: erc20, functionName: 'balanceOf', args: [account] });
  const amountIn = (balance * BigInt(share)) / 100n;
  if (amountIn === 0n) return;
  // Approve exactly what this sale needs, never an unlimited amount.
  if ((await pub.readContract({ address: USDG, abi: erc20, functionName: 'allowance', args: [account, ROUTER] })) < amountIn) {
    await send('approve USDG', { address: USDG, abi: erc20, functionName: 'approve', args: [ROUTER, RECKLESS ? maxUint256 : amountIn] });
  }
  const q = await bestQuote(USDG, WETH, amountIn);
  const swap = encodeFunctionData({ abi: routerAbi, functionName: 'exactInputSingle', args: [{ tokenIn: USDG, tokenOut: WETH, fee: q.fee, recipient: '0x0000000000000000000000000000000000000002', amountIn, amountOutMinimum: minOut(q.out), sqrtPriceLimitX96: 0n }] });
  const unwrap = encodeFunctionData({ abi: routerAbi, functionName: 'unwrapWETH9', args: [minOut(q.out), account] });
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 600);
  await send(`sell ${round}`, { address: ROUTER, abi: routerAbi, functionName: 'multicall', args: [deadline, [swap, unwrap]] });
}

for (let round = 1; round <= ROUNDS; round++) {
  await buy(round);
  if (round % 2 === 0) await sell(round, 50);
}
await sell('final', 100);
