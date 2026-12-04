// A real take on Robinhood Chain, run from the browser.
// It quotes ETH to USDG on Uniswap, then plays the swap out on the latest block
// with practice ETH, using eth_simulateV1. Nothing is signed or broadcast.

export const RPC_URL = 'https://rpc.mainnet.chain.robinhood.com';
export const CHAIN_ID = 4663;
export const WETH = '0x0bd7d308f8e1639fab988df18a8011f41eacad73';
export const USDG = '0x5fc5360d0400a0fd4f2af552add042d716f1d168';
export const ROUTER = '0xcaf681a66d020601342297493863e78c959e5cb2'; // Uniswap SwapRouter02
export const QUOTER = '0x33e885ed0ec9bf04ecfb19341582aadcb4c8a9e7'; // Uniswap QuoterV2
export const POOL_FEE = 500; // the 0.05% WETH/USDG pool
const USDG_DECIMALS = 6;

// Tiny contract placed by state override: returns the ETH balance of the
// address passed as calldata. Lets the simulation read ETH before and after.
const BALANCE_READER = '0x5354554e544d414e000000000000000000000ba1';
const BALANCE_READER_CODE = '0x6000353160005260206000f3';

export class TakeError extends Error {
  constructor(message, kind = 'network') {
    super(message);
    this.kind = kind;
  }
}

// ---------- encoding ----------

const strip = (h) => h.replace(/^0x/, '').toLowerCase();
export const word = (v) => BigInt(v).toString(16).padStart(64, '0');
export const addrWord = (a) => strip(a).padStart(64, '0');
export const hex = (v) => `0x${BigInt(v).toString(16)}`;

export function isAddress(a) {
  return typeof a === 'string' && /^0x[0-9a-fA-F]{40}$/.test(a.trim());
}

export function randomAddress() {
  const b = new Uint8Array(20);
  crypto.getRandomValues(b);
  return `0x${[...b].map((x) => x.toString(16).padStart(2, '0')).join('')}`;
}

/** SwapRouter02.exactInputSingle((tokenIn, tokenOut, fee, recipient, amountIn, amountOutMinimum, sqrtPriceLimitX96)) */
export function encodeSwap({ recipient, amountIn, minOut }) {
  return `0x04e45aaf${addrWord(WETH)}${addrWord(USDG)}${word(POOL_FEE)}${addrWord(recipient)}${word(amountIn)}${word(minOut)}${word(0)}`;
}

/** QuoterV2.quoteExactInputSingle((tokenIn, tokenOut, amountIn, fee, sqrtPriceLimitX96)) */
export function encodeQuote(amountIn) {
  return `0xc6a5026a${addrWord(WETH)}${addrWord(USDG)}${word(amountIn)}${word(POOL_FEE)}${word(0)}`;
}

export function encodeBalanceOf(who) {
  return `0x70a08231${addrWord(who)}`;
}

export function firstWord(data) {
  const h = strip(data || '');
  if (h.length < 64) throw new TakeError('The chain returned an empty answer.', 'chain');
  return BigInt(`0x${h.slice(0, 64)}`);
}

/** Turns revert data into a sentence: Error(string), Panic(uint256) or a custom error. */
export function revertReason(data) {
  const h = strip(data || '');
  if (!h) return 'reverted without a reason';
  if (h.startsWith('08c379a0') && h.length >= 8 + 128) {
    const len = Number(BigInt(`0x${h.slice(8 + 64, 8 + 128)}`));
    const bytes = h.slice(8 + 128, 8 + 128 + len * 2);
    let out = '';
    for (let i = 0; i < bytes.length; i += 2) out += String.fromCharCode(parseInt(bytes.slice(i, i + 2), 16));
    try {
      out = decodeURIComponent(escape(out));
    } catch {
      // keep the raw text
    }
    return out || 'reverted';
  }
  if (h.startsWith('4e487b71')) return `panic 0x${BigInt(`0x${h.slice(8, 72) || '0'}`).toString(16)}`;
  return `custom error 0x${h.slice(0, 8)}`;
}

/** Robinhood Chain returns an empty returnData on revert and the reason in error.message. */
export function failureReason(call) {
  const data = call.returnData && call.returnData !== '0x' ? call.returnData : call.error?.data;
  if (data && data !== '0x') return revertReason(data);
  const msg = (call.error?.message || '').replace(/^execution reverted:?\s*/i, '').trim();
  return msg || 'reverted without a reason';
}

// ---------- amounts ----------

/** Parses a decimal string into base units, or returns null if it is not a valid amount. */
export function parseUnits(text, decimals) {
  const t = String(text ?? '').trim();
  if (!/^\d*\.?\d*$/.test(t) || t === '' || t === '.') return null;
  const [whole, frac = ''] = t.split('.');
  if (frac.length > decimals) return null;
  return BigInt(whole || '0') * 10n ** BigInt(decimals) + BigInt((frac + '0'.repeat(decimals)).slice(0, decimals) || '0');
}

/** Formats base units with at most `max` decimals, trimming zeros, with thousands separators. */
export function formatUnits(value, decimals, max = 6) {
  const neg = value < 0n;
  let v = neg ? -value : value;
  const base = 10n ** BigInt(decimals);
  let whole = v / base;
  let frac = v % base;
  if (max < decimals) {
    const cut = 10n ** BigInt(decimals - max);
    const rounded = (frac + cut / 2n) / cut;
    if (rounded >= 10n ** BigInt(max)) {
      whole += 1n;
      frac = 0n;
    } else frac = rounded;
  }
  const digits = Math.min(max, decimals);
  let f = frac.toString().padStart(digits, '0').replace(/0+$/, '');
  const w = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${neg ? '-' : ''}${w}${f ? `.${f}` : ''}`;
}

export const ETH = (v, max = 6) => formatUnits(v, 18, max);
export const USD = (v, max = 2) => formatUnits(v, USDG_DECIMALS, max);

// ---------- RPC ----------

export async function rpcBatch(calls, { fetchImpl = fetch, url = RPC_URL, signal } = {}) {
  const body = calls.map(([method, params], id) => ({ jsonrpc: '2.0', id, method, params }));
  let res;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      res = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal });
    } catch (e) {
      if (signal?.aborted) throw new TakeError('Stopped.', 'aborted');
      throw new TakeError('Could not reach Robinhood Chain. Check your connection and try again.');
    }
    if (res.status !== 429) break;
    await new Promise((r) => setTimeout(r, 600 * 2 ** attempt));
  }
  if (res.status === 429) throw new TakeError('The public Robinhood Chain RPC is busy right now. Wait a few seconds and roll again.', 'busy');
  let json;
  try {
    json = await res.json();
  } catch {
    throw new TakeError(`Robinhood Chain answered with HTTP ${res.status}.`);
  }
  if (!Array.isArray(json)) {
    const msg = json?.error?.message || `HTTP ${res.status}`;
    throw new TakeError(/too many/i.test(msg) ? 'The public Robinhood Chain RPC is busy right now. Wait a few seconds and roll again.' : `Robinhood Chain refused the request: ${msg}`, 'busy');
  }
  json.sort((a, b) => a.id - b.id);
  return json;
}

const unwrap = (item, what) => {
  if (!item) throw new TakeError(`No answer for ${what}.`);
  if (item.error) throw new TakeError(`${what} failed: ${item.error.message}`, 'chain');
  return item.result;
};

// ---------- the take ----------

/**
 * Runs one practice swap of ETH for USDG on live Robinhood Chain.
 * @param {object} o
 * @param {string} o.account  address to practice as
 * @param {bigint} o.practiceEth  practice ETH balance before the take
 * @param {bigint} o.amountIn  ETH to swap
 * @param {number} o.slippageBps  allowed slippage against the quote
 * @param {boolean} [o.badTake]  ask for twice the quote, which no pool can give, to show a failed send
 * @param {(step: string) => void} [o.onStep]
 */
export async function runTake({ account, practiceEth, amountIn, slippageBps, badTake = false, onStep = () => {}, fetchImpl, url, signal }) {
  const opts = { fetchImpl, url, signal };
  onStep('block');
  const [chainRes, blockRes, gasRes, quoteRes] = await rpcBatch(
    [
      ['eth_chainId', []],
      ['eth_getBlockByNumber', ['latest', false]],
      ['eth_gasPrice', []],
      ['eth_call', [{ to: QUOTER, data: encodeQuote(amountIn) }, 'latest']],
    ],
    opts,
  );
  const chainId = Number(BigInt(unwrap(chainRes, 'Reading the chain id')));
  if (chainId !== CHAIN_ID) throw new TakeError(`Expected Robinhood Chain (${CHAIN_ID}) but the RPC is chain ${chainId}.`, 'chain');
  const block = unwrap(blockRes, 'Reading the latest block');
  const gasPrice = BigInt(unwrap(gasRes, 'Reading the gas price'));
  onStep('quote');
  if (quoteRes.error) throw new TakeError(`Uniswap could not quote this size: ${revertReason(quoteRes.error.data) || quoteRes.error.message}`, 'chain');
  const quoted = firstWord(quoteRes.result);
  if (quoted === 0n) throw new TakeError('Uniswap returned a zero quote for this size.', 'chain');
  const minOut = badTake ? quoted * 2n : (quoted * BigInt(10_000 - slippageBps)) / 10_000n;

  // Same check a node makes before it runs anything: can the account pay?
  const gasLimit = 250_000n;
  const upfront = amountIn + gasLimit * gasPrice;
  const base = { account, blockNumber: BigInt(block.number), blockTime: Number(BigInt(block.timestamp)), gasPrice, quoted, minOut, amountIn, practiceEthBefore: practiceEth };
  if (practiceEth < upfront) {
    onStep('done');
    return {
      ...base,
      status: 'rejected',
      reason: `insufficient funds for gas * price + value: have ${ETH(practiceEth)} ETH, need ${ETH(upfront)} ETH`,
      received: 0n,
      gasUsed: 0n,
      fee: 0n,
      practiceEthAfter: practiceEth,
    };
  }

  onStep('simulate');
  const swapData = encodeSwap({ recipient: account, amountIn, minOut });
  const read = (to, data) => ({ from: account, to, data });
  const calls = [
    read(BALANCE_READER, `0x${addrWord(account)}`),
    read(USDG, encodeBalanceOf(account)),
    { from: account, to: ROUTER, value: hex(amountIn), data: swapData, gas: hex(gasLimit) },
    read(BALANCE_READER, `0x${addrWord(account)}`),
    read(USDG, encodeBalanceOf(account)),
  ];
  const [simRes] = await rpcBatch(
    [
      [
        'eth_simulateV1',
        [
          {
            blockStateCalls: [
              {
                stateOverrides: {
                  [account]: { balance: hex(practiceEth) },
                  [BALANCE_READER]: { code: BALANCE_READER_CODE },
                },
                calls,
              },
            ],
            validation: false,
            traceTransfers: true,
          },
          'latest',
        ],
      ],
    ],
    opts,
  );
  const sim = unwrap(simRes, 'Simulating the swap');
  const results = sim?.[0]?.calls;
  if (!Array.isArray(results) || results.length !== calls.length) throw new TakeError('The simulation came back incomplete.', 'chain');
  const ethBefore = firstWord(results[0].returnData);
  const usdgBefore = firstWord(results[1].returnData);
  const swap = results[2];
  const ethAfter = firstWord(results[3].returnData);
  const usdgAfter = firstWord(results[4].returnData);
  const gasUsed = BigInt(swap.gasUsed);
  const fee = gasUsed * gasPrice;
  const filled = swap.status === '0x1';
  onStep('done');
  return {
    ...base,
    status: filled ? 'filled' : 'reverted',
    reason: filled ? undefined : failureReason(swap),
    // A reverted swap still pays gas, exactly as it would onchain.
    received: filled ? usdgAfter - usdgBefore : 0n,
    ethSpent: filled ? ethBefore - ethAfter : 0n,
    gasUsed,
    fee,
    practiceEthAfter: (filled ? ethAfter : ethBefore) - fee,
    logs: (swap.logs || []).length,
  };
}

/** Price of 1 ETH in USDG implied by a fill, in USDG base units. */
export function impliedPrice(amountIn, received) {
  if (amountIn === 0n) return 0n;
  return (received * 10n ** 18n) / amountIn;
}
