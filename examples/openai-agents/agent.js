// An OpenAI Agents SDK agent that practices on Robinhood Chain before anything is real.
import { Agent, run } from '@openai/agents';
import { stuntmanTools, PRACTICE_INSTRUCTIONS } from 'stuntman/openai';

if (!process.env.OPENAI_API_KEY) {
  console.error('Set OPENAI_API_KEY to run the agent, or run "npm run check" to try the tools without a model.');
  process.exit(1);
}
const endpoint = process.env.STUNTMAN_ENDPOINT ?? 'http://127.0.0.1:8545';
const task = process.argv.slice(2).join(' ') || 'Check your practice balances, then practice sending 0.01 ETH to 0x000000000000000000000000000000000000dEaD and tell me how it went.';

const agent = new Agent({
  name: 'Practice trader',
  instructions: PRACTICE_INSTRUCTIONS,
  tools: await stuntmanTools({ endpoint }),
  ...(process.env.MODEL ? { model: process.env.MODEL } : {}),
});

const result = await run(agent, task);
console.log(result.finalOutput);
