// Makes the CLI executable after TypeScript builds it.
import { chmodSync } from 'node:fs';
chmodSync(new URL('../dist/cli.js', import.meta.url), 0o755);

// The public record pages are rendered on the server from the record page's markup.
import { readFileSync, writeFileSync } from 'node:fs';
const template = readFileSync(new URL('../site/agent.html', import.meta.url), 'utf8');
writeFileSync(new URL('../dist/record-template.js', import.meta.url), `// Generated from site/agent.html by scripts/postbuild.mjs.\nexport default ${JSON.stringify(template)};\n`);

// The Commands lists in the docs and README name every connect target, from the same array the CLI uses.
const { CONNECT_TARGET_NAMES } = await import('../dist/connect-targets.js');
const connectLine = `stuntman connect [${CONNECT_TARGET_NAMES.join('|')}]`;
for (const file of ['../site/docs.html', '../README.md']) {
  const url = new URL(file, import.meta.url);
  const before = readFileSync(url, 'utf8');
  const after = before.replace(/stuntman connect \[[a-z|]+\]/g, connectLine);
  if (after !== before) writeFileSync(url, after);
}

// Projects Stuntman adds to the explorer itself: their test files live in explorer/, in public.
import { readdirSync } from 'node:fs';
const houseDir = new URL('../explorer/', import.meta.url);
const house = readdirSync(houseDir)
  .filter((f) => f.endsWith('.json') && f !== 'voided.json' && f !== 'waivers.json')
  .sort()
  .map((f) => JSON.parse(readFileSync(new URL(f, houseDir), 'utf8')));
writeFileSync(new URL('../dist/house-projects.js', import.meta.url), `// Generated from explorer/*.json by scripts/postbuild.mjs.\nexport default ${JSON.stringify(house)};\n`);

// Runs declared void, with why: public in explorer/voided.json.
writeFileSync(new URL('../dist/voided.js', import.meta.url), `// Generated from explorer/voided.json by scripts/postbuild.mjs.\nexport default ${readFileSync(new URL('voided.json', houseDir), 'utf8').trim()};\n`);

// Checks waived for a project for a while, with why: public in explorer/waivers.json.
writeFileSync(new URL('../dist/waivers.js', import.meta.url), `// Generated from explorer/waivers.json by scripts/postbuild.mjs.\nexport default ${readFileSync(new URL('waivers.json', houseDir), 'utf8').trim()};\n`);
