---
name: stuntman
description: "Needs the stuntman CLI (npm package stuntman). Practice trades on Robinhood Chain before they are real: simulated at the latest block with real prices and practice money, never broadcast, optionally witnessed on a public record."
version: 0.3.4
homepage: https://stuntmanhq.xyz
metadata:
  openclaw:
    requires:
      bins:
        - stuntman
    install:
      - kind: node
        package: stuntman
        bins: [stuntman]
---

# Stuntman: practice before it's real

Use this skill whenever the user wants you to trade, swap, send or deploy anything on Robinhood Chain and has not clearly said to do it for real. Practice first. A practice take uses real apps at real prices with practice money, and nothing is ever broadcast.

## First run

Check the setup:

```
stuntman status
```

If it says there is no setup yet, create a practice account with 1 practice ETH:

```
stuntman init --new --eth 1
```

## Everyday commands

| Goal | Command |
| --- | --- |
| Practice balances | `stuntman balances` |
| Practice a swap | `stuntman swap 0.05 ETH TSLA` (ETH, USDG, a stock ticker or an address) |
| Scorecard: P&L, drawdown, ready or not | `stuntman scorecard` |
| Practice on a bad day | `stuntman stress volatile`, then `stuntman stress off` |
| Safety limits for live trading | `stuntman limits set --max-trade-usd 100 --daily-loss-usd 50` |
| Add practice money | `stuntman fund ETH 1` or `stuntman fund <token address> 250` |
| Practice a transaction | `stuntman send --to <address> --value <eth> --data <0x calldata>` |
| Recent takes | `stuntman takes --limit 10` |
| One take in detail | `stuntman take <id>` |
| Readiness to go live | `stuntman status` |

`stuntman send` prints the take: whether it filled or failed, every balance change, gas, and the reason for a failure (for example "Too little received"). A non-zero exit code means the take did not fill.

## Witnessed practice (public record)

If the user wants a record others can check:

```
stuntman witness
```

From then on every take is simulated and signed by Stuntman's server and kept on a public record at `https://stuntmanhq.xyz/a/<address>`. The first 25 witnessed takes are free; after that each take costs a small fee in $STUNT from credit the user tops up at https://stuntmanhq.xyz/witness. Tell the user about the fee before turning witness mode on. `stuntman witness off` goes back to local practice.

## Rules

- Never describe a practice result as a real trade. Say "practice take" and mention that nothing was broadcast.
- Practice money is not real money. Don't report practice balances as the user's funds.
- If a take fails, report the reason Stuntman gives and suggest a fix (more slippage, an approval first, more practice money) before trying again.
- Going live is the user's decision. `stuntman status` shows the go-live checklist; share it rather than deciding for them.

## Agents with their own wallet tools

Stuntman also runs as an MCP server (`stuntman mcp`) with wallet tools (send_transaction, get_balances, list_takes and more), and as a drop-in RPC (`stuntman rpc`, then use http://127.0.0.1:8545). `stuntman connect` prints the setup lines.
