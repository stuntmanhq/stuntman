import { register } from '../../dist/witness.js';
import { allow, body, run, witnessEnv } from '../_lib.js';

export default async function handler(req, res) {
  if (!allow(req, res, ['POST'])) return;
  return run(res, () => register(witnessEnv(), body(req) ?? {}));
}
