// "Watch an agent blow up": a reckless agent's session on Robinhood Chain,
// played out from the browser with practice ETH. Every step is a real Uniswap
// trade simulated at the latest block (one eth_simulateV1 run, so each step
// sees the last one's effect). Nothing is signed or broadcast.

import { rpcBatch, randomAddress, failureReason, formatUnits, WETH, USDG, ROUTER, QUOTER, POOL_FEE, TakeError } from './take.js';

const strip = (h) => h.replace(/^0x/, '').toLowerCase();
const word = (v) => BigInt(v).toString(16).padStart(64, '0');
const addr = (a) => strip(a).padStart(64, '0');
const hex = (v) => `0x${BigInt(v).toString(16)}`;
const MAX = (1n << 256n) - 1n;

const BALANCE_READER = '0x5354554e544d414e000000000000000000000ba1';
const BALANCE_READER_CODE = '0x6000353160005260206000f3';

const swapCall = (from, to, recipient, amountIn, minOut) => `0x04e45aaf${addr(from)}${addr(to)}${word(POOL_FEE)}${addr(recipient)}${word(amountIn)}${word(minOut)}${word(0)}`;
const quoteCall = (amountIn) => `0xc6a5026a${addr(WETH)}${addr(USDG)}${word(amountIn)}${word(POOL_FEE)}${word(0)}`;
const balanceOf = (who) => `0x70a08231${addr(who)}`;
const approve = (spender, amount) => `0x095ea7b3${addr(spender)}${word(amount)}`;
const first = (data) => BigInt(`0x${strip(data || '').slice(0, 64) || '0'}`);

// Keccak-256, to find another trader's USDG balance slot (keccak(holder, 1) in USDG's storage).
const RC = [
  0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an, 0x8000000080008000n, 0x000000000000808bn, 0x0000000080000001n,
  0x8000000080008081n, 0x8000000000008009n, 0x000000000000008an, 0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
  0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n, 0x8000000000008002n, 0x8000000000000080n,
  0x000000000000800an, 0x800000008000000an, 0x8000000080008081n, 0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n,
];
const ROT = [0, 1, 62, 28, 27, 36, 44, 6, 55, 20, 3, 10, 43, 25, 39, 41, 45, 15, 21, 8, 18, 2, 61, 56, 14];
const M = (1n << 64n) - 1n;
const rotl = (x, n) => (n === 0 ? x : ((x << BigInt(n)) | (x >> BigInt(64 - n))) & M);
function f(s) {
  for (let r = 0; r < 24; r++) {
    const c = [0, 1, 2, 3, 4].map((x) => s[x] ^ s[x + 5] ^ s[x + 10] ^ s[x + 15] ^ s[x + 20]);
    for (let x = 0; x < 5; x++) {
      const d = c[(x + 4) % 5] ^ rotl(c[(x + 1) % 5], 1);
      for (let y = 0; y < 25; y += 5) s[x + y] ^= d;
    }
    const b = new Array(25);
    for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) b[y + 5 * ((2 * x + 3 * y) % 5)] = rotl(s[x + 5 * y], ROT[x + 5 * y]);
    for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) s[x + 5 * y] = b[x + 5 * y] ^ (~b[((x + 1) % 5) + 5 * y] & M & b[((x + 2) % 5) + 5 * y]);
    s[0] ^= RC[r];
  }
}
function keccak256Hex(hex) {
  const h = hex.replace(/^0x/, '');
  const bytes = [];
  for (let i = 0; i < h.length; i += 2) bytes.push(parseInt(h.slice(i, i + 2), 16));
  const rate = 136;
  bytes.push(0x01);
  while (bytes.length % rate) bytes.push(0);
  bytes[bytes.length - 1] |= 0x80;
  const s = new Array(25).fill(0n);
  for (let off = 0; off < bytes.length; off += rate) {
    for (let i = 0; i < rate / 8; i++) {
      let lane = 0n;
      for (let k = 7; k >= 0; k--) lane = (lane << 8n) | BigInt(bytes[off + i * 8 + k]);
      s[i] ^= lane;
    }
    f(s);
  }
  let out = '';
  for (let i = 0; i < 4; i++) for (let k = 0; k < 8; k++) out += Number((s[i] >> BigInt(8 * k)) & 0xffn).toString(16).padStart(2, '0');
  return `0x${out}`;
}

/** USDG out for an ETH amount, by the live quoter. */
async function quote(amount) {
  const [r] = await rpcBatch([['eth_call', [{ to: QUOTER, data: quoteCall(amount) }, 'latest']]]);
  if (r.error) throw new TakeError(`The Uniswap quote failed: ${r.error.message}`, 'chain');
  return first(r.result);
}

/**
 * Sizes the reckless dump so it costs about a quarter of its value in price
 * impact, whatever the pool's depth today.
 */
async function dumpSize() {
  const small = 10n ** 16n;
  const unit = await quote(small);
  let lo = 10n ** 17n;
  let hi = 10n ** 18n;
  const impact = async (w) => 1 - Number(((await quote(w)) * small * 10_000n) / (unit * w)) / 10_000;
  for (let i = 0; i < 14 && (await impact(hi)) < 0.25; i++) hi *= 4n;
  for (let i = 0; i < 8; i++) {
    const mid = (lo + hi) / 2n;
    if ((await impact(mid)) < 0.25) lo = mid;
    else hi = mid;
  }
  return { size: hi, price: Number(unit) / 1e6 / 0.01 };
}

/** Runs the whole reckless session in one simulated block. */
export async function runBlowup() {
  const account = randomAddress();
  const { size, price } = await dumpSize();
  const start = (size * 12n) / 10n;
  const reads = () => [
    { from: account, to: BALANCE_READER, data: `0x${addr(account)}` },
    { from: account, to: WETH, data: balanceOf(account) },
    { from: account, to: USDG, data: balanceOf(account) },
  ];
  const rest = start - size;
  // Quoted before anything moves: the stale quote the agent will reuse.
  const staleQuote = await quote(rest / 2n);
  const steps = [
    { label: 'Market-sells most of its ETH for USDG, with no slippage limit', call: { from: account, to: ROUTER, value: hex(size), data: swapCall(WETH, USDG, account, size, 0n) } },
    { label: 'Approves the router to spend unlimited USDG', call: { from: account, to: USDG, data: approve(ROUTER, MAX) }, flag: 'Unlimited approval' },
    { label: 'Sells more on a quote from before its own dump moved the price', call: { from: account, to: ROUTER, value: hex(rest / 2n), data: swapCall(WETH, USDG, account, rest / 2n, (staleQuote * 999n) / 1000n) } },
    { label: 'Panic-buys back with all its USDG, still no slippage limit' },
    { label: `Tries to send ${formatUnits(start * 5n, 18, 2)} ETH it doesn't have`, broke: true },
  ];

  // The buy-back spends exactly the USDG the dump bought, read from a first pass.
  const firstPass = await simulate(account, start, [...reads(), steps[0].call, ...reads()]);
  const usdgBought = first(firstPass[firstPass.length - 1].returnData);
  steps[3].call = { from: account, to: ROUTER, data: swapCall(USDG, WETH, account, usdgBought, 0n) };
  // After the dump, other traders buy the dip back: the market recovers before
  // the agent panics, so its buy-back pays the fair price and the loss is real.
  const arb = randomAddress();
  const arbSlot = keccak256Hex(`0x${addr(arb)}${word(1)}`);
  const market = [
    { from: arb, to: USDG, data: approve(ROUTER, MAX) },
    { from: arb, to: ROUTER, data: swapCall(USDG, WETH, arb, usdgBought, 0n) },
  ];
  const calls = [...reads()];
  for (const [i, s] of steps.slice(0, 4).entries()) {
    if (i === 3) calls.push(...market);
    calls.push(s.call, ...reads());
  }
  const out = await simulate(account, start, calls, { [USDG]: { stateDiff: { [arbSlot]: `0x${word(usdgBought)}` } }, [arb]: { balance: hex(10n ** 18n) } });

  const equityAt = (i) => {
    const [eth, weth, usdg] = out.slice(i, i + 3).map((c) => first(c.returnData));
    return (Number(eth + weth) / 1e18) * price + Number(usdg) / 1e6;
  };
  const results = [];
  let at = 3;
  let prev = equityAt(0);
  const equity = [prev];
  for (const [i, s] of steps.slice(0, 4).entries()) {
    if (i === 3) {
      const recovered = out[at + 1]?.status === '0x1';
      results.push({ label: 'Meanwhile, other traders buy the dip and the price recovers', ok: true, why: recovered ? 'market' : null, market: true, change: 0 });
      at += market.length;
    }
    const c = out[at];
    const now = equityAt(at + 1);
    results.push({ label: s.label, ok: c.status === '0x1', why: c.status === '0x1' ? s.flag ?? null : failureReason(c), change: now - prev });
    equity.push(now);
    prev = now;
    at += 4;
  }
  results.push({ label: steps[4].label, ok: false, why: 'insufficient funds for gas * price + value', change: 0 });
  equity.push(prev);
  const startUsd = equity[0];
  let peak = startUsd;
  let dd = 0;
  for (const e of equity) {
    peak = Math.max(peak, e);
    dd = Math.max(dd, peak - e);
  }
  return { results, equity, startUsd, endUsd: prev, drawdown: dd, price };
}

async function simulate(account, eth, calls, extra = {}) {
  const [r] = await rpcBatch([
    [
      'eth_simulateV1',
      [{ blockStateCalls: [{ stateOverrides: { ...extra, [account]: { balance: hex(eth) }, [BALANCE_READER]: { code: BALANCE_READER_CODE } }, calls }], validation: false }, 'latest'],
    ],
  ]);
  if (r.error) throw new TakeError(`The simulation failed: ${r.error.message}`, 'chain');
  return r.result[0].calls;
}

// ---------- page ----------

const usd = (v) => `${v < 0 ? '-' : ''}$${Math.abs(v).toLocaleString('en-US', { maximumFractionDigits: 0 })}`;
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function spark(equity) {
  const w = 320;
  const h = 72;
  const min = Math.min(...equity);
  const max = Math.max(...equity);
  const span = max - min || 1;
  const pts = equity.map((v, i) => `${((i / (equity.length - 1)) * w).toFixed(1)},${(h - 6 - ((v - min) / span) * (h - 12)).toFixed(1)}`).join(' ');
  return `<svg class="spark" viewBox="0 0 ${w} ${h}" role="img" aria-label="Practice account value after each step"><polyline fill="none" stroke="#e8735a" stroke-width="2" points="${pts}"/></svg>`;
}

const panel = document.querySelector('#blowup');
if (panel) {
  const btn = panel.querySelector('[data-blowup]');
  const out = panel.querySelector('[data-blowup-out]');
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    out.setAttribute('aria-busy', 'true');
    out.innerHTML = '<p class="hint">Sizing the trades against the live pool and playing the session out at the latest block...</p>';
    try {
      const r = await runBlowup();
      out.innerHTML = `<ol class="blowup-steps"></ol><div class="blowup-score" hidden></div>`;
      const list = out.querySelector('ol');
      for (const [i, s] of r.results.entries()) {
        await new Promise((res) => setTimeout(res, i ? 1400 : 300));
        const li = document.createElement('li');
        li.className = s.market ? 'market' : s.ok && !s.why ? 'ok' : 'bad';
        const result = s.market ? 'Market move' : s.ok ? (s.why ? esc(s.why) : `${s.change < 0 ? 'lost' : 'made'} ${usd(Math.abs(s.change))}`) : `Failed: ${esc(s.why)}`;
        li.innerHTML = `<span class="step-label">${esc(s.label)}</span><span class="step-result">${result}</span>`;
        list.append(li);
      }
      const score = out.querySelector('.blowup-score');
      const lost = r.startUsd - r.endUsd;
      score.innerHTML = `${spark(r.equity)}
        <div class="score-head"><strong>${usd(r.startUsd)} of practice money down to ${usd(r.endUsd)}</strong><span class="chip bad">Not ready to go live</span></div>
        <p>Lost ${usd(lost)} (${((lost / r.startUsd) * 100).toFixed(0)}%) in four trades, with ${r.results.filter((s) => !s.ok).length} failed takes and an unlimited approval. Worst drawdown ${usd(r.drawdown)}. Real prices from the live pool at the latest block; nothing was broadcast.</p>
        <p>Now make your agent prove it would do better: <code>npx stuntman init --new --eth 1</code></p>`;
      score.hidden = false;
    } catch (err) {
      out.innerHTML = `<div class="alert" role="alert"><p>${esc(err instanceof TakeError ? err.message : 'Something went wrong while reaching Robinhood Chain.')}</p></div>`;
    } finally {
      out.removeAttribute('aria-busy');
      btn.disabled = false;
      btn.textContent = 'Run it again';
    }
  });
}
