// "stuntman partner new <id> --api <url>": the starting files for a new partner adapter.

const camel = (id: string) => id.replace(/-([a-z0-9])/g, (_, c: string) => c.toUpperCase());
const title = (id: string) => id.split('-').map((w) => w[0].toUpperCase() + w.slice(1)).join(' ');

export function partnerAdapterSource(id: string, api: string): string {
  const name = title(id);
  return `// ${name}: reads and quotes come from ${api}. Anything that spends money or
// changes state is practiced here and never sent to ${name}.
import { DEFAULT_PORT } from '../config.js';
import type { PartnerAdapter } from '../partner.js';

export const ${camel(id)}: PartnerAdapter = {
  id: '${id}',
  name: '${name}',
  mount: '/${id}',
  realApi: '${api}',
  real: 'Reads and quotes come from the ${name} API.',
  practiced: 'Writes are refused until they are practiced here. Nothing is sent to ${name}.',
  passthrough: (method) => method === 'GET',
  // Return null to pass a read through to the real API (the agent's keys are taken off).
  // Practice writes here: run on-chain steps through the practice engine (ctx.engine
  // locally, the witness's takes otherwise), never through ${name}.
  async handle(_ctx, req) {
    if (req.method === 'GET') return null;
    return { status: 501, body: { error: { code: 'not_practiced', message: \`Stuntman does not practice \${req.method} \${req.path} for ${name} yet. Nothing was sent.\` } } };
  },
  connectLines: (rpc, cli) =>
    [
      \`# ${name}: reads are real, writes are practiced. Run "\${rpc}", then point the agent at:\`,
      \`#   ${name} base URL   http://127.0.0.1:\${DEFAULT_PORT}/${id}\`,
      \`# Witnessed: run "\${cli} witness" and use <endpoint>/${id} as the base URL.\`,
    ].join('\\n'),
  contract: {
    reads: ['/'],
    writes: [{ method: 'POST', path: '/', body: { amount: '1' } }],
  },
};
`;
}

export function partnerTestSource(id: string): string {
  return `// The shared partner contract, run against the ${id} adapter.
import { describe } from 'node:test';
import { partnerContract } from './partner-contract.mjs';

const { partnerById } = await import('../dist/partners/index.js');

describe('${id} partner adapter', () => partnerContract(partnerById('${id}')));
`;
}

export function registryLine(id: string): { importLine: string; registerLine: string } {
  return { importLine: `import { ${camel(id)} } from './${id}.js';`, registerLine: `registerPartner(${camel(id)});` };
}
