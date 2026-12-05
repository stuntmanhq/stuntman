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
import { practiceActions } from './practice.js';

const requireHere = createRequire(import.meta.url);

/** The pieces of @coinbase/agentkit used here. */
interface AgentKitModule {
  ViemWalletProvider: new (walletClient: unknown, gasConfig?: { rpcUrl?: string; gasLimitMultiplier?: number }) => unknown;
  customActionProvider: (actions: { name: string; description: string; schema: unknown; invoke: (args: Record<string, unknown>) => Promise<string> }[]) => unknown;
}

interface Zod {
  object: (shape: Record<string, unknown>) => unknown;
  string: () => { describe: (d: string) => unknown; optional: () => { describe: (d: string) => unknown } };
  number: () => { int: () => { min: (n: number) => { max: (n: number) => { optional: () => { describe: (d: string) => unknown } } } } };
}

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
  const a = practiceActions(endpoint);
  const text = (out: string | { ok: boolean; text: string }) => (typeof out === 'string' ? out : out.ok ? out.text : `Failed: ${out.text}`);
  const safe = (fn: (args: Record<string, unknown>) => Promise<string | { ok: boolean; text: string }>) => async (args: Record<string, unknown>) => {
    try {
      return text(await fn(args ?? {}));
    } catch (err) {
      return `Failed: ${(err as Error).message}`;
    }
  };
  return ak.customActionProvider([
    {
      name: 'stuntman_practice_status',
      description: 'Show the practice account on Robinhood Chain, recent practice results, and whether takes are witnessed on a public record. Every transaction this agent sends is practice: simulated, never broadcast.',
      schema: z.object({}),
      invoke: safe(() => a.status()),
    },
    {
      name: 'stuntman_practice_balances',
      description: 'Practice balances of ETH and tokens on Robinhood Chain. These are practice money, not real funds.',
      schema: z.object({}),
      invoke: safe(() => a.balances()),
    },
    {
      name: 'stuntman_practice_takes',
      description: 'Recent practice takes, newest first, with results and the reason for any failure.',
      schema: z.object({ limit: z.number().int().min(1).max(50).optional().describe('How many takes, up to 50. Default 10.') }),
      invoke: safe((args) => a.takes(Number(args.limit ?? 10))),
    },
    {
      name: 'stuntman_send_practice_transaction',
      description: 'Send any transaction in practice: simulated at the latest block of Robinhood Chain with practice money, never broadcast. Returns whether it filled and what changed.',
      schema: z.object({
        to: z.string().optional().describe('Contract or wallet address. Leave out to deploy a contract.'),
        data: z.string().optional().describe('Calldata as 0x hex. Leave out for a plain ETH send.'),
        value: z.string().optional().describe('ETH to send, in wei as a whole number.'),
      }),
      invoke: safe((args) => a.send(args.to as string | undefined, args.data as string | undefined, args.value as string | undefined)),
    },
    {
      name: 'stuntman_add_practice_money',
      description: 'Add practice money on a witness endpoint. It shows on the public record.',
      schema: z.object({
        asset: z.string().describe('ETH or a token address'),
        amount: z.string().describe('Amount in whole units, for example 1 or 250.5'),
      }),
      invoke: safe((args) => a.fund(args.asset as string, args.amount as string)),
    },
  ]);
}
