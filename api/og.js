// Link preview images for records: /og/a/<address>.png is rewritten here.
import { readFileSync } from 'node:fs';
import { Resvg } from '@resvg/resvg-js';
import { recordPreviewSvg } from '../dist/og-image.js';
import { witnessScorecard } from '../dist/witness.js';
import { witnessEnv } from './_lib.js';

const font = (f) => new URL(`../assets/og/${f}`, import.meta.url).pathname;
const FONTS = ['archivo.ttf', 'plex-mono-500.ttf', 'plex-sans-400.ttf'].map(font);

export default async function handler(req, res) {
  const address = String(req.query.address ?? '').replace(/\.png$/i, '');
  let account = null;
  let scorecard = null;
  try {
    if (/^0x[0-9a-fA-F]{40}$/.test(address)) {
      const env = witnessEnv();
      if (await env.kv.cmd('HGET', `w:agent:${address.toLowerCase()}`, 'account')) {
        account = address;
        scorecard = await witnessScorecard(env, address);
      }
    }
  } catch (err) {
    console.error(err);
  }
  const svg = recordPreviewSvg(account, scorecard);
  const png = new Resvg(svg, { font: { fontFiles: FONTS, loadSystemFonts: false, defaultFontFamily: 'IBM Plex Sans' }, fitTo: { mode: 'width', value: 1200 } }).render().asPng();
  res.setHeader('content-type', 'image/png');
  res.setHeader('cache-control', 'public, s-maxage=300, stale-while-revalidate=3600');
  res.status(200).send(Buffer.from(png));
}
