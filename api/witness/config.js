import { witnessConfig } from '../../dist/witness.js';
import { allow, run, witnessEnv } from '../_lib.js';

export default async function handler(req, res) {
  if (!allow(req, res, ['GET'])) return;
  return run(res, () => witnessConfig(witnessEnv()), 'public, max-age=60');
}
