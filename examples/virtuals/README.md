# Virtuals GAME agent on Stuntman

A GAME agent with a Stuntman worker: practice status, balances, transactions, takes and practice money on Robinhood Chain. Nothing is broadcast.

```bash
npx stuntman init --new --eth 1
npx stuntman rpc                      # in its own terminal
npm install
npm run check                         # the worker, no GAME key needed
GAME_API_KEY=... npm start            # the agent
```

GAME agents whose plugins send their own transactions can skip the worker: sign the wallet up with `npx stuntman witness --key-env WALLET_PRIVATE_KEY` and set `RPC_PROVIDER_URL` to the endpoint it prints.
