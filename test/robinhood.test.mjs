// Practice for Robinhood Agentic Trading: an MCP server at /robinhood/mcp with
// Robinhood's Trading MCP tool names and inputs. Orders fill with practice
// money against the Stock Token on Robinhood Chain, as practice takes.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { parseEther } from 'viem';
import { startAnvil, setupMarket, practiceHome, freePort } from './helpers.mjs';

const { saveConfig } = await import('../dist/config.js');
const { createEngine, fund } = await import('../dist/engine.js');
const { startProxy } = await import('../dist/proxy.js');
const { readTakes } = await import('../dist/store.js');
const { partnerById } = await import('../dist/partners/index.js');

const USDG = '0x5fc5360d0400a0fd4f2af552add042d716f1d168';
// The tools Robinhood's Trading MCP lists.
const ROBINHOOD_TOOLS = ['add_to_watchlist', 'cancel_equity_order', 'get_accounts', 'get_equity_orders', 'get_equity_positions', 'get_equity_quotes', 'get_portfolio', 'get_watchlists', 'place_equity_order', 'review_equity_order', 'search', 'update_watchlist'];

describe('Robinhood Agentic Trading, practice', () => {
  let anvil, ctx, engine, proxy, url, id = 0;

  const rpc = async (method, params, extra = {}) => {
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', ...(method.startsWith('notifications/') ? {} : { id: ++id }), method, params, ...extra }) });
    return { status: res.status, body: res.status === 202 ? null : await res.json() };
  };
  const tool = async (name, args = {}) => {
    const { body } = await rpc('tools/call', { name, arguments: args });
    const r = body.result;
    return { error: r.isError, text: r.content[0].text, data: r.isError ? null : JSON.parse(r.content[0].text) };
  };

  before(async () => {
    anvil = await startAnvil();
    await setupMarket(anvil.url);
    ctx = practiceHome(anvil.url);
    process.env.STUNTMAN_HOME = ctx.home;
    saveConfig(ctx.config);
    engine = await createEngine(ctx.config);
    await fund(engine, 'ETH', parseEther('0.05'));
    await fund(engine, USDG, 10_000_000_000n);
    const port = await freePort();
    proxy = await startProxy(engine, { port });
    url = `http://127.0.0.1:${port}/robinhood/mcp`;
  });

  after(() => {
    proxy?.close();
    anvil?.stop();
    ctx?.cleanup();
  });

  it("speaks MCP and lists Robinhood's tool names", async () => {
    const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    assert.equal(init.body.result.protocolVersion, '2025-06-18');
    assert.equal(init.body.result.serverInfo.name, 'stuntman-robinhood-practice');
    assert.match(init.body.result.instructions, /Not made or approved by Robinhood/);
    assert.equal((await rpc('notifications/initialized')).status, 202);
    const list = await rpc('tools/list', {});
    assert.deepEqual(list.body.result.tools.map((t) => t.name).sort(), ROBINHOOD_TOOLS);
    const place = list.body.result.tools.find((t) => t.name === 'place_equity_order');
    assert.deepEqual(Object.keys(place.inputSchema.properties).sort(), ['amount', 'limit_price', 'order_type', 'quantity', 'side', 'symbol', 'time_in_force']);
    assert.deepEqual(place.inputSchema.required, ['side', 'symbol', 'order_type']);
    assert.equal((await fetch(url)).status, 405);
    assert.equal((await rpc('nope', {})).body.error.code, -32601);
  });

  it('quotes from the Stock Token price and finds practicable symbols', async () => {
    const [q] = (await tool('get_equity_quotes', { symbols: ['TSLA'] })).data;
    assert.equal(q.symbol, 'TSLA');
    assert.ok(q.ask_price > 400 && q.ask_price < 403, `ask ${q.ask_price}`);
    assert.ok(q.bid_price > 397 && q.bid_price < 400, `bid ${q.bid_price}`);
    assert.match(q.source, /Stock Token on Robinhood Chain/);
    const found = (await tool('search', { query: 'tsl' })).data;
    assert.ok(found.some((r) => r.symbol === 'TSLA' && r.tradable_in_practice));
    const none = await tool('get_equity_quotes', { symbols: ['ZZZZ'] });
    assert.match(none.data[0].error, /No Stock Token on Robinhood Chain for "ZZZZ"/);
  });

  it('reviews without placing, with plain warnings', async () => {
    const before = readTakes().length;
    const ok = (await tool('review_equity_order', { side: 'buy', symbol: 'TSLA', amount: 1000 })).data;
    assert.equal(ok.placed, false);
    assert.ok(ok.estimated_quantity > 2.4 && ok.estimated_quantity < 2.5);
    assert.deepEqual(ok.warnings, []);
    const big = (await tool('review_equity_order', { side: 'buy', symbol: 'TSLA', amount: 50_000 })).data;
    assert.ok(big.warnings.some((w) => /Not enough buying power/.test(w)));
    const sell = (await tool('review_equity_order', { side: 'sell', symbol: 'TSLA', quantity: 5 })).data;
    assert.ok(sell.warnings.some((w) => /Not enough shares/.test(w)));
    assert.equal(readTakes().length, before, 'nothing placed');
  });

  it('fills a market buy as practice takes, then shows the position', async () => {
    const before = readTakes().length;
    const order = (await tool('place_equity_order', { side: 'buy', symbol: 'TSLA', amount: 1000, order_type: 'market' })).data;
    assert.equal(order.state, 'filled', order.reason);
    assert.match(order.id, /^practice-\d+$/);
    assert.ok(order.filled_quantity > 2.4 && order.filled_quantity < 2.5);
    assert.ok(order.average_price > 400 && order.average_price < 403);
    assert.equal(order.take_hashes.length, 2, 'exact approval and the swap');
    assert.equal(readTakes().length, before + 2);
    const [pos] = (await tool('get_equity_positions')).data;
    assert.equal(pos.symbol, 'TSLA');
    assert.equal(pos.quantity, order.filled_quantity);
    assert.equal(pos.average_cost, order.average_price);
    const [acct] = (await tool('get_accounts')).data;
    assert.equal(acct.practice, true);
    assert.equal(acct.type, 'agentic');
    assert.ok(acct.cash > 8999 && acct.cash < 9001);
    const portfolio = (await tool('get_portfolio')).data;
    assert.equal(portfolio.holdings[0].symbol, 'TSLA');
    assert.ok(portfolio.total_value > 9990 && portfolio.total_value < 10_000);
  });

  it('queues a limit order away from the market and cancels it', async () => {
    const order = (await tool('place_equity_order', { side: 'buy', symbol: 'TSLA', quantity: 1, order_type: 'limit', limit_price: 300, time_in_force: 'gtc' })).data;
    assert.equal(order.state, 'queued');
    assert.equal(order.take_hashes.length, 0);
    const orders = (await tool('get_equity_orders')).data;
    assert.equal(orders[0].id, order.id);
    assert.equal((await tool('cancel_equity_order', { order_id: order.id })).data.state, 'cancelled');
    assert.match((await tool('cancel_equity_order', { order_id: order.id })).text, /is cancelled and can't be cancelled/);
  });

  it('fills a limit sell the market already meets, and fails an oversell as a bad take', async () => {
    const sold = (await tool('place_equity_order', { side: 'sell', symbol: 'TSLA', quantity: 1, order_type: 'limit', limit_price: 350 })).data;
    assert.equal(sold.state, 'filled', sold.reason);
    assert.ok(Math.abs(sold.filled_quantity - 1) < 1e-6);
    assert.ok(sold.average_price >= 350);
    const over = (await tool('place_equity_order', { side: 'sell', symbol: 'TSLA', quantity: 50, order_type: 'market' })).data;
    assert.equal(over.state, 'failed');
    assert.ok(over.reason);
  });

  it('refuses malformed orders plainly', async () => {
    assert.match((await tool('place_equity_order', { side: 'buy', symbol: 'TSLA', amount: 10, quantity: 1, order_type: 'market' })).text, /Give either quantity \(shares\) or amount \(dollars\), not both/);
    assert.match((await tool('place_equity_order', { side: 'hold', symbol: 'TSLA', amount: 10, order_type: 'market' })).text, /side must be "buy" or "sell"/);
    assert.match((await tool('place_equity_order', { side: 'buy', symbol: 'TSLA', amount: 10, order_type: 'limit' })).text, /needs limit_price/);
    assert.match((await tool('place_equity_order', { side: 'buy', symbol: 'TSLA', amount: -5, order_type: 'market' })).text, /amount must be a positive number/);
  });

  it('keeps watchlists, and never broadcasts', async () => {
    assert.deepEqual((await tool('add_to_watchlist', { symbol: 'tsla' })).data, { name: 'My First List', symbols: ['TSLA'] });
    assert.deepEqual((await tool('update_watchlist', { symbols: ['NVDA', 'TSLA', 'NVDA'] })).data.symbols, ['NVDA', 'TSLA']);
    assert.equal((await tool('get_watchlists')).data[0].symbols.length, 2);
    const nonce = await engine.rpc.request('eth_getTransactionCount', [ctx.config.account, 'latest']);
    assert.equal(Number(nonce), 0);
  });

  it('funds USDG by name from the command line', async () => {
    const { spawnSync } = await import('node:child_process');
    const r = spawnSync(process.execPath, [new URL('../dist/cli.js', import.meta.url).pathname, 'fund', 'USDG', '5'], { env: { ...process.env, STUNTMAN_HOME: ctx.home }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /USDG/);
  });

  it('prints the switch-over instructions', () => {
    const text = partnerById('robinhood').connectLines('npx stuntman rpc', 'npx stuntman');
    assert.match(text, /http:\/\/127\.0\.0\.1:8545\/robinhood\/mcp/);
    assert.match(text, /https:\/\/agent\.robinhood\.com\/mcp\/trading/);
    assert.match(text, /Not made or approved by Robinhood/);
  });
});
