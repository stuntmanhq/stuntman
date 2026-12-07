// A partner's practice API on a witness endpoint: /w/<key>/<partner>/... is
// rewritten here, and the adapter registered for <partner> answers it.
import { WitnessError, witnessPartner } from '../dist/witness.js';
import { partnerById, partners } from '../dist/partners/index.js';
import { send, witnessEnv } from './_lib.js';

export const config = { maxDuration: 60 };

export default async function handler(req, res) {
  const { key, partner, path, ...rest } = req.query;
  const adapter = partnerById(String(partner ?? ''));
  res.setHeader('access-control-allow-origin', '*');
  res.setHeader('access-control-allow-headers', ['content-type', 'authorization', ...partners().flatMap((p) => p.corsHeaders ?? [])].join(', '));
  res.setHeader('access-control-allow-methods', 'GET, POST, PUT, OPTIONS');
  if (req.method === 'OPTIONS') return res.status(204).end();
  const sub = `/${[].concat(path ?? []).join('/')}`.replace(/\/+/g, '/');
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(rest)) for (const one of [].concat(v)) params.append(k, String(one));
  const query = params.toString() ? `?${params}` : '';
  let body;
  if (req.method !== 'GET') body = typeof req.body === 'string' ? req.body : req.body == null ? undefined : JSON.stringify(req.body);
  try {
    const out = await witnessPartner(witnessEnv(), String(key ?? ''), String(partner ?? ''), req.method, `/${partner}${sub}${query}`, req.headers, body);
    for (const [k, v] of Object.entries(out.headers ?? {})) res.setHeader(k, v);
    if (out.headers) res.setHeader('access-control-expose-headers', Object.keys(out.headers).join(', '));
    if (out.raw) {
      res.setHeader('content-type', out.raw.contentType);
      res.setHeader('cache-control', 'no-store');
      return res.status(out.status).send(out.raw.text);
    }
    if (out.body === undefined) return res.status(out.status).end();
    send(res, out.status, out.body);
  } catch (err) {
    const status = err instanceof WitnessError ? err.status : 500;
    const message = status === 500 ? 'Something went wrong on the witness server.' : err.message;
    send(res, status, adapter?.internalError ? adapter.internalError(message) : { error: { code: status === 500 ? 'internal' : 'unavailable', message } });
    if (status === 500) console.error(err);
  }
}
