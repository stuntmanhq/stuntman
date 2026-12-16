// Public pages for scores and evidence.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const { renderEvidencePage, renderProjectPage, renderExplorerPage } = await import('../dist/evidence-page.js');
const { projectScore } = await import('../dist/score.js');
const template = '<html><head><!--meta--><!--/meta--></head><body><!--main--><!--/main--></body></html>';
const root = `0x${'ab'.repeat(32)}`;
const acct = '0x000000000000000000000000000000000000bEEF';

describe('evidence pages', () => {
  it('renders a run with its steps, artifacts, takes and anchor', () => {
    const manifest = {
      kind: 'stuntman-test-run', v: 1, project: 'demo', suite: 'smoke', at: '2026-12-08T10:00:00.000Z', runner: 'stuntman 0.7.0', chainId: 4663, account: acct, witnessed: true,
      steps: [
        { name: 'Swap <b>', type: 'swap', status: 'passed', ms: 812, checks: [{ label: 'the take filled', pass: true }], artifacts: [0], takes: [{ id: 7, txHash: `0x${'12'.repeat(32)}`, status: 'filled' }] },
        { name: 'Shot', type: 'screenshot', status: 'skipped', ms: 0, reason: 'Playwright is not installed.', checks: [], artifacts: [], takes: [] },
      ],
      artifacts: [{ name: '01-swap.json', type: 'application/json', bytes: 300, sha256: `0x${'cd'.repeat(32)}`, keccak256: `0x${'ef'.repeat(32)}` }],
      totals: { passed: 1, failed: 0, skipped: 1 }, root,
    };
    const ev = { record: { publisher: acct, totals: manifest.totals, takes: { checked: 1, witnessed: true }, stored: [0] }, manifest, digest: `0x${'01'.repeat(32)}`, signature: '0x', signer: acct, anchor: { settled: false } };
    const out = renderEvidencePage(template, 'https://stuntmanhq.xyz', root, ev);
    assert.equal(out.status, 200);
    assert.match(out.html, /Swap &lt;b&gt;/);
    assert.match(out.html, new RegExp(`/a/${acct}/t/7`));
    assert.match(out.html, new RegExp(`/e/${root}/a/0`));
    assert.match(out.html, /Waiting for the next daily settlement/);
    assert.match(out.html, /stuntman evidence 0xabab/);
    assert.equal(renderEvidencePage(template, 'https://x', root, null).status, 404);
  });

  it('renders a project with its tier, requirements, assessment and reviews, and the explorer', async () => {
    const { tierOf } = await import('../dist/tiers.js');
    const now = new Date();
    const runs = [{ root, suite: 'smoke', at: now.toISOString(), passed: 3, failed: 0, skipped: 0, independent: true, pack: { passed: 2, total: 2 } }];
    const assessment = { record: { version: 'stuntman-assess/v1', at: now.toISOString(), worst: 'warn', contracts: [{ address: acct, worst: 'warn', findings: [{ check: 'verified', severity: 'warn', detail: 'Source code is not verified on the explorer.' }] }] }, digest: `0x${'02'.repeat(32)}` };
    const view = { project: 'demo', name: 'Demo <App>', url: 'https://demo.example', description: 'Swaps.', owner: acct, registered: true, addedByStuntman: true, claimed: null, tier: tierOf({ runs, assessment: { at: now.toISOString(), worst: 'warn' }, reviews: [], now }), score: projectScore(runs), runs, assessment, reviews: [], status: null, changes: [{ contract: acct, what: 'controller', from: acct, to: '0x00000000000000000000000000000000000000aa', at: now.toISOString() }], uptime: { checks: 120, up: 119, from: now.toISOString(), to: now.toISOString(), last: { at: now.toISOString(), up: true, ms: 80 } }, spec: { project: 'demo', packs: [{ kind: 'site', url: 'https://demo.example' }] }, community: { reviews: [{ record: { by: acct, rating: 4, text: 'Fast <API>.', at: now.toISOString() } }], average: 4, feeUsd: 0.5 } };
    const p = renderProjectPage(template, 'https://x', 'demo', view);
    assert.equal(p.status, 200);
    assert.match(p.html, /Demo &lt;App&gt; <span class="tier tier-tested">Tested<\/span>/);
    assert.match(p.html, /Not yet<\/span><div><span class="req-label">Tested by Stuntman for 30 days/);
    assert.match(p.html, /Source code is not verified/);
    assert.match(p.html, /Fast &lt;API&gt;\./, "community reviews are escaped");
    assert.match(p.html, /costs \$0\.50 in \$STUNT/);
    assert.match(p.html, /aria-label="4 out of 5"/);
    assert.match(p.html, /<td>Stuntman<\/td>/);
    assert.match(p.html, /No reviews yet/);
    assert.match(p.html, /Added by Stuntman and tested through public pages/);
    assert.match(p.html, /Changed recently/);
    assert.match(p.html, /99.2% <span class="hint">of 120 checks/);
    assert.match(p.html, /The test file/);
    assert.match(p.html, /&quot;kind&quot;: &quot;site&quot;/);
    assert.equal(renderProjectPage(template, 'https://x', 'demo', null).status, 404);
    const ex = renderExplorerPage(template, 'https://x', [{ project: 'demo', name: 'Demo', description: 'Swaps.', tier: 'tested', score: 100, track: [true, false], worst: 'warn', reviews: 0, last: now.toISOString(), addedByStuntman: false, uptime: 1 }]);
    assert.match(ex.html, /href="\/p\/demo"/);
    assert.match(ex.html, /<i class="ok"><\/i><i class="no"><\/i>/);
    assert.match(ex.html, /class="xp-num">100</);
    assert.match(renderExplorerPage(template, 'https://x', []).html, /No projects yet/);
  });
});
