// The upstream client against a node that rate limits like the public
// Robinhood Chain RPC: HTTP 429 for bursts and for batches over 50 calls.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

const { RpcClient, RpcError } = await import('../dist/rpc.js');

let server;
let url;
let limitNext = 0;
let biggestBatch = 0;
let hits = 0;

before(async () => {
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      hits++;
      const payload = JSON.parse(body);
      const list = Array.isArray(payload) ? payload : [payload];
      if (limitNext > 0 || list.length > 50) {
        if (limitNext > 0) limitNext--;
        res.writeHead(429, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: 429, message: 'Too Many Requests' } }));
        return;
      }
      if (Array.isArray(payload)) biggestBatch = Math.max(biggestBatch, payload.length);
      const answer = (r) =>
        r.method === 'boom' ? { jsonrpc: '2.0', id: r.id, error: { code: 3, message: 'execution reverted' } } : { jsonrpc: '2.0', id: r.id, result: `0x${Number(r.params?.[0] ?? 0).toString(16)}` };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(Array.isArray(payload) ? payload.map(answer) : answer(payload)));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${server.address().port}`;
});

after(() => server.close());

describe('rpc client', () => {
  it('retries after HTTP 429', async () => {
    limitNext = 2;
    hits = 0;
    const rpc = new RpcClient(url);
    assert.equal(await rpc.request('echo', [7]), '0x7');
    assert.equal(hits, 3);
  });

  it('gives up with a clear message when the limit does not lift', async () => {
    limitNext = 10;
    const rpc = new RpcClient(url);
    await assert.rejects(rpc.request('echo', [1]), (e) => e instanceof RpcError && /Too Many Requests|rate limiting/.test(e.message));
    limitNext = 0;
  });

  it('splits large batches into chunks the node accepts', async () => {
    biggestBatch = 0;
    const rpc = new RpcClient(url);
    const out = await rpc.batch(Array.from({ length: 120 }, (_, i) => ({ method: 'echo', params: [i] })));
    assert.equal(out.length, 120);
    assert.deepEqual(out.slice(0, 3), ['0x0', '0x1', '0x2']);
    assert.equal(out[119], '0x77');
    assert.ok(biggestBatch <= 32);
  });

  it('keeps per-call errors in place', async () => {
    const rpc = new RpcClient(url);
    const out = await rpc.batch([
      { method: 'echo', params: [1] },
      { method: 'boom' },
      { method: 'echo', params: [3] },
    ]);
    assert.equal(out[0], '0x1');
    assert.ok(out[1] instanceof RpcError);
    assert.equal(out[2], '0x3');
  });
});
