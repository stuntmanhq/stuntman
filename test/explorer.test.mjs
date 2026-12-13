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
  const run = (d, failed = 0, independent = true, extra = {}) => ({ root: `0x${d}`, suite: 's', at: day(d), passed: 3, failed, skipped: 0, independent, pack: { passed: 2, total: 2 }, scenario: { passed: 2, total: 2 }, ...extra });

  it('counts only Stuntman runs, and needs a standard pack to be Tested', () => {
    assert.equal(tierOf({ runs: [run(0, 0, false)], assessment: null, reviews: [], now }).tier, 'listed');
    assert.equal(tierOf({ runs: [run(1)], assessment: null, reviews: [], now }).tier, 'tested');
    assert.equal(tierOf({ runs: [run(1, 0, true, { pack: undefined })], assessment: null, reviews: [], now }).tier, 'listed', 'no pack');
    assert.equal(tierOf({ runs: [run(1, 1)], assessment: null, reviews: [], now }).tier, 'listed');
    assert.equal(tierOf({ runs: [run(4)], assessment: null, reviews: [], now }).tier, 'listed', 'stale runs lapse');
  });

  it('makes a project proven only when every rule holds, and drops it when one stops', () => {
    const runs = Array.from({ length: 31 }, (_, i) => run(i));
    const good = { runs, assessment: { at: day(1), worst: 'warn' }, reviews: [{ at: day(2), verdict: 'pass' }], changes: [{ at: day(10) }], uptime: { checks: 700, up: 696 }, now };
    assert.equal(tierOf(good).tier, 'proven');
    assert.equal(tierOf({ ...good, assessment: { at: day(1), worst: 'risk' } }).tier, 'tested');
    assert.equal(tierOf({ ...good, reviews: [...good.reviews, { at: day(1), verdict: 'concerns' }] }).tier, 'tested');
    assert.equal(tierOf({ ...good, runs: runs.map((r, i) => (i >= 1 && i <= 4 ? { ...r, failed: 1 } : r)) }).tier, 'tested', 'more than 10% failing');
    assert.equal(tierOf({ ...good, runs: runs.slice(0, 20) }).tier, 'tested', 'not 30 days yet');
    assert.equal(tierOf({ ...good, changes: [{ at: day(1) }] }).tier, 'tested', 'code changed after the review');
    assert.equal(tierOf({ ...good, uptime: { checks: 700, up: 680 } }).tier, 'tested', 'down too often');
    assert.equal(tierOf({ ...good, uptime: null }).tier, 'tested', 'no hourly checks');
    assert.equal(tierOf({ ...good, runs: runs.map((r, i) => (i === 0 ? { ...r, scenario: { passed: 1, total: 2 } } : r)) }).tier, 'tested', 'unsafe on a bad day');
    assert.equal(tierOf({ ...good, assessment: null, contracts: 0 }).tier, 'proven', 'nothing on chain to assess');
    assert.equal(tierOf({ ...good, assessment: null, contracts: 2 }).tier, 'tested');
  });
});

describe('contract changes', () => {
  it('notices a code swap behind a proxy and a change of control', async () => {
    const { changesBetween } = await import('../dist/assess.js');
    const before = [{ address: A, findings: [], worst: 'ok', fingerprint: { code: '0x01', implementation: IMPL, controller: WALLET } }];
    const after = [{ address: A, findings: [], worst: 'ok', fingerprint: { code: '0x02', implementation: '0x00000000000000000000000000000000000000dd', controller: WALLET } }];
    const ch = changesBetween(before, after, 'now');
    assert.deepEqual(ch.map((c) => c.what), ['code', 'implementation']);
    assert.deepEqual(changesBetween(after, after, 'now'), []);
  });
});

describe('scheduled runs', () => {
  it('only reach public https hosts', async () => {
    const { publicFetch } = await import('../dist/explorer.js');
    const f = publicFetch({ fetcher: async () => new Response('ok') });
    for (const bad of ['ftp://example.com/', 'http://127.0.0.1/', 'https://127.0.0.1/', 'https://10.1.2.3/', 'https://169.254.169.254/latest', 'https://localhost/', 'https://[::1]/', 'https://192.168.0.1/', 'https://intranet/']) await assert.rejects(f(bad), /public addresses/, bad);
    assert.equal(await (await f('https://api.example.com/x')).text(), 'ok');
    // Redirects are followed, each hop checked.
    const hops = publicFetch({ fetcher: async (u) => (String(u).includes('apex') ? new Response(null, { status: 301, headers: { location: 'https://www.example.com/' } }) : new Response('www')) });
    assert.equal(await (await hops('https://apex.example.com/')).text(), 'www');
    const sneaky = publicFetch({ fetcher: async () => new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/' } }) });
    await assert.rejects(sneaky('https://a.example.com/'), /public addresses/);
    assert.equal(await (await publicFetch({ allowLocalFetch: true, fetcher: async () => new Response('ok') })('http://127.0.0.1/')).text(), 'ok');
  });
});
