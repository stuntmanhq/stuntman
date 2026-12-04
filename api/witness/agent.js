import { agentRecord } from '../../dist/witness.js';
import { allow, run, witnessEnv } from '../_lib.js';

export default async function handler(req, res) {
  if (!allow(req, res, ['GET'])) return;
  return run(
    res,
    async () => {
      // A missing record is an ordinary answer, not an error.
      const record = await agentRecord(witnessEnv(), String(req.query.address ?? ''), Number(req.query.limit ?? 50));
      return record ?? { found: false };
    },
    'public, max-age=10',
  );
}
