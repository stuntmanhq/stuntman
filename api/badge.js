// A record badge for READMEs and profiles: /badge/<address>.svg is rewritten here.
import { renderBadge } from '../dist/record-page.js';
import { witnessScorecard } from '../dist/witness.js';
import { witnessEnv } from './_lib.js';

export default async function handler(req, res) {
  const address = String(req.query.address ?? '').replace(/\.svg$/i, '');
  let input = null;
  try {
    if (/^0x[0-9a-fA-F]{40}$/.test(address)) {
      const env = witnessEnv();
      const exists = await env.kv.cmd('HGET', `w:agent:${address.toLowerCase()}`, 'account');
      if (exists) input = await witnessScorecard(env, address);
    }
  } catch (err) {
    console.error(err);
  }
  res.setHeader('content-type', 'image/svg+xml; charset=utf-8');
  res.setHeader('cache-control', 'public, s-maxage=300, stale-while-revalidate=3600');
  res.status(200).send(renderBadge(input));
}
