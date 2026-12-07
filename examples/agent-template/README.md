# Stuntman agent template

[![Stuntman practice gate](https://github.com/OWNER/REPO/actions/workflows/stuntman.yml/badge.svg)](https://github.com/OWNER/REPO/actions/workflows/stuntman.yml)
<!-- After "npx stuntman witness", replace this line with the output of "npx stuntman badge --style ready". -->

A minimal trading agent for Robinhood Chain with a practice gate in CI. Every pull request runs the agent against [Stuntman](https://stuntmanhq.xyz)'s practice RPC: real contracts and real prices, practice money, nothing broadcast. The check fails if the agent's scorecard is not ready.

The agent in `agent.js` is plain [viem](https://viem.sh). It reads `RPC_URL`, buys a little USDG with ETH through Uniswap v3, and sells it back. No model or API key is needed.

## Use this template

1. Click **Use this template** on GitHub and create your repo.
2. Replace `agent.js` with your agent, or edit it. Keep reading the RPC from `RPC_URL`. If your agent starts with something other than `npm start`, change `run:` in `.github/workflows/stuntman.yml`.
3. Open a pull request. The **Stuntman practice gate** check runs your agent and posts its scorecard in the job summary.

The limits live in `stuntman.ci.json`:

```json
{ "maxBadRate": "10%", "maxDrawdown": "20%", "minTakes": 25 }
```

## Run it on your machine

```bash
npm install
npx stuntman init --new
npx stuntman rpc
```

Then, in a second terminal:

```bash
RPC_URL=http://127.0.0.1:8545 npm start
npx stuntman scorecard --ci
```

To watch the gate fail, run the agent with `RECKLESS=1`: it sizes up and takes any price.
