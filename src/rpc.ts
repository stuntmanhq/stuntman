// Minimal JSON-RPC client for the upstream chain node.

export class RpcError extends Error {
  code: number;
  data: unknown;
  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = 'RpcError';
    this.code = code;
    this.data = data;
  }
}

export interface RpcRequest {
  method: string;
  params?: unknown[];
}

type RpcResponse = {
  jsonrpc: '2.0';
  id: number | string | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
};

const TIMEOUT_MS = 30_000;
const MAX_RETRIES = 6;
/** Requests in flight to one node at a time: bursts are what trip public rate limits. */
const MAX_IN_FLIGHT = 4;
export const BUSY_MESSAGE = "The chain's public node is busy. Try again in a few seconds, or set STUNTMAN_RPC_URL to your own node.";
const BATCH_LIMIT = 32;

function isRateLimitError(parsed: unknown): boolean {
  const err = (parsed as RpcResponse | undefined)?.error;
  if (!err || Array.isArray(parsed)) return false;
  return err.code === 429 || /too many requests|rate limit/i.test(err.message ?? '');
}

export class RpcClient {
  readonly url: string;
  private nextId = 1;
  private inFlight = 0;
  private waiting: (() => void)[] = [];

  constructor(url: string) {
    this.url = url;
  }

  private async post(body: unknown): Promise<unknown> {
    if (this.inFlight >= MAX_IN_FLIGHT) await new Promise<void>((r) => this.waiting.push(r));
    this.inFlight++;
    try {
      return await this.postWithRetry(body);
    } finally {
      this.inFlight--;
      this.waiting.shift()?.();
    }
  }

  private async postWithRetry(body: unknown): Promise<unknown> {
    // Public nodes rate limit. Back off and retry before giving up.
    for (let attempt = 0; ; attempt++) {
      const { status, parsed, retryAfter } = await this.postOnce(body);
      const limited = status === 429 || status === 502 || status === 503 || status === 504 || isRateLimitError(parsed);
      if (!limited || attempt >= MAX_RETRIES) {
        if (limited && !(parsed && typeof parsed === 'object')) {
          throw new RpcError(429, BUSY_MESSAGE);
        }
        return parsed;
      }
      const wait = retryAfter ?? Math.min(8000, 400 * 2 ** attempt) + Math.floor(Math.random() * 250);
      await new Promise((r) => setTimeout(r, wait));
    }
  }

  private async postOnce(body: unknown): Promise<{ status: number; parsed: unknown; retryAfter?: number }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const res = await fetch(this.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const text = await res.text();
      const ra = Number(res.headers.get('retry-after'));
      const retryAfter = Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 10_000) : undefined;
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        if (res.status === 429 || res.status >= 502) return { status: res.status, parsed: undefined, retryAfter };
        throw new RpcError(-32603, `Upstream RPC returned HTTP ${res.status} with a body that is not JSON: ${text.slice(0, 200)}`);
      }
      return { status: res.status, parsed, retryAfter };
    } catch (err) {
      if (err instanceof RpcError) throw err;
      if ((err as Error).name === 'AbortError') {
        throw new RpcError(-32603, `Upstream RPC timed out after ${TIMEOUT_MS / 1000}s (${this.url})`);
      }
      throw new RpcError(-32603, `Could not reach upstream RPC at ${this.url}: ${(err as Error).message}`);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Send one request; throws RpcError when the node answers with an error. */
  async request<T = unknown>(method: string, params: unknown[] = []): Promise<T> {
    const id = this.nextId++;
    const parsed = (await this.post({ jsonrpc: '2.0', id, method, params })) as RpcResponse;
    if (!parsed || typeof parsed !== 'object') {
      throw new RpcError(-32603, 'Upstream RPC returned an empty response');
    }
    if (parsed.error) {
      if (isRateLimitError(parsed)) throw new RpcError(429, BUSY_MESSAGE);
      throw new RpcError(parsed.error.code, parsed.error.message, parsed.error.data);
    }
    return parsed.result as T;
  }

  /**
   * Send many requests in one HTTP batch. Each entry resolves to either a result
   * or an RpcError, in the same order as the requests.
   */
  async batch(requests: RpcRequest[]): Promise<Array<unknown | RpcError>> {
    if (requests.length === 0) return [];
    // Public nodes cap batch size (the Robinhood Chain RPC refuses 100), so
    // large batches go out in chunks.
    if (requests.length > BATCH_LIMIT) {
      const out: Array<unknown | RpcError> = [];
      for (let i = 0; i < requests.length; i += BATCH_LIMIT) out.push(...(await this.batch(requests.slice(i, i + BATCH_LIMIT))));
      return out;
    }
    const base = this.nextId;
    this.nextId += requests.length;
    const body = requests.map((r, i) => ({ jsonrpc: '2.0', id: base + i, method: r.method, params: r.params ?? [] }));
    const parsed = await this.post(body);
    if (!Array.isArray(parsed)) {
      // Some nodes reject batches; fall back to sequential requests.
      const out: Array<unknown | RpcError> = [];
      for (const r of requests) {
        try {
          out.push(await this.request(r.method, r.params ?? []));
        } catch (err) {
          out.push(err instanceof RpcError ? err : new RpcError(-32603, (err as Error).message));
        }
      }
      return out;
    }
    const byId = new Map<number, RpcResponse>();
    for (const item of parsed as RpcResponse[]) {
      if (item && typeof item.id === 'number') byId.set(item.id, item);
    }
    return requests.map((_, i) => {
      const item = byId.get(base + i);
      if (!item) return new RpcError(-32603, 'Missing response in batch');
      if (item.error) return new RpcError(item.error.code, item.error.message, item.error.data);
      return item.result;
    });
  }

  /** Forward a raw JSON-RPC payload untouched (used by the proxy for passthrough). */
  async raw(payload: unknown): Promise<unknown> {
    return this.post(payload);
  }
}
