// The explorer: safety assessments and tiers.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const { assessContract } = await import('../dist/assess.js');
const { tierOf } = await import('../dist/tiers.js');

const A = '0x00000000000000000000000000000000000000aa';
const WALLET = '0x00000000000000000000000000000000000000bb';
const IMPL = '0x00000000000000000000000000000000000000cc';
const word = (addr) => `0x${'0'.repeat(24)}${addr.slice(2)}`;
const reader = ({ code = '0x6080', implCode = null, owner = null, ownerIsContract = false, verified = true, impl = null }) => ({
  async code(a) {
    a = a.toLowerCase();
    if (a === A) return code;
    if (impl && a === IMPL) return implCode;
    if (owner && a === owner) return ownerIsContract ? '0x60' : '0x';
    return '0x';
  },
  async storage(_a, slot) {
    return impl && slot.startsWith('0x3608') ? word(IMPL) : `0x${'0'.repeat(64)}`;
  },
  async call(_a, data) {
    return data === '0x8da5cb5b' && owner ? word(owner) : undefined;
  },
  async verified() {
    return verified;
  },
});

describe('safety assessment', () => {
  it('flags a missing contract as a risk', async () => {
    const r = await assessContract(reader({ code: '0x' }), A);
    assert.equal(r.worst, 'risk');
  });

  it('calls a single-wallet upgradeable proxy a risk, and a contract-owned one a warning', async () => {
    const proxy = await assessContract(reader({ impl: true, implCode: '0x6080634f1ef286', owner: WALLET }), A);
    assert.equal(proxy.worst, 'risk');
    assert.ok(proxy.findings.some((f) => f.check === 'upgrade' && /single wallet/.test(f.detail)));
    const safer = await assessContract(reader({ impl: true, implCode: '0x6080', owner: WALLET, ownerIsContract: true }), A);
    assert.equal(safer.worst, 'warn');
  });

  it('reads powers from the bytecode and notes unverified source', async () => {
    const r = await assessContract(reader({ code: '0x608063' + '40c10f19' + '63' + '8456cb59', verified: false }), A);
    const checks = Object.fromEntries(r.findings.map((f) => [f.check, f.severity]));
    assert.equal(checks.verified, 'warn');
    assert.equal(checks.mint, 'warn');
    assert.equal(checks.pause, 'note');
    assert.equal(checks.owner, 'ok');
  });
});

describe('tiers', () => {
  const now = new Date('2026-12-11T12:00:00Z');
  const day = (d) => new Date(now.getTime() - d * 86400_000).toISOString();
  const run = (d, failed = 0, independent = true) => ({ root: `0x${d}`, suite: 's', at: day(d), passed: 3, failed, skipped: 0, independent });

  it('counts only Stuntman runs', () => {
    assert.equal(tierOf({ runs: [run(0, 0, false)], assessment: null, reviews: [], now }).tier, 'listed');
    assert.equal(tierOf({ runs: [run(1)], assessment: null, reviews: [], now }).tier, 'tested');
    assert.equal(tierOf({ runs: [run(1, 1)], assessment: null, reviews: [], now }).tier, 'listed');
    assert.equal(tierOf({ runs: [run(4)], assessment: null, reviews: [], now }).tier, 'listed', 'stale runs lapse');
  });

  it('makes a project proven only when every rule holds, and drops it when one stops', () => {
    const runs = Array.from({ length: 31 }, (_, i) => run(i));
    const good = { runs, assessment: { at: day(1), worst: 'warn' }, reviews: [{ at: day(2), verdict: 'pass' }], now };
    assert.equal(tierOf(good).tier, 'proven');
    assert.equal(tierOf({ ...good, assessment: { at: day(1), worst: 'risk' } }).tier, 'tested');
    assert.equal(tierOf({ ...good, reviews: [...good.reviews, { at: day(1), verdict: 'concerns' }] }).tier, 'tested');
    assert.equal(tierOf({ ...good, runs: runs.map((r, i) => (i >= 1 && i <= 4 ? { ...r, failed: 1 } : r)) }).tier, 'tested', 'more than 10% failing');
    assert.equal(tierOf({ ...good, runs: runs.slice(0, 20) }).tier, 'tested', 'not 30 days yet');
  });
});

describe('scheduled runs', () => {
  it('only reach public https hosts', async () => {
    const { publicFetch } = await import('../dist/explorer.js');
    const f = publicFetch({ fetcher: async () => new Response('ok') });
    for (const bad of ['http://example.com/', 'https://127.0.0.1/', 'https://10.1.2.3/', 'https://169.254.169.254/latest', 'https://localhost/', 'https://[::1]/', 'https://192.168.0.1/', 'https://intranet/']) await assert.rejects(f(bad), /public https/, bad);
    assert.equal(await (await f('https://api.example.com/x')).text(), 'ok');
    assert.equal(await (await publicFetch({ allowLocalFetch: true, fetcher: async () => new Response('ok') })('http://127.0.0.1/')).text(), 'ok');
  });
});
