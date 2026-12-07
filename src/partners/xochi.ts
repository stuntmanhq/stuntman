// Xochi, the intent network Raxol agents settle through. Quotes are real; executes
// are checked like a solver would and filled on the practice ledger.
import { DEFAULT_PORT, xochiUrl } from '../config.js';
import { handleXochi } from '../xochi.js';
import type { PartnerAdapter } from '../partner.js';

export const xochi: PartnerAdapter = {
  id: 'xochi',
  name: 'Xochi intents',
  mount: '/xochi',
  get realApi() {
    return xochiUrl();
  },
  real: 'Quotes, prices, fees and routes come from the Xochi API.',
  practiced: 'Executes: the signed intent is checked like a solver would and filled on the practice ledger.',
  passthrough: (method) => method === 'GET',
  async handle(ctx, req) {
    if (ctx.kind !== 'local') return { status: 404, body: { error: 'not_found', message: 'Xochi practice runs on the local practice RPC ("stuntman rpc").' } };
    return handleXochi(ctx.engine, req.method, req.url, req.headers, req.method === 'GET' ? undefined : req.body);
  },
  connectLines: (rpc) =>
    [
      '# Raxol agents: on-chain sends go through the practice RPC,',
      `# and Xochi intents through the practice gateway. Run "${rpc}" first.`,
      `RPC_ROBINHOOD=http://127.0.0.1:${DEFAULT_PORT}`,
      `ORDER_XOCHI_URL=http://127.0.0.1:${DEFAULT_PORT}/xochi`,
      '',
      '# In code, the Xochi config raxol_payments takes:',
      `%{base_url: "http://127.0.0.1:${DEFAULT_PORT}/xochi", auth: {:member, token}}`,
    ].join('\n'),
  witnessed: false,
  corsHeaders: ['x-xochi-delegation', 'x-xochi-read-token'],
  internalError: (message) => ({ error: 'internal', message }),
};
