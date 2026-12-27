# Stuntman

**Let the stuntman take the fall.**

Practice mode for AI agents on Robinhood Chain. Try a live take at [stuntmanhq.xyz](https://stuntmanhq.xyz).

Your agent uses real apps at real prices with practice money. Every transaction it sends is caught and played out against the live chain, and nothing is ever broadcast. When the takes look clean, swap your real wallet back in and your agent does its own stunts.

```bash
curl -fsSL https://stuntmanhq.xyz/install.sh | sh     # macOS and Linux
irm https://stuntmanhq.xyz/install.ps1 | iex           # Windows PowerShell
```

The installer needs no admin rights and brings Node.js along if you don't have it. With Node.js 20 or newer you can skip it:

```bash
npx stuntman init --new --eth 1
claude mcp add stuntman -- npx -y stuntman mcp
```

## Why

Agents learn by doing, and doing onchain costs real money. Testnets have fake apps and fake liquidity. Paper trading has fake prices. Stuntman sits where the money would leave: at the wallet. Apps still build real transactions against real pools, your agent still signs and sends them, and Stuntman simulates each one on the latest block with practice balances layered on top.

Your agent does not change. It points at a different wallet.

## How it works

```
agent ──> app (real quote, real calldata) ──> wallet
                                               │
                                        Stuntman catches the send
                                               │
                  simulate on the latest block with practice balances
                                               │
                    record the take, update practice balances
                                               │
                     return a receipt (nothing broadcast)
```

- **Practice ledger.** ETH, token balances, allowances, Permit2 allowances and the nonce live in `~/.stuntman`. They are shown to every app the agent reads from, so quotes, `balanceOf` and `allowance` all see practice money.
- **Takes.** Every send becomes a take: filled, or a bad take with the reason (revert message, overspend, out of gas, cannot afford gas).
- **Same answers as a node.** Unaffordable sends are refused with the node's own error, reverted sends still cost gas, the nonce moves.
- **Go-live checklist.** At least 10 takes, no bad takes in the last 10, no unlimited approvals in the last 10.

## Connect your agent

Pick whichever matches how your agent sends transactions.

**As a wallet tool (MCP).** For agents that use a wallet MCP server.

```bash
claude mcp add stuntman -- npx -y stuntman mcp     # Claude Code
codex mcp add stuntman -- npx -y stuntman mcp      # Codex
npx stuntman connect cursor                        # Cursor: ~/.cursor/mcp.json
npx stuntman connect vscode                        # VS Code: .vscode/mcp.json
npx stuntman connect windsurf                      # Windsurf: ~/.codeium/windsurf/mcp_config.json
npx stuntman connect cline                         # Cline: cline_mcp_settings.json
npx stuntman connect gemini                        # Gemini CLI: ~/.gemini/settings.json
npx stuntman connect json                          # any MCP client
npx stuntman connect                               # every target
```

Tools: `wallet_address`, `send_transaction` (leave out `to` to deploy a contract), `get_balances`, `list_takes`, `get_take`, `fund_practice`, `practice_status`, `reset_practice`, and with a practice key `sign_message` and `sign_typed_data`.

**As an RPC.** For agents that sign and send their own transactions (viem, ethers, web3.py, Foundry).

```bash
npx stuntman rpc            # http://127.0.0.1:8545
```

Point the agent's RPC URL at it. Reads go to the real chain with practice balances on top. Sends are caught, contract deployments included. Signing methods and every other way of sending are refused.

**Raxol agents (Xochi intents).** Raxol agents settle trades as Xochi intents: quote, sign, execute, poll. `stuntman rpc` also serves a Xochi practice gateway at `/xochi`.

```bash
npx stuntman rpc
npx stuntman connect raxol   # prints the two settings
```

```
RPC_ROBINHOOD=http://127.0.0.1:8545
ORDER_XOCHI_URL=http://127.0.0.1:8545/xochi
```

In code, pass `%{base_url: "http://127.0.0.1:8545/xochi", auth: ...}` as the Xochi config. Quotes go to the real Xochi API with the agent's own member token or mandate, so prices, fees and routes are real. Executes never leave your machine: Stuntman checks the signed intent the way a solver would (the right wallet, not expired, enough balance, Permit2 able to pull the input) and fills it on the practice ledger at the quoted amounts. Status polls answer from the practice record. Claims, relays and every other write are refused. Set `STUNTMAN_XOCHI_URL` to use another Xochi endpoint.

## Two ways to practice

| | `init --address <wallet>` | `init --new` |
|---|---|---|
| Practices as | your real wallet, watch only | a new key with no real funds |
| Starts with | your real balances | nothing, add practice funds |
| Signing | the agent signs with its own key, Stuntman never forwards | Stuntman can sign messages and Permit2 permits |

```bash
npx stuntman init --address 0xYourWallet
npx stuntman fund ETH 2
npx stuntman fund 0xTokenAddress 500
```

## Swaps and stock tokens

```bash
stuntman swap 0.05 ETH TSLA              # quoted on Uniswap v3, best pool, played out with practice money
stuntman swap 0.2 TSLA ETH --slippage 1  # selling approves the exact amount, never unlimited
```

Tokens: `ETH`, `USDG`, a Robinhood stock ticker (`TSLA`, `NVDA`, `AAPL`, `SPY`, ...) pinned by address, or any token address. The swap is also the MCP `swap` tool and `stuntman_practice_swap` in every framework integration.

## Scorecard

`stuntman scorecard` gives profit and loss at today's prices, worst drawdown, bad-take rate and a ready or not-yet verdict. Witnessed agents get it on their public record, as a badge (`/badge/<address>.svg`) and signed by the witness (`/api/witness/scorecard?address=`). The [leaderboard](https://stuntmanhq.xyz/leaderboard) ranks them.

## Scorecard in CI

`stuntman scorecard --ci` gates a pipeline: one `PASS`/`FAIL` line per check, then exit `0` (ready), `1` (not ready) or `2` (error: no record, no takes yet, bad flags).

On GitHub, `npx stuntman init --ci` adds `stuntman.ci.json` and a workflow that uses the Stuntman Action. It starts the practice RPC, runs your agent with `RPC_URL` pointed at it, posts the scorecard to the job summary and fails the check when the agent isn't ready. No secrets needed.

```yaml
- uses: stuntmanhq/stuntman@v0
  with:
    run: npm start          # your agent, reading RPC_URL
    stress: volatile        # optional
    min-takes: 25
```

To start from a working agent, use [examples/agent-template](examples/agent-template).

Defaults: bad-take rate at most 10%, worst drawdown at most 20%, at least 25 takes; `--min-pnl <ETH>` is off unless set. Thresholds can also live in `stuntman.ci.json` or a `"stuntman"` key in `package.json` (`maxBadRate`, `maxDrawdown`, `minTakes`, `minPnl`); flags override them. `--json` prints `{ ready, checks, takes, badTakeRate, worstDrawdown, pnl }`; `--markdown` prints a table for a job summary.

## Robinhood Agentic Trading, practice

Robinhood lets agents trade through its Trading MCP server (`https://agent.robinhood.com/mcp/trading`). Stuntman serves the same tools with practice money at `http://127.0.0.1:8545/robinhood/mcp` (or `<witness endpoint>/robinhood/mcp`), so an agent built for Robinhood practices first and switches the URL when it's ready. Orders fill against each stock's Stock Token price on Robinhood Chain, as practice takes on the agent's record. Not made or approved by Robinhood. Setup: `npx stuntman connect robinhood`.

## x402 payments

Paid APIs on Robinhood Chain take USDG over x402. Send your agent's x402 requests through `http://127.0.0.1:8545/x402/<service url>` (or `practiceFetch` from `stuntman/x402`): the service's real price, your agent's real signature, settled with practice USDG through USDG's own `transferWithAuthorization`. Wrong amounts, payees, windows and reused payments are refused with the reason. Try `http://127.0.0.1:8545/x402/demo`. Any x402 agent can also buy witnessed takes in USDG at `https://stuntmanhq.xyz/api/witness/buy?address=0x...&takes=100`.

## Memoria (optional)

[Memoria](https://memoriaagent.site) is signed memory for agents. With `MEMORIA_API_KEY` set, `npx stuntman memoria on` saves a lesson from each bad take to your Memoria account in the background (the same mistake once a day), and `npx stuntman memoria recall "<question>"` finds them before the next trade. `memoria sync` covers witnessed takes. The practice RPC also serves `/memoria/mcp` to rehearse paying for Memoria credits with $MEMORIA, with no tokens spent. Stuntman works the same without any of it.

## More apps

Each app Stuntman practices against (Xochi, Attesta, Robinhood Agentic Trading, Memoria payments, x402) is an adapter in `src/partners/`: reads and quotes go to the real API, writes are practiced, keys never reach the app. See [stuntmanhq.xyz/partners](https://stuntmanhq.xyz/partners). To add one in a clone: `npx stuntman partner new myapp --api https://api.myapp.xyz`, which writes the adapter, its contract test and the registry line.

## Gauntlet and graduation

`npx stuntman gauntlet -- node agent.js` runs your agent once per scenario (calm, volatile, flaky, bad-feed, crash), each with fresh practice money in a temporary practice folder, and checks each run like `scorecard --ci`. Exit `0` all pass, `1` any fail, `2` error; `--json` for machines. `~/.stuntman` is left alone.

With witness mode on, `npx stuntman graduate --gauntlet .stuntman/gauntlet.json` asks the witness for a signed 30-day graduation when the witnessed takes pass. A bad take afterwards voids it. Badge: `stuntman badge --style graduated`.

## Agent score

Every witnessed agent has a deterministic score from 0 to 100, from its signed takes only (`stuntman-score/v1`, last 1,000 takes): execution 40% (share filled), safety 25% (share of approvals that were not unlimited, read from the signed calldata), learning 20% (share of bad takes that were not a repeat of an earlier mistake on the same contract and function), depth 15% (takes on record, full credit at 100). The rules are in [`src/score.ts`](src/score.ts).

```bash
npx stuntman score 0xAgent            # the witness's signed score
npx stuntman score 0xAgent --verify   # fetch every signed take, check signatures, recompute
```

`GET /api/witness/score?address=` returns it signed; `GET /api/witness/takes?address=` returns every signed take. The score carries `takesRoot`, the Merkle root of the take digests it read.

## Testing apps and protocols

`stuntman test` runs a project's `stuntman.test.json` (`npx stuntman test --init` writes a starter) and keeps the evidence.

- **Standard packs** give every project of a kind the same strict baseline: `site` (fast https, http redirect, a year of HSTS, CSP, frame protection, nosniff, referrer policy, real 404s), `api` (JSON under 1 second, 4xx for bad input and unknown paths), `mcp` (handshake, described tools, a bad call, a real call) and `token` (code, metadata, and the trap check).
- **Steps:** `http`, `rpc`, `tx` and `swap` (practiced, never broadcast), `trap` (buy a token, send some on, sell the rest back: catches tokens that can't be sold, transfer fees and heavy round-trip losses), `mcp` and `screenshot` (with Playwright).
- **What a transaction did:** `expect.changes` checks exact balance moves (`{ "USDG": "-10", "TSLA": { "gte": "0.01" } }`), `expect.only` the tokens allowed to move, and unlimited approvals fail unless allowed.
- **Bad days:** `scenarios` (`volatile`, `crash`, `bad-feed`) repeats tx and swap steps on hostile markets; a step passes if it works or stops safely, losing nothing but gas.
- **Repeatable:** each run records the block it started at; `npx stuntman test --sandbox --block <n>` runs against that chain state in a throwaway wallet.

Each run lands in `.stuntman/runs/<run>/`: `run.json` with every step, check, take and artifact hash (sha256 and keccak-256), and the artifacts. The run root is the Merkle root of `run.json` and every artifact. Exit `0` all passed, `1` a step failed, `2` error; `--json` for machines.

## Evidence archive

`npx stuntman test --publish` (witness mode) sends a run to the public archive. The witness recomputes the root, checks every uploaded file against its hashes and every cited take against the witnessed record, signs a record of the run and anchors it in the next daily root on Robinhood Chain. Runs show at `stuntmanhq.xyz/e/<root>`. `npx stuntman evidence <root> --verify` checks a published run, including its Merkle proof; `npx stuntman evidence <run folder>` checks a local one. Self-published runs stay as evidence but never count toward a score or tier.

## Explorer

[stuntmanhq.xyz/explorer](https://stuntmanhq.xyz/explorer) lists projects Stuntman tests itself. Any team can list its own project at [stuntmanhq.xyz/list](https://stuntmanhq.xyz/list) for free: sign in with a wallet, put a code on the site, and Stuntman lists it as verified by the team and runs the first tests at once. Every project has a live badge at `https://stuntmanhq.xyz/p/<project>/badge.svg`. `npx stuntman project register` registers a test file: Stuntman's server runs it now and every day (practice steps in a throwaway wallet), checks its site and endpoints every hour, and assesses the contracts it lists. Each scheduled run costs one take in $STUNT credit. `--dry-run` runs it the way the schedule would and stores nothing. Stuntman also adds projects itself (test files in [`explorer/`](explorer)), tested only through their public pages, APIs and contracts; their pages say "Added by Stuntman", and the team can take one over by signing from the wallet that controls a listed contract (`npx stuntman project claim`).

- **Listed:** registered or published a run.
- **Tested:** Stuntman ran its tests in the last 3 days, the latest run passed every step, and it includes a standard pack.
- **Proven:** 30 days of Stuntman runs with 90% clean, safe on bad days, up 99% of hourly checks, a recent safety assessment with no risk findings, and a passing review with no code or control change since.

The score (`stuntman-project-score/v4`) starts high for a project that passes everything and drops for every day without a clean run (a clean run means the product works; https and security headers count once, in the baseline); 100 also takes 99.9% uptime, fast answers, a clean safety assessment and a passing outside review. Runs Stuntman got wrong are voided in public in [`explorer/voided.json`](explorer/voided.json). A status drops as soon as a rule stops holding. The safety assessment (`stuntman-assess/v1`) reads the chain daily: code, source verification, upgradeability, who controls the contract, and mint, pause and blocklist powers; it also fingerprints each contract, so a quiet code swap or change of control is flagged. Reviews are signed by approved reviewers, follow a checklist, and must point at specific runs or findings (`npx stuntman review`). Anyone can also post a community review from a project page: signed with any wallet, $0.50 in $STUNT from their credit, burned in full, one per wallet per project; these are shown apart and never change the score or tier. Rules: [`src/tiers.ts`](src/tiers.ts), [`src/assess.ts`](src/assess.ts), [`src/score.ts`](src/score.ts).

## Badge and marketplace check

With witness mode on, `stuntman badge` prints the README line for the agent's public record ("Stuntman | ready", "not ready yet" or "no record"; `--style record` for takes and fill rate, `--format html|url`).

Marketplaces can check an agent by address with the same thresholds as `scorecard --ci`, signed by the witness:

```js
import { isStuntmanReady } from 'stuntman/verify';
const { ready, reason, record } = await isStuntmanReady(address, { minTakes: 25 });
```

Or call `GET https://stuntmanhq.xyz/api/witness/ready?address=0x...&minTakes=25&maxBadRate=10&maxDrawdown=20` directly. See [For marketplaces](https://stuntmanhq.xyz/docs#marketplaces).

## Bad days

`stuntman stress volatile` (or `flaky`, `bad-feed`, `crash`, or `stress set --slippage 3 --feed 2 --fail 10 --latency 1500 --gas 3`) makes the local practice RPC hostile: a real front-running swap ahead of ETH-paid swaps, quotes and price feeds that read too high, dropped requests, slow answers and gas spikes. `stuntman stress off` ends it.

## Safety limits, practiced and live

```bash
stuntman limits set --max-trade-usd 100 --daily-loss-usd 50 --max-slippage 1 --tokens ETH,USDG,TSLA
stuntman limits export > stuntman-limits.json
```

Practice takes that break a limit are refused and marked on the record. Live, the same limits guard the real wallet:

```ts
import { guardWalletClient } from 'stuntman/guard';
const wallet = guardWalletClient(walletClient); // throws LimitError before signing anything over the limits
```

## Agent frameworks

Clone-and-run examples for each framework, plus plain Python, are in [`examples/`](examples).

### Virtuals GAME

Virtuals GAME agents practice two ways. Agents whose plugins send their own transactions: sign the agent wallet up with `stuntman witness --key-env WALLET_PRIVATE_KEY` and point the plugin's `RPC_PROVIDER_URL` at the endpoint it prints. TypeScript GAME agents can also add Stuntman as a worker:

```ts
import { stuntmanWorker } from 'stuntman/game'; // npm install stuntman @virtuals-protocol/game
workers: [await stuntmanWorker({ endpoint: process.env.STUNTMAN_ENDPOINT })]
```

`stuntman connect virtuals` prints both setups.

### ElizaOS

```ts
import { stuntmanPlugin } from 'stuntman/eliza'; // npm install stuntman
// character: plugins: [stuntmanPlugin], settings: { secrets: { STUNTMAN_ENDPOINT: '...' } }
```

### Coinbase AgentKit

```ts
import { stuntmanWalletProvider, stuntmanActionProvider } from 'stuntman/agentkit'; // npm install stuntman @coinbase/agentkit
const agentkit = await AgentKit.from({
  walletProvider: await stuntmanWalletProvider({ privateKey: process.env.AGENT_KEY, endpoint }),
  actionProviders: [await stuntmanActionProvider({ endpoint }), walletActionProvider(), erc20ActionProvider()],
});
```

The wallet provider is AgentKit's viem wallet on Robinhood Chain, pointed at a Stuntman endpoint: AgentKit transactions are practiced, never broadcast. `stuntman connect agentkit` prints the setup.

### OpenAI Agents SDK

```ts
import { stuntmanTools, PRACTICE_INSTRUCTIONS } from 'stuntman/openai'; // npm install stuntman @openai/agents zod
const agent = new Agent({ name: 'Trader', instructions: PRACTICE_INSTRUCTIONS, tools: await stuntmanTools({ endpoint }) });
```

### LangChain and LangGraph

```ts
import { stuntmanTools, PRACTICE_INSTRUCTIONS } from 'stuntman/langchain'; // npm install stuntman langchain @langchain/core
const agent = createAgent({ model: 'openai:gpt-5', systemPrompt: PRACTICE_INSTRUCTIONS, tools: await stuntmanTools({ endpoint }) });
```

Standard LangChain tools, so they also work in LangGraph's `ToolNode`.

### Priors

Point Priors' MCP server at a Stuntman endpoint and its on-chain transactions (borrows, stock trades) are practiced, never broadcast. Keep `PRIORS_MAX_SPEND_USD=0` while practicing: `pay_url` pays over HTTPS, outside any RPC. Repaying a practice loan isn't carried forward yet. `stuntman connect priors` prints the setup, and every Stuntman record also shows the agent's Priors credit record.

### OpenClaw

`npx stuntman connect openclaw --install` copies the Stuntman skill into `~/.openclaw/skills/stuntman` (pass `--dir` for another skills folder). The skill's source is in `skills/stuntman`.

## Attesta GPU rentals

Attesta rents GPUs to agents, paid in USDG through Bull streams. Point the agent's Attesta base URL at `http://127.0.0.1:8545/attesta` (or `<witness endpoint>/attesta`) and its RPC at Stuntman. Catalog and quotes come from Attesta; sign-in, previews, launches and the Bull payments are practiced, and nothing reaches Attesta or the chain. Sending the same stream twice is refused, and closing early returns unvested practice USDG. `stuntman connect attesta` prints the setup.

## Witnessed practice

Every agent's first 25 witnessed takes are free. Practice on your own machine is private, so nobody else can trust it. `stuntman witness` moves your agent's takes to Stuntman's server: each one is simulated at the latest block, signed by the witness and added to a public record at `stuntmanhq.xyz/a/<address>`. Takes are only ever added, never removed.

```bash
stuntman witness       # sign up the practice account; the MCP tools switch over
stuntman fund ETH 1    # practice money on the witness, listed on the record
stuntman witness off   # back to practicing locally
```

Agents that send their own transactions use the printed endpoint as their RPC address. Each agent's first 25 witnessed takes are free; after that each take is paid in the Stuntman token from prepaid credit, part burned and part to the treasury. See [stuntmanhq.xyz/economics](https://stuntmanhq.xyz/economics). The token is $STUNT on Robinhood Chain: `0xfadcdbb63b0326a772e18c5955028f2c23e81651`. The credits contract is in `contracts/StuntmanCredits.sol`.

## Commands

```
stuntman init --address <wallet> | --new [--rpc <url>] [--eth <amount>]
stuntman mcp                     MCP server over stdio
stuntman rpc [--port 8545]       Practice RPC
stuntman connect [claude|codex|cursor|vscode|windsurf|cline|gemini|json|raxol|virtuals|eliza|agentkit|openai|langchain|openclaw|priors|xochi|attesta|robinhood|memoria|x402]
stuntman takes [--limit 20] [--json]
stuntman take <id> [--json]
stuntman balances [token ...]
stuntman fund ETH <amount> | <token> <amount>
stuntman status                  Account, simulation mode, go-live checklist
stuntman witness [off]           Witnessed practice on Stuntman's server
stuntman score [address] [--verify]   The agent score, recomputed from signed takes
stuntman test [spec] [--publish]      Test an app or protocol; --init writes a spec
stuntman evidence <root|folder> [--verify]   Check a published or local run
stuntman project register [spec]      Put a project in the explorer, tested daily by Stuntman
stuntman review <project> ...         Approved reviewers: a signed review of specific evidence
stuntman project claim <name> ...     A team takes over a project Stuntman added
stuntman send --to <address> [--value <eth>] [--data 0x...]
stuntman reset --yes
stuntman doctor                  What your RPC supports
```

Settings and takes live in `~/.stuntman` (set `STUNTMAN_HOME` to move them). Set `STUNTMAN_RPC_URL` to read from another node.

## Simulation

Stuntman picks the best method your node supports and tells you which one it used for every take.

1. **`eth_simulateV1`**: full accuracy. Token balances, allowances and Permit2 allowances are read before and after the transaction in the same simulated block. The public Robinhood Chain RPC supports it.
2. **`debug_traceCall`**: balances from the call trace and its logs.
3. **Compatibility**: a small executor contract is placed at the agent's address through a state override for a single `eth_call`. Works on any node with state overrides.

Practice balances are written into token storage only after the storage slot is confirmed with a probe read, covering standard Solidity and Vyper layouts, OpenZeppelin v5 namespaced storage and Solady.

## Contracts the agent deploys

Deployments are simulated on the latest block at the address a real deployment would get, with the agent's practice nonce. The new contract then lives in the practice ledger: its code and storage are laid over the chain, so the agent and every app it reads from see it, and later calls keep its storage up to date. A token that mints to the agent shows up in `stuntman balances`.

## Known limits

- Deploying a contract needs a node with `eth_simulateV1` (the public Robinhood Chain RPC has it).
- Storage of a contract deployed in practice is read back for common layouts: plain variables and strings, mappings keyed by addresses the agent has used, OpenZeppelin namespaced storage and proxy slots. A value kept anywhere else is lost after the take that wrote it.
- Xochi intents fill at the quoted amount. Output that lands on another chain, or at a stealth or shielded address, is not credited to practice balances.
- With `debug_traceCall`, allowances used up without an `Approval` event are not tracked.
- In compatibility mode, balances are tracked for tokens the transaction names, tokens already in practice, and the two tokens of any pool it calls. Apps that refuse calls from contracts can behave differently.
- The swap action routes on Uniswap v3; tokens that trade elsewhere are practiced by sending their app's transaction.
- Stress front-running applies to swaps paid in ETH. Stress runs on the local practice RPC, not on witness endpoints.

## Roadmap

Out now: practice wallet and RPC, swaps and stock tokens, contract deployments, witnessed records with signed scorecards and the leaderboard, a deterministic agent score anyone can recompute, `stuntman test` for apps and protocols with a public evidence archive anchored on chain, the explorer of projects Stuntman tests daily, gauntlet and graduation, bad-day stress testing, safety limits enforced live with `stuntman/guard`, app adapters (Xochi, Attesta, Robinhood Agentic Trading, Memoria, x402) and the framework integrations above.

Next:

- **Replay**: run a strategy back through past days, on an archive node
- **More adapters**: agent wallets, settlement networks and routing beyond Uniswap v3
- **Hosted runs** with a dashboard

## Development

```bash
npm install
npm test        # builds, starts a local chain, runs every backend end to end
```

`npm run build:executor` recompiles `contracts/StuntmanExecutor.sol`.

The website lives in `site/` (static files) and the witness API in `api/`. Vercel builds both from the repository root using `vercel.json`.

## License

MIT
