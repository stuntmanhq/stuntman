// Makes the CLI executable after TypeScript builds it.
import { chmodSync } from 'node:fs';
chmodSync(new URL('../dist/cli.js', import.meta.url), 0o755);

// The public record pages are rendered on the server from the record page's markup.
import { readFileSync, writeFileSync } from 'node:fs';
const template = readFileSync(new URL('../site/agent.html', import.meta.url), 'utf8');
writeFileSync(new URL('../dist/record-template.js', import.meta.url), `// Generated from site/agent.html by scripts/postbuild.mjs.\nexport default ${JSON.stringify(template)};\n`);
