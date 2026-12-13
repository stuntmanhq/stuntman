// GET /api/witness/proof?digest=  where a take or evidence record sits in a daily root.
// Also, in this function because the plan caps the function count:
//   POST /w/<key>/evidence             publish a test run (stuntman test --publish)
//   POST /w/<key>/project              register a project for scheduled testing
//   POST /api/witness/review           an approved reviewer's signed review
//   POST /api/witness/claim            a project's team takes over a project Stuntman added
//   GET  /api/witness/evidence?root=   a published run, its signed record and anchor
//   GET  /api/witness/project?project= a project's runs and score
//   GET  /api/witness/projects         every project
import { WitnessError, proofFor } from '../../dist/witness.js';
import { getEvidence, publishEvidence } from '../../dist/evidence-store.js';
import { claimProject, ensureHouse, getProject, listExplorer, registerProject, submitReview } from '../../dist/explorer.js';
import { allow, body, run, witnessEnv } from '../_lib.js';

// Registering runs the project's first test, so it can take a while.
export const config = { maxDuration: 120 };

export default async function handler(req, res) {
  const kind = String(req.query.kind ?? 'proof');
  if (kind === 'register' && req.method === 'POST') return run(res, () => registerProject(witnessEnv(), String(req.query.key ?? ''), body(req)));
  if (kind === 'review' && req.method === 'POST') return run(res, () => submitReview(witnessEnv(), body(req)));
  if (kind === 'claim' && req.method === 'POST') return run(res, () => claimProject(witnessEnv(), body(req)));
  if (kind === 'evidence' && req.method === 'POST') {
    return run(res, () => publishEvidence(witnessEnv(), String(req.query.key ?? ''), body(req)));
  }
  if (!allow(req, res, ['GET'])) return;
  res.setHeader('access-control-allow-origin', '*');
  if (kind === 'evidence') {
    return run(
      res,
      async () => {
        const ev = await getEvidence(witnessEnv(), String(req.query.root ?? '').toLowerCase());
        if (!ev) throw new WitnessError(404, 'No published run has this root.');
        return ev;
      },
      'public, s-maxage=60',
    );
  }
  if (kind === 'project') {
    return run(
      res,
      async () => {
        const p = await getProject(witnessEnv(), String(req.query.project ?? ''));
        if (!p) throw new WitnessError(404, 'No published runs for this project.');
        return p;
      },
      'public, s-maxage=60',
    );
  }
  if (kind === 'projects')
    return run(
      res,
      async () => {
        const env = witnessEnv();
        await ensureHouse(env).catch(() => []);
        return listExplorer(env);
      },
      'public, s-maxage=15',
    );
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
