// Daily settlement, run by Vercel Cron, and the hourly project check (/api/witness/pulse).
// Only callers holding CRON_SECRET may call either.
import { settle } from '../../dist/witness.js';
import { pulse, runScheduled } from '../../dist/explorer.js';
import { allow, run, send, witnessEnv } from '../_lib.js';

export const config = { maxDuration: 300 };

export default async function handler(req, res) {
  if (!allow(req, res, ['GET'])) return;
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.authorization !== `Bearer ${secret}`) return send(res, 401, { error: 'Not allowed.' });
  // Hourly up checks of registered projects, called by the repo's scheduled workflow.
  if (req.query.kind === 'pulse') return run(res, () => pulse(witnessEnv()));
  return run(res, async () => {
    const env = witnessEnv();
    // Stuntman's own test runs and assessments first, so they go into today's root.
    const scheduled = await runScheduled(env, 180_000).catch((err) => ({ error: err.message }));
    return { scheduled, settlement: await settle(env) };
  });
}
