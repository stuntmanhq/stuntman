// Public pages rendered on the server, in one function (Vercel's plan caps the
// number of functions): records (/a/<address>, /a/<address>/t/<id>), the
// leaderboard, record badges (/badge/<address>.svg) and link previews
// (/og/a/<address>.png) are all rewritten here, told apart by ?kind=.
import { Resvg } from '@resvg/resvg-js';
import template from '../dist/record-template.js';
import { badgeStyle, renderBadge, renderLeaderboard, renderProjectBadge, renderRecordPage } from '../dist/record-page.js';
import { recordPreviewSvg } from '../dist/og-image.js';
import { agentRecord, agentTake, leaderboard, witnessAddress, witnessGraduation, witnessScore, witnessScorecard } from '../dist/witness.js';
import { witnessEnv } from './_lib.js';
import { addCacheTag } from '@vercel/functions';
import { partnerById, partners } from '../dist/partners/index.js';
import { renderEmbed, renderPartnersPage } from '../dist/partners-page.js';
import { getArtifact, getEvidence } from '../dist/evidence-store.js';
import { ensureHouse, getProject, listExplorer } from '../dist/explorer.js';
import { waitUntil } from '@vercel/functions';

// New house project files get their first run after the page is sent, so the page stays fast.
const inBackground = (env) => {
  const job = ensureHouse(env).catch((err) => console.error(err));
  try {
    waitUntil(job);
  } catch {
    /* not on Vercel: the job still runs */
  }
};
import { renderEvidencePage, renderExplorerPage, renderProjectPage } from '../dist/evidence-page.js';

const BASE = 'https://stuntmanhq.xyz';
const FONTS = ['archivo.ttf', 'plex-mono-500.ttf', 'plex-sans-400.ttf'].map((f) => new URL(`../assets/og/${f}`, import.meta.url).pathname);

function send(res, status, type, body, cache) {
  res.setHeader('content-type', type);
  res.setHeader('cache-control', cache);
  res.status(status).send(body);
}

const isAddress = (a) => /^0x[0-9a-fA-F]{40}$/.test(a);

/** The scorecard of a witnessed agent, or null when there is none. */
async function scoreOf(env, address) {
  if (!isAddress(address)) return null;
  if (!(await env.kv.cmd('HGET', `w:agent:${address.toLowerCase()}`, 'account'))) return null;
  return witnessScorecard(env, address);
}

async function badge(req, res) {
  const address = String(req.query.address ?? '').replace(/\.svg$/i, '');
  const style = badgeStyle(req.query.style);
  let input = null;
  try {
    const env = witnessEnv();
    input = await scoreOf(env, address);
    if (input && style === 'graduated') input = { ...input, graduated: (await witnessGraduation(env, address))?.valid === true };
  } catch (err) {
    console.error(err);
  }
  send(res, 200, 'image/svg+xml; charset=utf-8', renderBadge(input, style), 'public, s-maxage=300, stale-while-revalidate=3600');
}

// A project's live badge, for its site or README.
async function projectBadge(req, res) {
  const slug = String(req.query.project ?? '');
  let input = null;
  try {
    const view = await getProject(witnessEnv(), slug);
    if (view?.registered && view.score) input = { tier: view.tier.tier, score: view.score.score };
  } catch (err) {
    console.error(err);
  }
  send(res, 200, 'image/svg+xml; charset=utf-8', renderProjectBadge(input), 'public, s-maxage=300, stale-while-revalidate=3600');
}

async function preview(req, res) {
  const address = String(req.query.address ?? '').replace(/\.png$/i, '');
  let scorecard = null;
  try {
    scorecard = await scoreOf(witnessEnv(), address);
  } catch (err) {
    console.error(err);
  }
  const svg = recordPreviewSvg(scorecard ? address : null, scorecard);
  const png = new Resvg(svg, { font: { fontFiles: FONTS, loadSystemFonts: false, defaultFontFamily: 'IBM Plex Sans' }, fitTo: { mode: 'width', value: 1200 } }).render().asPng();
  send(res, 200, 'image/png', Buffer.from(png), 'public, s-maxage=300, stale-while-revalidate=3600');
}

async function board(req, res) {
  let rows = [];
  try {
    rows = await leaderboard(witnessEnv());
  } catch (err) {
    console.error(err);
  }
  const out = renderLeaderboard(template, BASE, rows);
  send(res, out.status, 'text/html; charset=utf-8', out.html, 'public, s-maxage=60, stale-while-revalidate=300');
}

async function record(req, res) {
  const address = String(req.query.address ?? '');
  const take = req.query.take === undefined ? undefined : Number(req.query.take);
  try {
    const env = witnessEnv();
    const rec = isAddress(address) ? await agentRecord(env, address, 200) : null;
    const one = rec && take !== undefined ? await agentTake(env, address, take) : null;
    const scorecard = rec && take === undefined ? await witnessScorecard(env, address).catch(() => null) : null;
    const grad = rec && take === undefined ? await witnessGraduation(env, address).catch(() => null) : null;
    const graduation = grad ? { valid: grad.valid, reason: grad.reason, expiresAt: grad.statement.expiresAt } : null;
    const agentScore = rec && take === undefined ? await witnessScore(env, address).catch(() => null) : null;
    const out = renderRecordPage({ template, base: BASE, address, record: rec, takeId: take, take: one, scorecard, graduation, agentScore, currentWitness: witnessAddress(env) });
    // Takes are only ever added: a short shared cache keeps pages fresh and fast.
    send(res, out.status, 'text/html; charset=utf-8', out.html, out.status === 200 ? 'public, s-maxage=20, stale-while-revalidate=120' : 'public, s-maxage=10');
  } catch (err) {
    console.error(err);
    const out = renderRecordPage({ template, base: BASE, address: '', record: null });
    send(res, 503, 'text/html; charset=utf-8', out.html.replace('That is not a wallet address.', 'The record could not be loaded right now. Try again in a minute.'), 'no-store');
  }
}

function partnersPage(req, res) {
  const out = renderPartnersPage(template, BASE, partners());
  send(res, out.status, 'text/html; charset=utf-8', out.html, 'public, s-maxage=300, stale-while-revalidate=3600');
}

async function embed(req, res) {
  const adapter = partnerById(String(req.query.partner ?? ''));
  const flow = adapter?.embed ? await adapter.embed().catch((err) => (console.error(err), null)) : null;
  const out = renderEmbed(adapter, flow, String(req.query.theme ?? 'dark'));
  // The flow carries a short-lived Bull quote: cache it briefly.
  send(res, out.status, 'text/html; charset=utf-8', out.html, out.status === 200 ? 'public, s-maxage=60' : 'public, s-maxage=10');
}

const html = (res, out, cache) => send(res, out.status, 'text/html; charset=utf-8', out.html, out.status === 200 ? cache : 'public, s-maxage=10');

async function evidencePage(req, res) {
  const root = String(req.query.root ?? '').toLowerCase();
  try {
    html(res, renderEvidencePage(template, BASE, root, await getEvidence(witnessEnv(), root)), 'public, s-maxage=60, stale-while-revalidate=300');
  } catch (err) {
    console.error(err);
    send(res, 503, 'text/plain; charset=utf-8', 'The evidence archive could not be read right now. Try again in a minute.', 'no-store');
  }
}

// Published bytes are served as data only, never as a page.
const SAFE_TYPES = new Set(['image/png', 'application/json', 'text/plain']);

async function artifact(req, res) {
  try {
    const a = await getArtifact(witnessEnv(), String(req.query.root ?? '').toLowerCase(), Number(req.query.index));
    if (!a) return send(res, 404, 'text/plain; charset=utf-8', 'No stored artifact here.', 'public, s-maxage=60');
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('content-security-policy', "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'");
    const type = SAFE_TYPES.has(a.type) ? (a.type === 'image/png' ? a.type : `${a.type}; charset=utf-8`) : 'application/octet-stream';
    if (!SAFE_TYPES.has(a.type)) res.setHeader('content-disposition', `attachment; filename="${a.name.replace(/[^\w.-]/g, '_')}"`);
    send(res, 200, type, Buffer.from(a.bytes), 'public, s-maxage=86400, immutable');
  } catch (err) {
    console.error(err);
    send(res, 503, 'text/plain; charset=utf-8', 'The evidence archive could not be read right now.', 'no-store');
  }
}

// Project pages are tagged so a claim can clear the cached copy at once.
const tag = async (t) => {
  try {
    await addCacheTag(t);
  } catch (err) {
    console.error('cache tag', err?.message ?? err);
  }
};

async function projectPage(req, res) {
  const slug = String(req.query.project ?? '');
  try {
    const env = witnessEnv();
    inBackground(env);
    await tag([`project-${slug}`, 'projects']);
    html(res, renderProjectPage(template, BASE, slug, await getProject(env, slug)), 'public, s-maxage=30, stale-while-revalidate=86400');
  } catch (err) {
    console.error(err);
    send(res, 503, 'text/plain; charset=utf-8', 'Projects could not be read right now. Try again in a minute.', 'no-store');
  }
}

async function projectsPage(req, res) {
  let rows = [];
  try {
    const env = witnessEnv();
    // New project files from a deploy get their first run on the first view after it.
    inBackground(env);
    await tag('projects');
    rows = await listExplorer(env);
  } catch (err) {
    console.error(err);
  }
  html(res, renderExplorerPage(template, BASE, rows), 'public, s-maxage=30, stale-while-revalidate=86400');
}

// A first view after a deploy can run new projects' first tests.
export const config = { maxDuration: 120 };

export default async function handler(req, res) {
  const kind = String(req.query.kind ?? 'record');
  if (kind === 'partners') return partnersPage(req, res);
  if (kind === 'embed') return embed(req, res);
  if (kind === 'badge') return badge(req, res);
  if (kind === 'project-badge') return projectBadge(req, res);
  if (kind === 'og') return preview(req, res);
  if (kind === 'leaderboard') return board(req, res);
  if (kind === 'evidence') return evidencePage(req, res);
  if (kind === 'artifact') return artifact(req, res);
  if (kind === 'project') return projectPage(req, res);
  if (kind === 'projects') return projectsPage(req, res);
  return record(req, res);
}
