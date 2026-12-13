// A JSON-RPC client held at one block: every "latest" becomes that block, so a
// test run can be repeated later against the same chain state (as long as the
// node still serves that block's state).
import { RpcClient, type RpcRequest } from './rpc.js';

const pinParams = (params: unknown, block: string): unknown => (Array.isArray(params) ? params.map((p) => (p === 'latest' || p === 'pending' ? block : p)) : params);

function pinOne(method: string, params: unknown, block: string): { method: string; params: unknown } | { fixed: unknown } {
  if (method === 'eth_blockNumber') return { fixed: block };
  return { method, params: pinParams(params, block) };
}

export class PinnedRpc extends RpcClient {
  constructor(
    url: string,
    readonly block: string,
  ) {
    super(url);
  }

  override async request<T = unknown>(method: string, params: unknown[] = []): Promise<T> {
    const p = pinOne(method, params, this.block);
    if ('fixed' in p) return p.fixed as T;
    return super.request<T>(p.method, p.params as unknown[]);
  }

  override async batch(requests: RpcRequest[]): Promise<Array<unknown | import('./rpc.js').RpcError>> {
    return super.batch(requests.map((r) => ({ ...r, params: pinParams(r.params, this.block) as unknown[] })));
  }

  override async raw(payload: unknown): Promise<unknown> {
    const fix = (m: { method?: string; params?: unknown; id?: unknown }) => (m && m.method === 'eth_blockNumber' ? null : { ...m, params: pinParams(m.params, this.block) });
    if (Array.isArray(payload)) return super.raw(payload.map((m) => fix(m) ?? { ...m, method: 'eth_chainId', params: [] }));
    const one = payload as { method?: string; id?: unknown };
    if (one?.method === 'eth_blockNumber') return { jsonrpc: '2.0', id: one.id ?? null, result: this.block };
    return super.raw(fix(one as never));
  }
}
