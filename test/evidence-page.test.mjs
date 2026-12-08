// Public pages for scores and evidence.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const { renderEvidencePage, renderProjectPage, renderProjectsPage } = await import('../dist/evidence-page.js');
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

  it('renders a project score and the project list', () => {
    const runs = [{ root, suite: 'smoke', at: '2026-12-08T10:00:00Z', passed: 3, failed: 1, skipped: 0 }];
    const p = renderProjectPage(template, 'https://x', 'demo', { project: 'demo', owner: acct, score: projectScore(runs), runs });
    assert.equal(p.status, 200);
    assert.match(p.html, /Project score/);
    assert.match(p.html, /Latest runs/);
    assert.equal(renderProjectPage(template, 'https://x', 'demo', null).status, 404);
    assert.match(renderProjectsPage(template, 'https://x', [{ project: 'demo', score: 61, runs: 1, last: runs[0].at }]).html, /href="\/p\/demo"/);
    assert.match(renderProjectsPage(template, 'https://x', []).html, /No projects yet/);
  });
});
