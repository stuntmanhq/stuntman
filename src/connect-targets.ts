// Every "stuntman connect" target: the built-in ones, then one per partner adapter.
import { partners } from './partners/index.js';

const BUILT_IN: readonly (readonly [string, string])[] = [
  ['claude', 'Claude Code'],
  ['codex', 'Codex'],
  ['cursor', 'Cursor'],
  ['vscode', 'VS Code (GitHub Copilot agent mode)'],
  ['windsurf', 'Windsurf'],
  ['cline', 'Cline'],
  ['gemini', 'Gemini CLI'],
  ['json', 'Any MCP app (mcpServers JSON)'],
  ['raxol', 'Raxol agents'],
  ['virtuals', 'Virtuals GAME'],
  ['eliza', 'ElizaOS'],
  ['agentkit', 'Coinbase AgentKit'],
  ['openai', 'OpenAI Agents SDK'],
  ['langchain', 'LangChain and LangGraph'],
  ['openclaw', 'OpenClaw'],
  ['priors', 'Priors'],
];

export const CONNECT_TARGETS: readonly (readonly [string, string])[] = [...BUILT_IN, ...partners().map((p) => [p.id, p.name] as const)];

export const CONNECT_TARGET_NAMES = CONNECT_TARGETS.map(([name]) => name);
