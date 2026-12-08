// GET /api/witness/agent?address=  the public record. Also, in this function because
// the plan caps the function count:
//   /api/witness/score?address=   the agent score (stuntman-score/v1), signed
//   /api/witness/takes?address=&from=&limit=   every signed take, for recomputing
import { agentRecord, exportTakes, witnessScore, WitnessError } from '../../dist/witness.js';
import { allow, run, witnessEnv } from '../_lib.js';

export default async function handler(req, res) {
  if (!allow(req, res, ['GET'])) return;
  const kind = String(req.query.kind ?? 'record');
  const address = String(req.query.address ?? '');
  if (kind === 'score' || kind === 'takes') res.setHeader('access-control-allow-origin', '*');
  if (kind === 'score') {
    return run(
      res,
      async () => {
        const out = await witnessScore(witnessEnv(), address);
        if (!out) throw new WitnessError(404, 'No witnessed agent has this address.');
        return out;
      },
      'public, s-maxage=60',
    );
  }
  if (kind === 'takes') return run(res, () => exportTakes(witnessEnv(), address, Number(req.query.from ?? 0), Number(req.query.limit ?? 1000)), 'public, s-maxage=30');
  return run(
    res,
    async () => {
      // A missing record is an ordinary answer, not an error.
      const record = await agentRecord(witnessEnv(), address, Number(req.query.limit ?? 50));
      return record ?? { found: false };
    },
    'public, max-age=10',
  );
}
