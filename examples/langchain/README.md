# LangChain agent on Stuntman

A LangChain agent (`createAgent`, LangGraph underneath) with Stuntman's practice tools: balances, takes, status, practice money and practice transactions on Robinhood Chain. Nothing is broadcast.

```bash
npx stuntman init --new --eth 1
npx stuntman rpc                      # in its own terminal
npm install
npm run check                         # the tools, no model needed
OPENAI_API_KEY=... npm start          # the agent
OPENAI_API_KEY=... npm start -- "Practice sending 0.05 ETH to 0x...dEaD"
```

Set `MODEL` to use another chat model in LangChain's `provider:model` form (install that provider's package), and `STUNTMAN_ENDPOINT` to use a witness endpoint.
