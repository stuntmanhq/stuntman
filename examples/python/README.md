# Python on Stuntman

A plain Python script, standard library only, that practices a transaction on Robinhood Chain through Stuntman's JSON-RPC endpoint and reads back the take.

```bash
npx stuntman init --new --eth 1
npx stuntman rpc            # in its own terminal
python3 practice.py
```

Any Python agent that talks to an RPC (web3.py, eth-account plus raw transactions) practices the same way: point its RPC URL at `http://127.0.0.1:8545`, or at a witness endpoint from `npx stuntman witness` for a public record.
