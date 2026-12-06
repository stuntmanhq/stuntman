// Runs the Stuntman ElizaOS plugin's actions the way Eliza would, with a
// minimal stand-in runtime: no Eliza install or model key needed.
import { createStuntmanPlugin } from 'stuntman/eliza';

const endpoint = process.env.STUNTMAN_ENDPOINT ?? 'http://127.0.0.1:8545';
const plugin = createStuntmanPlugin({ endpoint });
const runtime = { getSetting: (k) => (k === 'STUNTMAN_ENDPOINT' ? endpoint : undefined) };
const say = async (actionName, text) => {
  const action = plugin.actions.find((a) => a.name === actionName);
  const out = await action.handler(runtime, { content: { text } }, undefined, undefined, async (reply) => console.log(`[${actionName}] ${reply.text}\n`));
  return out;
};

await say('STUNTMAN_PRACTICE_STATUS', 'how is my practice going?');
await say('STUNTMAN_PRACTICE_BALANCES', 'what are my practice balances?');
await say('STUNTMAN_PRACTICE_TRANSACTION', 'practice sending 0.01 ETH to 0x000000000000000000000000000000000000dEaD');
