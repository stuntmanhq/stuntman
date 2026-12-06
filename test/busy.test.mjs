// A rate-limited public node: back off, retry, and say plainly when it stays busy.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { freePort } from './helpers.mjs';

const { RpcClient, BUSY_MESSAGE } = await import('../dist/rpc.js');

async function node(answer) {
  let hits = 0;
  let peak = 0;
  let open = 0;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', async () => {
      open++;
      peak = Math.max(peak, open);
      await new Promise((r) => setTimeout(r, 20));
      open--;
      const [status, json] = answer(++hits, JSON.parse(body));
      res.writeHead(status, { 'content-type': status === 429 ? 'text/plain' : 'application/json' }).end(status === 429 ? 'Too Many Requests' : JSON.stringify(json));
    });
  });
  const port = await freePort();
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${port}`, close: () => server.close(), stats: () => ({ hits, peak }) };
}

describe('a busy chain node', () => {
  it('backs off on HTTP 429 and gets through', async () => {
    const n = await node((hit, req) => (hit <= 2 ? [429] : [200, { jsonrpc: '2.0', id: req.id, result: '0x1237' }]));
    try {
      assert.equal(await new RpcClient(n.url).request('eth_chainId'), '0x1237');
    } finally {
      n.close();
    }
  });

  it('says the node is busy when it stays busy, whether by HTTP status or JSON-RPC error', async () => {
    const a = await node(() => [429]);
    const b = await node((hit, req) => [200, { jsonrpc: '2.0', id: req.id, error: { code: -32005, message: 'Too Many Requests' } }]);
    try {
      await assert.rejects(new RpcClient(a.url).request('eth_chainId'), (e) => e.message === BUSY_MESSAGE);
      await assert.rejects(new RpcClient(b.url).request('eth_chainId'), (e) => e.message === BUSY_MESSAGE);
      assert.match(BUSY_MESSAGE, /public node is busy\. Try again in a few seconds, or set STUNTMAN_RPC_URL to your own node\./);
    } finally {
      a.close();
      b.close();
    }
  });

  it('never has more than four requests in flight to one node', async () => {
    const n = await node((hit, req) => [200, { jsonrpc: '2.0', id: req.id, result: '0x1' }]);
    try {
      const rpc = new RpcClient(n.url);
      await Promise.all(Array.from({ length: 20 }, () => rpc.request('eth_blockNumber')));
      assert.ok(n.stats().peak <= 4, `peak ${n.stats().peak}`);
    } finally {
      n.close();
    }
  });
});
