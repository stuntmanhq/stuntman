// Graduation, in one function (Vercel's plan caps the number of functions):
//   POST /api/witness/graduate  { key, thresholds?, gauntlet? }  signs and stores a 30-day graduation
//   GET  /api/witness/graduation?address=0x...                   the current graduation, if any
import { WitnessError, witnessGraduate, witnessGraduation } from '../../dist/witness.js';
import { allow, body, run, witnessEnv } from '../_lib.js';

export default async function handler(req, res) {
  res.setHeader('access-control-allow-origin', '*');
  if (!allow(req, res, ['GET', 'POST'])) return;
  if (req.method === 'POST') return run(res, () => witnessGraduate(witnessEnv(), body(req)));
  return run(
    res,
    async () => {
      const out = await witnessGraduation(witnessEnv(), String(req.query.address ?? ''));
      if (!out) throw new WitnessError(404, 'No current graduation for this address.');
      return out;
    },
    'public, s-maxage=60',
  );
}
