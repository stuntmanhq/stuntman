/** Every "stuntman connect" target, with the line "stuntman connect" prints for it. */
export const CONNECT_TARGETS: readonly (readonly [string, string])[] = [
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
  ['attesta', 'Attesta GPU rentals'],
  ['openclaw', 'OpenClaw'],
  ['priors', 'Priors'],
];

export const CONNECT_TARGET_NAMES = CONNECT_TARGETS.map(([name]) => name);
