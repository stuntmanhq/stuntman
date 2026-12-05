// Stuntman for Coinbase AgentKit.
//
//   import { AgentKit } from '@coinbase/agentkit';
//   import { stuntmanWalletProvider, stuntmanActionProvider } from 'stuntman/agentkit';
//
//   const agentkit = await AgentKit.from({
//     walletProvider: await stuntmanWalletProvider({ privateKey: process.env.AGENT_KEY, endpoint: process.env.STUNTMAN_ENDPOINT }),
//     actionProviders: [await stuntmanActionProvider({ endpoint: process.env.STUNTMAN_ENDPOINT }), ...yourOtherProviders],
//   });
//
// The wallet provider is AgentKit's own viem wallet on Robinhood Chain, pointed
// at a Stuntman endpoint: every action that sends a transaction is played out
// at the latest block with practice money and never broadcast. The action
// provider adds practice balances, takes, status and practice money. With a
// witness endpoint, every take is also kept on the agent's public record.

import { createRequire } from 'node:module';
import { createWalletClient, defineChain, http, type Chain } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { DEFAULT_CHAIN_ID } from './config.js';
import { practiceTools, type ZodLike } from './practice.js';

const requireHere = createRequire(import.meta.url);

/** The pieces of @coinbase/agentkit used here. */
interface AgentKitModule {
  ViemWalletProvider: new (walletClient: unknown, gasConfig?: { rpcUrl?: string; gasLimitMultiplier?: number }) => unknown;
  customActionProvider: (actions: { name: string; description: string; schema: unknown; invoke: (args: Record<string, unknown>) => Promise<string> }[]) => unknown;
}

type Zod = ZodLike;

async function loadAgentKit(): Promise<{ ak: AgentKitModule; z: Zod }> {
  let path: string;
  try {
    path = requireHere.resolve('@coinbase/agentkit');
  } catch {
    throw new Error('stuntman/agentkit needs Coinbase AgentKit. Install it with: npm install @coinbase/agentkit');
  }
  const ak = requireHere(path) as AgentKitModule;
  // AgentKit turns action schemas into tool definitions with its own zod, so
  // the schemas must come from that same copy.
  const z = createRequire(path)('zod') as Zod;
  return { ak, z };
}

const DEFAULT_ENDPOINT = 'http://127.0.0.1:8545';

function robinhoodChain(endpoint: string): Chain {
  return defineChain({
    id: DEFAULT_CHAIN_ID,
    name: 'Robinhood Chain',
    nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    rpcUrls: { default: { http: [endpoint] } },
    blockExplorers: { default: { name: 'Blockscout', url: 'https://robinhoodchain.blockscout.com' } },
  });
}

export interface StuntmanWalletOptions {
  /** The agent wallet's private key. It signs locally; Stuntman never sees it. */
  privateKey: string;
  /** A witness endpoint (https://stuntmanhq.xyz/w/...) or a local practice RPC. */
  endpoint?: string;
}

/** AgentKit's viem wallet on Robinhood Chain, practicing through Stuntman. */
export async function stuntmanWalletProvider(options: StuntmanWalletOptions): Promise<unknown> {
  const endpoint = options.endpoint ?? process.env.STUNTMAN_ENDPOINT ?? DEFAULT_ENDPOINT;
  const key = String(options.privateKey ?? '').trim();
  if (!/^(0x)?[0-9a-fA-F]{64}$/.test(key)) throw new Error('stuntmanWalletProvider needs the agent wallet private key (64 hex characters).');
  const { ak } = await loadAgentKit();
  const walletClient = createWalletClient({
    account: privateKeyToAccount((key.startsWith('0x') ? key : `0x${key}`) as `0x${string}`),
    chain: robinhoodChain(endpoint),
    transport: http(endpoint),
  });
  // rpcUrl points AgentKit's receipt and balance reads at Stuntman too, so it
  // sees practice transactions and practice balances.
  return new ak.ViemWalletProvider(walletClient, { rpcUrl: endpoint });
}

export interface StuntmanActionOptions {
  endpoint?: string;
}

/** Practice actions for an AgentKit agent. */
export async function stuntmanActionProvider(options: StuntmanActionOptions = {}): Promise<unknown> {
  const endpoint = options.endpoint ?? process.env.STUNTMAN_ENDPOINT ?? DEFAULT_ENDPOINT;
  const { ak, z } = await loadAgentKit();
  return ak.customActionProvider(practiceTools(endpoint, z).map((t) => ({ name: t.name, description: t.description, schema: t.schema, invoke: t.run })));
}
