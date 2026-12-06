"""Practice a transaction on Robinhood Chain through Stuntman, from plain Python.

No packages needed. Start Stuntman first:

    npx stuntman init --new --eth 1
    npx stuntman rpc

then run:  python3 practice.py
Set STUNTMAN_ENDPOINT to use a witness endpoint instead.
"""
import json
import os
import urllib.request

ENDPOINT = os.environ.get("STUNTMAN_ENDPOINT", "http://127.0.0.1:8545")


def rpc(method, params=None):
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params or []}).encode()
    req = urllib.request.Request(ENDPOINT, data=body, headers={"content-type": "application/json"})
    with urllib.request.urlopen(req, timeout=60) as res:
        out = json.load(res)
    if "error" in out:
        raise RuntimeError(out["error"]["message"])
    return out["result"]


status = rpc("stuntman_status")
account = status["account"]
print(f"Practicing as {account} on chain {status['chainId']}. Nothing is ever broadcast.")

for row in rpc("stuntman_balances"):
    print(f"  {row['symbol']:<8} {row['formatted']}")

# 0.01 ETH to the dead address. Stuntman signs with the practice key and plays
# the transaction out at the latest block with practice money.
tx_hash = rpc("eth_sendTransaction", [{"from": account, "to": "0x000000000000000000000000000000000000dEaD", "value": hex(10**16)}])
receipt = rpc("eth_getTransactionReceipt", [tx_hash])
print(f"Practice transaction {tx_hash}: {'filled' if receipt['status'] == '0x1' else 'failed'}")

take = next(t for t in rpc("stuntman_takes", [5]) if t["txHash"].lower() == tx_hash.lower())
print(f"Take {take['id']}: {take['summary']}")
if take.get("reason"):
    print(f"  Why: {take['reason']}")
