// An agent's private witness endpoint: /w/<key> is rewritten here.
import { witnessRpc } from '../dist/witness.js';
import { body, run, send, witnessEnv } from './_lib.js';

export const config = { maxDuration: 60 };

export default async function handler(req, res) {
  // Agents run anywhere, so any origin may call; nothing here uses cookies.
  res.setHeader('access-control-allow-origin', '*');
  res.setHeader('access-control-allow-headers', 'content-type');
  res.setHeader('access-control-allow-methods', 'POST, OPTIONS');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return send(res, 405, { error: 'Send JSON-RPC with POST.' });
  const payload = body(req);
  if (payload === null) return send(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } });
  return run(res, () => witnessRpc(witnessEnv(), String(req.query.key ?? ''), payload));
}
