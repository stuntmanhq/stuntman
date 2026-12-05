// Stuntman for LangChain and LangGraph.
//
//   import { createAgent } from 'langchain';
//   import { stuntmanTools, PRACTICE_INSTRUCTIONS } from 'stuntman/langchain';
//
//   const agent = createAgent({
//     model: 'openai:gpt-5',
//     systemPrompt: PRACTICE_INSTRUCTIONS,
//     tools: await stuntmanTools({ endpoint: process.env.STUNTMAN_ENDPOINT }),
//   });
//
// The tools are standard LangChain tools, so they also work in LangGraph's
// ToolNode and any agent that takes LangChain tools. Every transaction is
// practiced on Robinhood Chain through a Stuntman endpoint and never broadcast.

import { loadPeer } from './peer.js';
import { practiceTools, PRACTICE_INSTRUCTIONS } from './practice.js';

export { PRACTICE_INSTRUCTIONS };

interface ToolsModule {
  tool: (fn: (input: Record<string, unknown>) => Promise<string>, fields: { name: string; description: string; schema: unknown }) => unknown;
}

export interface StuntmanToolsOptions {
  /** A witness endpoint (https://stuntmanhq.xyz/w/...) or a local practice RPC. */
  endpoint?: string;
}

/** Stuntman practice tools for LangChain and LangGraph agents. */
export async function stuntmanTools(options: StuntmanToolsOptions = {}): Promise<unknown[]> {
  const endpoint = options.endpoint ?? process.env.STUNTMAN_ENDPOINT ?? 'http://127.0.0.1:8545';
  const { mod, z } = await loadPeer<ToolsModule>('@langchain/core', '@langchain/core zod', '@langchain/core/tools');
  return practiceTools(endpoint, z).map((t) => mod.tool((input) => t.run(input ?? {}), { name: t.name, description: t.description, schema: t.schema }));
}
