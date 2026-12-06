// The practice state lock: a crashed command must never block the next one,
// and a live one must never lose its lock.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, statSync, utimesSync, existsSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'stuntman-lock-'));
process.env.STUNTMAN_HOME = home;
const { withLock } = await import('../dist/store.js');
const lock = join(home, 'state.lock');
const owner = (pid) => writeFileSync(join(lock, 'owner.json'), JSON.stringify({ pid, host: hostname(), at: new Date().toISOString() }));
const timed = (p, ms) => Promise.race([p.then(() => 'got it'), new Promise((r) => setTimeout(() => r('still waiting'), ms))]);

async function deadPid() {
  const child = spawn(process.execPath, ['-e', '0']);
  const pid = child.pid;
  await new Promise((r) => child.on('exit', r));
  return pid;
}

describe('practice state lock', () => {
  after(() => rmSync(home, { recursive: true, force: true }));

  it('clears a lock at once when the process holding it is gone', async () => {
    mkdirSync(lock);
    owner(await deadPid());
    const t = Date.now();
    assert.equal(await withLock(async () => 'ran'), 'ran');
    assert.ok(Date.now() - t < 1000, 'no waiting for a dead holder');
    assert.equal(existsSync(lock), false);
  });

  it('clears an ownerless lock once it is older than 15 seconds, well inside the 30 second wait', async () => {
    mkdirSync(lock);
    const old = new Date(Date.now() - 16_000);
    utimesSync(lock, old, old);
    assert.equal(await timed(withLock(async () => {}), 1000), 'got it');
  });

  it('waits for a live holder, then gets the lock when it exits', async () => {
    const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)']);
    mkdirSync(lock);
    owner(holder.pid);
    const waiting = withLock(async () => 'mine');
    assert.equal(await timed(waiting, 1500), 'still waiting');
    holder.kill();
    assert.equal(await waiting, 'mine');
  });

  it('keeps its own lock fresh during a long take', async () => {
    let seen;
    await withLock(async () => {
      const t0 = statSync(lock).mtimeMs;
      await new Promise((r) => setTimeout(r, 5600));
      seen = statSync(lock).mtimeMs - t0;
    });
    assert.ok(seen >= 4000, `refreshed: ${seen}`);
  });

  it('says to delete only the lock folder when it gives up', async () => {
    const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)']);
    mkdirSync(lock);
    owner(holder.pid);
    process.env.STUNTMAN_LOCK_WAIT_MS = '300';
    try {
      await assert.rejects(withLock(async () => {}), (e) => e.message.includes(`delete only the folder ${lock}`) && e.message.includes('not the rest of'));
    } finally {
      delete process.env.STUNTMAN_LOCK_WAIT_MS;
      holder.kill();
      rmSync(lock, { recursive: true, force: true });
    }
  });
});
