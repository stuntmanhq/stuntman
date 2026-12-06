// An agent's scorecard, signed by the witness: GET /api/witness/scorecard?address=0x...
import { signedScorecard } from '../../dist/witness.js';
import { allow, run, witnessEnv } from '../_lib.js';
import { WitnessError } from '../../dist/witness.js';

export default async function handler(req, res) {
  res.setHeader('access-control-allow-origin', '*');
  if (!allow(req, res, ['GET'])) return;
  return run(
    res,
    async () => {
      const out = await signedScorecard(witnessEnv(), String(req.query.address ?? ''));
      if (!out) throw new WitnessError(404, 'No witnessed agent has this address.');
      return out;
    },
    'public, s-maxage=60',
  );
}
