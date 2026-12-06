# Coinbase AgentKit on Stuntman

AgentKit's viem wallet on Robinhood Chain, pointed at Stuntman, so every AgentKit action that sends a transaction is practiced and never broadcast. This example calls the actions directly, so it needs no model key.

```bash
npx stuntman init --new --eth 1
npx stuntman rpc            # in its own terminal
npm install
npm start
```

It uses the practice key from `npx stuntman init --new`. To practice as your own agent wallet, set `AGENT_KEY` and sign it up with `npx stuntman witness --key-env AGENT_KEY`, then set `STUNTMAN_ENDPOINT` to the endpoint it prints. To give the actions to an LLM agent, pass `agentkit` to AgentKit's LangChain or Vercel AI SDK extension as usual.
