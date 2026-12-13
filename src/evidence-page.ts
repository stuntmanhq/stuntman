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
      .map((r) => `<li class="${r.met ? 'pass' : 'fail'}"><span class="req-mark">${r.met ? 'Met' : 'Not yet'}</span> ${esc(r.label)} <span class="hint">${esc(r.detail)}</span></li>`)
      .join('');
  const own = p.runs.filter((r) => r.independent && !r.void);
  const runs = p.runs
    .slice(0, 30)
    .map((r) => `<tr${r.void ? ' class="void"' : ''}><td><a class="mono" href="/e/${esc(r.root)}">${esc(r.root.slice(0, 12))}...</a>${r.void ? `<span class="row-desc hint">Void: ${esc(r.void)}</span>` : ''}</td><td>${r.independent ? 'Stuntman' : 'Project'}</td><td>${n(r.passed)}</td><td>${n(r.failed)}</td><td>${esc(when(r.at))}</td></tr>`)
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
        <ul class="findings">${c.findings.map((f) => `<li>${sev(f.severity)} ${esc(f.detail)}</li>`).join('')}</ul></div>`,
        )
        .join('\n      ')}
      <p class="hint">Assessed ${esc(when(a.record.at))} from chain reads (${esc(a.record.version)}), and again every day. Signed by the witness, anchored on chain.</p>`
    : `<p class="hint">${p.registered ? 'No contracts listed, so nothing to assess.' : 'Not registered for assessment yet.'}</p>`;
  const reviews = p.reviews.length
    ? `<ol class="take-list">${p.reviews
        .map(
          (r) => `<li class="take-item">
        <div class="take-top"><span class="take-id">${esc(short(r.statement.reviewer))}</span><span class="${r.statement.verdict === 'pass' ? 'chip' : 'chip bad'}">${r.statement.verdict === 'pass' ? 'Passes' : 'Concerns'}</span></div>
        <p>${esc(r.statement.text)}</p>
        ${r.statement.checked?.length ? `<p class="hint">Checked: ${r.statement.checked.map((c) => esc((REVIEW_CHECKS as Record<string, string>)[c] ?? c)).join('; ')}.</p>` : ''}
        ${r.statement.unverified ? `<p class="hint">Could not verify: ${esc(r.statement.unverified)}</p>` : ''}
        <p class="hint">${esc(when(r.statement.at))}, about ${r.statement.refs.map((x) => `<a class="mono" href="/e/${esc(x)}">${esc(x.slice(0, 10))}...</a>`).join(', ')}. Signed by the reviewer and the witness.</p>
      </li>`,
        )
        .join('')}</ol>`
    : '<p class="hint">No reviews yet. Reviews come from approved reviewers, signed with their own keys, follow a set checklist, and must point at specific runs or findings.</p>';
  const up = p.uptime;
  const stats = `<dl class="stats">
      <div><dt>Score</dt><dd>${p.score ? `${esc(p.score.score)}<span class="hint">/100</span>` : '<span class="hint">None yet</span>'}</dd></div>
      <div><dt>Uptime, 30 days</dt><dd>${up ? `${pctText(up.up / up.checks)} <span class="hint">of ${n(up.checks)} checks</span>` : '<span class="hint">Not checked yet</span>'}</dd></div>
      <div><dt>Safety</dt><dd>${a ? sev(a.record.worst) : '<span class="hint">Not assessed</span>'}</dd></div>
      <div><dt>Reviews</dt><dd>${n(p.reviews.length)}</dd></div>
    </dl>`;
  const main = `<main id="main">
  <div class="wrap page-head">
    <p class="kicker"><a href="/explorer">Explorer</a></p>
    <h1>${esc(p.name)} ${tierChip(p.tier.tier)}</h1>
    <p class="lede">${p.description ? esc(p.description) : 'A project in the Stuntman explorer.'}${p.url ? ` <a href="${esc(p.url)}" rel="noopener nofollow">${esc(p.url.replace(/^https:\/\//, ''))}</a>` : ''}</p>
    ${
      p.addedByStuntman
        ? `<p class="added-note">Added by Stuntman. Not run by this project's team: Stuntman tests it from its public pages, APIs and contracts. Are you the team? <a href="/docs#claim">Claim this page</a>.</p>`
        : p.claimed
          ? `<p class="added-note">Claimed by the project's team on ${esc(when(p.claimed.at))}, proven by ${esc(short(p.claimed.by))}, which controls <span class="mono">${esc(short(p.claimed.contract))}</span>.</p>`
          : ''
    }
  </div>
  <div class="wrap record">
    ${stats}
    <section class="panel" aria-labelledby="tier-title">
      <h2 id="tier-title">Where it stands</h2>
      <h3 class="req-head">Tested</h3>
      <ul class="reqs">${reqs('tested')}</ul>
      <h3 class="req-head">Proven</h3>
      <ul class="reqs">${reqs('proven')}</ul>
      ${p.status ? `<p class="hint">Last scheduled attempt, ${esc(when(p.status.at))}: ${esc(p.status.note)}</p>` : ''}
      <p class="hint">Only Stuntman's own runs count, and a status drops as soon as a rule stops holding. <a href="/docs#explorer">The rules</a>.</p>
    </section>
    ${
      p.score
        ? `<section class="panel project-score" aria-labelledby="project-score-title">
      <div class="score-head"><h2 id="project-score-title">Score</h2><span class="score-big">${esc(p.score.score)}<span class="hint">/100</span></span></div>
      ${scoreParts(p.score.parts)}
      <p class="track-row">Last ${Math.min(own.length, 30)} Stuntman runs ${track(own.slice(0, 30).reverse().map((r) => r.failed === 0 && r.passed > 0))}</p>
    </section>`
        : ''
    }
    <h2 class="takes-title">Safety</h2>
    ${safety}
    <h2 class="takes-title">Reviews</h2>
    ${reviews}
    <h2 class="takes-title">Runs</h2>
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
      <p class="hint">Anyone can run it: save it as <code>stuntman.test.json</code>, then run <code>npx stuntman test --sandbox</code>. Each run's page has the block to repeat it against.</p>
    </details>`
        : ''
    }
    ${p.owner ? `<p class="hint">${p.addedByStuntman ? 'Added by Stuntman' : 'Registered by'} <a href="/a/${esc(p.owner)}">${esc(short(p.owner))}</a>. Raw: <a href="/api/witness/project?project=${esc(p.project)}">JSON</a>.</p>` : ''}
  </div>
</main>`;
  const title = `${p.name}: ${TIER_LABEL[p.tier.tier]}${p.score ? `, score ${p.score.score}/100` : ''}`;
  return { status: 200, html: fillTemplate(template, { title: `${title}: Stuntman`, description: `${p.name} in the Stuntman explorer: ${TIER_LABEL[p.tier.tier].toLowerCase()}, with signed, on-chain-anchored test runs, a daily safety assessment, uptime and reviews.`, url: `${base}/p/${p.project}`, status: 200 }, main) };
}

export function renderExplorerPage(template: string, base: string, rows: ExplorerRow[]): Page {
  const body = rows.length
    ? `<div class="table-scroll"><table class="leaderboard explorer">
      <thead><tr><th scope="col">Project</th><th scope="col">Status</th><th scope="col">Score</th><th scope="col">Stuntman runs</th><th scope="col">Uptime</th><th scope="col">Safety</th></tr></thead>
      <tbody>
        ${rows
          .map(
            (r) =>
              `<tr><td><a href="/p/${esc(r.project)}">${esc(r.name)}</a>${r.description ? `<span class="row-desc hint">${esc(r.description)}</span>` : ''}${r.addedByStuntman ? '<span class="row-desc hint">Added by Stuntman, not the team</span>' : ''}</td><td>${tierChip(r.tier)}</td><td>${r.score === null ? '<span class="hint">None yet</span>' : n(r.score)}</td><td>${track(r.track)}</td><td>${r.uptime === null ? '<span class="hint">Not yet</span>' : pctText(r.uptime)}</td><td>${r.worst ? sev(r.worst) : '<span class="hint">Not assessed</span>'}</td></tr>`,
          )
          .join('\n        ')}
      </tbody>
    </table></div>`
    : '<p class="hint">No projects yet. <a href="/docs#explorer">Register the first one.</a></p>';
  const main = `<main id="main">
  <div class="wrap page-head">
    <p class="kicker">Explorer</p>
    <h1>Tested projects</h1>
    <p class="lede">Apps, tools and protocols on Robinhood Chain, tested by Stuntman every day, checked every hour, assessed for safety and reviewed. Every result is signed and anchored on chain, and a status has to be kept up: it drops when the tests stop passing.</p>
  </div>
  <div class="wrap record">
    <dl class="rows record-rows tiers-key">
      <dt>${tierChip('listed')}</dt><dd>Registered or published a run.</dd>
      <dt>${tierChip('tested')}</dt><dd>Stuntman ran its tests and a standard test pack in the last 3 days, and every step passed.</dd>
      <dt>${tierChip('proven')}</dt><dd>30 days of clean runs, safe on bad days, up 99% of the time, no risk findings, and reviewed with no change since.</dd>
    </dl>
    ${body}
    <p class="hint explorer-note">Some projects are added by Stuntman itself and tested from their public pages, APIs and contracts; they say so. Their teams can claim them.</p>
  </div>
</main>`;
  return { status: 200, html: fillTemplate(template, { title: 'Explorer: tested projects: Stuntman', description: 'Robinhood Chain projects tested by Stuntman, with signed, on-chain-anchored evidence, uptime, safety assessments and reviews.', url: `${base}/explorer`, status: 200 }, main) };
}
