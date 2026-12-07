// Is this agent Stuntman-ready? For marketplaces and listings:
// GET /api/witness/ready?address=0x...&minTakes=25&maxBadRate=10&maxDrawdown=20
// Same checks and defaults as "stuntman scorecard --ci", signed by the witness.
import { WitnessError, witnessReady } from '../../dist/witness.js';
import { allow, run, witnessEnv } from '../_lib.js';

export default async function handler(req, res) {
  res.setHeader('access-control-allow-origin', '*');
  if (!allow(req, res, ['GET'])) return;
  const { address = '', ...query } = req.query ?? {};
  return run(
    res,
    async () => {
      const out = await witnessReady(witnessEnv(), String(address), query);
      if (!out) throw new WitnessError(404, 'No witnessed agent has this address.');
      return out;
    },
    'public, s-maxage=60',
  );
}
