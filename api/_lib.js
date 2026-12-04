// Shared helpers for the witness API on Vercel. The logic lives in dist/witness.js.
import { upstashFromEnv } from '../dist/kv.js';
import { WitnessError, witnessEnvFromProcess } from '../dist/witness.js';

export function witnessEnv() {
  const kv = upstashFromEnv();
  if (!kv) throw new WitnessError(503, 'Witnessing is not set up on this server yet.');
  return witnessEnvFromProcess(kv);
}

export function body(req) {
  if (typeof req.body === 'string') {
    try {
      return JSON.parse(req.body);
    } catch {
      return null;
    }
  }
  return req.body ?? null;
}

export function send(res, status, data, cache = 'no-store') {
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', cache);
  res.status(status).send(JSON.stringify(data, (_, v) => (typeof v === 'bigint' ? v.toString() : v)));
}

export async function run(res, fn, cache) {
  try {
    send(res, 200, await fn(), cache);
  } catch (err) {
    const status = err instanceof WitnessError ? err.status : 500;
    send(res, status, { error: status === 500 ? 'Something went wrong on the witness server.' : err.message });
    if (status === 500) console.error(err);
  }
}

export function allow(req, res, methods) {
  if (methods.includes(req.method)) return true;
  res.setHeader('allow', methods.join(', '));
  send(res, 405, { error: `Use ${methods.join(' or ')}.` });
  return false;
}
