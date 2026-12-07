// stuntman partner new <id> --api <url>: an adapter file, a contract test and a registry line.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CLI = new URL('../dist/cli.js', import.meta.url).pathname;
const run = (cwd, args) => spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8', env: { ...process.env, STUNTMAN_HOME: join(cwd, '.home') } });

describe('stuntman partner new', () => {
  it('writes the adapter, its contract test and the registry line, once', () => {
    const dir = mkdtempSync(join(tmpdir(), 'stuntman-partner-new-'));
    try {
      mkdirSync(join(dir, 'src', 'partners'), { recursive: true });
      mkdirSync(join(dir, 'test'));
      copyFileSync(new URL('../src/partners/index.ts', import.meta.url), join(dir, 'src', 'partners', 'index.ts'));
      const r = run(dir, ['partner', 'new', 'demo-api', '--api', 'https://example.com/']);
      assert.equal(r.status, 0, r.stderr);
      const adapter = readFileSync(join(dir, 'src', 'partners', 'demo-api.ts'), 'utf8');
      assert.match(adapter, /export const demoApi: PartnerAdapter = \{/);
      assert.match(adapter, /realApi: 'https:\/\/example\.com',/);
      assert.match(adapter, /mount: '\/demo-api',/);
      assert.match(readFileSync(join(dir, 'test', 'partner-demo-api.test.mjs'), 'utf8'), /partnerContract\(partnerById\('demo-api'\)\)/);
      const index = readFileSync(join(dir, 'src', 'partners', 'index.ts'), 'utf8');
      assert.match(index, /import \{ xochi \} from '\.\/xochi\.js';\nimport \{ demoApi \} from '\.\/demo-api\.js';/);
      assert.match(index, /registerPartner\(robinhood\);\nregisterPartner\(demoApi\);/);
      const again = run(dir, ['partner', 'new', 'demo-api', '--api', 'https://example.com']);
      assert.equal(again.status, 1);
      assert.match(again.stderr, /already exists\. Nothing was written\./);
      assert.match(run(dir, ['partner', 'new', 'attesta', '--api', 'https://example.com']).stderr, /already taken/);
      assert.match(run(dir, ['partner', 'new', 'Bad_Id', '--api', 'https://example.com']).stderr, /lower case letters/);
      assert.match(run(dir, ['partner', 'new', 'other', '--api', 'http://plain.example']).stderr, /--api https:/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    const elsewhere = mkdtempSync(join(tmpdir(), 'stuntman-partner-none-'));
    try {
      assert.match(run(elsewhere, ['partner', 'new', 'demo', '--api', 'https://example.com']).stderr, /Run this in a clone of github\.com\/stuntmanhq\/stuntman/);
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });
});
