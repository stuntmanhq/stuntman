// The practice RPC: a JSON-RPC endpoint the agent points at instead of the real
// one. Reads pass through to the chain with practice balances applied. Every
// send is caught, played out as a take, and answered like a real node would,
// but NOTHING is ever broadcast. Any send-like method Stuntman does not handle
// is refused, never forwarded.

import http from 'node:http';
import { keccak256, numberToHex, parseTransaction, recoverTransactionAddress, serializeTransaction, type Hex } from 'viem';
import { RpcError } from './rpc.js';
import { lower, checksum, fmt } from './chain.js';
import { buildOverrides, mergeOverrides } from './overlay.js';
import { inMemory, readState, readTakes, findTakeByHash, type Take } from './store.js';
import { runTake, balances, TakeRejected, type Engine, type TxRequest } from './engine.js';
import { describeCapabilities } from './caps.js';
import './partners/index.js';
import { partnerForPath, partnerRequest, partners, servePartner, type PartnerAdapter, type PartnerState } from './partner.js';
import { renderLocalTakes } from './record-page.js';
import { RemoteError } from './remote.js';
import { asScored, priceTokens, scoreTakes } from './scorecard.js';
import { normalizeLimits } from './limits.js';
import { skewPriceRead } from './stress.js';
import { loadConfig, saveConfig, stuntmanHome } from './config.js';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

type JsonRpcRequest = { jsonrpc?: string; id?: unknown; method?: unknown; params?: unknown };
type JsonRpcResponse = { jsonrpc: '2.0'; id: unknown; result?: unknown; error?: { code: number; message: string; data?: unknown } };

const BLOCKED_SEND_PATTERN = /^(eth|personal|wallet|debug|admin|miner|engine|flashbots|mev)_(send|submit|sign)/i;
const LATEST_TAGS = new Set(['latest', 'pending', 'safe', 'finalized', undefined]);
const ZERO_BLOOM = (`0x${'0'.repeat(512)}`) as Hex;
const MAX_BODY = 5 * 1024 * 1024;

export interface ProxyOptions {
  port: number;
  host?: string;
  onTake?: (take: Take) => void;
  onError?: (message: string) => void;
}

function ok(id: unknown, result: unknown): JsonRpcResponse {
  return { jsonrpc: '2.0', id, result };
}

function fail(id: unknown, code: number, message: string, data?: unknown): JsonRpcResponse {
  return { jsonrpc: '2.0', id, error: data === undefined ? { code, message } : { code, message, data } };
}

function isLatest(tag: unknown): boolean {
  return LATEST_TAGS.has(tag as string | undefined);
}

function receiptFor(take: Take): Record<string, unknown> {
  const gasUsed = numberToHex(BigInt(take.gasUsed ?? '0'));
  return {
    transactionHash: take.txHash,
    transactionIndex: '0x0',
    blockHash: take.blockHash,
    blockNumber: take.blockNumber,
    from: take.account.toLowerCase(),
    to: take.request.to ? take.request.to.toLowerCase() : null,
    cumulativeGasUsed: gasUsed,
    gasUsed,
    effectiveGasPrice: numberToHex(BigInt(take.gasPrice ?? '0')),
    contractAddress: take.contractAddress ? take.contractAddress.toLowerCase() : null,
    logs: take.logs.map((l, i) => ({
      address: l.address.toLowerCase(),
      topics: l.topics,
      data: l.data,
      blockHash: take.blockHash,
      blockNumber: take.blockNumber,
      transactionHash: take.txHash,
      transactionIndex: '0x0',
      logIndex: numberToHex(i),
      removed: false,
    })),
    logsBloom: ZERO_BLOOM,
    status: take.status === 'filled' ? '0x1' : '0x0',
    type: '0x2',
  };
}

function transactionFor(take: Take, chainId: number): Record<string, unknown> {
  return {
    hash: take.txHash,
    nonce: numberToHex(take.request.nonce ?? 0),
    blockHash: take.blockHash,
    blockNumber: take.blockNumber,
    transactionIndex: '0x0',
    from: take.account.toLowerCase(),
    to: take.request.to ? take.request.to.toLowerCase() : null,
    value: numberToHex(BigInt(take.request.value)),
    gas: numberToHex(BigInt(take.gasUsed ?? '0')),
    gasPrice: numberToHex(BigInt(take.gasPrice ?? '0')),
    maxFeePerGas: numberToHex(BigInt(take.gasPrice ?? '0')),
    maxPriorityFeePerGas: '0x0',
    input: take.request.data,
    type: '0x2',
    chainId: numberToHex(chainId),
    accessList: [],
    v: '0x0',
    yParity: '0x0',
    r: '0x0',
    s: '0x0',
  };
}

async function fromRaw(raw: Hex): Promise<TxRequest> {
  let parsed;
  try {
    parsed = parseTransaction(raw);
  } catch (err) {
    throw new RpcError(-32602, `invalid raw transaction: ${(err as Error).message.split('\n')[0]}`);
  }
  let from: Hex;
  try {
    from = (await recoverTransactionAddress({ serializedTransaction: raw as never })) as Hex;
  } catch (err) {
    throw new RpcError(-32602, `invalid transaction signature: ${(err as Error).message.split('\n')[0]}`);
  }
  if (parsed.type === 'eip4844' || parsed.type === 'eip7702') {
    throw new RpcError(-32602, `${parsed.type} transactions are not supported in practice mode yet. Nothing was sent.`);
  }
  return {
    from,
    to: (parsed.to ?? null) as Hex | null,
    data: (parsed.data ?? '0x') as Hex,
    value: parsed.value ?? 0n,
    gas: parsed.gas,
    nonce: parsed.nonce,
    gasPrice: parsed.type === 'legacy' || parsed.type === 'eip2930' ? parsed.gasPrice : undefined,
    maxFeePerGas: parsed.type === 'eip1559' ? parsed.maxFeePerGas : undefined,
    maxPriorityFeePerGas: parsed.type === 'eip1559' ? parsed.maxPriorityFeePerGas : undefined,
    chainId: parsed.chainId,
    hash: keccak256(raw),
    source: 'rpc',
  };
}

function bigOrUndefined(v: unknown): bigint | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  return BigInt(v as string);
}

function fromTxObject(tx: Record<string, unknown>): TxRequest {
  return {
    from: tx.from as Hex,
    to: (tx.to as Hex) ?? null,
    data: ((tx.data ?? tx.input ?? '0x') as Hex) || '0x',
    value: bigOrUndefined(tx.value) ?? 0n,
    gas: bigOrUndefined(tx.gas),
    nonce: tx.nonce !== undefined ? Number(BigInt(tx.nonce as string)) : undefined,
    gasPrice: bigOrUndefined(tx.gasPrice),
    maxFeePerGas: bigOrUndefined(tx.maxFeePerGas),
    maxPriorityFeePerGas: bigOrUndefined(tx.maxPriorityFeePerGas),
    chainId: tx.chainId !== undefined ? Number(BigInt(tx.chainId as string)) : undefined,
    source: 'rpc',
  };
}

async function practiceNonce(engine: Engine): Promise<number> {
  const { cfg, rpc } = engine;
  const state = readState(cfg.chainId, cfg.account);
  const real = Number(BigInt(await rpc.request<Hex>('eth_getTransactionCount', [cfg.account, 'pending'])));
  return Math.max(real, state.accountState.nonce ?? 0);
}

async function fillTransaction(engine: Engine, tx: Record<string, unknown>): Promise<{ raw: Hex; tx: Record<string, unknown> }> {
  const { cfg, rpc } = engine;
  const practice = buildOverrides(readState(cfg.chainId, cfg.account));
  const data = ((tx.data ?? tx.input ?? '0x') as Hex) || '0x';
  const value = bigOrUndefined(tx.value) ?? 0n;
  const nonce = tx.nonce !== undefined ? Number(BigInt(tx.nonce as string)) : await practiceNonce(engine);

  let gas = bigOrUndefined(tx.gas);
  if (gas === undefined) {
    const call: Record<string, unknown> = { from: cfg.account, data, value: numberToHex(value) };
    if (tx.to) call.to = tx.to;
    // Throws the node's own error (for example a revert) just like a real node would.
    gas = BigInt(await rpc.request<Hex>('eth_estimateGas', [call, 'latest', practice]));
  }

  const legacy = tx.gasPrice !== undefined || tx.type === '0x0' || tx.type === '0x1';
  const out: Record<string, unknown> = {
    from: cfg.account.toLowerCase(),
    to: tx.to ? String(tx.to).toLowerCase() : null,
    nonce: numberToHex(nonce),
    gas: numberToHex(gas),
    value: numberToHex(value),
    input: data,
    chainId: numberToHex(cfg.chainId),
    accessList: (tx.accessList as unknown[]) ?? [],
  };
  if (legacy) {
    const gasPrice = bigOrUndefined(tx.gasPrice) ?? BigInt(await rpc.request<Hex>('eth_gasPrice'));
    out.type = '0x0';
    out.gasPrice = numberToHex(gasPrice);
  } else {
    const latest = await rpc.request<{ baseFeePerGas?: Hex }>('eth_getBlockByNumber', ['latest', false]);
    const baseFee = latest.baseFeePerGas ? BigInt(latest.baseFeePerGas) : BigInt(await rpc.request<Hex>('eth_gasPrice'));
    const tip = bigOrUndefined(tx.maxPriorityFeePerGas) ?? (await rpc.request<Hex>('eth_maxPriorityFeePerGas').then(BigInt).catch(() => 0n));
    const maxFee = bigOrUndefined(tx.maxFeePerGas) ?? baseFee * 2n + tip;
    out.type = '0x2';
    out.maxPriorityFeePerGas = numberToHex(tip);
    out.maxFeePerGas = numberToHex(maxFee);
  }
  const raw = serializeTransaction({
    chainId: cfg.chainId,
    nonce,
    gas,
    to: (tx.to as Hex) ?? undefined,
    value,
    data,
    ...(legacy
      ? { type: 'legacy' as const, gasPrice: BigInt(out.gasPrice as string) }
      : { type: 'eip1559' as const, maxFeePerGas: BigInt(out.maxFeePerGas as string), maxPriorityFeePerGas: BigInt(out.maxPriorityFeePerGas as string) }),
  });
  return { raw, tx: out };
}

export async function handle(engine: Engine, req: JsonRpcRequest, opts: ProxyOptions): Promise<JsonRpcResponse> {
  const id = req.id ?? null;
  const method = typeof req.method === 'string' ? req.method : '';
  const params = Array.isArray(req.params) ? [...req.params] : [];
  const { cfg, rpc } = engine;
  const account = lower(cfg.account);

  try {
    switch (method) {
      case 'eth_sendRawTransaction':
      case 'eth_sendRawTransactionConditional':
      case 'eth_sendRawTransactionSync': {
        const raw = params[0];
        if (typeof raw !== 'string' || !raw.startsWith('0x')) return fail(id, -32602, 'missing raw transaction');
        const tx = await fromRaw(raw as Hex);
        const take = await runTake(engine, tx);
        opts.onTake?.(take);
        return ok(id, method === 'eth_sendRawTransactionSync' ? receiptFor(take) : take.txHash);
      }
      case 'eth_accounts':
      case 'eth_requestAccounts':
        return ok(id, [checksum(cfg.account)]);
      case 'eth_sendTransaction': {
        const tx = params[0] as Record<string, unknown> | undefined;
        if (!tx || typeof tx !== 'object') return fail(id, -32602, 'missing transaction object');
        if (lower(String(tx.from ?? '')) !== account) {
          return fail(id, -32602, `Stuntman can only send as the practice account ${checksum(cfg.account)}. Nothing was sent.`);
        }
        const take = await runTake(engine, fromTxObject(tx));
        opts.onTake?.(take);
        return ok(id, take.txHash);
      }
      case 'eth_getTransactionReceipt': {
        const take = typeof params[0] === 'string' ? findTakeByHash(params[0]) : undefined;
        if (take) return ok(id, take.status === 'rejected' ? null : receiptFor(take));
        break;
      }
      case 'eth_getTransactionByHash': {
        const take = typeof params[0] === 'string' ? findTakeByHash(params[0]) : undefined;
        if (take) return ok(id, take.status === 'rejected' ? null : transactionFor(take, cfg.chainId));
        break;
      }
      case 'eth_getBalance': {
        if (lower(String(params[0] ?? '')) === account && isLatest(params[1])) {
          const state = readState(cfg.chainId, cfg.account);
          if (state.accountState.eth !== undefined) return ok(id, numberToHex(BigInt(state.accountState.eth)));
        }
        break;
      }
      case 'eth_getCode': {
        if (isLatest(params[1] ?? 'latest')) {
          const c = readState(cfg.chainId, cfg.account).contracts[lower(String(params[0] ?? ''))];
          if (c) return ok(id, c.code);
        }
        break;
      }
      case 'eth_getStorageAt': {
        if (isLatest(params[2] ?? 'latest')) {
          const c = readState(cfg.chainId, cfg.account).contracts[lower(String(params[0] ?? ''))];
          if (c) {
            const slot = `0x${BigInt(String(params[1] ?? '0x0')).toString(16).padStart(64, '0')}`;
            return ok(id, c.storage[slot] ?? `0x${'0'.repeat(64)}`);
          }
        }
        break;
      }
      case 'eth_getTransactionCount': {
        if (lower(String(params[0] ?? '')) === account && isLatest(params[1])) {
          return ok(id, numberToHex(await practiceNonce(engine)));
        }
        break;
      }
      case 'eth_call': {
        const skew = inMemory() ? 0 : ((loadConfig()?.stress ?? cfg.stress)?.feedSkewPct ?? 0);
        const target = (params[0] as { to?: string; data?: string; input?: string } | undefined) ?? {};
        let result: string | undefined;
        if (isLatest(params[1] ?? 'latest')) {
          const practice = buildOverrides(readState(cfg.chainId, cfg.account));
          if (Object.keys(practice).length) {
            const merged = mergeOverrides(practice, params[2]);
            result = await rpc.request<string>('eth_call', [params[0], params[1] ?? 'latest', merged]);
          }
        }
        if (result === undefined && !skew) break;
        result ??= await rpc.request<string>('eth_call', params);
        // Stress: price quotes and feeds read too high, like a bad oracle.
        return ok(id, skew ? skewPriceRead(target.to, target.data ?? target.input, result, skew) : result);
      }
      case 'eth_estimateGas': {
        if (isLatest(params[1] ?? 'latest')) {
          const practice = buildOverrides(readState(cfg.chainId, cfg.account));
          if (Object.keys(practice).length) {
            const merged = mergeOverrides(practice, params[2]);
            return ok(id, await rpc.request('eth_estimateGas', [params[0], params[1] ?? 'latest', merged]));
          }
        }
        break;
      }
      case 'eth_fillTransaction': {
        // Wallet libraries (viem) ask the node to fill nonce, gas and fees. The
        // real node knows nothing about practice balances, so answer it here.
        const tx = params[0] as Record<string, unknown> | undefined;
        if (!tx || typeof tx !== 'object' || lower(String(tx.from ?? '')) !== account) break;
        return ok(id, await fillTransaction(engine, tx));
      }
      case 'stuntman_status': {
        const state = readState(cfg.chainId, cfg.account);
        return ok(id, {
          practicing: true,
          account: checksum(cfg.account),
          chainId: cfg.chainId,
          upstream: cfg.rpcUrl,
          simulation: describeCapabilities(engine.caps),
          takes: state.takeCount,
        });
      }
      case 'stuntman_limits':
        return ok(id, (inMemory() ? cfg.limits : (loadConfig()?.limits ?? cfg.limits)) ?? null);
      case 'stuntman_set_limits': {
        if (inMemory()) return fail(id, -32601, 'stuntman_set_limits is handled by the witness.');
        try {
          const limits = normalizeLimits(params[0]);
          const saved = loadConfig() ?? cfg;
          saved.limits = limits;
          saveConfig(saved);
          cfg.limits = limits;
          return ok(id, limits);
        } catch (err) {
          return fail(id, -32602, (err as Error).message);
        }
      }
      case 'stuntman_scorecard': {
        const takes = readTakes();
        const state = readState(cfg.chainId, cfg.account);
        const tokens = [...takes.flatMap((t) => t.changes), ...(state.funds ?? [])];
        // Prices come straight from the chain, never through stress settings.
        const prices = await priceTokens(<T>(m: string, p: unknown[] = []) => engine.rpc.request<T>(m, p), tokens);
        return ok(id, scoreTakes(takes.map(asScored), prices, state.funds ?? []));
      }
      case 'stuntman_takes': {
        const limit = Math.max(1, Math.min(500, Number(params[0] ?? 50)));
        return ok(id, readTakes().slice(-limit).reverse());
      }
      case 'stuntman_balances': {
        const rows = await balances(engine);
        return ok(
          id,
          rows.map((r) => ({ token: r.token, symbol: r.symbol, balance: r.balance.toString(), formatted: fmt(r.balance, r.decimals), practice: r.practice })),
        );
      }
      default:
        if (BLOCKED_SEND_PATTERN.test(method)) {
          return fail(id, -32601, `${method} is blocked in practice mode, so nothing was sent. Stuntman never forwards sends or signatures to the real chain.`);
        }
    }
    // Plain passthrough for everything else (reads, chain info, logs).
    const upstream = (await rpc.raw({ jsonrpc: '2.0', id, method, params: req.params ?? [] })) as JsonRpcResponse;
    return upstream && typeof upstream === 'object' ? { ...upstream, id } : fail(id, -32603, 'empty upstream response');
  } catch (err) {
    if (err instanceof TakeRejected) {
      opts.onTake?.(err.take);
      return fail(id, err.code, err.message);
    }
    if (err instanceof RpcError) return fail(id, err.code, err.message, err.data);
    opts.onError?.(`${method}: ${(err as Error).message}`);
    return fail(id, -32603, (err as Error).message);
  }
}

const LOCAL_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;
const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;

/** An adapter's saved state on this machine: ~/.stuntman/partners/<id>.json. */
function localPartnerState(id: string): PartnerState {
  const file = join(stuntmanHome(), 'partners', `${id}.json`);
  return {
    async load<T>(fallback: T): Promise<T> {
      try {
        return JSON.parse(readFileSync(file, 'utf8')) as T;
      } catch {
        return fallback;
      }
    },
    async save(value) {
      mkdirSync(join(file, '..'), { recursive: true });
      writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
    },
  };
}

/** Serves a partner adapter's practice API, mounted at /<id> on the practice RPC. */
function servePartnerRequest(engine: Engine, adapter: PartnerAdapter, req: http.IncomingMessage, res: http.ServerResponse, opts: ProxyOptions): void {
  const chunks: Buffer[] = [];
  let size = 0;
  req.on('data', (c: Buffer) => {
    size += c.length;
    if (size > MAX_BODY) {
      res.writeHead(413).end();
      req.destroy();
      return;
    }
    chunks.push(c);
  });
  req.on('end', async () => {
    const body = chunks.length ? Buffer.concat(chunks).toString('utf8') : undefined;
    try {
      const before = readTakes().length;
      const out = await servePartner(adapter, { kind: 'local', engine, call: engineCall(engine), state: localPartnerState }, partnerRequest(adapter, req.method ?? 'GET', req.url ?? '/', req.headers, body));
      const exposed = out.headers ? { 'access-control-expose-headers': Object.keys(out.headers).join(', ') } : {};
      res.writeHead(out.status, { 'content-type': out.raw?.contentType ?? 'application/json', ...exposed, ...(out.headers ?? {}) });
      res.end(out.raw ? out.raw.text : out.body === undefined ? undefined : JSON.stringify(out.body));
      const takes = readTakes();
      if (takes.length > before) opts.onTake?.(takes[takes.length - 1]);
    } catch (err) {
      opts.onError?.(`${adapter.id}: ${(err as Error).message}`);
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify(adapter.internalError ? adapter.internalError((err as Error).message) : { error: { code: 'internal', message: (err as Error).message } }));
    }
  });
}

export function startProxy(engine: Engine, opts: ProxyOptions): Promise<http.Server> {
  const server = http.createServer((req, res) => {
    // Only local pages may talk to the practice RPC. A random website open in
    // a browser must not be able to write takes into the agent's record, and a
    // DNS-rebound hostname must not reach it either.
    const origin = req.headers.origin;
    if ((origin && !LOCAL_ORIGIN.test(origin)) || !LOCAL_HOST.test(req.headers.host ?? '')) {
      if (!opts.host || opts.host === '127.0.0.1' || opts.host === 'localhost' || origin) {
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Stuntman only answers local requests.' } }));
        return;
      }
    }
    if (origin) {
      res.setHeader('access-control-allow-origin', origin);
      res.setHeader('vary', 'origin');
      res.setHeader('access-control-allow-headers', ['content-type', 'authorization', ...partners().flatMap((p) => p.corsHeaders ?? [])].join(', '));
      res.setHeader('access-control-allow-methods', 'POST, GET, OPTIONS');
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204).end();
      return;
    }
    const adapter = partnerForPath(req.url ?? '');
    if (adapter && (req.url ?? '').startsWith(`${adapter.mount}/`)) {
      servePartnerRequest(engine, adapter, req, res, opts);
      return;
    }
    const takePage = (req.url ?? '').match(/^\/takes(?:\/(\d+))?\/?(?:\?.*)?$/);
    if (req.method === 'GET' && takePage) {
      const page = renderLocalTakes(checksum(engine.cfg.account), readTakes(), takePage[1] ? Number(takePage[1]) : undefined);
      res.writeHead(page.status, { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'" });
      res.end(page.html);
      return;
    }
    if (req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ name: 'stuntman', practicing: true, account: checksum(engine.cfg.account), chainId: engine.cfg.chainId }));
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405).end();
      return;
    }
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        res.writeHead(413).end();
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', async () => {
      let body: unknown;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(fail(null, -32700, 'parse error')));
        return;
      }
      // Stress: slow answers and a flaky connection, for everything but Stuntman's own methods.
      const stress = loadConfig()?.stress ?? engine.cfg.stress;
      const items = (Array.isArray(body) ? body : [body]) as JsonRpcRequest[];
      if (stress && items.some((r) => !String(r?.method ?? '').startsWith('stuntman_'))) {
        if (stress.latencyMs) await new Promise((r) => setTimeout(r, Math.random() * stress.latencyMs!));
        if (stress.failPct && Math.random() * 100 < stress.failPct) {
          if (Math.random() < 0.5) {
            res.writeHead(503, { 'content-type': 'text/plain' });
            res.end('Service Unavailable (Stuntman stress test: flaky connection)');
          } else {
            const err = (r: JsonRpcRequest) => fail(r?.id ?? null, -32603, 'upstream request failed (Stuntman stress test: flaky connection)');
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify(Array.isArray(body) ? items.map(err) : err(items[0])));
          }
          return;
        }
      }
      let out: unknown;
      if (Array.isArray(body)) {
        // Batches run in order, so a send followed by a read sees its own effect.
        const results: JsonRpcResponse[] = [];
        for (const item of body) results.push(await handle(engine, item as JsonRpcRequest, opts));
        out = results;
      } else {
        out = await handle(engine, body as JsonRpcRequest, opts);
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out));
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port, opts.host ?? '127.0.0.1', () => {
      server.off('error', reject);
      resolve(server);
    });
  });
}

/** The practice RPC as an in-process call, for the CLI and MCP tools. */
export function engineCall(engine: Engine): <T>(method: string, params?: unknown[]) => Promise<T> {
  return async <T>(method: string, params: unknown[] = []) => {
    const out = (await handle(engine, { jsonrpc: '2.0', id: 1, method, params } as never, { port: 0 })) as { result?: T; error?: { code: number; message: string } };
    if (out?.error) throw new RemoteError(out.error.code, out.error.message);
    return out.result as T;
  };
}
