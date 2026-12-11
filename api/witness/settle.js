// Daily settlement, run by Vercel Cron. Only Vercel's cron (holding CRON_SECRET) may call it.
import { settle } from '../../dist/witness.js';
import { runScheduled } from '../../dist/explorer.js';
import { allow, run, send, witnessEnv } from '../_lib.js';

export const config = { maxDuration: 300 };

export default async function handler(req, res) {
  if (!allow(req, res, ['GET'])) return;
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.authorization !== `Bearer ${secret}`) return send(res, 401, { error: 'Not allowed.' });
  return run(res, async () => {
    const env = witnessEnv();
    // Stuntman's own test runs and assessments first, so they go into today's root.
    const scheduled = await runScheduled(env, 180_000).catch((err) => ({ error: err.message }));
    return { scheduled, settlement: await settle(env) };
  });
}
