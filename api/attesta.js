// The Attesta practice API on a witness endpoint: /w/<key>/attesta/v1/... is rewritten here.
import { witnessAttesta } from '../dist/witness.js';
import { send, witnessEnv } from './_lib.js';
import { WitnessError } from '../dist/witness.js';

export const config = { maxDuration: 60 };

export default async function handler(req, res) {
  res.setHeader('access-control-allow-origin', '*');
  res.setHeader('access-control-allow-headers', 'content-type, authorization, idempotency-key');
  res.setHeader('access-control-allow-methods', 'GET, POST, PUT, OPTIONS');
  if (req.method === 'OPTIONS') return res.status(204).end();
  const { key, path, ...rest } = req.query;
  const sub = `/${[].concat(path ?? []).join('/')}`.replace(/\/+/g, '/');
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(rest)) for (const one of [].concat(v)) params.append(k, String(one));
  const query = params.toString() ? `?${params}` : '';
  let body;
  if (req.method !== 'GET') body = typeof req.body === 'string' ? req.body : req.body == null ? undefined : JSON.stringify(req.body);
  try {
    const out = await witnessAttesta(witnessEnv(), String(key ?? ''), req.method, sub, query, req.headers, body);
    send(res, out.status, out.body);
  } catch (err) {
    const status = err instanceof WitnessError ? err.status : 500;
    send(res, status, { error: { code: status === 500 ? 'internal' : 'unavailable', message: status === 500 ? 'Something went wrong on the witness server.' : err.message } });
    if (status === 500) console.error(err);
  }
}
