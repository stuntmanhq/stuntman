// GET /api/witness/config: billing settings. Also serves the x402 sale (rewritten
// from /api/witness/buy), in this function because the plan caps the function count.
import { witnessConfig } from '../../dist/witness.js';
import { buyTakes, saleConfig } from '../../dist/x402-sale.js';
import { allow, run, send, witnessEnv } from '../_lib.js';

async function buy(req, res) {
  res.setHeader('access-control-allow-origin', '*');
  res.setHeader('access-control-allow-headers', 'content-type, payment-signature, x-payment');
  res.setHeader('access-control-expose-headers', 'payment-required, payment-response, x-payment-response');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (!allow(req, res, ['GET', 'POST'])) return;
  try {
    const { kind, ...query } = req.query ?? {};
    const out = await buyTakes(witnessEnv(), saleConfig(), query, req.headers);
    for (const [k, v] of Object.entries(out.headers ?? {})) res.setHeader(k, v);
    send(res, out.status, out.body);
  } catch (err) {
    console.error(err);
    send(res, 500, { error: 'Something went wrong on the witness server. Nothing was paid.' });
  }
}

export default async function handler(req, res) {
  if (req.query?.kind === 'buy') return buy(req, res);
  if (!allow(req, res, ['GET'])) return;
  return run(res, () => witnessConfig(witnessEnv()), 'public, max-age=60');
}
