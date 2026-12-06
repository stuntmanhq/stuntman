// A LangChain agent that practices on Robinhood Chain before anything is real.
import { createAgent } from 'langchain';
import { stuntmanTools, PRACTICE_INSTRUCTIONS } from 'stuntman/langchain';

if (!process.env.OPENAI_API_KEY) {
  console.error('Set OPENAI_API_KEY to run the agent, or run "npm run check" to try the tools without a model.');
  process.exit(1);
}
const endpoint = process.env.STUNTMAN_ENDPOINT ?? 'http://127.0.0.1:8545';
const task = process.argv.slice(2).join(' ') || 'Check your practice balances, then practice sending 0.01 ETH to 0x000000000000000000000000000000000000dEaD and tell me how it went.';

const agent = createAgent({
  model: process.env.MODEL ?? 'openai:gpt-4.1-mini',
  systemPrompt: PRACTICE_INSTRUCTIONS,
  tools: await stuntmanTools({ endpoint }),
});

const out = await agent.invoke({ messages: [{ role: 'user', content: task }] });
console.log(out.messages.at(-1).content);
