// Public pages for published test runs: /e/<root> (one run and its evidence),
// /p/<project> (a project's score and runs) and /projects (every project).
import type { getEvidence, ProjectView } from './evidence-store.js';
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
  <div class="wrap record"><a class="btn" href="/projects">See every project</a></div>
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
        <p class="take-meta">${esc(s.type)}  ·  ${n(s.ms)} ms</p>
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
      <dt>Practice takes</dt><dd>${r.takes.witnessed ? `${n(r.takes.checked)} checked against the witnessed record` : 'Local practice, not witnessed'}</dd>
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
      <p class="hint">Raw: <a href="/api/witness/evidence?root=${esc(m.root)}">signed record, manifest and proof</a>.</p>
    </section>
  </div>
</main>`;
  return { status: 200, html: fillTemplate(template, { title: `${title}: Stuntman`, description, url: `${base}/e/${m.root}`, status: 200 }, main) };
}

export function renderProjectPage(template: string, base: string, slug: string, p: ProjectView | null): Page {
  if (!p) return missing(template, base, `/p/${slug}`, 'No project here', 'No test runs have been published for this project.');
  const s = p.score;
  const runs = p.runs
    .slice(0, 50)
    .map(
      (r) =>
        `<tr><td><a class="mono" href="/e/${esc(r.root)}">${esc(r.root.slice(0, 12))}...</a></td><td>${esc(r.suite)}</td><td>${n(r.passed)}</td><td>${n(r.failed)}</td><td>${n(r.skipped)}</td><td>${esc(when(r.at))}</td></tr>`,
    )
    .join('\n        ');
  const main = `<main id="main">
  <div class="wrap page-head">
    <p class="kicker">Project</p>
    <h1>${esc(p.project)}</h1>
    <p class="lede">Test runs published to the Stuntman evidence archive. Each run is signed by the witness and anchored on Robinhood Chain.${p.owner ? ` Published by <a href="/a/${esc(p.owner)}">${esc(short(p.owner))}</a>.` : ''}</p>
  </div>
  <div class="wrap record">
    <section class="panel project-score" aria-labelledby="project-score-title">
      <div class="score-head"><h2 id="project-score-title">Project score</h2><span class="score-big">${esc(s.score)}<span class="hint">/100</span></span><span class="chip">Grade ${esc(s.grade)}</span></div>
      ${scoreParts(s.parts)}
      <p class="hint">From ${n(s.inputs.runs)} published run${s.inputs.runs === 1 ? '' : 's'}. <a href="/docs#score">The formula</a> is public, and so is <a href="/api/witness/project?project=${esc(p.project)}">every run</a>.</p>
    </section>
    <h2 class="takes-title">Runs, newest first</h2>
    <div class="table-scroll"><table class="leaderboard">
      <thead><tr><th scope="col">Run</th><th scope="col">Suite</th><th scope="col">Passed</th><th scope="col">Failed</th><th scope="col">Skipped</th><th scope="col">When</th></tr></thead>
      <tbody>
        ${runs}
      </tbody>
    </table></div>
    ${p.runs.length > 50 ? '<p class="hint">Showing the latest 50 runs.</p>' : ''}
  </div>
</main>`;
  return { status: 200, html: fillTemplate(template, { title: `${p.project}: score ${s.score}/100: Stuntman`, description: `${p.project} scores ${s.score}/100 from ${s.inputs.runs} published Stuntman test runs, each signed and anchored on Robinhood Chain.`, url: `${base}/p/${p.project}`, status: 200 }, main) };
}

export function renderProjectsPage(template: string, base: string, rows: { project: string; score: number; runs: number; last: string | null }[]): Page {
  const body = rows.length
    ? `<div class="table-scroll"><table class="leaderboard">
      <thead><tr><th scope="col">Project</th><th scope="col">Score</th><th scope="col">Runs</th><th scope="col">Last run</th></tr></thead>
      <tbody>
        ${rows.map((r) => `<tr><td><a href="/p/${esc(r.project)}">${esc(r.project)}</a></td><td>${n(r.score)}</td><td>${n(r.runs)}</td><td>${esc(when(r.last))}</td></tr>`).join('\n        ')}
      </tbody>
    </table></div>`
    : '<p class="hint">No projects yet. <a href="/docs#test">Publish the first run.</a></p>';
  const main = `<main id="main">
  <div class="wrap page-head">
    <p class="kicker">Evidence archive</p>
    <h1>Projects</h1>
    <p class="lede">Apps, tools and protocols on Robinhood Chain, tested with <code>stuntman test</code>. Every run's results, logs, screenshots and practice transactions are hashed, signed and anchored on chain.</p>
  </div>
  <div class="wrap record">
    ${body}
  </div>
</main>`;
  return { status: 200, html: fillTemplate(template, { title: 'Projects: Stuntman', description: 'Tested Robinhood Chain apps and protocols, with signed, anchored evidence.', url: `${base}/projects`, status: 200 }, main) };
}
