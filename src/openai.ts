// Stuntman for the OpenAI Agents SDK.
//
//   import { Agent, run } from '@openai/agents';
//   import { stuntmanTools, PRACTICE_INSTRUCTIONS } from 'stuntman/openai';
//
//   const agent = new Agent({
//     name: 'Trader',
//     instructions: `${PRACTICE_INSTRUCTIONS} Trade tokenized stocks on Robinhood Chain.`,
//     tools: await stuntmanTools({ endpoint: process.env.STUNTMAN_ENDPOINT }),
//   });
//
// The tools practice transactions on Robinhood Chain through a Stuntman
// endpoint: simulated at the latest block with practice money, never
// broadcast. With a witness endpoint, every take is kept on the agent's
// public record.

import { loadPeer } from './peer.js';
import { practiceTools, PRACTICE_INSTRUCTIONS } from './practice.js';

export { PRACTICE_INSTRUCTIONS };

interface AgentsModule {
  tool: (options: { name: string; description: string; parameters: unknown; execute: (input: Record<string, unknown>) => Promise<string> }) => unknown;
}

export interface StuntmanToolsOptions {
  /** A witness endpoint (https://stuntmanhq.xyz/w/...) or a local practice RPC. */
  endpoint?: string;
}

/** Stuntman practice tools for an OpenAI Agents SDK agent. */
export async function stuntmanTools(options: StuntmanToolsOptions = {}): Promise<unknown[]> {
  const endpoint = options.endpoint ?? process.env.STUNTMAN_ENDPOINT ?? 'http://127.0.0.1:8545';
  const { mod, z } = await loadPeer<AgentsModule>('@openai/agents', '@openai/agents zod');
  return practiceTools(endpoint, z).map((t) => mod.tool({ name: t.name, description: t.description, parameters: t.schema, execute: (input) => t.run(input ?? {}) }));
}
