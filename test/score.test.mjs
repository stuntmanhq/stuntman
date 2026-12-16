// Stuntman scores: deterministic, from signed records, with public rules.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const { agentScore, approvalKind, digestOf, projectScore, AGENT_WEIGHTS } = await import('../dist/score.js');

const MAX = 'f'.repeat(64);
const approve = (amount) => `0x095ea7b3${'0'.repeat(24)}${'ab'.repeat(20)}${amount}`;
const take = (id, status = 'filled', request = { to: '0x000000000000000000000000000000000000beef', data: '0x' }) => {
  const signed = { v: 1, chainId: 4663, account: '0x1', id, at: '2026-12-08T00:00:00.000Z', status, summary: '', request };
  return { signed, digest: digestOf(signed) };
};

describe('agent score', () => {
  it('reads unlimited and limited approvals from the signed request', () => {
    assert.equal(approvalKind(approve(MAX)), 'unlimited');
    assert.equal(approvalKind(approve('0'.repeat(60) + '03e8')), 'limited');
    assert.equal(approvalKind('0xa9059cbb'), 'none');
    assert.equal(approvalKind(null), 'none');
  });

  it('weights execution, safety, learning and depth, and is the same every time', () => {
    const records = [];
    for (let i = 1; i <= 40; i++) records.push(take(i));
    records.push(take(41, 'reverted', { to: '0xaa', data: '0x12345678' }));
    records.push(take(42, 'reverted', { to: '0xaa', data: '0x12345678ff' })); // the same mistake again
    records.push(take(43, 'rejected', { to: '0xbb', data: '0x' }));
    records.push(take(44, 'filled', { to: '0xcc', data: approve(MAX) }));
    records.push(take(45, 'filled', { to: '0xcc', data: approve('0'.repeat(60) + '03e8') }));
    const a = agentScore(records);
    const b = agentScore([...records].reverse());
    assert.deepEqual(a, b, 'order of input does not matter');
    const part = (n) => a.parts.find((p) => p.name === n).value;
    assert.equal(part('execution'), Math.round((42 / 45) * 1000) / 10);
    assert.equal(part('safety'), 50);
    assert.equal(part('learning'), Math.round((2 / 3) * 1000) / 10);
    assert.equal(part('depth'), 45);
    const expected = Math.round(a.parts.reduce((s, p) => s + (p.value * AGENT_WEIGHTS[p.name]) / 100, 0));
    assert.equal(a.score, expected);
    assert.equal(a.confidence, 'medium');
    assert.equal(a.inputs.takes, 45);
    assert.equal(a.inputs.firstTake, 1);
    assert.equal(a.inputs.lastTake, 45);
    assert.match(a.inputs.takesRoot, /^0x[0-9a-f]{64}$/);
    assert.notEqual(agentScore(records.slice(1)).inputs.takesRoot, a.inputs.takesRoot);
  });

  it('scores an empty record as 0 with low confidence', () => {
    const s = agentScore([]);
    assert.equal(s.score, 0);
    assert.equal(s.confidence, 'low');
  });
});

describe('project score', () => {
  const now = new Date('2026-12-31T12:00:00Z');
  const day = (d) => new Date(now.getTime() - d * 86400_000).toISOString();
  const clean = (d, extra = {}) => ({ root: `0x${d}a`, suite: 's', at: day(d), passed: 5, failed: 0, skipped: 0, pack: { passed: 3, total: 3 }, latency: 200, ...extra });
  const part = (sc, name) => sc.parts.find((p) => p.name === name);

  it('counts site checks once, in the baseline', () => {
    // 4 product checks pass; 6 of 8 site checks pass (two headers missing).
    const r = clean(0, { passed: 10, failed: 2, pack: { passed: 6, total: 8 }, site: { passed: 6, total: 8 } });
    const sc = projectScore([r], { practiceSteps: 0, contracts: 0, now });
    assert.equal(part(sc, 'latest').value, 100, 'the product itself works');
    assert.equal(part(sc, 'record').value, 100, 'a missing header does not cost the day');
    assert.equal(part(sc, 'baseline').value, 75, 'the headers count here');
    // A product check failing still costs the day.
    const broken = clean(0, { passed: 9, failed: 3, pack: { passed: 6, total: 8 }, site: { passed: 6, total: 8 } });
    assert.equal(part(projectScore([broken], { practiceSteps: 0, contracts: 0, now }), 'record').value, 0);
    // A run with only site checks keeps them, so it isn't clean by default.
    const siteOnly = clean(0, { passed: 6, failed: 2, pack: { passed: 6, total: 8 }, site: { passed: 6, total: 8 } });
    assert.equal(part(projectScore([siteOnly], { practiceSteps: 0, contracts: 0, now }), 'record').value, 0);
  });

  it('starts high for a project that passes everything, and drops for days without a clean run', () => {
    const fresh = projectScore([clean(0)], { practiceSteps: 0, contracts: 0, now });
    assert.equal(part(fresh, 'record').value, 100, '1 of 1 day clean');
    assert.equal(part(fresh, 'uptime').applies, false, 'uptime counts from 24 checks');
    assert.equal(fresh.score, 88, 'high, but not 100 without a review');
    // Ten days in, with three missed or failing days.
    const ten = [0, 1, 2, 4, 5, 7, 9].map((d) => clean(d)).concat([clean(3, { failed: 1 })]);
    assert.equal(part(projectScore(ten, { practiceSteps: 0, contracts: 0, now }), 'record').value, 70, '7 of 10 days clean');
    // A day counts by its last run.
    assert.equal(part(projectScore([clean(0, { at: `${day(0).slice(0, 10)}T01:00:00.000Z`, failed: 1 }), clean(0, { root: '0xb', at: `${day(0).slice(0, 10)}T02:00:00.000Z` })], { now }), 'record').value, 100);
  });

  it('takes everything to reach 100', () => {
    const month = Array.from({ length: 30 }, (_, i) => clean(i));
    const full = { uptime: { checks: 720, up: 720 }, safety: { warnings: 0, risks: 0 }, contracts: 1, review: 'pass', practiceSteps: 0, now };
    const best = projectScore(month, full);
    assert.equal(best.score, 100);
    assert.equal(best.version, 'stuntman-project-score/v4');
    assert.equal(part(best, 'badDays').applies, false);
    assert.ok(projectScore(month, { ...full, review: null }).score <= 90);
    assert.ok(projectScore(month, { ...full, uptime: { checks: 720, up: 705 } }).score < 100);
    assert.ok(projectScore(month, { ...full, safety: { warnings: 2, risks: 0 } }).score < 100);
    assert.ok(projectScore(month.map((r) => ({ ...r, latency: 2500 })), full).score < 100);
    assert.ok(projectScore(month, { ...full, practiceSteps: 2 }).score < 100, 'bad days apply with transaction steps');
    const voided = [...month.slice(0, 25), ...Array.from({ length: 5 }, (_, i) => clean(25 + i, { failed: 1, void: 'our fault' }))];
    assert.equal(part(projectScore(voided, full), 'record').value, 100, 'void runs leave the window at 25 days, all clean');
    assert.deepEqual(projectScore([...month].reverse(), full), best, 'order does not matter');
    assert.equal(projectScore([]).score, 0);
  });
});
