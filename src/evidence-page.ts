// Public pages for published test runs: /e/<root> (one run and its evidence),
// /p/<project> (a project's score and runs) and /projects (every project).
import type { getEvidence } from './evidence-store.js';
import { REVIEW_CHECKS, type ExplorerRow, type ProjectView } from './explorer.js';
import type { Severity } from './assess.js';
import type { Tier } from './tiers.js';
import { esc, EXPLORER, fillTemplate, scoreParts, short, when } from './record-page.js';

type Evidence = NonNullable<Awaited<ReturnType<typeof getEvidence>>>;
type Page = { status: number; html: string };

const n = (v: number) => Number(v).toLocaleString('en-US');
const chip = (s: string) => `<span class="${s === 'passed' ? 'chip' : s === 'failed' ? 'chip bad' : 'chip dim'}">${s === 'passed' ? 'Passed' : s === 'failed' ? 'Failed' : 'Skipped'}</span>`;
const kb = (b: number) => (b < 1024 ? `${b} B` : `${(b / 1024).toFixed(1)} KB`);

function missing(template: string, base: string, url: string, title: string, text: string): Page {
  const main = `<main id="main">
  <div class="wrap page-head">
    <p class="kicker">Evidence archive</p>
    <h1>${esc(title)}</h1>
    <p class="lede">${esc(text)}</p>
  </div>
  <div class="wrap record"><a class="btn" href="/explorer">See the explorer</a></div>
</main>`;
  return { status: 404, html: fillTemplate(template, { title: `${title}: Stuntman`, description: text, url: `${base}${url}`, status: 404 }, main) };
}

export function renderEvidencePage(template: string, base: string, root: string, ev: Evidence | null): Page {
  if (!ev) return missing(template, base, `/e/${root}`, 'No run here', 'No published test run has this root.');
  const { record: r, manifest: m } = ev;
  const stored = new Set(r.stored);
  const account = m.account;
  const title = `${m.project} / ${m.suite}: ${r.totals.passed} passed, ${r.totals.failed} failed`;
  const description = `A Stuntman test run of ${m.project}, ${when(m.at)}. Every artifact is hashed into the run root, signed by the witness and anchored on Robinhood Chain.`;
  const steps = m.steps
    .map((s, i) => {
      const files = s.artifacts
        .map((ai) => {
          const a = m.artifacts[ai];
          const name = stored.has(ai) ? `<a href="/e/${esc(m.root)}/a/${ai}">${esc(a.name)}</a>` : `${esc(a.name)} <span class="hint">(hash only)</span>`;
          return `<li>${name} <span class="hint">${kb(a.bytes)}, sha256 ${esc(a.sha256.slice(0, 18))}...</span></li>`;
        })
        .join('');
      const takes = s.takes
        .map((t) => `<li>${account && m.witnessed ? `<a href="/a/${esc(account)}/t/${t.id}">Take ${t.id}</a>` : `Take ${t.id}`}: ${esc(t.status)} <span class="hint mono">${esc(short(t.txHash))}</span></li>`)
        .join('');
      return `<li class="take-item">
        <div class="take-top"><span class="take-id">${i + 1}. ${esc(s.name)}</span>${chip(s.status)}</div>
        <p class="take-meta">${esc(s.type)}${s.pack ? `  ·  ${esc(s.pack)} pack` : ''}${s.scenario ? `  ·  ${esc(s.scenario)} day` : ''}  ·  ${n(s.ms)} ms</p>
        ${s.reason ? `<p class="hint">${esc(s.reason)}</p>` : ''}
        ${s.checks.length ? `<ul class="checks">${s.checks.map((c) => `<li class="${c.pass ? 'pass' : 'fail'}">${c.pass ? 'Passed' : 'Failed'}: ${esc(c.label)}</li>`).join('')}</ul>` : ''}
        ${takes ? `<ul class="ev-list">${takes}</ul>` : ''}
        ${files ? `<ul class="ev-list">${files}</ul>` : ''}
      </li>`;
    })
    .join('\n      ');
  const anchor = ev.anchor.settled
    ? `In settlement ${n(ev.anchor.settlement)} (root ${esc(short(ev.anchor.settlementRoot))})${ev.anchor.txs.length ? `, <a href="${EXPLORER}/tx/${esc(ev.anchor.txs[0])}" rel="noopener">on chain</a>` : ''}`
    : 'Waiting for the next daily settlement';
  const main = `<main id="main">
  <div class="wrap page-head">
    <p class="kicker"><a href="/p/${esc(m.project)}">${esc(m.project)}</a> test run</p>
    <h1>${esc(m.suite)}</h1>
    <p class="lede">${n(r.totals.passed)} passed, ${n(r.totals.failed)} failed${r.totals.skipped ? `, ${n(r.totals.skipped)} skipped` : ''}. Run ${esc(when(m.at))} with ${esc(m.runner)}. Transactions ran in practice and were never broadcast.</p>
  </div>
  <div class="wrap record">
    <dl class="rows record-rows">
      <dt>Run root</dt><dd class="mono">${esc(m.root)}</dd>
      <dt>Published by</dt><dd><a href="/a/${esc(r.publisher)}">${esc(short(r.publisher))}</a></dd>
      <dt>Run by</dt><dd>${r.independent ? 'Stuntman, on its schedule, in a throwaway practice wallet' : r.takes.witnessed ? `The project; ${n(r.takes.checked)} practice takes checked against its witnessed record` : 'The project, in local practice'}</dd>
      ${m.block ? `<dt>Chain block</dt><dd class="mono">${esc(BigInt(m.block).toString())}</dd>` : ''}
      <dt>Witness signature</dt><dd class="mono">${esc(short(ev.signer))}, digest ${esc(short(ev.digest))}</dd>
      <dt>Anchored</dt><dd>${anchor}</dd>
    </dl>
    <h2 class="takes-title">Steps</h2>
    <ol class="take-list">
      ${steps}
    </ol>
    <section class="share">
      <h2>Check it yourself</h2>
      <p>The root is the Merkle root of the manifest and every artifact's keccak-256. Recompute it, and the witness signature and anchor, with:</p>
      <pre class="code small">npx stuntman evidence ${esc(m.root)} --verify</pre>
      ${m.block ? `<p>Repeat its chain steps against the same block (while the node still serves it), with the project's test file:</p>
      <pre class="code small">npx stuntman test --sandbox --block ${esc(BigInt(m.block).toString())}</pre>` : ''}
      <p class="hint">Raw: <a href="/api/witness/evidence?root=${esc(m.root)}">signed record, manifest and proof</a>.</p>
    </section>
  </div>
</main>`;
  return { status: 200, html: fillTemplate(template, { title: `${title}: Stuntman`, description, url: `${base}/e/${m.root}`, status: 200 }, main) };
}

const TIER_LABEL: Record<Tier, string> = { proven: 'Proven', tested: 'Tested', listed: 'Listed' };
// The verified check: a filled mark next to a project's name once its team has claimed the page.
const vcheck = (cls = 'vcheck') =>
  `<svg class="${cls}" viewBox="0 0 20 20" role="img" aria-label="Verified by the team"><title>Verified by the team</title><circle cx="10" cy="10" r="10"/><path d="M5.8 10.4l2.7 2.7 5.7-5.9" fill="none" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
// Rating stars, drawn so they don't depend on a font.
const STAR = 'M10 1.6l2.6 5.3 5.8.8-4.2 4.1 1 5.8L10 14.9l-5.2 2.7 1-5.8L1.6 7.7l5.8-.8z';
const stars = (n: number) =>
  `<span class="stars" role="img" aria-label="${n} out of 5">${[1, 2, 3, 4, 5].map((i) => `<svg viewBox="0 0 20 20" class="${i <= Math.round(n) ? 'on' : ''}" aria-hidden="true"><path d="${STAR}"/></svg>`).join('')}</span>`;
const dayText = (iso: string) => new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
// Older assessments carry earlier wording; show them in today's words.
const findingText = (d: string) => (d === 'No owner or admin found.' ? 'No wallet controls this contract.' : d);
const tierChip = (t: Tier) => `<span class="tier tier-${t}">${TIER_LABEL[t]}</span>`;
const SEV_LABEL: Record<Severity, string> = { ok: 'OK', note: 'Note', warn: 'Warning', risk: 'Risk' };
const sev = (s: Severity) => `<span class="sev sev-${s}">${SEV_LABEL[s]}</span>`;
const track = (runs: boolean[]) =>
  runs.length ? `<span class="track" aria-label="${runs.filter(Boolean).length} of ${runs.length} Stuntman runs passed every step">${runs.map((ok) => `<i class="${ok ? 'ok' : 'no'}"></i>`).join('')}</span>` : '<span class="hint">No Stuntman runs yet</span>';

const pctText = (x: number) => `${(x * 100).toFixed(x >= 0.9995 ? 0 : 1)}%`;

export function renderProjectPage(template: string, base: string, slug: string, p: ProjectView | null): Page {
  if (!p) return missing(template, base, `/p/${slug}`, 'No project here', 'No project is registered or published under this name.');
  const reqs = (tier: 'tested' | 'proven') =>
    p.tier.requirements
      .filter((r) => r.tier === tier)
      .map((r) => `<li class="${r.met ? 'pass' : 'fail'}"><span class="req-mark">${r.met ? 'Met' : 'Not yet'}</span><div><span class="req-label">${esc(r.label)}</span><span class="hint">${esc(r.detail)}</span></div></li>`)
      .join('');
  const own = p.runs.filter((r) => r.independent && !r.void);
  const runs = p.runs
    .slice(0, 30)
    .map((r) => `<tr${r.void ? ' class="void"' : ''}><td><a class="mono" href="/e/${esc(r.root)}">${esc(r.root.slice(0, 12))}...</a>${r.void ? `<span class="row-desc hint">Void: ${esc(r.void)}</span>` : ''}</td><td>${r.independent ? 'Stuntman' : 'Project'}</td><td>${n(r.passed)}</td><td>${n(r.failed)}${r.waived ? ` <span class="hint">(${n(r.waived)} waived)</span>` : ''}</td><td>${esc(when(r.at))}</td></tr>`)
    .join('\n        ');
  const a = p.assessment;
  const recentChanges = p.changes.filter((c) => Date.now() - Date.parse(c.at) < 90 * 86400_000);
  const changeText = (c: (typeof p.changes)[number]) =>
    `${esc(when(c.at))}: ${c.what === 'code' ? 'the code of' : c.what === 'implementation' ? 'the code behind the proxy' : 'control of'} <span class="mono">${esc(short(c.contract))}</span> changed${c.to && c.what !== 'code' ? ` (now ${esc(short(c.to))})` : ''}.`;
  const safety = a
    ? `${recentChanges.length ? `<div class="alert"><strong>Changed recently.</strong><ul>${recentChanges.map((c) => `<li>${changeText(c)}</li>`).join('')}</ul></div>` : ''}
      ${a.record.contracts
        .map(
          (c) => `<div class="contract"><p class="mono"><a href="${EXPLORER}/address/${esc(c.address)}" rel="noopener">${esc(c.address)}</a></p>
        <ul class="findings">${c.findings.map((f) => `<li>${sev(f.severity)} ${esc(findingText(f.detail))}</li>`).join('')}</ul></div>`,
        )
        .join('\n      ')}
      <p class="hint">Assessed ${esc(when(a.record.at))}. Signed and anchored on chain.</p>`
    : `<p class="hint">${p.registered ? 'No contracts listed.' : 'Not assessed yet.'}</p>`;
  const community = p.community ?? { reviews: [], average: null, feeUsd: 0 };
  const reviews = p.reviews.length
    ? `<ol class="take-list">${p.reviews
        .map(
          (r) => `<li class="take-item">
        <div class="take-top"><span class="take-id">${esc(short(r.statement.reviewer))}</span><span class="${r.statement.verdict === 'pass' ? 'chip' : 'chip bad'}">${r.statement.verdict === 'pass' ? 'Passes' : 'Concerns'}</span></div>
        <p>${esc(r.statement.text)}</p>
        ${r.statement.checked?.length ? `<p class="hint">Checked: ${r.statement.checked.map((c) => esc((REVIEW_CHECKS as Record<string, string>)[c] ?? c)).join('; ')}.</p>` : ''}
        ${r.statement.unverified ? `<p class="hint">Could not verify: ${esc(r.statement.unverified)}</p>` : ''}
        <p class="hint">${esc(when(r.statement.at))}, about ${r.statement.refs.map((x) => `<a class="mono" href="/e/${esc(x)}">${esc(x.slice(0, 10))}...</a>`).join(', ')}</p>
      </li>`,
        )
        .join('')}</ol>`
    : '<p class="hint">No reviews yet.</p>';
  const up = p.uptime;
  const stats = `<dl class="stats">
      <div><dt>Score</dt><dd>${p.score ? `${esc(p.score.score)}<span class="hint">/100</span>` : '<span class="hint">Pending</span>'}</dd></div>
      <div><dt>Uptime, 30 days</dt><dd>${up ? `${pctText(up.up / up.checks)} <span class="hint">of ${n(up.checks)} checks</span>` : '<span class="hint">Pending</span>'}</dd></div>
      <div><dt>Safety</dt><dd>${a ? sev(a.record.worst) : '<span class="hint">Pending</span>'}</dd></div>
      <div><dt>Reviews</dt><dd>${n(p.reviews.length)}</dd></div>
    </dl>`;
  const main = `<main id="main">
  <div class="wrap page-head">
    <p class="kicker"><a href="/explorer">Explorer</a></p>
    <h1>${esc(p.name)}${p.claimed ? ` ${vcheck()}` : ''} ${tierChip(p.tier.tier)}</h1>
    <p class="lede">${p.description ? esc(p.description) : 'A project in the Stuntman explorer.'}${p.url ? ` <a href="${esc(p.url)}" rel="noopener nofollow">${esc(p.url.replace(/^https:\/\//, ''))}</a>` : ''}</p>
    ${
      p.addedByStuntman
        ? `<p class="added-note">Added by Stuntman and tested through public pages, APIs and contracts.${p.url ? ' Your project? <a href="#claim">Claim this page</a>.' : ''}</p>`
        : p.claimed
          ? `<p class="verified-line" title="Claimed by ${esc(p.claimed.by)}">${vcheck('vcheck small')}<span>Verified by the team${
              p.claimed.method === 'website' && p.claimed.site
                ? ` at ${esc(new URL(p.claimed.site).host.replace(/^www\./, ''))}`
                : p.claimed.contract
                  ? ` that controls <span class="mono">${esc(short(p.claimed.contract))}</span>`
                  : ''
            } on ${esc(dayText(p.claimed.at))}</span></p>`
          : ''
    }
  </div>
  <div class="wrap record proj">
    ${stats}
    <section aria-labelledby="tier-title">
      <h2 id="tier-title">Status</h2>
      <h3 class="req-head">Tested</h3>
      <ul class="reqs">${reqs('tested')}</ul>
      <h3 class="req-head">Proven</h3>
      <ul class="reqs">${reqs('proven')}</ul>
      ${p.status ? `<p class="hint">${esc(when(p.status.at))}: ${esc(p.status.note)}</p>` : ''}
      ${(p.waivers ?? []).map((w) => `<p class="added-note">Waived until ${esc(w.until)}: ${esc(w.check)}. ${esc(w.reason)}</p>`).join('')}
    </section>
    ${
      p.score
        ? `<section class="project-score" aria-labelledby="project-score-title">
      <h2 id="project-score-title">Score</h2>
      ${scoreParts(p.score.parts)}
      <p class="track-row"><span class="hint">Stuntman runs</span> ${track(own.slice(0, 30).reverse().map((r) => r.failed === 0 && r.passed > 0))}</p>
    </section>`
        : ''
    }
    <h2>Safety</h2>
    ${safety}
    <h2>Reviews</h2>
    <p class="hint">From approved reviewers, who check the evidence against a checklist. They count toward Proven.</p>
    ${reviews}
    <section class="community" id="community" data-project="${esc(p.project)}" data-fee="${esc(community.feeUsd)}">
      <h2>Community reviews</h2>
      ${
        community.average !== null
          ? `<p class="community-avg">${stars(community.average)}<span><strong>${esc(community.average.toFixed(1))}</strong> from ${n(community.reviews.length)} ${community.reviews.length === 1 ? 'review' : 'reviews'}</span></p>
      <ol class="community-list">${community.reviews
        .map(
          (r) => `<li>
        <div class="community-top">${stars(r.record.rating)}<span class="hint">${esc(short(r.record.by))}, ${esc(dayText(r.record.at))}</span></div>
        <p>${esc(r.record.text)}</p>
      </li>`,
        )
        .join('')}</ol>`
          : '<p class="hint">No community reviews yet.</p>'
      }
      <p class="hint">Anyone can review with a wallet.${community.feeUsd > 0 ? ` A review costs $${esc(community.feeUsd.toFixed(2))} in $STUNT from your Stuntman credit, and all of it is burned.` : ''} Community reviews don't change the score.</p>
      <button class="btn" type="button" data-review-start>Write a review</button>
      <div class="review-panel" hidden></div>
    </section>
    <script type="module" src="/js/review.js"></script>
    <h2>Runs</h2>
    ${
      runs
        ? `<div class="table-scroll"><table class="leaderboard">
      <thead><tr><th scope="col">Run</th><th scope="col">By</th><th scope="col">Passed</th><th scope="col">Failed</th><th scope="col">When</th></tr></thead>
      <tbody>
        ${runs}
      </tbody>
    </table></div>`
        : '<p class="hint">No runs yet.</p>'
    }
    ${
      p.spec
        ? `<details class="spec">
      <summary>The test file</summary>
      <pre class="code small">${esc(JSON.stringify(p.spec, null, 2))}</pre>
      <p class="hint">Run it yourself: save as <code>stuntman.test.json</code>, then <code>npx stuntman test --sandbox</code>.</p>
    </details>`
        : ''
    }
    ${
      p.addedByStuntman && p.url
        ? `<section class="claim" id="claim" data-project="${esc(p.project)}">
      <h2>Is this your project?</h2>
      <p class="hint">Sign in with your wallet, add a short code to ${esc(new URL(p.url).host)}, and the page shows it's verified by your team. Stuntman keeps running the tests.</p>
      <button class="btn primary" type="button" data-claim-start>Sign in to claim</button>
      <div class="claim-panel" hidden></div>
    </section>
    <script type="module" src="/js/claim.js"></script>`
        : ''
    }
    ${
      p.score
        ? `<section class="badge-box" id="badge">
      <h2>Badge</h2>
      <p class="hint">A live badge with this project's tier and score, for its site or README. It updates with every run.</p>
      <p><a href="${base}/p/${esc(p.project)}"><img src="/p/${esc(p.project)}/badge.svg" alt="Stuntman: ${esc(TIER_LABEL[p.tier.tier])} ${esc(p.score.score)}" height="20"></a></p>
      ${[
        ['Markdown', `[![Stuntman](${base}/p/${p.project}/badge.svg)](${base}/p/${p.project})`],
        ['HTML', `<a href="${base}/p/${p.project}"><img src="${base}/p/${p.project}/badge.svg" alt="Tested by Stuntman" height="20"></a>`],
      ]
        .map(([label, code]) => `<div class="copy-row"><span class="hint">${label}</span><code>${esc(code)}</code><button class="btn small" type="button" data-copy="${esc(code)}">Copy</button></div>`)
        .join('')}
    </section>
    <script type="module" src="/js/copy.js"></script>`
        : ''
    }
  </div>
</main>`;
  const title = `${p.name}: ${TIER_LABEL[p.tier.tier]}${p.score ? `, score ${p.score.score}/100` : ''}`;
  return { status: 200, html: fillTemplate(template, { title: `${title}: Stuntman`, description: `${p.name} in the Stuntman explorer: ${TIER_LABEL[p.tier.tier].toLowerCase()}, with signed, on-chain-anchored test runs, a daily safety assessment, uptime and reviews.`, url: `${base}/p/${p.project}`, status: 200 }, main) };
}

const ago = (at: string | null) => {
  if (!at) return 'Never';
  const m = Math.max(0, Math.round((Date.now() - Date.parse(at)) / 60_000));
  return m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`;
};

export function renderExplorerPage(template: string, base: string, rows: ExplorerRow[]): Page {
  const items = rows
    .map(
      (r) => `<li class="xp-item" data-search="${esc(`${r.name} ${r.project} ${r.description ?? ''}`.toLowerCase())}">
        <div class="xp-main">
          <a class="xp-name" href="/p/${esc(r.project)}">${esc(r.name)}</a>${r.verified ? ` ${vcheck('vcheck small')}` : r.addedByStuntman ? '<span class="xp-tag">Added by Stuntman</span>' : ''}
          ${r.description ? `<p class="xp-desc">${esc(r.description)}</p>` : ''}
        </div>
        <div class="xp-score">
          <span class="xp-num">${r.score === null ? '&ndash;' : n(r.score)}</span>
          ${tierChip(r.tier)}
        </div>
        <dl class="xp-meta">
          <div><dt>Stuntman runs</dt><dd>${track(r.track)}</dd></div>
          <div><dt>Uptime</dt><dd>${r.uptime === null ? '<span class="hint">Pending</span>' : pctText(r.uptime)}</dd></div>
          <div><dt>Safety</dt><dd>${r.worst ? sev(r.worst) : '<span class="hint">Pending</span>'}</dd></div>
          <div><dt>Last run</dt><dd>${esc(ago(r.last))}</dd></div>
        </dl>
      </li>`,
    )
    .join('\n      ');
  const main = `<main id="main">
  <div class="wrap page-head xp-head">
    <h1>Explorer</h1>
    <p class="lede">Robinhood Chain projects, tested by Stuntman every day. Every result is signed and anchored on chain.</p>
    <p><a class="btn primary" href="/list">List your project</a></p>
  </div>
  <div class="wrap xp">
    ${
      rows.length
        ? `<label class="xp-search"><span class="sr-only">Search projects</span><input type="search" id="xp-search" placeholder="Search projects" autocomplete="off" spellcheck="false"></label>
    <ul class="xp-list" id="xp-list">\n      ${items}\n    </ul>
    <p class="hint xp-empty" id="xp-empty" hidden>No projects match.</p>
    <script type="module" src="/js/explorer.js"></script>`
        : '<p class="hint">No projects yet.</p>'
    }
    <p class="xp-foot"><a href="/docs#explorer">How status and scores work</a><a href="/list">List your project</a></p>
  </div>
</main>`;
  return { status: 200, html: fillTemplate(template, { title: 'Explorer: Stuntman', description: 'Robinhood Chain projects tested by Stuntman every day, with signed, on-chain evidence.', url: `${base}/explorer`, status: 200 }, main) };
}
