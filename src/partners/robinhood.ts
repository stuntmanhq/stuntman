// Practice for Robinhood Agentic Trading. Robinhood lets agents trade through its
// Trading MCP server (https://agent.robinhood.com/mcp/trading). This is an MCP
// server with the same tool names and inputs, served by Stuntman: orders fill
// with practice money against the real price of the stock's Stock Token on
// Robinhood Chain (Uniswap v3), as practice takes on the agent's record.
//
// Not made or approved by Robinhood. Prices are Stock Token prices, which track
// the stock but can sit at a premium or discount to it.
import { formatUnits, parseUnits } from 'viem';
import { DEFAULT_PORT } from '../config.js';
import { practiceActions } from '../practice.js';
import { bestRoute, resolveToken, STOCK_TOKENS, USDG, type Token } from '../swap.js';
import { VERSION as version } from '../version.js';
import type { PartnerAdapter, PartnerContext, PartnerResponse, PracticeCall } from '../partner.js';

export const ROBINHOOD_MCP_URL = 'https://agent.robinhood.com/mcp/trading';
const USDG_DECIMALS = 6;
/** Quotes are read with a $25 probe, small enough to show the price, not the impact. */
const PROBE_USD = 25;
/** A market order accepts this much worse than the quote, like a collar on a market order. */
const MARKET_SLIPPAGE_PCT = 1;
const IMPACT_WARNING_PCT = 1;

interface Fill {
  symbol: string;
  side: 'buy' | 'sell';
  quantity: number;
  price: number;
}

export interface PracticeOrder {
  id: string;
  symbol: string;
  side: 'buy' | 'sell';
  order_type: 'market' | 'limit';
  time_in_force: 'gfd' | 'gtc';
  quantity: number | null;
  amount: number | null;
  limit_price: number | null;
  state: 'queued' | 'filled' | 'failed' | 'cancelled' | 'expired';
  created_at: string;
  updated_at: string;
  filled_quantity: number;
  average_price: number | null;
  reason: string | null;
  take_hashes: string[];
}

interface Book {
  next: number;
  orders: PracticeOrder[];
  fills: Fill[];
  watchlists: { name: string; symbols: string[] }[];
}

const emptyBook = (): Book => ({ next: 1, orders: [], fills: [], watchlists: [{ name: 'My First List', symbols: [] }] });
const round = (n: number, d = 4) => Math.round(n * 10 ** d) / 10 ** d;
const money = (n: number) => round(n, 2);

class OrderError extends Error {}

// ---------- prices ----------

async function token(call: PracticeCall, symbol: string): Promise<Token> {
  const ticker = String(symbol ?? '').trim().toUpperCase().replace(/^\$/, '');
  if (!STOCK_TOKENS[ticker]) throw new OrderError(`No Stock Token on Robinhood Chain for "${symbol}", so it can't be practiced. Practice covers: ${Object.keys(STOCK_TOKENS).join(', ')}.`);
  return resolveToken(call, ticker);
}

interface Quote {
  symbol: string;
  bid_price: number;
  ask_price: number;
  last_trade_price: number;
  source: string;
  updated_at: string;
}

async function quote(call: PracticeCall, symbol: string): Promise<Quote> {
  const t = await token(call, symbol);
  const usd = parseUnits(String(PROBE_USD), USDG_DECIMALS);
  const buy = await bestRoute(call, USDG, t.address, usd);
  if (!buy || buy.amountOut === 0n) throw new OrderError(`No Uniswap v3 pool prices ${t.symbol} on Robinhood Chain right now.`);
  const ask = PROBE_USD / Number(formatUnits(buy.amountOut, t.decimals));
  const sell = await bestRoute(call, t.address, USDG, buy.amountOut);
  const bid = sell ? Number(formatUnits(sell.amountOut, USDG_DECIMALS)) / Number(formatUnits(buy.amountOut, t.decimals)) : ask;
  return {
    symbol: t.symbol,
    bid_price: round(bid),
    ask_price: round(ask),
    last_trade_price: round((bid + ask) / 2),
    source: 'Stock Token on Robinhood Chain (Uniswap v3), practice',
    updated_at: new Date().toISOString(),
  };
}

async function balanceOf(call: PracticeCall, tokenAddress: string, account: string, decimals: number): Promise<number> {
  const raw = await call<string>('eth_call', [{ to: tokenAddress, data: `0x70a08231${account.slice(2).toLowerCase().padStart(64, '0')}` }, 'latest']);
  return Number(formatUnits(BigInt(raw), decimals));
}

// ---------- the agent's practice account ----------

interface Session {
  call: PracticeCall;
  account: string;
  load(): Promise<Book>;
  save(b: Book): Promise<void>;
}

async function session(ctx: PartnerContext): Promise<Session> {
  if (!ctx.call || !ctx.state) throw new Error('This Stuntman server cannot run Robinhood practice. Update Stuntman.');
  const call = ctx.call;
  const account = (await call<{ account: string }>('stuntman_status')).account;
  const state = ctx.state('robinhood');
  return { call, account, load: () => state.load<Book>(emptyBook()), save: (b) => state.save(b) };
}

async function cash(s: Session): Promise<number> {
  return balanceOf(s.call, USDG, s.account, USDG_DECIMALS);
}

async function positions(s: Session, book: Book) {
  const rows = [];
  for (const [symbol, address] of Object.entries(STOCK_TOKENS)) {
    if (!book.fills.some((f) => f.symbol === symbol)) continue;
    const t = await resolveToken(s.call, symbol);
    const quantity = await balanceOf(s.call, address, s.account, t.decimals);
    if (quantity <= 0) continue;
    // Average cost of the shares still held, from this account's practice fills.
    let held = 0;
    let cost = 0;
    for (const f of book.fills.filter((x) => x.symbol === symbol)) {
      if (f.side === 'buy') {
        held += f.quantity;
        cost += f.quantity * f.price;
      } else if (held > 0) {
        cost *= Math.max(0, held - f.quantity) / held;
        held = Math.max(0, held - f.quantity);
      }
    }
    const q = await quote(s.call, symbol).catch(() => null);
    const price = q?.bid_price ?? null;
    rows.push({
      symbol,
      quantity: round(quantity, 6),
      average_cost: held > 0 ? round(cost / held) : null,
      price,
      market_value: price === null ? null : money(quantity * price),
      unrealized_pl: price === null || held <= 0 ? null : money(quantity * price - quantity * (cost / held)),
    });
  }
  return rows;
}

// ---------- orders ----------

interface OrderInput {
  symbol?: unknown;
  side?: unknown;
  quantity?: unknown;
  amount?: unknown;
  order_type?: unknown;
  limit_price?: unknown;
  time_in_force?: unknown;
}

interface Checked {
  symbol: string;
  side: 'buy' | 'sell';
  order_type: 'market' | 'limit';
  time_in_force: 'gfd' | 'gtc';
  quantity: number | null;
  amount: number | null;
  limit_price: number | null;
}

const positive = (v: unknown) => (v === undefined || v === null || v === '' ? null : Number(v));

function check(input: OrderInput, orderTypeRequired: boolean): Checked {
  const side = String(input.side ?? '').toLowerCase();
  if (side !== 'buy' && side !== 'sell') throw new OrderError('side must be "buy" or "sell".');
  if (!input.symbol) throw new OrderError('symbol is required, for example "TSLA".');
  const orderType = String(input.order_type ?? (orderTypeRequired ? '' : 'market')).toLowerCase();
  if (orderType !== 'market' && orderType !== 'limit') throw new OrderError('order_type must be "market" or "limit".');
  const tif = String(input.time_in_force ?? 'gfd').toLowerCase();
  if (tif !== 'gfd' && tif !== 'gtc') throw new OrderError('time_in_force must be "gfd" or "gtc".');
  const quantity = positive(input.quantity);
  const amount = positive(input.amount);
  const limit = positive(input.limit_price);
  if ((quantity === null) === (amount === null)) throw new OrderError('Give either quantity (shares) or amount (dollars), not both.');
  for (const [k, v] of [['quantity', quantity], ['amount', amount], ['limit_price', limit]] as const) {
    if (v !== null && !(Number.isFinite(v) && v > 0)) throw new OrderError(`${k} must be a positive number.`);
  }
  if (orderType === 'limit' && limit === null) throw new OrderError('A limit order needs limit_price.');
  if (orderType === 'market' && limit !== null) throw new OrderError('A market order takes no limit_price.');
  return { symbol: String(input.symbol).trim().toUpperCase().replace(/^\$/, ''), side: side as Checked['side'], order_type: orderType as Checked['order_type'], time_in_force: tif as Checked['time_in_force'], quantity, amount, limit_price: limit };
}

/** Pre-trade checks without placing anything: the review_equity_order answer. */
async function review(s: Session, o: Checked) {
  const q = await quote(s.call, o.symbol);
  const price = o.side === 'buy' ? q.ask_price : q.bid_price;
  const shares = o.quantity ?? (o.amount as number) / price;
  const dollars = o.amount ?? (o.quantity as number) * price;
  const warnings: string[] = [];
  const t = await token(s.call, o.symbol);
  const usd = await cash(s);
  const held = await balanceOf(s.call, t.address, s.account, t.decimals);
  if (o.side === 'buy' && dollars > usd) warnings.push(`Not enough buying power: the order needs about $${money(dollars)}, the practice account has $${money(usd)}.`);
  if (o.side === 'sell' && shares > held + 1e-9) warnings.push(`Not enough shares: selling ${round(shares, 6)} ${o.symbol}, the practice account holds ${round(held, 6)}.`);
  const marketable = o.order_type === 'market' || (o.side === 'buy' ? q.ask_price <= (o.limit_price as number) : q.bid_price >= (o.limit_price as number));
  if (!marketable) warnings.push(`The limit price is away from the market (${o.side === 'buy' ? `ask $${q.ask_price}` : `bid $${q.bid_price}`}), so the order would wait as queued.`);
  // Price impact of this size against the probe price.
  const route = o.side === 'buy' ? await bestRoute(s.call, USDG, t.address, parseUnits(money(dollars).toFixed(2), USDG_DECIMALS)) : await bestRoute(s.call, t.address, USDG, parseUnits(round(shares, Math.min(6, t.decimals)).toString(), t.decimals));
  let fillPrice = price;
  if (route && route.amountOut > 0n) {
    fillPrice = o.side === 'buy' ? dollars / Number(formatUnits(route.amountOut, t.decimals)) : Number(formatUnits(route.amountOut, USDG_DECIMALS)) / shares;
    const impact = (Math.abs(fillPrice - price) / price) * 100;
    if (impact > IMPACT_WARNING_PCT) warnings.push(`This size moves the price about ${impact.toFixed(1)}%: expect about $${round(fillPrice)} a share.`);
  }
  return { symbol: o.symbol, side: o.side, order_type: o.order_type, estimated_quantity: round(shares, 6), estimated_cost: money(dollars), estimated_price: round(fillPrice), quote: q, warnings, placed: false };
}

/** Tries to fill one order now. Returns the updated order. */
async function execute(s: Session, book: Book, order: PracticeOrder): Promise<PracticeOrder> {
  const q = await quote(s.call, order.symbol);
  const now = new Date().toISOString();
  if (order.order_type === 'limit') {
    const marketable = order.side === 'buy' ? q.ask_price <= (order.limit_price as number) : q.bid_price >= (order.limit_price as number);
    if (!marketable) return { ...order, state: 'queued', updated_at: now };
  }
  const t = await token(s.call, order.symbol);
  const price = order.side === 'buy' ? q.ask_price : q.bid_price;
  // Worst accepted price: the limit, or the quote plus a market collar.
  const worst = order.limit_price ?? (order.side === 'buy' ? price * (1 + MARKET_SLIPPAGE_PCT / 100) : price * (1 - MARKET_SLIPPAGE_PCT / 100));
  const slippagePct = Math.min(50, Math.max(0.01, order.side === 'buy' ? (1 - price / worst) * 100 : (1 - worst / price) * 100));
  const from = order.side === 'buy' ? 'USDG' : order.symbol;
  const to = order.side === 'buy' ? order.symbol : 'USDG';
  const sellShares = order.quantity ?? (order.amount as number) / q.bid_price;
  const amount = order.side === 'buy' ? money(order.amount ?? (order.quantity as number) * q.ask_price).toFixed(2) : round(sellShares, Math.min(6, t.decimals)).toString();
  const before = { usd: await cash(s), shares: await balanceOf(s.call, t.address, s.account, t.decimals) };
  const startTakes = new Set((await s.call<{ txHash: string }[]>('stuntman_takes', [20])).map((x) => x.txHash));
  const out = await practiceActions('', s.call).swap(from, to, amount, round(slippagePct, 2));
  const takes = (await s.call<{ txHash: string }[]>('stuntman_takes', [20])).filter((x) => !startTakes.has(x.txHash)).map((x) => x.txHash);
  if (!out.ok) {
    const why = out.text.split('\n').filter(Boolean).pop() ?? 'The practice swap failed.';
    return { ...order, state: 'failed', updated_at: now, reason: why, take_hashes: takes };
  }
  const after = { usd: await cash(s), shares: await balanceOf(s.call, t.address, s.account, t.decimals) };
  const shares = Math.abs(after.shares - before.shares);
  const dollars = Math.abs(after.usd - before.usd);
  const avg = shares > 0 ? dollars / shares : null;
  book.fills.push({ symbol: order.symbol, side: order.side, quantity: shares, price: avg ?? price });
  return { ...order, state: 'filled', updated_at: now, filled_quantity: round(shares, 6), average_price: avg === null ? null : round(avg), take_hashes: takes };
}

function endOfUtcDay(iso: string): number {
  const d = new Date(iso);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
}

/** Expires day orders and fills queued limit orders that the market has reached. */
async function sweep(s: Session, book: Book): Promise<void> {
  for (let i = 0; i < book.orders.length; i++) {
    const o = book.orders[i];
    if (o.state !== 'queued') continue;
    if (o.time_in_force === 'gfd' && Date.now() >= endOfUtcDay(o.created_at)) {
      book.orders[i] = { ...o, state: 'expired', updated_at: new Date().toISOString(), reason: 'Day order expired at the end of the UTC day.' };
      continue;
    }
    book.orders[i] = await execute(s, book, o).catch((e) => ({ ...o, reason: (e as Error).message }));
  }
}

// ---------- the tools ----------

const NUMBER = { type: 'number' };
const STRING = { type: 'string' };

export const ROBINHOOD_TOOLS = [
  { name: 'get_accounts', description: 'The practice Agentic account: cash, buying power and portfolio value. Practice money only.', inputSchema: { type: 'object', properties: {} } },
  { name: 'get_portfolio', description: 'Holdings, cash and total value of the practice account, at current Stock Token prices.', inputSchema: { type: 'object', properties: {} } },
  { name: 'get_equity_positions', description: 'Practice positions: shares, average cost, price and unrealized P&L.', inputSchema: { type: 'object', properties: {} } },
  { name: 'get_equity_orders', description: 'Practice orders, newest first, with state (queued, filled, failed, cancelled, expired) and the practice takes behind each fill.', inputSchema: { type: 'object', properties: {} } },
  { name: 'get_equity_quotes', description: 'Live quotes from the Stock Token prices on Robinhood Chain (Uniswap v3). Stock Tokens track the stock but can sit at a premium or discount.', inputSchema: { type: 'object', properties: { symbols: { type: 'array', items: STRING } }, required: ['symbols'] } },
  { name: 'search', description: 'Find symbols that can be practiced: stocks and funds with a Stock Token on Robinhood Chain.', inputSchema: { type: 'object', properties: { query: STRING }, required: ['query'] } },
  {
    name: 'review_equity_order',
    description: 'Check an order without placing it: estimated price and cost, and warnings (buying power, shares held, limit away from market, price impact).',
    inputSchema: { type: 'object', properties: { side: STRING, symbol: STRING, quantity: NUMBER, amount: NUMBER, order_type: STRING, limit_price: NUMBER, time_in_force: STRING }, required: ['side', 'symbol'] },
  },
  {
    name: 'place_equity_order',
    description: 'Place a practice order: side "buy" or "sell", order_type "market" or "limit", quantity (shares) or amount (dollars), time_in_force "gfd" or "gtc". Fills against the Stock Token on Robinhood Chain with practice money, as practice takes on the agent record. Nothing is broadcast.',
    inputSchema: { type: 'object', properties: { side: STRING, amount: NUMBER, symbol: STRING, quantity: NUMBER, order_type: STRING, limit_price: NUMBER, time_in_force: STRING }, required: ['side', 'symbol', 'order_type'] },
  },
  { name: 'cancel_equity_order', description: 'Cancel a queued practice order.', inputSchema: { type: 'object', properties: { order_id: STRING }, required: ['order_id'] } },
  { name: 'get_watchlists', description: 'Practice watchlists.', inputSchema: { type: 'object', properties: {} } },
  { name: 'add_to_watchlist', description: 'Add a symbol to a practice watchlist.', inputSchema: { type: 'object', properties: { symbol: STRING, watchlist: STRING }, required: ['symbol'] } },
  { name: 'update_watchlist', description: 'Replace or reorder the symbols on a practice watchlist.', inputSchema: { type: 'object', properties: { watchlist: STRING, symbols: { type: 'array', items: STRING } }, required: ['symbols'] } },
] as const;

const names = new Map<string, string>();
async function tokenName(call: PracticeCall, symbol: string): Promise<string> {
  if (names.has(symbol)) return names.get(symbol)!;
  let name = symbol;
  try {
    const raw = await call<string>('eth_call', [{ to: STOCK_TOKENS[symbol], data: '0x06fdde03' }, 'latest']);
    const len = Number(BigInt(`0x${raw.slice(66, 130)}`));
    name = Buffer.from(raw.slice(130, 130 + len * 2), 'hex').toString('utf8') || symbol;
  } catch {
    /* keep the ticker */
  }
  names.set(symbol, name);
  return name;
}

export async function callTool(ctx: PartnerContext, name: string, args: Record<string, unknown>): Promise<unknown> {
  const s = await session(ctx);
  const book = await s.load();
  const done = async <T>(v: T) => {
    await s.save(book);
    return v;
  };
  switch (name) {
    case 'get_accounts': {
      await sweep(s, book);
      const usd = await cash(s);
      const pos = await positions(s, book);
      const equity = pos.reduce((a, p) => a + (p.market_value ?? 0), 0);
      return done([{ account_number: `PRACTICE-${s.account.slice(-6).toUpperCase()}`, type: 'agentic', practice: true, address: s.account, cash: money(usd), buying_power: money(usd), equity_value: money(equity), portfolio_value: money(usd + equity) }]);
    }
    case 'get_portfolio': {
      await sweep(s, book);
      const usd = await cash(s);
      const pos = await positions(s, book);
      const equity = pos.reduce((a, p) => a + (p.market_value ?? 0), 0);
      const total = usd + equity;
      return done({ practice: true, cash: money(usd), equity_value: money(equity), total_value: money(total), holdings: pos.map((p) => ({ ...p, allocation_pct: total > 0 && p.market_value !== null ? round((p.market_value / total) * 100, 2) : null })) });
    }
    case 'get_equity_positions':
      await sweep(s, book);
      return done(await positions(s, book));
    case 'get_equity_orders':
      await sweep(s, book);
      return done([...book.orders].reverse());
    case 'get_equity_quotes': {
      const symbols = Array.isArray(args.symbols) ? args.symbols.map(String) : [];
      if (!symbols.length) throw new OrderError('symbols must list at least one ticker, for example ["TSLA"].');
      const out = [];
      for (const sym of symbols.slice(0, 25)) out.push(await quote(s.call, sym).catch((e) => ({ symbol: sym.toUpperCase(), error: (e as Error).message })));
      return out;
    }
    case 'search': {
      const q = String(args.query ?? '').trim().toLowerCase();
      const out = [];
      for (const [symbol, address] of Object.entries(STOCK_TOKENS)) {
        const label = await tokenName(s.call, symbol);
        if (!q || symbol.toLowerCase().includes(q) || label.toLowerCase().includes(q)) out.push({ symbol, name: label, type: 'stock_token', token_address: address, tradable_in_practice: true });
      }
      return out;
    }
    case 'review_equity_order':
      return review(s, check(args, false));
    case 'place_equity_order': {
      const o = check(args, true);
      const now = new Date().toISOString();
      let order: PracticeOrder = { id: `practice-${book.next++}`, ...o, state: 'queued', created_at: now, updated_at: now, filled_quantity: 0, average_price: null, reason: null, take_hashes: [] };
      order = await execute(s, book, order);
      book.orders.push(order);
      return done(order);
    }
    case 'cancel_equity_order': {
      const i = book.orders.findIndex((o) => o.id === String(args.order_id ?? ''));
      if (i === -1) throw new OrderError(`No practice order ${String(args.order_id ?? '')}.`);
      if (book.orders[i].state !== 'queued') throw new OrderError(`Order ${book.orders[i].id} is ${book.orders[i].state} and can't be cancelled.`);
      book.orders[i] = { ...book.orders[i], state: 'cancelled', updated_at: new Date().toISOString() };
      return done(book.orders[i]);
    }
    case 'get_watchlists':
      return book.watchlists;
    case 'add_to_watchlist': {
      const sym = String(args.symbol ?? '').trim().toUpperCase();
      if (!sym) throw new OrderError('symbol is required.');
      const listName = String(args.watchlist ?? book.watchlists[0]?.name ?? 'My First List');
      let list = book.watchlists.find((w) => w.name === listName);
      if (!list) book.watchlists.push((list = { name: listName, symbols: [] }));
      if (!list.symbols.includes(sym)) list.symbols.push(sym);
      return done(list);
    }
    case 'update_watchlist': {
      const listName = String(args.watchlist ?? book.watchlists[0]?.name ?? 'My First List');
      const symbols = Array.isArray(args.symbols) ? [...new Set(args.symbols.map((x) => String(x).trim().toUpperCase()).filter(Boolean))] : null;
      if (!symbols) throw new OrderError('symbols must be a list of tickers.');
      let list = book.watchlists.find((w) => w.name === listName);
      if (!list) book.watchlists.push((list = { name: listName, symbols: [] }));
      list.symbols = symbols;
      return done(list);
    }
    default:
      throw new OrderError(`Unknown tool ${name}.`);
  }
}

// ---------- MCP over HTTP (streamable HTTP, JSON responses) ----------

const INSTRUCTIONS =
  'Practice for Robinhood Agentic Trading, served by Stuntman. Same tool names and inputs as Robinhood\'s Trading MCP; orders fill with practice money against the Stock Token price on Robinhood Chain and are recorded as practice takes. Nothing is ever broadcast and nothing reaches Robinhood. Not made or approved by Robinhood. When the agent is ready, point it at ' +
  ROBINHOOD_MCP_URL +
  '.';

interface RpcMessage {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

async function answer(ctx: PartnerContext, msg: RpcMessage): Promise<unknown | null> {
  const id = msg.id ?? null;
  const ok = (result: unknown) => ({ jsonrpc: '2.0', id, result });
  if (msg.id === undefined) return null; // a notification
  switch (msg.method) {
    case 'initialize': {
      const asked = typeof msg.params?.protocolVersion === 'string' ? msg.params.protocolVersion : '2025-06-18';
      return ok({ protocolVersion: asked, capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'stuntman-robinhood-practice', title: 'Robinhood Agentic Trading, practice (Stuntman)', version }, instructions: INSTRUCTIONS });
    }
    case 'ping':
      return ok({});
    case 'tools/list':
      return ok({ tools: ROBINHOOD_TOOLS });
    case 'tools/call': {
      const name = String(msg.params?.name ?? '');
      const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
      try {
        const result = await callTool(ctx, name, args);
        const structured = Array.isArray(result) ? { items: result } : (result as Record<string, unknown>);
        return ok({ content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], structuredContent: structured, isError: false });
      } catch (e) {
        return ok({ content: [{ type: 'text', text: (e as Error).message }], isError: true });
      }
    }
    default:
      return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method ${msg.method} is not supported.` } };
  }
}

async function serveMcp(ctx: PartnerContext, method: string, body: string | undefined): Promise<PartnerResponse> {
  if (method === 'DELETE') return { status: 200, body: {} };
  if (method !== 'POST') return { status: 405, body: { error: 'Use POST with JSON-RPC. This practice server answers with JSON and has no event stream.' } };
  let parsed: unknown;
  try {
    parsed = JSON.parse(body ?? '');
  } catch {
    return { status: 400, body: { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } } };
  }
  if (Array.isArray(parsed)) {
    const out = (await Promise.all(parsed.map((m) => answer(ctx, m as RpcMessage)))).filter((x) => x !== null);
    return out.length ? { status: 200, body: out } : { status: 202, body: undefined };
  }
  const out = await answer(ctx, parsed as RpcMessage);
  return out === null ? { status: 202, body: undefined } : { status: 200, body: out };
}

export const robinhood: PartnerAdapter = {
  id: 'robinhood',
  name: 'Robinhood Agentic Trading',
  mount: '/robinhood',
  realApi: ROBINHOOD_MCP_URL,
  real: 'Prices: each stock is quoted from its Stock Token on Robinhood Chain. Tool names and inputs match Robinhood\'s Trading MCP.',
  practiced: 'Every order, cancel and watchlist change. Orders fill with practice money as practice takes. Nothing reaches Robinhood.',
  // Nothing is read from Robinhood: quotes come from Robinhood Chain.
  passthrough: () => false,
  async handle(ctx, req) {
    if (req.path === '/mcp' || req.path === '/mcp/' || req.path === '/mcp/trading') return serveMcp(ctx, req.method, req.body);
    return { status: 404, body: { error: 'The practice MCP server is at /robinhood/mcp.' } };
  },
  connectLines: (rpc, cli) =>
    [
      "# Robinhood Agentic Trading, practice: the same MCP tools as Robinhood's Trading MCP,",
      '# with practice money. Not made or approved by Robinhood. Nothing reaches Robinhood.',
      `# 1. Run "${rpc}". Give the practice account cash: "${cli} fund USDG 10000" and "${cli} fund ETH 0.05".`,
      `# 2. Point your agent's Robinhood MCP at http://127.0.0.1:${DEFAULT_PORT}/robinhood/mcp`,
      `#    (instead of ${ROBINHOOD_MCP_URL}).`,
      `#    Claude Code: claude mcp add --transport http robinhood-practice http://127.0.0.1:${DEFAULT_PORT}/robinhood/mcp`,
      `# Witnessed, on your public record: run "${cli} witness" and use <endpoint>/robinhood/mcp.`,
      `# When it's ready, switch the URL back to ${ROBINHOOD_MCP_URL}. The agent code doesn't change.`,
    ].join('\n'),
  witnessed: true,
  corsHeaders: ['mcp-session-id', 'mcp-protocol-version'],
};
