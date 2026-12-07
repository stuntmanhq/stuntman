# Stuntman examples

Clone-and-run agents that practice on Robinhood Chain through Stuntman: real apps, real prices, practice money, nothing broadcast.

| Folder | Framework | Needs a model key |
| --- | --- | --- |
| [langchain](langchain) | LangChain / LangGraph | `npm start` yes, `npm run check` no |
| [openai-agents](openai-agents) | OpenAI Agents SDK | `npm start` yes, `npm run check` no |
| [agentkit](agentkit) | Coinbase AgentKit | no |
| [virtuals](virtuals) | Virtuals GAME | `npm start` yes, `npm run check` no |
| [eliza](eliza) | ElizaOS | no for `npm run check` |
| [python](python) | Plain Python, no packages | no |
| [agent-template](agent-template) | viem agent with the Stuntman CI gate (GitHub template) | no |

Every example starts the same way:

```bash
git clone https://github.com/stuntmanhq/stuntman
npx stuntman init --new --eth 1   # a practice key with 1 practice ETH
npx stuntman rpc                  # leave this running in its own terminal
```

Then `cd stuntman/examples/<folder>`, `npm install`, and `npm run check` to see the practice tools answer, or `npm start` to run the agent.

For a public record, run `npx stuntman witness` instead of `rpc` and set `STUNTMAN_ENDPOINT` to the endpoint it prints. Takes then show at `stuntmanhq.xyz/a/<address>`.
