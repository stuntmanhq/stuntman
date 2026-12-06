// Coinbase AgentKit on Stuntman: AgentKit's own wallet and actions, with every
// transaction practiced on Robinhood Chain. No model needed: the actions are
// called directly, the way an agent's tool calls would.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { AgentKit, walletActionProvider, erc20ActionProvider } from '@coinbase/agentkit';
import { stuntmanWalletProvider, stuntmanActionProvider } from 'stuntman/agentkit';

const endpoint = process.env.STUNTMAN_ENDPOINT ?? 'http://127.0.0.1:8545';
// The practice key from "npx stuntman init --new", unless AGENT_KEY is set.
const privateKey = process.env.AGENT_KEY ?? JSON.parse(readFileSync(join(process.env.STUNTMAN_HOME ?? join(homedir(), '.stuntman'), 'config.json'), 'utf8')).practiceKey;
if (!privateKey) {
  console.error('Run "npx stuntman init --new --eth 1" first, or set AGENT_KEY to the agent wallet key.');
  process.exit(1);
}

const agentkit = await AgentKit.from({
  walletProvider: await stuntmanWalletProvider({ privateKey, endpoint }),
  actionProviders: [await stuntmanActionProvider({ endpoint }), walletActionProvider(), erc20ActionProvider()],
});
const actions = agentkit.getActions();
const act = (name, args = {}) => {
  const a = actions.find((x) => x.name.endsWith(name));
  return a.invoke(a.schema.parse(args));
};

console.log(await act('get_wallet_details'));
console.log(await act('native_transfer', { to: '0x000000000000000000000000000000000000dEaD', value: '0.01' }));
console.log(await act('stuntman_practice_takes', { limit: 3 }));
