// A Virtuals GAME agent with a Stuntman worker: it practices on Robinhood Chain.
import { GameAgent } from '@virtuals-protocol/game';
import { stuntmanWorker } from 'stuntman/game';

if (!process.env.GAME_API_KEY) {
  console.error('Set GAME_API_KEY to run the agent, or run "npm run check" to try the worker without one.');
  process.exit(1);
}
const endpoint = process.env.STUNTMAN_ENDPOINT ?? 'http://127.0.0.1:8545';

const agent = new GameAgent(process.env.GAME_API_KEY, {
  name: 'Practice trader',
  goal: 'Practice a small ETH transfer on Robinhood Chain and report the result.',
  description: 'Practices every trade with Stuntman before it is real. Nothing it sends is broadcast.',
  workers: [await stuntmanWorker({ endpoint })],
});

await agent.init();
for (let step = 0; step < 4; step++) await agent.step({ verbose: true });
