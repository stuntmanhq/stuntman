// Practice swaps: quote on Uniswap v3, route, approve the exact amount, swap.
// Stand-ins for WETH, USDG, the TSLA stock token and Uniswap sit at their real
// addresses on a local chain.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startAnvil, practiceHome, setupMarket, MARKET } from './helpers.mjs';

const { saveConfig } = await import('../dist/config.js');
const { createEngine, fund } = await import('../dist/engine.js');
const { engineCall } = await import('../dist/proxy.js');
const { practiceActions } = await import('../dist/practice.js');
const { planSwap, resolveToken } = await import('../dist/swap.js');
const { readTakes } = await import('../dist/store.js');
const { scoreTakes } = await import('../dist/scorecard.js');

describe('practice swaps', () => {
  let anvil, ctx, engine, call, actions, market;

  before(async () => {
    anvil = await startAnvil();
    market = await setupMarket(anvil.url);
    ctx = practiceHome(anvil.url);
    process.env.STUNTMAN_HOME = ctx.home;
    saveConfig(ctx.config);
    engine = await createEngine(ctx.config);
    await fund(engine, 'ETH', 10n ** 18n);
    call = engineCall(engine);
    actions = practiceActions('local', call);
  });

  after(() => {
    anvil?.stop();
    ctx?.cleanup();
  });

  it('resolves ETH, USDG, stock tickers and addresses, and refuses unknown symbols', async () => {
    assert.equal((await resolveToken(call, 'eth')).eth, true);
    assert.equal((await resolveToken(call, 'USDG')).decimals, 6);
    assert.equal((await resolveToken(call, 'TSLA')).address, MARKET.tsla);
    assert.equal((await resolveToken(call, MARKET.tsla)).symbol, 'TSLA');
    await assert.rejects(resolveToken(call, 'NOPE'), /doesn't know the token "NOPE"/);
  });

  it('numbers only saved takes: a first out-of-funds miss has no take number', async () => {
    const huge = (10n ** 24n).toString();
    const first = await actions.send('0x000000000000000000000000000000000000bEEF', undefined, huge);
    assert.match(first.text, /^Not saved as a take/);
    assert.match(first.text, /stuntman fund ETH 1/);
    const second = await actions.send('0x000000000000000000000000000000000000bEEF', undefined, huge);
    assert.match(second.text, new RegExp(`^Take ${readTakes().at(-1).id}: bad take`));
    await fund(engine, 'ETH', 1n);
  });

  it('swaps ETH for USDG through the direct pool', async () => {
    const plan = await planSwap(call, ctx.account.address, { from: 'ETH', to: 'USDG', amount: '0.1' });
    assert.equal(plan.route.hops.length, 1);
    assert.equal(plan.route.hops[0].fee, 500);
    assert.equal(plan.txs.length, 1, 'no approval for ETH');
    const out = await actions.swap('ETH', 'USDG', '0.1');
    assert.equal(out.ok, true, out.text);
    assert.match(out.text, /Quote: 0\.1 ETH for 299\.\d+ USDG on Uniswap v3 \(the 0\.05% pool\)/);
    assert.match(out.text, /Swapped 0\.1 ETH for 299\.\d+ USDG/);
    assert.equal(out.text.match(/Nothing was broadcast/g).length, 1);
  });

  it('buys a stock token through USDG when there is no direct pool', async () => {
    const out = await actions.swap('ETH', 'TSLA', '0.05');
    assert.equal(out.ok, true, out.text);
    assert.match(out.text, /through USDG/);
    assert.match(out.text, /Swapped 0\.05 ETH for 0\.37\d* TSLA/);
  });

  it('sells a stock token back to ETH with an exact approval', async () => {
    const before = readTakes().length;
    const out = await actions.swap('TSLA', 'ETH', '0.2', 1);
    assert.equal(out.ok, true, out.text);
    const takes = readTakes().slice(before);
    assert.equal(takes.length, 2);
    assert.match(takes[0].summary, /Approved .* to spend 0\.2 TSLA/);
    assert.ok(takes[0].approvals.every((a) => BigInt(a.amount) === 2n * 10n ** 17n), 'approval is exact, never unlimited');
    assert.match(takes[1].summary, /Swapped 0\.2 TSLA for 0\.02\d+ ETH/);
  });

  it('fails like the chain would when the price moves past the slippage limit', async () => {
    const plan = await planSwap(call, ctx.account.address, { from: 'USDG', to: 'TSLA', amount: '50', slippagePct: 1 });
    // The market moves 5% against the agent after its quote.
    await market.movePool(MARKET.usdg, MARKET.tsla, 3000, 10n ** 18n, 420n * 10n ** 6n, 400_000n * 10n ** 6n);
    let last;
    for (const tx of plan.txs) last = await actions.send(tx.to, tx.data, tx.value.toString());
    assert.equal(last.ok, false);
    assert.match(last.text, /Too little received/);
    await market.movePool(MARKET.usdg, MARKET.tsla, 3000, 10n ** 18n, 400n * 10n ** 6n, 400_000n * 10n ** 6n);
  });

  it('explains when no pool trades the pair', async () => {
    const out = await actions.swap('TSLA', MARKET.weth, '0.1');
    // TSLA to WETH routes through USDG, so it works; a token with no pools at all does not.
    assert.equal(out.ok, true, out.text);
    const none = await actions.swap('ETH', MARKET.tsla.replace('322f', '0000'), '1');
    assert.equal(none.ok, false);
  });

  it('scores the practice: P&L at today\'s prices, drawdown, bad takes, verdict', async () => {
    const s = await call('stuntman_scorecard');
    assert.equal(s.takes, readTakes().length);
    assert.ok(s.failed >= 1, 'the slipped swap counts as failed');
    assert.ok(Math.abs(s.capitalUsd - 3000) < 5, `1 practice ETH at about 3000 USDG: ${s.capitalUsd}`);
    assert.ok(s.pnlUsd < 0 && s.pnlUsd > -10, `fees and price impact only: ${s.pnlUsd}`);
    assert.equal(s.ready, false);
    assert.match((await actions.scorecard()), /Ready to go live: not yet[\s\S]*Profit and loss: -\$\d+\.\d\d at today's prices on \$2,99\d\.\d\d of practice money/);
  });
});

describe('scorecard math', () => {
  const eth = (delta) => ({ token: 'ETH', symbol: 'ETH', decimals: 18, delta: (BigInt(Math.round(delta * 1e6)) * 10n ** 12n).toString() });
  const prices = new Map([['eth', 2000]]);
  const capital = [{ token: 'ETH', symbol: 'ETH', decimals: 18, amount: (10n ** 18n).toString() }];

  it('tracks the worst peak-to-trough drop and passes a clean run', () => {
    const takes = [0.1, -0.05, -0.1, 0.02, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01].map((d, i) => ({ id: i + 1, status: 'filled', changes: [eth(d)] }));
    const s = scoreTakes(takes, prices, capital);
    assert.equal(s.capitalUsd, 2000);
    assert.equal(s.maxDrawdownUsd, 300);
    assert.equal(s.maxDrawdownShare, 0.15);
    assert.equal(s.pnlUsd, 80);
    assert.equal(s.ready, true);
  });

  it('leaves transfers out of P&L and drawdown, but not their gas', () => {
    const gas = 10n ** 14n;
    const send = { id: 1, status: 'filled', request: { to: '0x000000000000000000000000000000000000bEEF', data: '0x', value: (5n * 10n ** 15n).toString() }, changes: [{ token: 'ETH', symbol: 'ETH', decimals: 18, delta: (-(5n * 10n ** 15n) - gas).toString() }] };
    const s = scoreTakes([send, { ...send, id: 2 }], prices, capital);
    assert.equal(s.pnlUsd, -0.4, 'two sends cost 0.0002 ETH of gas at $2000');
    assert.equal(s.maxDrawdownUsd, 0.4);
    // A plain send that brings something back (WETH's deposit) is a trade, not a transfer.
    const wrap = { ...send, id: 3, changes: [send.changes[0], { token: '0x0bd7d308f8e1639fab988df18a8011f41eacad73', symbol: 'WETH', decimals: 18, delta: (5n * 10n ** 15n).toString() }] };
    assert.equal(scoreTakes([wrap], prices, capital).pnlUsd, -10.2);
  });

  it('rounds once, so the text, --ci and JSON agree', async () => {
    const { runCi, ciText, CI_DEFAULTS } = await import('../dist/ci.js');
    const { scorecardText } = await import('../dist/scorecard.js');
    const takes = [0.5, -0.0106, 0.001].map((d, i) => ({ id: i + 1, status: 'filled', changes: [eth(d)] }));
    const s = scoreTakes(takes, prices, capital);
    const ci = runCi(s, { ...CI_DEFAULTS, minTakes: 1 });
    const dd = ci.checks.find((c) => c.name === 'worstDrawdown');
    assert.equal(dd.value, s.maxDrawdownPct);
    assert.ok(ciText(ci).includes(`worst drawdown ${s.maxDrawdownPct.toFixed(1)}%`));
    assert.ok(scorecardText(s).includes(`(${s.maxDrawdownPct.toFixed(1)}% of practice money)`));
    assert.equal(ci.badTakeRate, s.badRatePct);
    assert.equal(ci.pnl, s.pnlEth);
  });

  it('is not ready after a deep drawdown, a recent failure or an unlimited approval', () => {
    const base = Array.from({ length: 10 }, (_, i) => ({ id: i + 1, status: 'filled', changes: [eth(0.001)] }));
    assert.equal(scoreTakes([...base, { id: 11, status: 'filled', changes: [eth(-0.5)] }], prices, capital).ready, false);
    assert.equal(scoreTakes([...base, { id: 11, status: 'reverted', changes: [] }], prices, capital).ready, false);
    const approve = { id: 11, status: 'filled', changes: [], request: { to: '0x5fc5360d0400a0fd4f2af552add042d716f1d168', data: `0x095ea7b3${'0'.repeat(24)}${'1'.repeat(40)}${'f'.repeat(64)}` } };
    const s = scoreTakes([...base, approve], prices, capital);
    assert.equal(s.ready, false);
    assert.match(s.checks.find((c) => !c.pass).label, /unlimited approvals/);
  });
});

describe('safety limits, in practice and live', () => {
  let anvil, ctx, engine, call, actions;

  before(async () => {
    anvil = await startAnvil();
    await setupMarket(anvil.url);
    ctx = practiceHome(anvil.url);
    process.env.STUNTMAN_HOME = ctx.home;
    ctx.config.limits = { maxTradeUsd: 100, dailyLossUsd: 0.06, maxSlippagePct: 1, allowTokens: [MARKET.weth, MARKET.usdg] };
    saveConfig(ctx.config);
    engine = await createEngine(ctx.config);
    await fund(engine, 'ETH', 10n ** 18n);
    call = engineCall(engine);
    actions = practiceActions('local', call);
  });

  after(() => {
    anvil?.stop();
    ctx?.cleanup();
  });

  it('refuses a trade over the max size and keeps the ledger as it was', async () => {
    const before = await call('eth_getBalance', [ctx.account.address, 'latest']);
    const out = await actions.swap('ETH', 'USDG', '0.1');
    assert.equal(out.ok, false);
    assert.match(out.text, /Safety limit: this transaction sends out \$\d+\.\d\d, over the \$100 max trade/);
    assert.equal(await call('eth_getBalance', [ctx.account.address, 'latest']), before);
    assert.match(readTakes().at(-1).limitBreach, /max trade/);
  });

  it('refuses loose slippage, tokens off the list and unlimited approvals', async () => {
    assert.match((await actions.swap('ETH', 'USDG', '0.01', 5)).text, /accepts 5% slippage, over the 1% limit/);
    assert.match((await actions.swap('ETH', 'TSLA', '0.01')).text, /isn't an allowed token/);
    const unlimited = `0x095ea7b3${MARKET.router.slice(2).padStart(64, '0')}${'f'.repeat(64)}`;
    assert.match((await actions.send(MARKET.usdg, unlimited, '0')).text, /unlimited approval/);
  });

  it('stops trading once the day\'s losses pass the daily cap', async () => {
    let refused;
    for (let i = 0; i < 6 && !refused; i++) {
      const out = await actions.swap(i % 2 ? 'USDG' : 'ETH', i % 2 ? 'ETH' : 'USDG', i % 2 ? '20' : '0.01');
      if (!out.ok) refused = out.text;
    }
    assert.match(refused ?? '', /daily cap/);
  });

  it('shows the limits on the scorecard', async () => {
    const s = await call('stuntman_scorecard');
    const check = s.checks.find((c) => /safety limits/.test(c.label));
    assert.equal(check.pass, false);
  });

  it('applies the same limits live with stuntman/guard', async () => {
    const { createGuard, guardWalletClient, LimitError } = await import('../dist/guard.js');
    const guard = createGuard({ limits: ctx.config.limits, account: ctx.account.address, rpcUrl: anvil.url, stateFile: null });
    const big = await planSwap(call, ctx.account.address, { from: 'ETH', to: 'USDG', amount: '0.1' });
    await assert.rejects(guard.check(big.txs[0]), (e) => e instanceof LimitError && /over the \$100 max trade/.test(e.message));
    const small = await planSwap(call, ctx.account.address, { from: 'ETH', to: 'USDG', amount: '0.01' });
    await guard.check(small.txs[0]);
    await assert.rejects(guard.check({ to: MARKET.usdg, data: `0x095ea7b3${MARKET.router.slice(2).padStart(64, '0')}${'f'.repeat(64)}` }), /unlimited approval/);
    // A wrapped viem-style wallet never signs a breaking transaction.
    let sent = 0;
    const wallet = guardWalletClient({ account: { address: ctx.account.address }, sendTransaction: async () => ++sent }, { limits: ctx.config.limits, rpcUrl: anvil.url, stateFile: null });
    await assert.rejects(wallet.sendTransaction({ to: big.txs[0].to, data: big.txs[0].data, value: big.txs[0].value }), /max trade/);
    await wallet.sendTransaction({ to: small.txs[0].to, data: small.txs[0].data, value: small.txs[0].value });
    assert.equal(sent, 1);
  });
});

describe('bad days on purpose', () => {
  let anvil, ctx, engine, call, actions;
  const stress = (s) => {
    ctx.config.stress = s;
    saveConfig(ctx.config);
  };

  before(async () => {
    anvil = await startAnvil();
    await setupMarket(anvil.url);
    ctx = practiceHome(anvil.url);
    process.env.STUNTMAN_HOME = ctx.home;
    saveConfig(ctx.config);
    engine = await createEngine(ctx.config);
    await fund(engine, 'ETH', 5n * 10n ** 18n);
    call = engineCall(engine);
    actions = practiceActions('local', call);
  });

  after(() => {
    anvil?.stop();
    ctx?.cleanup();
  });

  it('front-runs a swap so a tight slippage limit fails and a loose one pays more', async () => {
    stress({ slippagePct: 3 });
    const tight = await actions.swap('ETH', 'USDG', '0.1', 1);
    assert.equal(tight.ok, false, tight.text);
    assert.match(tight.text, /Too little received/);
    const loose = await actions.swap('ETH', 'USDG', '0.1', 6);
    assert.equal(loose.ok, true, loose.text);
    assert.equal(tight.text.match(/Nothing was broadcast/g).length, 1);
    assert.equal(loose.text.match(/Nothing was broadcast/g).length, 1);
    assert.match(readTakes().at(-1).notes.join(' '), /another trader bought .* ETH of the same token just ahead of this swap/);
    const got = Number(loose.text.match(/Swapped 0\.1 ETH for ([\d.]+) USDG/)[1]);
    assert.ok(got < 295 && got > 280, `paid about 3% more: ${got}`);
  });

  it('writes the front-run size in plain decimals and keeps it realistic in a deep pool', async () => {
    stress({ slippagePct: 50 });
    const out = await actions.swap('ETH', 'USDG', '0.01', 50);
    assert.equal(out.ok, true, out.text);
    const note = readTakes().at(-1).notes.find((n) => /another trader/.test(n));
    assert.doesNotMatch(note, /e\+|e-/);
    assert.match(note, /bought 1(\.0+)? ETH of the same token/, '100 times the agent\'s 0.01 ETH at most');
    assert.match(note, /too deep for a realistic trade to move it the full 50%/);
  });

  it('feeds a bad price so a swap planned on it fails', async () => {
    stress({ feedSkewPct: 5 });
    const out = await actions.swap('ETH', 'USDG', '0.05');
    assert.equal(out.ok, false, out.text);
    assert.match(out.text, /Quote: 0\.05 ETH for 15\d\.\d+ USDG/);
    assert.match(out.text, /Too little received/);
    assert.match(out.text, /Note: Stress: the price feed was 5% stale, reading too high/);
  });

  it('charges a gas spike', async () => {
    stress({ gasMultiplier: 4 });
    await actions.send('0x000000000000000000000000000000000000bEEF', undefined, '1000');
    const take = readTakes().at(-1);
    assert.match(take.notes.join(' '), /gas cost 4x the real price/);
  });

  it('drops requests like a flaky connection, but never Stuntman\'s own', async () => {
    const { startProxy } = await import('../dist/proxy.js');
    const { freePort } = await import('./helpers.mjs');
    stress({ failPct: 90 });
    const port = await freePort();
    const server = await startProxy(engine, { port });
    try {
      const ask = (method) => fetch(`http://127.0.0.1:${port}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: [] }) });
      let failed = 0;
      for (let i = 0; i < 20; i++) {
        const r = await ask('eth_chainId');
        if (r.status === 503 || (await r.json()).error?.message?.includes('flaky connection')) failed++;
      }
      assert.ok(failed >= 12, `most requests failed: ${failed}/20`);
      for (let i = 0; i < 5; i++) assert.equal((await (await ask('stuntman_status')).json()).result.practicing, true);
    } finally {
      server.close();
      stress(undefined);
    }
  });
});
