import { WitnessError, proofFor } from '../../dist/witness.js';
import { allow, run, witnessEnv } from '../_lib.js';

export default async function handler(req, res) {
  if (!allow(req, res, ['GET'])) return;
  return run(
    res,
    async () => {
      const proof = await proofFor(witnessEnv(), String(req.query.digest ?? ''));
      if (!proof) throw new WitnessError(404, 'That take is not in a settlement yet. Settlements run once a day.');
      return proof;
    },
    'public, max-age=300',
  );
}
