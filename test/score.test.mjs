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
  it('weights latest runs, history, the standard baseline and bad days', () => {
    const runs = [
      { root: '0x01', suite: 'swaps', at: '2026-12-01T00:00:00Z', passed: 2, failed: 2, skipped: 0 },
      { root: '0x02', suite: 'swaps', at: '2026-12-02T00:00:00Z', passed: 4, failed: 0, skipped: 1, pack: { passed: 3, total: 4 }, scenario: { passed: 2, total: 2 } },
      { root: '0x03', suite: 'api', at: '2026-12-03T00:00:00Z', passed: 1, failed: 1, skipped: 0 },
    ];
    const s = projectScore(runs);
    const v = Object.fromEntries(s.parts.map((p) => [p.name, p.value]));
    assert.equal(v.latest, 75, 'latest: (100 + 50) / 2');
    assert.equal(v.history, 33.3, '1 of 3 runs clean');
    assert.equal(v.baseline, 75);
    assert.equal(v.badDays, 100);
    assert.equal(s.score, Math.round(75 * 0.45 + 33.3 * 0.2 + 75 * 0.2 + 100 * 0.15));
    assert.equal(s.version, 'stuntman-project-score/v2');
    assert.deepEqual(projectScore([...runs].reverse()), s);
    assert.equal(projectScore(runs.map(({ pack, scenario, ...r }) => r)).parts.find((p) => p.name === 'baseline').value, 0, 'no pack, no baseline points');
    assert.equal(projectScore([]).score, 0);
  });
});
