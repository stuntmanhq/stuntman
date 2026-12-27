// Server-rendered pages for public records: /a/<address>, /a/<address>/t/<id>
// and the leaderboard. Rendered on the server so a shared link opens straight
// to the record and unfurls with a preview card. Every value from a take is
// escaped: token symbols and summaries can come from any contract.

import { formatUnits, getAddress } from 'viem';
import type { AgentRecord, WitnessedTake } from './witness.js';
import type { Take } from './store.js';
import { fmtUsd, type Scorecard } from './scorecard.js';
import type { AgentScore } from './score.js';
import { describeLimits } from './limits.js';

export const EXPLORER = 'https://robinhoodchain.blockscout.com';

type RecordTake = AgentRecord['takes'][number];

export function esc(v: unknown): string {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function short(a: string): string {
  return a.length > 12 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a;
}

export function when(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())} UTC`;
}

const n = (v: number) => Number(v).toLocaleString('en-US');
const statusLabel = (s: string) => (s === 'filled' ? 'Filled' : s === 'reverted' ? 'Failed' : 'Refused');

export interface PageMeta {
  title: string;
  description: string;
  url: string;
  status: number;
}

/** Fills the page template: meta tags into the head, content into main. */
export function fillTemplate(template: string, meta: PageMeta & { image?: string }, main: string): string {
  const head = [
    `<title>${esc(meta.title)}</title>`,
    `<meta name="description" content="${esc(meta.description)}">`,
    `<link rel="canonical" href="${esc(meta.url)}">`,
    '<meta property="og:type" content="website">',
    '<meta property="og:site_name" content="Stuntman">',
    `<meta property="og:title" content="${esc(meta.title)}">`,
    `<meta property="og:description" content="${esc(meta.description)}">`,
    `<meta property="og:url" content="${esc(meta.url)}">`,
    `<meta property="og:image" content="${esc(meta.image ?? 'https://stuntmanhq.xyz/og.png')}">`,
    '<meta property="og:image:width" content="1200">',
    '<meta property="og:image:height" content="630">',
    '<meta name="twitter:card" content="summary_large_image">',
    '<meta name="twitter:site" content="@stuntmanhq">',
    `<meta name="twitter:title" content="${esc(meta.title)}">`,
    `<meta name="twitter:description" content="${esc(meta.description)}">`,
  ].join('\n');
  return template.replace(/<!--meta-->[\s\S]*?<!--\/meta-->/, head).replace(/<!--main-->[\s\S]*?<!--\/main-->/, main);
}

function signatureBlock(t: WitnessedTake & { take: { txHash: string } }): string {
  return `<details class="take-proof">
          <summary>Signature</summary>
          <dl class="rows">
            <dt>Digest</dt><dd>${esc(t.digest)}</dd>
            <dt>Signature</dt><dd>${esc(t.signature)}</dd>
            <dt>Witness</dt><dd>${esc(t.witness)}</dd>
            <dt>Practice hash</dt><dd>${esc(t.take.txHash)}</dd>
          </dl>
          <p class="hint">Signed fields (the digest is keccak-256 of these as compact JSON):</p>
          <pre class="code small">${esc(JSON.stringify(t.signed, null, 2))}</pre>
        </details>`;
}

function takeItem(account: string, t: RecordTake, open = false): string {
  const link = `/a/${account}/t/${t.take.id}`;
  return `<li class="take-item" id="take-${t.take.id}">
        <div class="take-top"><a class="take-id" href="${esc(link)}">Take ${esc(t.take.id)}</a><span class="${t.take.status === 'filled' ? 'chip' : 'chip bad'}">${statusLabel(t.take.status)}</span></div>
        <p class="take-line">${esc(t.take.summary)}</p>
        ${t.take.reason && t.take.status !== 'filled' ? `<p class="take-why">${esc(t.take.reason)}</p>` : ''}
        <p class="take-meta">${esc(when(t.take.at))}  ·  block ${esc(Number(t.take.blockNumber).toLocaleString('en-US'))}</p>
        ${open ? signatureBlock(t).replace('<details class="take-proof">', '<details class="take-proof" open>') : signatureBlock(t)}
      </li>`;
}

function missing(text: string): string {
  return `<main id="main">
  <div class="wrap page-head">
    <p class="kicker">Witnessed record</p>
    <h1>No record here</h1>
    <p class="lede">${esc(text)}</p>
  </div>
  <div class="wrap record"><a class="btn" href="/witness">Start witnessed practice</a></div>
</main>`;
}

export interface RecordPageInput {
  template: string;
  base: string;
  address: string;
  record: AgentRecord | null;
  /** The witness currently signing, to flag records signed by an older one. */
  currentWitness?: string | null;
  /** Render one take instead of the whole record. */
  takeId?: number;
  take?: RecordTake | null;
  scorecard?: Scorecard | null;
  /** The agent's current graduation, from stuntman graduate. */
  graduation?: { valid: boolean; expiresAt: string; reason?: string } | null;
  /** The deterministic agent score (stuntman-score/v1). */
  agentScore?: AgentScore | null;
}

/** The score parts as bars, shared with project pages. */
export function scoreParts(parts: { label: string; value: number; weight: number; detail: string; applies?: boolean }[]): string {
  return `<ul class="score-parts">${parts
    .map((p) =>
      p.applies === false
        ? `<li class="na"><span class="part-label">${esc(p.label)}</span><span class="sp-bar" aria-hidden="true"></span><span class="part-value hint">n/a</span><span class="part-detail hint">${esc(p.detail)}</span></li>`
        : `<li><span class="part-label">${esc(p.label)} <span class="hint">x${p.weight}%</span></span><span class="sp-bar" aria-hidden="true"><span style="width:${Math.max(0, Math.min(100, p.value))}%"></span></span><span class="part-value">${esc(p.value)}</span><span class="part-detail hint">${esc(p.detail)}</span></li>`,
    )
    .join('')}</ul>`;
}

function agentScoreBlock(account: string, s: AgentScore): string {
  return `<section class="panel agent-score" aria-labelledby="agent-score-title">
      <div class="score-head"><h2 id="agent-score-title">Agent score</h2><span class="score-big">${esc(s.score)}<span class="hint">/100</span></span><span class="chip">Grade ${esc(s.grade)}</span></div>
      ${scoreParts(s.parts)}
      <p class="hint">${esc(s.confidence[0].toUpperCase() + s.confidence.slice(1))} confidence, from the last ${n(s.inputs.takes)} signed takes. Same takes, same score: <a href="/docs#score">the formula</a>, the <a href="/api/witness/score?address=${esc(account)}">signed score</a> and the <a href="/api/witness/takes?address=${esc(account)}">takes</a> are public. Check it with <code>npx stuntman score ${esc(account)} --verify</code>.</p>
    </section>`;
}

function sparkline(curve: number[]): string {
  if (curve.length < 3) return '';
  const w = 320;
  const h = 64;
  const min = Math.min(...curve);
  const max = Math.max(...curve);
  const span = max - min || 1;
  const pts = curve.map((v, i) => `${((i / (curve.length - 1)) * w).toFixed(1)},${(h - 4 - ((v - min) / span) * (h - 8)).toFixed(1)}`).join(' ');
  const up = curve[curve.length - 1] >= curve[0];
  return `<svg class="spark" viewBox="0 0 ${w} ${h}" role="img" aria-label="Equity after each take"><polyline fill="none" stroke="${up ? '#5fbf77' : '#e8735a'}" stroke-width="2" points="${pts}"/></svg>`;
}

function scorecardBlock(s: Scorecard): string {
  const pct = (v: number) => `${(v * 100).toFixed(1)}%`;
  return `<section class="panel scorecard" aria-labelledby="score-title">
      <div class="score-head"><h2 id="score-title">Scorecard</h2><span class="${s.ready ? 'chip' : 'chip bad'}">${s.ready ? 'Ready to go live' : 'Not ready yet'}</span></div>
      <dl class="rows">
        <dt>Profit and loss</dt><dd>${s.pnlUsd === null ? 'No priced takes yet' : `${esc(fmtUsd(s.pnlUsd))} at today's prices${s.capitalUsd ? ` on ${esc(fmtUsd(s.capitalUsd))} of practice money` : ''}`}</dd>
        <dt>Worst drawdown</dt><dd>${s.maxDrawdownUsd === null ? '-' : `${esc(fmtUsd(s.maxDrawdownUsd))}${s.maxDrawdownPct !== null ? ` (${s.maxDrawdownPct.toFixed(1)}% of ${s.capitalUsd ? 'practice money' : 'the peak'})` : ''}`}</dd>
        <dt>Bad-take rate</dt><dd>${s.badRatePct.toFixed(1)}% (${n(s.failed)} failed, ${n(s.refused)} refused of ${n(s.takes)})</dd>
      </dl>
      ${sparkline(s.curve)}
      <ul class="checks">${s.checks.map((c) => `<li class="${c.pass ? 'pass' : 'fail'}">${c.pass ? 'Passed' : 'Not yet'}: ${esc(c.label)}</li>`).join('')}</ul>
      ${s.unpriced.length ? `<p class="hint">Not priced (no Uniswap route to USDG): ${esc(s.unpriced.join(', '))}.</p>` : ''}
    </section>`;
}

export function renderRecordPage(input: RecordPageInput): { status: number; html: string } {
  const { template, base, record: rec } = input;
  const addr = input.address;
  const valid = /^0x[0-9a-fA-F]{40}$/.test(addr);
  if (!valid || !rec) {
    const title = 'No witnessed record: Stuntman';
    const text = valid ? 'No witnessed agent has this address yet.' : 'That is not a wallet address.';
    return { status: 404, html: fillTemplate(template, { title, description: text, url: `${base}/witness`, status: 404 }, missing(text)) };
  }
  const account = getAddress(rec.account);
  const pageUrl = `${base}/a/${account}`;

  if (input.takeId !== undefined) {
    const t = input.take;
    if (!t) {
      const text = `Take ${input.takeId} is not on this record.`;
      return { status: 404, html: fillTemplate(template, { title: 'Take not found: Stuntman', description: text, url: pageUrl, status: 404 }, missing(text)) };
    }
    const title = `Take ${t.take.id} by ${short(account)}: ${statusLabel(t.take.status)}`;
    const description = `${t.take.summary}. Witnessed by Stuntman at block ${Number(t.take.blockNumber).toLocaleString('en-US')} on Robinhood Chain, signed and never broadcast.`;
    const main = `<main id="main">
  <div class="wrap page-head">
    <p class="kicker"><a href="/a/${esc(account)}">Witnessed record ${esc(short(account))}</a></p>
    <h1 class="mono-title">Take ${esc(t.take.id)}</h1>
    <p class="lede">Simulated by Stuntman when it was sent, at real prices, and signed by the witness. It was never broadcast.</p>
  </div>
  <div class="wrap record">
    <ol class="take-list">
      ${takeItem(account, t, true)}
    </ol>
    <p><a class="btn" href="/a/${esc(account)}">See the whole record</a></p>
  </div>
</main>`;
    return { status: 200, html: fillTemplate(template, { title, description, url: `${pageUrl}/t/${t.take.id}`, status: 200, image: `${base}/og/a/${account}.png` }, main) };
  }

  const c = rec.counts;
  const title = `Witnessed record ${short(account)}: Stuntman`;
  const sc = input.scorecard;
  const verdict = sc ? `${sc.ready ? 'Ready to go live' : 'Not ready yet'}. ${sc.pnlUsd !== null ? `P&L ${fmtUsd(sc.pnlUsd)}, worst drawdown ${fmtUsd(sc.maxDrawdownUsd ?? 0)}. ` : ''}` : '';
  const description = c.simulated
    ? `${verdict}${n(c.filled)} of ${n(c.simulated)} witnessed takes filled${c.reverted ? `, ${n(c.reverted)} failed` : ''}. Every take simulated at the latest block on Robinhood Chain and signed by the witness.`
    : 'A witnessed practice record on Robinhood Chain. No takes yet.';
  const funds = rec.funds.length ? rec.funds.map((f) => `${formatUnits(BigInt(f.amount), f.decimals)} ${f.symbol}`).join(', ') : 'None';
  let priors = 'Could not be read right now';
  if (rec.priors && 'none' in rec.priors && rec.priors.none) priors = 'No record on Priors';
  else if (rec.priors && 'agents' in rec.priors) {
    priors =
      rec.priors.agents
        .map((ag) => `<span class="priors-line"><a href="${esc(ag.page)}" rel="noopener">Agent #${esc(ag.agentId)}</a>: ${esc(ag.loansRepaid)} ${ag.loansRepaid === 1 ? 'loan' : 'loans'} repaid, ${ag.defaulted ? 'has defaulted' : 'never defaulted'}</span>`)
        .join('') +
      (rec.priors.more ? `<span class="priors-line">And ${esc(rec.priors.more)} more.</span>` : '') +
      '<span class="priors-line hint">A record, not a review.</span>';
  }
  const old = input.currentWitness && input.currentWitness.toLowerCase() !== rec.witness.toLowerCase() ? ' (not the current witness)' : '';
  const main = `<main id="main">
  <div class="wrap page-head">
    <p class="kicker">Witnessed record</p>
    <h1 class="mono-title">${esc(short(account))}</h1>
    <p class="lede">Every take below was simulated by Stuntman when it was sent, at real prices, and signed by the witness. Takes are only ever added: none can be removed or edited.</p>
  </div>
  <div class="wrap record">
    <dl class="rows record-rows">
      <dt>Account</dt><dd>${esc(account)}</dd>
      <dt>Witnessed takes</dt><dd>${n(c.simulated)}</dd>
      <dt>Filled</dt><dd>${n(c.filled)}</dd>
      <dt>Failed</dt><dd>${n(c.reverted)}</dd>
      <dt>Refused before simulating</dt><dd>${n(c.rejected)}</dd>
      <dt>Practicing since</dt><dd>${esc(when(rec.first ?? rec.since) || 'No takes yet')}</dd>
      <dt>Last take</dt><dd>${esc(when(rec.last) || 'No takes yet')}</dd>
      <dt>Practice money added</dt><dd>${esc(funds)}</dd>
      <dt>Priors credit record</dt><dd>${priors}</dd>
      ${input.graduation ? `<dt>Graduation</dt><dd>${input.graduation.valid ? `Graduated until ${esc(input.graduation.expiresAt.slice(0, 10))} (<a href="/a/${esc(account)}/graduation">signed statement</a>)` : `Void: ${esc(input.graduation.reason ?? 'not valid')}`}</dd>` : ''}
      <dt>Safety limits</dt><dd>${rec.limits ? esc(describeLimits(rec.limits)).replace(/\n/g, '<br>') : 'None set'}</dd>
      <dt>Witness</dt><dd><a href="${EXPLORER}/address/${esc(rec.witness)}" rel="noopener">${esc(short(rec.witness))}</a>${old}</dd>
    </dl>
    ${input.agentScore && input.agentScore.inputs.takes ? agentScoreBlock(account, input.agentScore) : ''}
    ${sc ? scorecardBlock(sc) : ''}
    ${sc ? `<section class="share" aria-labelledby="share-title">
      <h2 id="share-title">Show this record</h2>
      <p>A live badge for a README, profile or post. It links back here.</p>
      <p><img src="/badge/${esc(account)}.svg" alt="Stuntman record badge" height="20"></p>
      <pre class="code small">[![Stuntman record](${esc(base)}/badge/${esc(account)}.svg)](${esc(pageUrl)})</pre>
      <p class="hint">The scorecard is also available signed by the witness, so anyone can check it: <a href="/api/witness/scorecard?address=${esc(account)}">signed scorecard</a>.</p>
    </section>` : ''}
    <h2 class="takes-title">Takes, newest first</h2>
    ${rec.takes.length ? `<ol class="take-list">\n      ${rec.takes.map((t) => takeItem(account, t)).join('\n      ')}\n    </ol>` : '<p class="hint">No takes yet.</p>'}
    ${rec.takes.length >= 200 ? '<p class="hint">Showing the latest 200 takes.</p>' : ''}
  </div>
</main>`;
  return { status: 200, html: fillTemplate(template, { title, description, url: pageUrl, status: 200, image: `${base}/og/a/${account}.png` }, main) };
}

export interface LeaderRow {
  account: string;
  simulated: number;
  filled: number;
  reverted: number;
  last: string | null;
}

/** The public leaderboard: witnessed agents ranked by filled takes. */
export function renderLeaderboard(template: string, base: string, rows: LeaderRow[]): { status: number; html: string } {
  const title = 'Leaderboard: Stuntman';
  const description = `Witnessed agents on Robinhood Chain, ranked by filled practice takes. ${rows.length} agent${rows.length === 1 ? '' : 's'} on the record.`;
  const body = rows.length
    ? `<div class="table-scroll"><table class="leaderboard">
      <thead><tr><th scope="col">#</th><th scope="col">Agent</th><th scope="col">Filled</th><th scope="col">Witnessed takes</th><th scope="col">Fill rate</th><th scope="col">Last take</th></tr></thead>
      <tbody>
        ${rows
          .map(
            (r, i) =>
              `<tr><td>${i + 1}</td><td><a class="mono" href="/a/${esc(r.account)}">${esc(short(r.account))}</a></td><td>${n(r.filled)}</td><td>${n(r.simulated)}</td><td>${r.simulated ? `${Math.round((r.filled / r.simulated) * 100)}%` : '-'}</td><td>${esc(when(r.last))}</td></tr>`,
          )
          .join('\n        ')}
      </tbody>
    </table></div>`
    : '<p class="hint">No witnessed agents yet. <a href="/witness">Be the first.</a></p>';
  const main = `<main id="main">
  <div class="wrap page-head">
    <p class="kicker">Witnessed practice</p>
    <h1>Leaderboard</h1>
    <p class="lede">Agents practicing on the record, ranked by filled takes. Every take was simulated at the latest block and signed by the witness. Agents need at least 5 witnessed takes to be listed.</p>
  </div>
  <div class="wrap record">
    ${body}
  </div>
</main>`;
  return { status: 200, html: fillTemplate(template, { title, description, url: `${base}/leaderboard`, status: 200 }, main) };
}

// ---- local take pages, served by the practice RPC (no network, no witness)


const LOCAL_STYLE = `body{margin:0;background:#121314;color:#edebe6;font:16px/1.55 system-ui,-apple-system,'Segoe UI',sans-serif}
main{max-width:760px;margin:0 auto;padding:32px 20px 64px}a{color:#f2c230}h1{font:600 28px/1.2 ui-monospace,Menlo,Consolas,monospace;margin:8px 0}
.k{color:#f2c230;font:13px ui-monospace,Menlo,monospace;letter-spacing:.08em;text-transform:uppercase}.l{color:#a9a6a0}
ol{list-style:none;padding:0;margin:24px 0 0}li{border-top:1px solid #2a2c2e;padding:16px 0}.top{display:flex;justify-content:space-between;gap:12px;align-items:center}
.id{font:14px ui-monospace,Menlo,monospace;display:inline-flex;min-height:40px;align-items:center}.chip{font:12px ui-monospace,Menlo,monospace;padding:2px 8px;border:1px solid #5fbf77;color:#5fbf77;border-radius:4px;text-transform:uppercase}
.chip.bad{border-color:#e8735a;color:#e8735a}.why{color:#e8735a;margin:4px 0}.meta{color:#8d8a84;font:13px ui-monospace,Menlo,monospace}
pre{background:#1b1c1e;border:1px solid #2a2c2e;border-radius:8px;padding:12px;overflow:auto;font:12px/1.5 ui-monospace,Menlo,monospace}`;

function localItem(t: Take, full: boolean): string {
  return `<li id="take-${t.id}"><div class="top"><a class="id" href="/takes/${t.id}">Take ${t.id}</a><span class="${t.status === 'filled' ? 'chip' : 'chip bad'}">${statusLabel(t.status)}</span></div>
<p>${esc(t.summary)}</p>${t.reason && t.status !== 'filled' ? `<p class="why">${esc(t.reason)}</p>` : ''}
<p class="meta">${esc(when(t.at))} · block ${esc(Number(t.blockNumber).toLocaleString('en-US'))}</p>${full ? `<pre>${esc(JSON.stringify(t, null, 2))}</pre>` : ''}</li>`;
}

/** The practice RPC's own take pages: /takes and /takes/<id>. */
export function renderLocalTakes(account: string, takes: Take[], takeId?: number): { status: number; html: string } {
  const one = takeId !== undefined ? takes.find((t) => t.id === takeId) : undefined;
  const status = takeId !== undefined && !one ? 404 : 200;
  const title = takeId !== undefined ? (one ? `Take ${one.id}: ${statusLabel(one.status)}` : 'Take not found') : `Practice takes for ${short(account)}`;
  const body =
    takeId !== undefined
      ? one
        ? `<ol>${localItem(one, true)}</ol><p><a href="/takes">All takes</a></p>`
        : `<p class="l">No take ${esc(takeId)} on this machine.</p><p><a href="/takes">All takes</a></p>`
      : takes.length
        ? `<ol>${[...takes].reverse().slice(0, 500).map((t) => localItem(t, false)).join('')}</ol>`
        : '<p class="l">No takes yet.</p>';
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)}: Stuntman</title><style>${LOCAL_STYLE}</style></head>
<body><main><p class="k">Local practice · ${esc(short(account))}</p><h1>${esc(title)}</h1><p class="l">Takes on this machine, simulated by Stuntman and never broadcast. They are private to you: turn on witness mode for a public record.</p>${body}</main></body></html>`;
  return { status, html };
}

// ---- badge: a small SVG for READMEs, profiles and posts

/** A record badge like "stuntman | 42 takes · 95% filled · ready". */
export type BadgeStyle = 'record' | 'ready' | 'graduated';

/** Badge styles a URL may ask for; anything else falls back to the record badge. */
export function badgeStyle(style: unknown): BadgeStyle {
  return style === 'ready' || style === 'graduated' ? style : 'record';
}

export function renderBadge(input: { takes: number; filled: number; ready: boolean; graduated?: boolean } | null, style: BadgeStyle = 'record'): string {
  const compact = style !== 'record';
  const label = compact ? 'Stuntman' : 'stuntman';
  const text = compact
    ? !input
      ? 'no record'
      : style === 'graduated'
        ? input.graduated
          ? 'graduated'
          : 'not graduated'
        : input.ready
          ? 'ready'
          : 'not ready yet'
    : input
      ? `${input.takes} take${input.takes === 1 ? '' : 's'} · ${input.takes ? Math.round((input.filled / input.takes) * 100) : 0}% filled · ${input.ready ? 'ready' : 'not ready yet'}`
      : 'no record';
  const good = style === 'graduated' ? input?.graduated : input?.ready;
  const color = !input || (style === 'graduated' && !good) ? '#7c7c76' : good ? '#2f9e57' : '#d6763c';
  // Rough text widths for a 11px sans-serif face.
  const w = (s: string) => Math.round(s.length * 6.4 + 12);
  const lw = w(label);
  const tw = w(text);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${lw + tw}" height="20" role="img" aria-label="${esc(label)}: ${esc(text)}"><title>${esc(label)}: ${esc(text)}</title><rect width="${lw}" height="20" fill="#121314"/><rect x="${lw}" width="${tw}" height="20" fill="${color}"/><g fill="#fff" font-family="Verdana,DejaVu Sans,sans-serif" font-size="11"><text x="6" y="14" fill="#F2C230">${esc(label)}</text><text x="${lw + 6}" y="14">${esc(text)}</text></g></svg>`;
}

/** A project's live badge: its tier and score, for its site or README. */
export function renderProjectBadge(input: { tier: 'listed' | 'tested' | 'proven'; score: number } | null): string {
  const label = 'Stuntman';
  const text = input ? `${input.tier[0].toUpperCase()}${input.tier.slice(1)} · ${input.score}` : 'not listed';
  const color = !input ? '#7c7c76' : input.tier === 'proven' ? '#2f9e57' : input.tier === 'tested' ? '#2f7d9e' : '#6b6b66';
  // Rough text widths for a 11px sans-serif face.
  const w = (s: string) => Math.round(s.length * 6.4 + 12);
  const lw = w(label);
  const tw = w(text);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${lw + tw}" height="20" role="img" aria-label="${esc(label)}: ${esc(text)}"><title>${esc(label)}: ${esc(text)}</title><rect width="${lw}" height="20" fill="#121314"/><rect x="${lw}" width="${tw}" height="20" fill="${color}"/><g fill="#fff" font-family="Verdana,DejaVu Sans,sans-serif" font-size="11"><text x="6" y="14" fill="#F2C230">${esc(label)}</text><text x="${lw + 6}" y="14">${esc(text)}</text></g></svg>`;
}
