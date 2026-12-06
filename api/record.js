// Public records, rendered on the server: /a/<address> and /a/<address>/t/<id> are rewritten here.
import template from '../dist/record-template.js';
import { renderRecordPage } from '../dist/record-page.js';
import { agentRecord, agentTake, witnessAddress, witnessScorecard } from '../dist/witness.js';
import { witnessEnv } from './_lib.js';

const BASE = 'https://stuntmanhq.xyz';

function page(res, status, html, cache) {
  res.setHeader('content-type', 'text/html; charset=utf-8');
  res.setHeader('cache-control', cache);
  res.status(status).send(html);
}

export default async function handler(req, res) {
  const address = String(req.query.address ?? '');
  const take = req.query.take === undefined ? undefined : Number(req.query.take);
  try {
    const env = witnessEnv();
    const valid = /^0x[0-9a-fA-F]{40}$/.test(address);
    const record = valid ? await agentRecord(env, address, 200) : null;
    const one = record && take !== undefined ? await agentTake(env, address, take) : null;
    const scorecard = record && take === undefined ? await witnessScorecard(env, address).catch(() => null) : null;
    const out = renderRecordPage({ template, base: BASE, address, record, takeId: take, take: one, scorecard, currentWitness: witnessAddress(env) });
    // Takes are only ever added: a short shared cache keeps pages fresh and fast.
    page(res, out.status, out.html, out.status === 200 ? 'public, s-maxage=20, stale-while-revalidate=120' : 'public, s-maxage=10');
  } catch (err) {
    console.error(err);
    const out = renderRecordPage({ template, base: BASE, address: '', record: null });
    page(res, 503, out.html.replace('That is not a wallet address.', 'The record could not be loaded right now. Try again in a minute.'), 'no-store');
  }
}
