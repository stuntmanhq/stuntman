// Practice swaps on Robinhood Chain: quote on Uniswap v3, pick the best route,
// then send the approval (exact amount, never unlimited) and the swap through a
// Stuntman endpoint, where both are played out with practice money.
//
// Works through any Stuntman JSON-RPC: the local practice RPC, a witness
// endpoint, or the engine in-process. Quotes are read through the same
// endpoint, so they see practice balances and approvals.

import { decodeFunctionResult, encodeFunctionData, encodePacked, formatUnits, parseAbi, parseUnits, type Hex } from 'viem';

export const UNISWAP = {
  router: '0xcaf681a66d020601342297493863e78c959e5cb2', // SwapRouter02
  quoter: '0x33e885ed0ec9bf04ecfb19341582aadcb4c8a9e7', // QuoterV2
};
export const WETH = '0x0bd7d308f8e1639fab988df18a8011f41eacad73';
export const USDG = '0x5fc5360d0400a0fd4f2af552add042d716f1d168';
const FEES = [100, 500, 3000, 10000] as const;
/** SwapRouter02 keeps the output itself when the recipient is this, so it can be unwrapped to ETH. */
const ROUTER_ITSELF = '0x0000000000000000000000000000000000000002';

/**
 * Robinhood stock tokens on Robinhood Chain, by ticker. Symbols are not unique
 * on chain (copycat tokens use the same tickers), so these are pinned by
 * address and checked against the token's own symbol() before any swap.
 */
export const STOCK_TOKENS: Record<string, string> = {
  AAPL: '0xaf3d76f1834a1d425780943c99ea8a608f8a93f9',
  AMC: '0x05a3d1cd21d0c88145e82600e62e7e496e0f222b',
  AMZN: '0x12f190a9f9d7d37a250758b26824b97ce941bf54',
  BE: '0x822cc93ffd030293e9842c30bbd678f530701867',
  COIN: '0x6330d8c3178a418788df01a47479c0ce7ccf450b',
  CRCL: '0xdf0992e440dd0be65bd8439b609d6d4366bf1cb5',
  DJT: '0x1d11f0496982706c5e14a514d4e79f2e6bde4516',
  GLD: '0xc9a981fee1f9dec688bb123ccdecc63d0debfc4e',
  GME: '0x1b0e319c6a659f002271b69db8a7df2f911c153e',
  GOOGL: '0x2e0847e8910a9732eb3fb1bb4b70a580adad4fe3',
  HIMS: '0xccee82fe024c36fa15e1005ede3e9e4787e23d09',
  IBM: '0x980dcf6766fa79f5cf0c4aadb3ab477ff15a9619',
  LLY: '0x8005d266423c7ea827372c9c864491e5786600ea',
  META: '0xc0d6457c16cc70d6790dd43521c899c87ce02f35',
  MRNA: '0x43b07d15ce533bec5476d70c22a78a1b2b662155',
  MSTR: '0xec262a75e413fafd0df80480274532c79d42da09',
  MU: '0xff080c8ce2e5feadaca0da81314ae59d232d4afd',
  NVDA: '0xd0601ce157db5bdc3162bbac2a2c8af5320d9eec',
  PLTR: '0x894e1ec2d74ffe5aef8dc8a9e84686accb964f2a',
  QQQ: '0xd5f3879160bc7c32ebb4dc785f8a4f505888de68',
  SLV: '0x411efb0e7f985935daec3d4c3ebaea0d0ad7d89f',
  SNDK: '0xb90a19ff0af67f7779aff50a882a9cff42446400',
  SPCX: '0x4a0e65a3eccec6dbe60ae065f2e7bb85fae35eea',
  SPY: '0x117cc2133c37b721f49de2a7a74833232b3b4c0c',
  TSLA: '0x322f0929c4625ed5bad873c95208d54e1c003b2d',
};

const ERC20 = parseAbi([
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)',
  'function allowance(address,address) view returns (uint256)',
  'function approve(address,uint256) returns (bool)',
]);
const QUOTER = parseAbi([
  'function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96)) returns (uint256 amountOut, uint160, uint32, uint256)',
  'function quoteExactInput(bytes path, uint256 amountIn) returns (uint256 amountOut, uint160[], uint32[], uint256)',
]);
const ROUTER = parseAbi([
  'function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96)) payable returns (uint256)',
  'function exactInput((bytes path, address recipient, uint256 amountIn, uint256 amountOutMinimum)) payable returns (uint256)',
  'function unwrapWETH9(uint256 amountMinimum, address recipient) payable',
  'function multicall(uint256 deadline, bytes[] data) payable returns (bytes[])',
]);
export const SWAP_ROUTER_ABI = ROUTER;

/** A JSON-RPC call to a Stuntman endpoint. */
export type Call = <T>(method: string, params?: unknown[]) => Promise<T>;

export interface Token {
  address: string;
  symbol: string;
  decimals: number;
  /** Native ETH (wrapped as WETH for the pool). */
  eth: boolean;
}

const isAddr = (s: string) => /^0x[0-9a-fA-F]{40}$/.test(s);

async function read<T>(call: Call, to: string, abi: readonly unknown[], functionName: string, args: unknown[] = []): Promise<T> {
  const enc = encodeFunctionData as unknown as (o: { abi: readonly unknown[]; functionName: string; args: unknown[] }) => Hex;
  const dec = decodeFunctionResult as unknown as (o: { abi: readonly unknown[]; functionName: string; data: Hex }) => unknown;
  const raw = await call<Hex>('eth_call', [{ to, data: enc({ abi, functionName, args }) }, 'latest']);
  return dec({ abi, functionName, data: raw }) as T;
}

/** ETH, WETH, USDG, a stock ticker such as TSLA, or a token address. */
export async function resolveToken(call: Call, input: string): Promise<Token> {
  const s = input.trim();
  const upper = s.toUpperCase();
  if (upper === 'ETH') return { address: WETH, symbol: 'ETH', decimals: 18, eth: true };
  const address = isAddr(s) ? s.toLowerCase() : upper === 'WETH' ? WETH : upper === 'USDG' ? USDG : STOCK_TOKENS[upper.replace(/^\$/, '')];
  if (!address) {
    throw new Error(`Stuntman doesn't know the token "${s}". Use ETH, USDG, a Robinhood stock ticker (${Object.keys(STOCK_TOKENS).slice(0, 6).join(', ')}, ...) or the token's address.`);
  }
  let symbol: string;
  let decimals: number;
  try {
    [symbol, decimals] = await Promise.all([read<string>(call, address, ERC20, 'symbol'), read<number>(call, address, ERC20, 'decimals').then(Number)]);
  } catch {
    throw new Error(`${address} doesn't answer like an ERC-20 token on this chain.`);
  }
  if (!isAddr(s) && symbol.toUpperCase() !== upper.replace(/^\$/, '') && upper !== 'WETH') {
    throw new Error(`The token pinned for ${upper} now reports the symbol ${symbol}. Pass its address to be sure.`);
  }
  return { address, symbol, decimals, eth: false };
}

export interface Route {
  /** Single pool, or two pools through WETH or USDG. */
  hops: { tokenIn: string; tokenOut: string; fee: number }[];
  amountOut: bigint;
}

const pathOf = (r: Route): Hex =>
  encodePacked(
    ['address', ...r.hops.flatMap(() => ['uint24', 'address'])] as never,
    [r.hops[0].tokenIn, ...r.hops.flatMap((h) => [h.fee, h.tokenOut])] as never,
  );

/** A quote that fails because there is no pool is a miss; a busy node is an error the user should see. */
const passBusy = (err: unknown): null => {
  const e = err as { code?: number; message?: string };
  if (e?.code === 429 || /busy|too many requests|rate limit/i.test(e?.message ?? '')) throw err;
  return null;
};

/** Runs quote calls a few at a time, so a public node isn't hit with a burst. */
async function inBatches<T>(jobs: (() => Promise<T>)[], size = 4): Promise<T[]> {
  const out: T[] = [];
  for (let i = 0; i < jobs.length; i += size) out.push(...(await Promise.all(jobs.slice(i, i + size).map((j) => j()))));
  return out;
}

/** The best Uniswap v3 route for an exact input: every fee tier, direct and through WETH or USDG. */
export async function bestRoute(call: Call, tokenIn: string, tokenOut: string, amountIn: bigint): Promise<Route | null> {
  const a = tokenIn.toLowerCase();
  const b = tokenOut.toLowerCase();
  const tries: (() => Promise<Route | null>)[] = [];
  for (const fee of FEES) {
    tries.push(() =>
      read<readonly [bigint]>(call, UNISWAP.quoter, QUOTER, 'quoteExactInputSingle', [{ tokenIn: a, tokenOut: b, amountIn, fee, sqrtPriceLimitX96: 0n }])
        .then((r) => ({ hops: [{ tokenIn: a, tokenOut: b, fee }], amountOut: r[0] }))
        .catch(passBusy),
    );
  }
  for (const mid of [WETH, USDG]) {
    if (mid === a || mid === b) continue;
    for (const f1 of [500, 3000, 10000]) {
      for (const f2 of [500, 3000, 10000]) {
        const route: Route = { hops: [{ tokenIn: a, tokenOut: mid, fee: f1 }, { tokenIn: mid, tokenOut: b, fee: f2 }], amountOut: 0n };
        tries.push(() =>
          read<readonly [bigint]>(call, UNISWAP.quoter, QUOTER, 'quoteExactInput', [pathOf(route), amountIn])
            .then((r) => ({ ...route, amountOut: r[0] }))
            .catch(passBusy),
        );
      }
    }
  }
  const found = (await inBatches(tries)).filter((r): r is Route => !!r && r.amountOut > 0n);
  found.sort((x, y) => (y.amountOut > x.amountOut ? 1 : y.amountOut < x.amountOut ? -1 : x.hops.length - y.hops.length));
  return found[0] ?? null;
}

/** QuoterV2 calldata for a route, to run inside a simulation. */
export function quoteCalldata(route: Route, amountIn: bigint): Hex {
  return route.hops.length === 1
    ? encodeFunctionData({ abi: QUOTER, functionName: 'quoteExactInputSingle', args: [{ tokenIn: route.hops[0].tokenIn as Hex, tokenOut: route.hops[0].tokenOut as Hex, amountIn, fee: route.hops[0].fee, sqrtPriceLimitX96: 0n }] })
    : encodeFunctionData({ abi: QUOTER, functionName: 'quoteExactInput', args: [pathOf(route), amountIn] });
}

/** SwapRouter02 calldata for a route, unwrapping to ETH when the output is ETH. */
export function swapCalldata(route: Route, opts: { recipient: string; amountIn: bigint; minOut: bigint; ethOut: boolean; deadline: number }): Hex {
  const to = opts.ethOut ? ROUTER_ITSELF : opts.recipient;
  const swap =
    route.hops.length === 1
      ? encodeFunctionData({
          abi: ROUTER,
          functionName: 'exactInputSingle',
          args: [{ tokenIn: route.hops[0].tokenIn as Hex, tokenOut: route.hops[0].tokenOut as Hex, fee: route.hops[0].fee, recipient: to as Hex, amountIn: opts.amountIn, amountOutMinimum: opts.minOut, sqrtPriceLimitX96: 0n }],
        })
      : encodeFunctionData({ abi: ROUTER, functionName: 'exactInput', args: [{ path: pathOf(route), recipient: to as Hex, amountIn: opts.amountIn, amountOutMinimum: opts.minOut }] });
  const calls = opts.ethOut ? [swap, encodeFunctionData({ abi: ROUTER, functionName: 'unwrapWETH9', args: [opts.minOut, opts.recipient as Hex] })] : [swap];
  return encodeFunctionData({ abi: ROUTER, functionName: 'multicall', args: [BigInt(opts.deadline), calls] });
}

export interface SwapRequest {
  from: string;
  to: string;
  /** Amount of the input token, in whole units such as "0.05". */
  amount: string;
  /** Worst price accepted, in percent below the quote. Default 0.5. */
  slippagePct?: number;
}

export interface SwapPlan {
  tokenIn: Token;
  tokenOut: Token;
  amountIn: bigint;
  quoted: bigint;
  minOut: bigint;
  route: Route;
  /** The transactions to send, in order: an exact approval when needed, then the swap. */
  txs: { label: string; to: string; data: Hex; value: bigint }[];
  describe: string;
}

/** Quotes a swap and builds its transactions. Nothing is sent. */
export async function planSwap(call: Call, account: string, req: SwapRequest): Promise<SwapPlan> {
  const [tokenIn, tokenOut] = await Promise.all([resolveToken(call, req.from), resolveToken(call, req.to)]);
  if (tokenIn.address === tokenOut.address) throw new Error('Pick two different tokens.');
  let amountIn: bigint;
  try {
    amountIn = parseUnits(String(req.amount).trim(), tokenIn.decimals);
  } catch {
    throw new Error(`"${req.amount}" is not an amount of ${tokenIn.symbol}.`);
  }
  if (amountIn <= 0n) throw new Error('The amount must be more than zero.');
  const slippage = req.slippagePct ?? 0.5;
  if (!(slippage >= 0 && slippage <= 50)) throw new Error('Slippage must be between 0 and 50 percent.');
  const route = await bestRoute(call, tokenIn.address, tokenOut.address, amountIn);
  if (!route) {
    throw new Error(`No Uniswap v3 pool on Robinhood Chain swaps ${tokenIn.symbol} for ${tokenOut.symbol}, directly or through WETH or USDG. If your app trades it elsewhere, send that app's transaction with the practice send tool.`);
  }
  const minOut = (route.amountOut * BigInt(Math.round((100 - slippage) * 100))) / 10000n;
  const txs: SwapPlan['txs'] = [];
  if (!tokenIn.eth) {
    const allowance = await read<bigint>(call, tokenIn.address, ERC20, 'allowance', [account, UNISWAP.router]);
    if (allowance < amountIn) {
      txs.push({ label: `Approve exactly ${formatUnits(amountIn, tokenIn.decimals)} ${tokenIn.symbol} for the Uniswap router`, to: tokenIn.address, data: encodeFunctionData({ abi: ERC20, functionName: 'approve', args: [UNISWAP.router as Hex, amountIn] }), value: 0n });
    }
  }
  txs.push({
    label: `Swap ${formatUnits(amountIn, tokenIn.decimals)} ${tokenIn.symbol} for at least ${formatUnits(minOut, tokenOut.decimals)} ${tokenOut.symbol}`,
    to: UNISWAP.router,
    data: swapCalldata(route, { recipient: account, amountIn, minOut, ethOut: tokenOut.eth, deadline: Math.floor(Date.now() / 1000) + 600 }),
    value: tokenIn.eth ? amountIn : 0n,
  });
  const via = route.hops.length === 1 ? `the ${route.hops[0].fee / 10000}% pool` : `${route.hops.map((h) => `${h.fee / 10000}%`).join(' and ')} pools through ${route.hops[0].tokenOut === WETH ? 'WETH' : 'USDG'}`;
  const describe = `Quote: ${formatUnits(amountIn, tokenIn.decimals)} ${tokenIn.symbol} for ${formatUnits(route.amountOut, tokenOut.decimals)} ${tokenOut.symbol} on Uniswap v3 (${via}). Worst accepted: ${formatUnits(minOut, tokenOut.decimals)} ${tokenOut.symbol} (${slippage}% slippage).`;
  return { tokenIn, tokenOut, amountIn, quoted: route.amountOut, minOut, route, txs, describe };
}
