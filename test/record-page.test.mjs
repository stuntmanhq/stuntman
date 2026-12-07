// Public record pages are rendered on the server: content, preview card, escaping.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const { renderRecordPage, renderLeaderboard } = await import('../dist/record-page.js');
const { default: template } = await import('../dist/record-template.js');
const { memoryKV } = await import('../dist/kv.js');
const W = await import('../dist/witness.js');

const A = '0x767F895dFB98E8A5d38D7E6252cbf81a9c2dC58d';
const take = (id, status, summary) => ({ digest: '0xd', signature: '0x5', witness: '0x2222222222222222222222222222222222222222', signed: { v: 1, id }, take: { id, status, summary, txHash: '0xaa', blockNumber: '130000000', at: '2026-12-05T10:00:00Z' } });
const record = {
  account: A,
  since: '2026-12-04T10:00:00Z',
  first: '2026-12-04T10:00:00Z',
  last: '2026-12-05T10:00:00Z',
  counts: { simulated: 3, filled: 2, reverted: 1, rejected: 0 },
  charged: '0',
  witness: '0x2222222222222222222222222222222222222222',
  priors: { none: true },
  funds: [{ asset: 'ETH', symbol: 'ETH', amount: '1000000000000000000', decimals: 18, at: '2026-12-04T10:00:00Z' }],
  takes: [take(3, 'filled', 'Swapped 0.01 ETH for 13.93 <b>USDG</b>'), take(2, 'reverted', 'Swap failed'), take(1, 'filled', 'Sent 0.1 ETH')],
};

describe('record pages', () => {
  it('renders the record with a preview card, take links and no script', () => {
    const { status, html } = renderRecordPage({ template, base: 'https://stuntmanhq.xyz', address: A, record });
    assert.equal(status, 200);
    assert.match(html, /<meta property="og:title" content="Witnessed record 0x767F…C58d: Stuntman">/);
    assert.match(html, /<meta property="og:description" content="2 of 3 witnessed takes filled, 1 failed\./);
    assert.match(html, /<meta name="twitter:card" content="summary_large_image">/);
    assert.match(html, new RegExp(`href="/a/${A}/t/2"`));
    assert.match(html, /Swapped 0\.01 ETH for 13\.93 &lt;b&gt;USDG&lt;\/b&gt;/);
    assert.doesNotMatch(html, /<b>USDG/);
    assert.match(html, /1 ETH/);
    assert.doesNotMatch(html, /agent\.js/);
    assert.equal((html.match(/<main/g) ?? []).length, 1);
  });

  it('shows a current graduation, or why it is void', () => {
    const ok = renderRecordPage({ template, base: 'https://stuntmanhq.xyz', address: A, record, graduation: { valid: true, expiresAt: '2027-01-06T10:00:00.000Z' } }).html;
    assert.match(ok, /<dt>Graduation<\/dt><dd>Graduated until 2027-01-06 \(<a href="\/a\/0x[0-9a-fA-F]{40}\/graduation">signed statement<\/a>\)<\/dd>/);
    const voided = renderRecordPage({ template, base: 'https://stuntmanhq.xyz', address: A, record, graduation: { valid: false, reason: 'bad take after graduation', expiresAt: '2027-01-06T10:00:00.000Z' } }).html;
    assert.match(voided, /Void: bad take after graduation/);
    assert.doesNotMatch(renderRecordPage({ template, base: '', address: A, record }).html, /<dt>Graduation/);
  });

  it('renders one take with its own preview card', () => {
    const { status, html } = renderRecordPage({ template, base: 'https://stuntmanhq.xyz', address: A, record, takeId: 2, take: record.takes[1] });
    assert.equal(status, 200);
    assert.match(html, /<title>Take 2 by 0x767F…C58d: Failed<\/title>/);
    assert.match(html, /<details class="take-proof" open>/);
    assert.match(html, new RegExp(`<link rel="canonical" href="https://stuntmanhq.xyz/a/${A}/t/2">`));
  });

  it('answers 404 for unknown records, takes and addresses', () => {
    assert.equal(renderRecordPage({ template, base: '', address: A, record: null }).status, 404);
    assert.equal(renderRecordPage({ template, base: '', address: 'nope', record: null }).status, 404);
    assert.equal(renderRecordPage({ template, base: '', address: A, record, takeId: 9, take: null }).status, 404);
  });

  it('ranks the leaderboard by filled takes and leaves out agents under 5 takes', async () => {
    const kv = memoryKV();
    const agents = { '0x1111111111111111111111111111111111111111': [10, 9, 1], '0x2222222222222222222222222222222222222222': [20, 12, 8], '0x3333333333333333333333333333333333333333': [3, 3, 0] };
    for (const [a, [sim, filled, rev]] of Object.entries(agents)) {
      await kv.cmd('SADD', 'w:agents', a);
      await kv.cmd('HSET', `w:agent:${a}`, 'account', a, 'simulated', sim, 'filled', filled, 'reverted', rev, 'last', '2026-12-05T10:00:00Z');
    }
    const rows = await W.leaderboard({ kv });
    assert.deepEqual(rows.map((r) => r.filled), [12, 9]);
    const { html } = renderLeaderboard(template, 'https://stuntmanhq.xyz', rows);
    assert.match(html, /<td>60%<\/td>/);
    assert.match(html, /href="\/a\/0x2222222222222222222222222222222222222222"/);
  });
});

describe('track record', () => {
  it('signs the scorecard so anyone can check it', async () => {
    const { generatePrivateKey } = await import('viem/accounts');
    const { recoverMessageAddress, keccak256, toBytes } = await import('viem');
    const kv = memoryKV();
    const env = { kv, witnessKey: generatePrivateKey(), rpcUrl: 'http://127.0.0.1:9', chainId: 4663, baseUrl: 'https://stuntmanhq.xyz' };
    assert.equal(await W.signedScorecard(env, A), null);
    await kv.cmd('HSET', `w:agent:${A.toLowerCase()}`, 'account', A.toLowerCase());
    const out = await W.signedScorecard(env, A);
    assert.equal(out.signed.kind, 'stuntman-scorecard');
    assert.equal(out.signed.account, A);
    assert.equal(out.signed.record, `https://stuntmanhq.xyz/a/${A}`);
    assert.equal(keccak256(toBytes(JSON.stringify(out.signed))), out.digest);
    assert.equal(await recoverMessageAddress({ message: { raw: out.digest }, signature: out.signature }), out.witness);
  });

  it('draws a badge, escaped, for records and for none', async () => {
    const { renderBadge } = await import('../dist/record-page.js');
    assert.match(renderBadge({ takes: 20, filled: 19, ready: true }), /20 takes · 95% filled · ready<\/text>/);
    assert.match(renderBadge({ takes: 3, filled: 1, ready: false }), /#d6763c/);
    assert.match(renderBadge(null), /no record/);
  });

  it('draws the compact ready badge, and falls back to the record badge for unknown styles', async () => {
    const { renderBadge, badgeStyle } = await import('../dist/record-page.js');
    const ready = renderBadge({ takes: 20, filled: 19, ready: true }, 'ready');
    assert.match(ready, /aria-label="Stuntman: ready"/);
    assert.match(ready, /#2f9e57/);
    assert.match(renderBadge({ takes: 3, filled: 1, ready: false }, 'ready'), /aria-label="Stuntman: not ready yet"[\s\S]*#d6763c/);
    assert.match(renderBadge(null, 'ready'), /aria-label="Stuntman: no record"[\s\S]*#7c7c76/);
    assert.equal(badgeStyle('ready'), 'ready');
    assert.equal(badgeStyle('graduated'), 'graduated');
    assert.match(renderBadge({ takes: 30, filled: 30, ready: true, graduated: true }, 'graduated'), /aria-label="Stuntman: graduated"[\s\S]*#2f9e57/);
    assert.match(renderBadge({ takes: 30, filled: 30, ready: true, graduated: false }, 'graduated'), /aria-label="Stuntman: not graduated"[\s\S]*#7c7c76/);
    for (const s of [undefined, '', 'record', 'shiny', ['ready']]) assert.equal(badgeStyle(s), 'record');
    // Existing badge URLs render exactly as before.
    const input = { takes: 42, filled: 40, ready: true };
    assert.equal(renderBadge(input, badgeStyle(undefined)), renderBadge(input));
    assert.match(renderBadge(input), /42 takes · 95% filled · ready/);
  });
});

describe('record preview image', () => {
  it('draws takes, fill rate, bad takes, P&L and the verdict, and renders to PNG', async () => {
    const { recordPreviewSvg } = await import('../dist/og-image.js');
    const s = { takes: 12, filled: 11, failed: 1, refused: 0, badRate: 1 / 12, badRatePct: 8.3, maxDrawdownPct: 4, pnlUsd: -3.5, capitalUsd: 100, maxDrawdownUsd: 4, maxDrawdownShare: 0.04, curve: [100, 101, 97, 96.5], unpriced: [], ready: false, checks: [] };
    const svg = recordPreviewSvg(A, s);
    for (const text of ['0x767F…C58d', 'NOT READY YET', '>12<', '>92%<', '>8.3%<', '>-$3.50<', 'Worst drawdown $4.00']) assert.ok(svg.includes(text), text);
    assert.match(recordPreviewSvg(null, null), /NO RECORD YET/);
    const { Resvg } = await import('@resvg/resvg-js');
    const png = new Resvg(svg, { font: { fontFiles: ['archivo.ttf', 'plex-mono-500.ttf', 'plex-sans-400.ttf'].map((f) => new URL(`../assets/og/${f}`, import.meta.url).pathname), loadSystemFonts: false } }).render();
    assert.equal(png.width, 1200);
    assert.equal(png.height, 630);
  });
});

describe('apps page and embed', () => {
  it('lists every adapter without claiming a partnership', async () => {
    const { partners, partnerForPath } = await import('../dist/partners/index.js');
    const { renderPartnersPage } = await import('../dist/partners-page.js');
    assert.deepEqual(partners().map((p) => p.id), ['xochi', 'attesta', 'robinhood', 'memoria', 'x402']);
    assert.equal(partnerForPath('/attesta/v1/offers?x=1').id, 'attesta');
    assert.equal(partnerForPath('/attestation'), undefined);
    const { status, html } = renderPartnersPage(template, 'https://stuntmanhq.xyz', partners());
    assert.equal(status, 200);
    for (const text of ['Xochi intents', 'Attesta GPU rentals', 'Robinhood Agentic Trading', 'npx stuntman connect robinhood', 'npx stuntman connect xochi', 'npx stuntman connect attesta', 'Add your API', 'Open an issue', '/embed/attesta']) assert.ok(html.includes(text), text);
    assert.doesNotMatch(html, /partnership|partnered|official partner/i);
    assert.doesNotMatch(html, /noindex/);
  });

  it('renders the embed with its flow as data, and a 404 for apps without one', async () => {
    const { partnerById } = await import('../dist/partners/index.js');
    const { renderEmbed } = await import('../dist/partners-page.js');
    const flow = { intro: 'Rent a GPU </script><script>alert(1)</script>', account: '0x1', steps: [{ label: 'Pay', calls: [], overrides: {} }] };
    const ok = renderEmbed(partnerById('attesta'), flow, 'light');
    assert.equal(ok.status, 200);
    assert.match(ok.html, /<html lang="en" data-theme="light">/);
    assert.match(ok.html, /<script type="application\/json" id="embed-flow">/);
    assert.doesNotMatch(ok.html, /<script>alert/);
    assert.match(ok.html, /Practice mode by Stuntman/);
    assert.match(renderEmbed(partnerById('attesta'), flow, 'nope').html, /data-theme="dark"/);
    assert.equal(renderEmbed(partnerById('xochi'), null, 'dark').status, 404);
    assert.equal(renderEmbed(undefined, null, 'dark').status, 404);
    assert.equal(renderEmbed(partnerById('attesta'), null, 'dark').status, 503);
  });
});
