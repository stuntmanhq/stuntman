import { witnessStats } from '../../dist/witness.js';
import { allow, run, witnessEnv } from '../_lib.js';

export default async function handler(req, res) {
  if (!allow(req, res, ['GET'])) return;
  return run(res, () => witnessStats(witnessEnv()), 'public, max-age=30');
}
