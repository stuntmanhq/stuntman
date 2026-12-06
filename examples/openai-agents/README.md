# OpenAI Agents SDK agent on Stuntman

An agent built with the OpenAI Agents SDK, given Stuntman's practice tools. Every transaction it sends is simulated at the latest block of Robinhood Chain with practice money and never broadcast.

```bash
npx stuntman init --new --eth 1
npx stuntman rpc                      # in its own terminal
npm install
npm run check                         # the tools, no model needed
OPENAI_API_KEY=... npm start          # the agent
OPENAI_API_KEY=... npm start -- "Practice sending 0.05 ETH to 0x...dEaD"
```

Set `MODEL` to pick a model and `STUNTMAN_ENDPOINT` to use a witness endpoint.
