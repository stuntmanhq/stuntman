// The public leaderboard, rendered on the server at /leaderboard.
import template from '../dist/record-template.js';
import { renderLeaderboard } from '../dist/record-page.js';
import { leaderboard } from '../dist/witness.js';
import { witnessEnv } from './_lib.js';

export default async function handler(req, res) {
  let rows = [];
  try {
    rows = await leaderboard(witnessEnv());
  } catch (err) {
    console.error(err);
  }
  const out = renderLeaderboard(template, 'https://stuntmanhq.xyz', rows);
  res.setHeader('content-type', 'text/html; charset=utf-8');
  res.setHeader('cache-control', 'public, s-maxage=60, stale-while-revalidate=300');
  res.status(out.status).send(out.html);
}
