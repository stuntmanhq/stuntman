#!/usr/bin/env node
// Stuntman command line. `npx stuntman` with no arguments shows where you are.

import { CONNECT_TARGETS, CONNECT_TARGET_NAMES } from './connect-targets.js';
import { USDG as USDG_ADDRESS } from './swap.js';
import { agentScore, digestOf, type AgentScore, type SignedTakeRecord } from './score.js';
import { fetchScore, verifyScore } from './score-verify.js';
import { allSteps, checkSpec, playwrightScreenshot, runTests, runText, SpecError, type Call as TestCall, type RunnerDeps, type RunOutput, type Scenario } from './test-runner.js';
import { sandboxPractice } from './sandbox.js';
import { ARTIFACT_MAX_BYTES, ARTIFACTS_MAX, ARTIFACTS_MAX_BYTES } from './evidence.js';
import { verifyEvidence, verifyRunDir } from './evidence-verify.js';
import type { ProjectView } from './explorer.js';
import { statementDigest } from './verify.js';
import { signedFields } from './witness.js';
import { MemoriaClient, isBadTake, memoriaSettings, recallLessons, saveLesson } from './memoria.js';
import { partnerById } from './partners/index.js';
import { partnerAdapterSource, partnerTestSource, registryLine } from './partner-template.js';
import { GAUNTLET_FILE, runGauntlet, saveGauntlet, scenarioLine, gauntletVerdict } from './gauntlet.js';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { getAddress, isAddress, parseUnits, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import {
  DEFAULT_CHAIN_ID,
  DEFAULT_PORT,
  DEFAULT_RPC_URL,
  configPath,
  xochiUrl,
  loadConfig,
  requireConfig,
  saveConfig,
  stuntmanHome,
  type StuntmanConfig,
} from './config.js';
import { RpcClient } from './rpc.js';
import { checksum, fmt, isAddr, readTokenInfo, PERMIT2_ADDRESS } from './chain.js';
import { detectCapabilities, describeCapabilities } from './caps.js';
import { balances, createEngine, fund, runTake, TakeRejected } from './engine.js';
import { readState, readTakes, resetPractice, statePath, takesPath, writeState } from './store.js';
import { formatTake, readiness, sameRefusal } from './report.js';
import { engineCall, startProxy } from './proxy.js';
import { practiceActions } from './practice.js';
import { CI_DEFAULTS, CiError, ciFlags, ciMarkdown, ciText, readCiConfig, runCi, type CiThresholds } from './ci.js';
import type { Scorecard } from './scorecard.js';
import { describeLimits, normalizeLimits, type Limits } from './limits.js';
import { describeStress, normalizeStress, PRESETS as STRESS_PRESETS } from './stress.js';
import { runMcp } from './mcp.js';
import { VERSION } from './version.js';
import { registerWitness, remoteCall, remoteTakes, witnessBase } from './remote.js';
import type { Take } from './store.js';

type Flags = Record<string, string | boolean>;

function parseArgs(argv: string[]): { cmd: string; args: string[]; flags: Flags; rest: string[] } {
  const args: string[] = [];
  const flags: Flags = {};
  // Everything after a bare "--" is another program's command line, kept as it is.
  const dash = argv.indexOf('--');
  const rest = dash === -1 ? [] : argv.slice(dash + 1);
  if (dash !== -1) argv = argv.slice(0, dash);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split('=', 2);
      if (v !== undefined) flags[k] = v;
      else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) flags[k] = argv[++i];
      else flags[k] = true;
    } else if (a === '-h') flags.help = true;
    else if (a === '-v') flags.version = true;
    else args.push(a);
  }
  return { cmd: args.shift() ?? '', args, flags, rest };
}

const out = (s = ''): void => {
  process.stdout.write(`${s}\n`);
};
const err = (s = ''): void => {
  process.stderr.write(`${s}\n`);
};

const HELP = `Stuntman ${VERSION}
Practice mode for AI agents. Real apps, real prices, practice money.
Every send is caught and played out against the live chain. Nothing is broadcast.

Start
  stuntman init --address <wallet>   Practice as your wallet (watch only)
  stuntman init --new                Practice with a new key that can sign messages
    --rpc <url>                      Node to read from (default: Robinhood Chain)
    --eth <amount>                   Start with this much practice ETH
  stuntman init --ci                 Add a GitHub Actions practice gate to this project

Connect your agent
  stuntman mcp                       Practice wallet as an MCP server (stdio)
  stuntman rpc [--port 8545]         Practice RPC for agents that send their own transactions
  stuntman connect [target]          Print the setup line for your agent (no target lists them)

Watch the takes
  stuntman takes [--limit 20]        Recent takes
  stuntman take <id>                 One take in full
  stuntman balances [token ...]      Practice balances
  stuntman status                    Account, simulation mode and go-live checklist
  stuntman scorecard [--json]        Profit and loss, worst drawdown, bad-take rate, ready or not
  stuntman scorecard --ci [--max-bad-rate 10%] [--max-drawdown 20%] [--min-takes 25] [--min-pnl 0]
                                     Gate a CI run: exit 0 ready, 1 not ready, 2 error.
                                     Reads stuntman.ci.json or "stuntman" in package.json
    --json | --markdown              Print JSON, or a Markdown table for a job summary
  stuntman gauntlet [--min-takes 25] [--timeout 300] [--json] -- <your agent command>
                                     Run the agent once per scenario (calm, volatile, flaky,
                                     bad-feed, crash), each checked like scorecard --ci
  stuntman graduate [--min-takes 25] [--gauntlet .stuntman/gauntlet.json]
                                     A signed 30-day graduation for a passing record (witness mode)
  stuntman memoria on|off|status|recall "<question>"|sync
                                     Optional: save lessons from bad takes to Memoria (memoriaagent.site)
  stuntman score [address] [--verify]  The agent score from signed takes; --verify recomputes it
  stuntman test [spec] [--publish]     Test an app, tool or protocol from stuntman.test.json; --init writes one
  stuntman evidence <root> [--verify]  Check a published test run (or a local run folder)
  stuntman project register [spec]     Put a project in the explorer: Stuntman tests it every day (--dry-run first)
  stuntman project [name]              Where a project stands in the explorer
  stuntman project claim <name> ...    Take over a project Stuntman added (its contract's owner signs)
  stuntman review <project> ...        Approved reviewers: a signed review of specific evidence
  stuntman badge [--style ready|record|graduated] [--format md|html|url]
                                     The README badge for your public record (witness mode)

Bad days
  stuntman stress volatile | flaky | bad-feed | crash
                                     Front-running, a bad price feed, dropped requests,
                                     slow answers and gas spikes, on purpose
  stuntman stress set --slippage 3 --feed 2 --fail 10 --latency 1500 --gas 3
  stuntman stress [show | off]

Safety limits (practiced here, enforced live with stuntman/guard)
  stuntman limits set --max-trade-usd 100 --daily-loss-usd 50 --max-slippage 1 --tokens ETH,USDG,TSLA
  stuntman limits [show | clear]
  stuntman limits export [--format json|env|code]

Witnessed practice
  stuntman witness                   Practice on Stuntman's server: every take signed and kept
                                     on a public record. The MCP tools switch over to it.
  stuntman witness off               Go back to practicing on this machine only
  stuntman witness --key-env VAR     Sign up an agent's own wallet (key read from env VAR)
  stuntman witness --key-file PATH   The same, with the key read from a file

Practice a transaction
  stuntman send --to <address> [--value <eth>] [--data 0x...]
                                     One practice take from the command line (witnessed when
                                     witness mode is on). Nothing is broadcast.
  stuntman swap <amount> <from> <to> [--slippage 0.5]
                                     Practice a swap on Uniswap v3, for example
                                     stuntman swap 0.05 ETH TSLA. Tokens: ETH, USDG, a
                                     Robinhood stock ticker or an address.

Practice money
  stuntman fund ETH|USDG <amount>
  stuntman fund <token address> <amount>
  stuntman reset --yes               Clear practice balances and takes

Other
  stuntman doctor                    Check what your RPC supports
  stuntman --version

Settings live in ${stuntmanHome()}. Set STUNTMAN_RPC_URL to use another node.`;

const CONNECT_NAMES = CONNECT_TARGET_NAMES;

/** stuntman connect with no target: the list of targets. */
function connectTargetList(): string {
  const width = Math.max(...CONNECT_TARGETS.map(([n]) => n.length));
  return [
    'Pick what your agent runs in:',
    '',
    ...CONNECT_TARGETS.map(([n, label]) => `  stuntman connect ${n.padEnd(width)}  ${label}`),
    '',
    'Agents that send their own transactions: run "stuntman rpc" and use http://127.0.0.1:8545 as the RPC address.',
  ].join('\n');
}

function connectLines(target: string): string {
  if (target !== 'all' && !CONNECT_NAMES.includes(target)) {
    throw new Error(`Unknown connect target "${target}". Choose one of: ${CONNECT_NAMES.join(', ')}.`);
  }
  // Installed with the one-line installer: point agents at that exact Node.js
  // and script, so MCP apps that don't read your shell PATH still find it.
  const node = process.env.STUNTMAN_NODE;
  const cli = process.env.STUNTMAN_CLI;
  const installed = !!(node && cli && existsSync(node) && existsSync(cli));
  const command = installed ? node! : 'npx';
  const args = installed ? [cli!, 'mcp'] : ['-y', 'stuntman', 'mcp'];
  const shellLine = installed ? `"${node}" "${cli}" mcp` : 'npx -y stuntman mcp';
  const json = JSON.stringify({ mcpServers: { stuntman: { command, args } } }, null, 2);
  const rpc = installed ? 'stuntman rpc' : 'npx stuntman rpc';
  const stdio = { command, args };
  const editor = (name: string, where: string, config: object, note?: string) =>
    [`# ${name}: add this to ${where}`, ...(note ? [`# ${note}`] : []), JSON.stringify(config, null, 2)].join('\n');
  const partner = partnerById(target);
  if (partner) return partner.connectLines(rpc, installed ? 'stuntman' : 'npx stuntman');
  switch (target) {
    case 'cursor':
      return editor('Cursor', '~/.cursor/mcp.json (or .cursor/mcp.json in a project)', { mcpServers: { stuntman: stdio } });
    case 'vscode':
      return editor('VS Code', '.vscode/mcp.json in your project (or run "MCP: Open User Configuration")', { servers: { stuntman: { type: 'stdio', ...stdio } } });
    case 'windsurf':
      return editor('Windsurf', '~/.codeium/windsurf/mcp_config.json (Windows: %USERPROFILE%\\.codeium\\windsurf\\mcp_config.json)', { mcpServers: { stuntman: stdio } }, 'Then press refresh in Cascade > MCP servers.');
    case 'cline':
      return editor('Cline', 'cline_mcp_settings.json (Cline > MCP Servers > Configure > Configure MCP Servers)', { mcpServers: { stuntman: { ...stdio, disabled: false } } });
    case 'gemini':
      return editor('Gemini CLI', '~/.gemini/settings.json (or .gemini/settings.json in a project)', { mcpServers: { stuntman: stdio } });
    case 'claude':
      return `claude mcp add stuntman -- ${shellLine}`;
    case 'codex':
      return `codex mcp add stuntman -- ${shellLine}`;
    case 'json':
      return json;
    case 'raxol':
      return partnerById('xochi')!.connectLines(rpc, installed ? 'stuntman' : 'npx stuntman');
    case 'priors':
      return [
        '# Priors agents: rehearse borrows, repays and stock trades before they are real.',
        '# 1. Sign the agent wallet up for witnessed practice (key read from the file, never printed):',
        `${installed ? 'stuntman' : 'npx stuntman'} witness --key-file ~/.priors/agent.key`,
        '',
        '# 2. Run the Priors MCP server against the endpoint it prints, with payments switched off:',
        'PRIORS_RPC=<the endpoint>',
        'PRIORS_MAX_SPEND_USD=0',
        '',
        '# PRIORS_MAX_SPEND_USD=0 matters: pay_url pays x402 APIs over HTTPS, outside any RPC,',
        '# so Stuntman cannot catch it. Every on-chain transaction the server sends is practiced.',
        `# For local practice instead of witnessed, run "${installed ? 'stuntman' : 'npx stuntman'} rpc" and use http://127.0.0.1:8545.`,
      ].join('\n');
    case 'eliza':
      return [
        '# ElizaOS agents: add the Stuntman plugin and give it an endpoint.',
        'npm install stuntman',
        "import { stuntmanPlugin } from 'stuntman/eliza';",
        '// character: plugins: [stuntmanPlugin],',
        "// settings: { secrets: { STUNTMAN_ENDPOINT: '<witness endpoint or http://127.0.0.1:8545>' } }",
        '',
        `# Get a witness endpoint with "${installed ? 'stuntman' : 'npx stuntman'} witness" (or witness --key-env for the agent's own wallet).`,
      ].join('\n');
    case 'openai':
      return [
        '# OpenAI Agents SDK: give the agent Stuntman practice tools.',
        'npm install stuntman @openai/agents zod',
        "import { stuntmanTools, PRACTICE_INSTRUCTIONS } from 'stuntman/openai';",
        'instructions: PRACTICE_INSTRUCTIONS,',
        'tools: await stuntmanTools({ endpoint: process.env.STUNTMAN_ENDPOINT }),',
        '',
        `# Get a witness endpoint with "${installed ? 'stuntman' : 'npx stuntman'} witness", or use http://127.0.0.1:8545 from "${rpc}".`,
      ].join('\n');
    case 'langchain':
      return [
        '# LangChain and LangGraph: Stuntman practice tools as standard LangChain tools.',
        'npm install stuntman langchain @langchain/core',
        "import { stuntmanTools, PRACTICE_INSTRUCTIONS } from 'stuntman/langchain';",
        'createAgent({ model, systemPrompt: PRACTICE_INSTRUCTIONS, tools: await stuntmanTools({ endpoint: process.env.STUNTMAN_ENDPOINT }) })',
        '',
        `# Get a witness endpoint with "${installed ? 'stuntman' : 'npx stuntman'} witness", or use http://127.0.0.1:8545 from "${rpc}".`,
      ].join('\n');
    case 'agentkit':
      return [
        '# Coinbase AgentKit: use the Stuntman wallet provider, so AgentKit transactions are practiced.',
        'npm install stuntman @coinbase/agentkit',
        "import { stuntmanWalletProvider, stuntmanActionProvider } from 'stuntman/agentkit';",
        'walletProvider: await stuntmanWalletProvider({ privateKey: process.env.AGENT_KEY, endpoint: process.env.STUNTMAN_ENDPOINT }),',
        'actionProviders: [await stuntmanActionProvider({ endpoint: process.env.STUNTMAN_ENDPOINT }), ...yourProviders],',
        '',
        `# Get a witness endpoint for the agent's own wallet with "${installed ? 'stuntman' : 'npx stuntman'} witness --key-env AGENT_KEY".`,
      ].join('\n');
    case 'openclaw':
      return [
        '# OpenClaw: add the Stuntman skill, then ask your agent to practice a trade first.',
        `${installed ? 'stuntman' : 'npx stuntman'} connect openclaw --install   # copies the skill into ~/.openclaw/skills/stuntman`,
        '',
        '# Or connect the MCP server directly:',
        json,
      ].join('\n');
    case 'virtuals':
      return [
        '# Virtuals GAME agents, two ways (use a witness endpoint to put takes on a public record):',
        '',
        '# 1. Agents whose plugins send their own transactions (RPC_PROVIDER_URL + WALLET_PRIVATE_KEY):',
        '#    register the agent wallet with the witness, then point the plugin RPC at the endpoint it prints.',
        `${installed ? 'stuntman' : 'npx stuntman'} witness --key-env WALLET_PRIVATE_KEY`,
        'RPC_PROVIDER_URL=<the endpoint>',
        '',
        '# 2. Give the agent Stuntman practice functions as a GAME worker:',
        'npm install stuntman @virtuals-protocol/game',
        "import { stuntmanWorker } from 'stuntman/game';",
        'workers: [await stuntmanWorker({ endpoint: process.env.STUNTMAN_ENDPOINT })]',
      ].join('\n');
    default:
      return [
        `Claude Code:  claude mcp add stuntman -- ${shellLine}`,
        `Codex:        codex mcp add stuntman -- ${shellLine}`,
        'Any MCP app:',
        json,
        '',
        `Agents that send their own transactions: run "${rpc}" and use http://127.0.0.1:${DEFAULT_PORT} as the RPC address.`,
        `Raxol agents: run "${rpc}", then "${installed ? 'stuntman' : 'npx stuntman'} connect raxol" for the two settings.`,
        `Cursor, VS Code, Windsurf, Cline, Gemini CLI: "${installed ? 'stuntman' : 'npx stuntman'} connect cursor" (or vscode, windsurf, cline, gemini).`,
        `Virtuals GAME agents: "${installed ? 'stuntman' : 'npx stuntman'} connect virtuals". ElizaOS: "connect eliza". AgentKit: "connect agentkit". OpenAI Agents: "connect openai". LangChain: "connect langchain". Attesta: "connect attesta". OpenClaw: "connect openclaw". Priors: "connect priors".`,
      ].join('\n');
  }
}

/** Copies the Stuntman skill that ships in this package into OpenClaw's skills folder. */
function installOpenClawSkill(flags: Flags): void {
  const source = new URL('../skills/stuntman/SKILL.md', import.meta.url);
  if (!existsSync(source)) throw new Error('The Stuntman skill is missing from this install. Reinstall stuntman.');
  const root = typeof flags.dir === 'string' ? flags.dir : join(homedir(), '.openclaw', 'skills');
  const dir = join(root, 'stuntman');
  mkdirSync(dir, { recursive: true });
  copyFileSync(source, join(dir, 'SKILL.md'));
  out(`Installed the Stuntman skill in ${dir}.`);
  out('Restart OpenClaw or start a new session, then ask your agent to practice a trade before making it.');
}

/** stuntman init --ci: adds a practice gate to the project in this folder. Never overwrites. */
function cmdInitCi(): void {
  const dir = process.cwd();
  const files: [string, string][] = [
    ['stuntman.ci.json', `${JSON.stringify({ maxBadRate: '10%', maxDrawdown: '20%', minTakes: 25 }, null, 2)}\n`],
    [join('.github', 'workflows', 'stuntman.yml'), readFileSync(new URL('../templates/stuntman-workflow.yml', import.meta.url), 'utf8')],
  ];
  for (const [rel, content] of files) {
    const path = join(dir, rel);
    if (existsSync(path)) {
      out(`Kept existing ${rel.split('\\').join('/')}.`);
      continue;
    }
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, content);
    out(`Wrote ${rel.split('\\').join('/')}.`);
  }
  out('Added a Stuntman gate. Edit "run" in .github/workflows/stuntman.yml to start your agent.');
}

async function cmdInit(flags: Flags): Promise<void> {
  if (flags.ci) return cmdInitCi();
  const rpcUrl = typeof flags.rpc === 'string' ? flags.rpc : process.env.STUNTMAN_RPC_URL || DEFAULT_RPC_URL;
  let account: Hex;
  let mode: StuntmanConfig['mode'];
  let practiceKey: Hex | undefined;
  if (flags.new) {
    practiceKey = generatePrivateKey();
    account = privateKeyToAccount(practiceKey).address;
    mode = 'practice-key';
  } else if (typeof flags.address === 'string' && isAddr(flags.address)) {
    account = checksum(flags.address);
    mode = 'shadow';
  } else {
    throw new Error('Pass --address <your wallet address> to practice as your wallet, or --new for a fresh practice key.');
  }

  const rpc = new RpcClient(rpcUrl);
  let chainId: number;
  try {
    chainId = Number(BigInt(await rpc.request<string>('eth_chainId')));
  } catch (e) {
    throw new Error(`Could not reach ${rpcUrl}: ${(e as Error).message}`);
  }
  const caps = await detectCapabilities(rpc);

  const previous = loadConfig();
  const cfg: StuntmanConfig = { version: 1, rpcUrl, chainId, account, mode, practiceKey, createdAt: new Date().toISOString() };
  saveConfig(cfg);
  if (!previous || previous.account.toLowerCase() !== account.toLowerCase() || previous.chainId !== chainId) {
    resetPractice(chainId, account);
  }

  // A new practice key starts with 1 practice ETH, so the first send works.
  const startEth = typeof flags.eth === 'string' ? flags.eth : mode === 'practice-key' ? '1' : undefined;
  if (startEth !== undefined && Number(startEth) > 0) {
    const engine = await createEngine(cfg);
    const res = await fund(engine, 'ETH', parseUnits(startEth, 18));
    out(`Practice ETH set to ${fmt(res.balance, 18)}.`);
  }

  out(`Stuntman is set up.`);
  out(`  Practicing as  ${account}${mode === 'shadow' ? ' (your wallet, watch only: nothing can be signed or sent)' : ' (new practice key, holds no real funds)'}`);
  out(`  Chain          ${chainId}`);
  out(`  RPC            ${rpcUrl}`);
  out(`  Simulation     ${describeCapabilities(caps)}`);
  if (!caps.simulateV1 && !caps.debugTraceCall) {
    out('');
    out('  Your RPC has no eth_simulateV1 or debug_traceCall, so Stuntman runs in compatibility mode.');
    out('  For full accuracy, set STUNTMAN_RPC_URL to a provider that supports eth_simulateV1.');
  }
  out('');
  out('Connect your agent:');
  out(connectLines('all').replace(/^/gm, '  '));
}

async function cmdStatus(): Promise<void> {
  const cfg = requireConfig();
  const engine = await createEngine(cfg);
  const r = readiness(await allTakes(cfg));
  out(`Practicing as ${checksum(cfg.account)} on chain ${cfg.chainId}`);
  if (cfg.witness) out(`Witnessed: every take is simulated and signed by Stuntman. Record: ${witnessBase()}/a/${checksum(cfg.account)}`);
  out(`Simulation: ${describeCapabilities(engine.caps)}`);
  out(`Takes: ${r.total} (${r.filled} filled, ${r.bad} bad)`);
  out('');
  out(`Ready to go live: ${r.ready ? 'yes' : 'not yet'}`);
  for (const c of r.checks) out(`  [${c.pass ? 'x' : ' '}] ${c.label}`);
  if (r.ready) {
    out('');
    out('To go live, swap the Stuntman wallet tool (or RPC address) back for your real one.');
    out('Your agent then does its own stunts.');
  }
  if (r.total === 0) {
    out('');
    out('No takes yet. Connect your agent with "npx stuntman connect" and let it trade.');
  }
}

/** Takes oldest first, from the witness when witness mode is on. */
async function allTakes(cfg: StuntmanConfig, limit = 500): Promise<Take[]> {
  return cfg.witness ? (await remoteTakes(cfg.witness, limit)).reverse() : readTakes();
}

async function cmdTakes(flags: Flags): Promise<void> {
  const cfg = requireConfig();
  const limit = Math.max(1, Number(flags.limit ?? 20));
  const takes = (await allTakes(cfg, limit)).slice(-limit).reverse();
  if (flags.json) {
    out(JSON.stringify(takes, null, 2));
    return;
  }
  if (!takes.length) {
    out('No takes yet.');
    return;
  }
  for (const t of takes) {
    const d = new Date(t.at);
    const p2 = (n: number) => String(n).padStart(2, '0');
    const when = `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
    out(`${String(t.id).padStart(4)}  ${(t.status === 'filled' ? 'filled' : 'bad').padEnd(6)}  ${t.summary}  (${when})`);
  }
}

async function cmdTake(args: string[], flags: Flags): Promise<void> {
  const cfg = requireConfig();
  const id = Number(args[0]);
  const take = (await allTakes(cfg)).find((t) => t.id === id);
  if (!take) throw new Error(`No take ${args[0] ?? ''}. Run "stuntman takes" to see them.`);
  out(flags.json ? JSON.stringify(take, null, 2) : formatTake(take, true));
  if (!flags.json) {
    out(cfg.witness ? `Take link: ${witnessBase()}/a/${checksum(cfg.account)}/t/${take.id}` : `Take page (while "stuntman rpc" runs): http://127.0.0.1:${DEFAULT_PORT}/takes/${take.id}`);
  }
}

async function cmdBalances(args: string[]): Promise<void> {
  const cfg = requireConfig();
  if (cfg.witness) {
    const rows = await remoteCall<{ symbol: string; formatted: string; practice: boolean }[]>(cfg.witness, 'stuntman_balances');
    out(`Practice balances for ${checksum(cfg.account)} (witnessed)`);
    for (const r of rows) out(`  ${r.symbol.padEnd(10)} ${r.formatted.padStart(24)}${r.practice ? '' : '   real (untouched in practice)'}`);
    return;
  }
  const engine = await createEngine(cfg);
  const extra = args.filter(isAddr) as Hex[];
  const rows = await balances(engine, extra);
  out(`Practice balances for ${checksum(cfg.account)}`);
  for (const r of rows) {
    out(`  ${r.symbol.padEnd(10)} ${fmt(r.balance, r.decimals).padStart(24)}${r.practice ? '' : '   real (untouched in practice)'}`);
  }
}

async function cmdFund(args: string[]): Promise<void> {
  const cfg = requireConfig();
  const [named, amount] = args;
  if (!named || !amount) throw new Error('Usage: stuntman fund ETH <amount>, stuntman fund USDG <amount>  or  stuntman fund <token address> <amount>');
  // USDG by name: the stablecoin Robinhood Chain apps price in.
  const asset = named.toUpperCase() === 'USDG' ? USDG_ADDRESS : named;
  const engine = await createEngine(cfg);
  const isEth = asset.toUpperCase() === 'ETH';
  if (!isEth && !isAddr(asset)) throw new Error(`${asset} is not ETH, USDG or a token address.`);
  const decimals = isEth ? 18 : (await readTokenInfo(engine.rpc, asset)).decimals;
  if (cfg.witness) {
    const r = await remoteCall<{ symbol: string; decimals: number; balance: string }>(cfg.witness, 'stuntman_fund', [isEth ? 'ETH' : asset, parseUnits(amount, decimals).toString()]);
    out(`Added ${amount} ${r.symbol} on the witness. Practice balance: ${fmt(BigInt(r.balance), r.decimals)} ${r.symbol}.`);
    out('Practice money added on the witness shows on your public record.');
    return;
  }
  const res = await fund(engine, isEth ? 'ETH' : (asset as Hex), parseUnits(amount, decimals));
  out(`Added ${amount} ${res.symbol}. Practice balance: ${fmt(res.balance, res.decimals)} ${res.symbol}.`);
}

async function cmdReset(flags: Flags): Promise<void> {
  const cfg = requireConfig();
  if (cfg.witness) throw new Error('A witnessed record cannot be reset. Run "stuntman witness off" to practice on this machine again; that record is separate.');
  if (!flags.yes) throw new Error('This clears every practice balance and take. Run again with --yes to confirm.');
  resetPractice(cfg.chainId, cfg.account);
  out('Practice reset. Balances are back to your real wallet and the takes are cleared.');
}

async function cmdDoctor(): Promise<void> {
  const cfg = loadConfig();
  const url = cfg?.rpcUrl ?? process.env.STUNTMAN_RPC_URL ?? DEFAULT_RPC_URL;
  const rpc = new RpcClient(url);
  out(`RPC            ${url}`);
  try {
    const caps = await detectCapabilities(rpc);
    const block = BigInt(await rpc.request<string>('eth_blockNumber'));
    const permit2 = await rpc.request<string>('eth_getCode', [PERMIT2_ADDRESS, 'latest']).catch(() => '0x');
    out(`Chain          ${caps.chainId}`);
    out(`Latest block   ${block}`);
    out(`eth_simulateV1 ${caps.simulateV1 ? 'yes' : 'no'}`);
    out(`debug_trace    ${caps.debugTraceCall ? 'yes' : 'no'}`);
    out(`state override ${caps.stateOverride ? 'yes' : 'no'}`);
    out(`Permit2        ${permit2 && permit2 !== '0x' ? 'deployed' : 'not found'}`);
    out(`Simulation     ${describeCapabilities(caps)}`);
    out(`Xochi quotes    ${xochiUrl()}`);
  } catch (e) {
    out(`Could not reach the RPC: ${(e as Error).message}`);
    process.exitCode = 1;
  }
  out(`Config         ${cfg ? configPath() : 'not set up (run stuntman init)'}`);
  if (cfg) {
    out(`Account        ${checksum(cfg.account)} (${cfg.mode})`);
    out(`State          ${statePath()}`);
    out(`Takes          ${takesPath()}`);
  }
}

async function cmdRpc(flags: Flags): Promise<void> {
  const cfg = requireConfig();
  if (cfg.witness) {
    throw new Error(
      `Witness mode is on, so takes made through a local RPC would not be witnessed. Point your agent's RPC address at your witness endpoint instead (shown by "stuntman witness"), or run "stuntman witness off".`,
    );
  }
  const engine = await createEngine(cfg);
  const port = Number(flags.port ?? process.env.STUNTMAN_PORT ?? DEFAULT_PORT);
  const host = typeof flags.host === 'string' ? flags.host : '127.0.0.1';
  // Make sure a state file exists so other processes see the same account.
  if (!existsSync(statePath())) writeState(readState(cfg.chainId, cfg.account));
  // Memoria, when the agent turned it on: bad takes save a lesson in the background.
  const mem = memoriaSettings(cfg);
  const lessons = mem?.lessons ? mem : null;
  await startProxy(engine, {
    port,
    host,
    onTake: (t) => {
      err(`Take ${t.id}  ${t.status === 'filled' ? 'filled' : 'bad   '}  ${t.summary}  http://${host}:${port}/takes/${t.id}`);
      if (lessons && isBadTake(t)) {
        void saveLesson(lessons, t, null).then((r) => {
          if (r.saved) err(`Memoria: saved the lesson from take ${t.id}.`);
          else if (/Memoria|reach/.test(r.note)) err(`Memoria: the lesson from take ${t.id} was not saved (${r.note}). Practice carries on.`);
        });
      }
    },
    onError: (m) => err(`Error: ${m}`),
  });
  err(`Stuntman practice RPC on http://${host}:${port}`);
  err(`Practicing as ${checksum(cfg.account)} on chain ${cfg.chainId}, reads from ${cfg.rpcUrl}`);
  err(`Simulation: ${describeCapabilities(engine.caps)}. Nothing sent here is ever broadcast.`);
  err(`Xochi practice gateway on http://${host}:${port}/xochi (quotes from ${xochiUrl()}, executes stay here).`);
  err(`Your takes: http://${host}:${port}/takes`);
  err(`Attesta practice API on http://${host}:${port}/attesta (GPU catalog and quotes from Attesta, rentals practiced here).`);
  err(`Robinhood Agentic Trading practice MCP on http://${host}:${port}/robinhood/mcp. Memoria payments practice on http://${host}:${port}/memoria/mcp.`);
  if (lessons) err('Memoria lessons are on: each bad take saves a lesson to your Memoria account in the background.');
  err('Press Ctrl+C to stop.');
}

async function cmdWitness(args: string[], flags: Flags): Promise<void> {
  // An agent's own wallet (for example a Virtuals agent's WALLET_PRIVATE_KEY):
  // register it without touching this machine's practice settings. The key is
  // read from an environment variable so it never appears in the command line.
  if (typeof flags['key-env'] === 'string' || typeof flags['key-file'] === 'string') {
    let key: string | undefined;
    if (typeof flags['key-file'] === 'string') {
      const path = flags['key-file'].replace(/^~(?=$|[\\/])/, homedir());
      try {
        key = readFileSync(path, 'utf8');
      } catch {
        throw new Error(`Could not read the key file ${path}.`);
      }
      if (!/^(0x)?[0-9a-fA-F]{64}$/.test(key.trim())) throw new Error(`${path} does not hold a private key (64 hex characters).`);
    } else {
      const name = flags['key-env'] as string;
      key = process.env[name];
      if (!key || !/^(0x)?[0-9a-fA-F]{64}$/.test(key.trim())) throw new Error(`Set ${name} to the agent's private key first. It is only used to sign the sign-up message.`);
    }
    const k = (key.trim().startsWith('0x') ? key.trim() : `0x${key.trim()}`) as `0x${string}`;
    const { account, endpoint } = await registerWitness({ version: 1, rpcUrl: '', chainId: 0, account: '0x0000000000000000000000000000000000000000', mode: 'practice-key', practiceKey: k, createdAt: '' });
    out(`Witnessed practice is on for ${account}.`);
    out('');
    out('Endpoint (keep it private, it is your agent\'s key to the record). Use it as the agent\'s RPC address:');
    out(`  ${endpoint}`);
    out('Public record:');
    out(`  ${witnessBase()}/a/${account}`);
    out('');
    out('The agent signs as usual; Stuntman simulates every transaction it sends there and broadcasts nothing.');
    out('Practice money for this agent: the endpoint accepts stuntman_fund, or use the GAME worker\'s add_practice_money.');
    out(`Attesta GPU rentals in practice: use ${endpoint}/attesta as the Attesta base URL.`);
    return;
  }
  const cfg = requireConfig();
  if (args[0] === 'off') {
    delete cfg.witness;
    saveConfig(cfg);
    out('Witness mode is off. Takes are simulated on this machine again. Your witnessed record stays online.');
    return;
  }
  // The witness keeps its own ledger and record: say so before switching over.
  const wasLocal = !cfg.witness;
  const localTakes = wasLocal ? readTakes().length : 0;
  const localEth = wasLocal ? readState(cfg.chainId, cfg.account).accountState.eth : undefined;
  const { account, endpoint } = await registerWitness(cfg);
  cfg.witness = endpoint;
  saveConfig(cfg);
  const base = witnessBase();
  if (wasLocal && (localTakes || (localEth && localEth !== '0'))) {
    out(`Note: the witness starts this agent from zero. Your ${localTakes} local take${localTakes === 1 ? '' : 's'}${localEth && localEth !== '0' ? ` and ${fmt(BigInt(localEth), 18)} practice ETH` : ''} stay on this machine and come back with "stuntman witness off".`);
    out('');
  }
  const conf = (await fetch(`${base}/api/witness/config`).then((r) => r.json()).catch(() => null)) as { freeTakes?: number; takePriceUsd?: number; symbol?: string | null; billing?: boolean } | null;
  out(`Witnessed practice is on for ${account}.`);
  out('');
  out(`Endpoint (keep it private, it is your agent's key to the record):`);
  out(`  ${endpoint}`);
  out(`Public record:`);
  out(`  ${base}/a/${account}`);
  out('');
  out('The Stuntman MCP tools now send through the witness. Agents that send their own');
  out('transactions: use the endpoint above as the RPC address.');
  out(`Attesta GPU rentals in practice: use ${endpoint}/attesta as the Attesta base URL.`);
  const witnessEth = await remoteCall<{ token: string; raw?: string; formatted: string }[]>(endpoint, 'stuntman_balances')
    .then((rows) => rows.find((r) => r.token === 'ETH')?.formatted)
    .catch(() => undefined);
  out('');
  if (!witnessEth || Number(witnessEth) === 0) {
    out('The witness has no practice money for this agent yet. Add some before the first take:');
    out('  stuntman fund ETH 1');
  } else {
    out(`Practice ETH on the witness: ${witnessEth}. Add more with "stuntman fund ETH 1".`);
  }
  if (conf?.freeTakes !== undefined) {
    out('');
    out(
      conf.billing
        ? `The first ${conf.freeTakes} witnessed takes are free. After that each take costs $${conf.takePriceUsd} in ${conf.symbol ?? 'the Stuntman token'}; top up at ${base}/witness.`
        : `Witnessing is free while billing is off. Once it starts, each agent keeps ${conf.freeTakes} free takes.`,
    );
  }
}

async function cmdSend(flags: Flags): Promise<void> {
  const cfg = requireConfig();
  const to = typeof flags.to === 'string' ? flags.to : undefined;
  if (to !== undefined && !/^0x[0-9a-fA-F]{40}$/.test(to)) throw new Error('--to must be an address: 0x followed by 40 characters.');
  const data = typeof flags.data === 'string' ? flags.data : '0x';
  if (!/^0x([0-9a-fA-F]{2})*$/.test(data)) throw new Error('--data must be hex, starting with 0x.');
  if (to === undefined && data === '0x') throw new Error('Give --to <address>, or --data with contract creation code to deploy.');
  const value = typeof flags.value === 'string' ? parseUnits(flags.value, 18) : 0n;
  if (cfg.witness) {
    const tx: Record<string, string> = { from: cfg.account, data, value: `0x${value.toString(16)}` };
    if (to) tx.to = to;
    let hash: string;
    try {
      hash = await remoteCall<string>(cfg.witness, 'eth_sendTransaction', [tx]);
    } catch (err) {
      const latest = (await remoteTakes(cfg.witness, 1).catch(() => []))[0];
      if (latest?.status === 'rejected' && Date.now() - Date.parse(latest.at) < 15_000 && sameRefusal(latest, err)) {
        out(formatTake(latest));
        process.exitCode = 1;
        return;
      }
      throw err;
    }
    const take = (await remoteTakes(cfg.witness, 5)).find((t) => t.txHash.toLowerCase() === hash.toLowerCase());
    if (take) out(formatTake(take));
    out('Witnessed by Stuntman. Nothing was broadcast.');
    if (take) out(`Take link: ${witnessBase()}/a/${checksum(cfg.account)}/t/${take.id}`);
    if (take && take.status !== 'filled') process.exitCode = 1;
    return;
  }
  const engine = await createEngine(cfg);
  try {
    const take = await runTake(engine, { from: cfg.account, to: (to as Hex | undefined) ?? null, data: data as Hex, value, source: 'cli' });
    out(formatTake(take));
    out('Nothing was broadcast.');
    if (take.status !== 'filled') process.exitCode = 1;
  } catch (err) {
    if (err instanceof TakeRejected) {
      out(formatTake(err.take));
      process.exitCode = 1;
      return;
    }
    throw err;
  }
}

async function cmdSwap(args: string[], flags: Flags): Promise<void> {
  const cfg = requireConfig();
  const [amount, from, to] = args;
  if (!amount || !from || !to) throw new Error('Usage: stuntman swap <amount> <from> <to>, for example: stuntman swap 0.05 ETH TSLA');
  const slippage = typeof flags.slippage === 'string' ? Number(flags.slippage) : undefined;
  const actions = cfg.witness ? practiceActions(cfg.witness) : practiceActions('local', engineCall(await createEngine(cfg)));
  const result = await actions.swap(from, to, amount, slippage);
  out(result.text);
  if (cfg.witness) out(`Witnessed by Stuntman. Record: ${witnessBase()}/a/${checksum(cfg.account)}`);
  if (!result.ok) process.exitCode = 1;
}

/** stuntman scorecard --ci: exit 0 ready, 1 not ready, 2 error. */
async function cmdScorecardCi(flags: Flags): Promise<void> {
  try {
    const known = new Set(['ci', 'json', 'markdown', 'max-bad-rate', 'max-drawdown', 'min-takes', 'min-pnl']);
    const unknown = Object.keys(flags).filter((k) => !known.has(k));
    if (unknown.length) throw new CiError(`Unknown flag ${unknown.map((k) => `--${k}`).join(', ')}. Use --max-bad-rate, --max-drawdown, --min-takes, --min-pnl, --json or --markdown.`);
    if (flags.json && flags.markdown) throw new CiError('Pick one of --json or --markdown.');
    const file = readCiConfig(process.cwd());
    const thresholds: CiThresholds = { ...CI_DEFAULTS, ...file.values, ...ciFlags(flags) };
    const cfg = loadConfig();
    if (!cfg) throw new CiError('No practice record here. Run "npx stuntman init --new" first.');
    const call = cfg.witness ? <T>(m: string, p: unknown[] = []) => remoteCall<T>(cfg.witness!, m, p) : engineCall(await createEngine(cfg));
    const result = runCi(await call<Scorecard>('stuntman_scorecard'), thresholds);
    out(flags.json ? JSON.stringify(result, null, 2) : flags.markdown ? ciMarkdown(result) : ciText(result));
    process.exitCode = result.ready ? 0 : 1;
  } catch (e) {
    const message = (e as Error).message;
    if (flags.json && !flags.markdown) out(JSON.stringify({ error: message }, null, 2));
    err(`stuntman: ${message}`);
    process.exitCode = 2;
  }
}

async function cmdScorecard(flags: Flags): Promise<void> {
  if (flags.ci) return cmdScorecardCi(flags);
  const cfg = requireConfig();
  const call = cfg.witness ? <T>(m: string, p: unknown[] = []) => remoteCall<T>(cfg.witness!, m, p) : engineCall(await createEngine(cfg));
  if (flags.json) return out(JSON.stringify(await call('stuntman_scorecard'), null, 2));
  out(`Scorecard for ${checksum(cfg.account)}${cfg.witness ? ' (witnessed)' : ''}`);
  out(await (cfg.witness ? practiceActions(cfg.witness) : practiceActions('local', call)).scorecard());
}

/** stuntman gauntlet -- <agent command>: every market scenario, each checked like scorecard --ci. */
async function cmdGauntlet(flags: Flags, command: string[]): Promise<void> {
  try {
    const known = new Set(['json', 'max-bad-rate', 'max-drawdown', 'min-takes', 'min-pnl', 'timeout', 'port', 'eth', 'verbose']);
    const unknown = Object.keys(flags).filter((k) => !known.has(k));
    if (unknown.length) throw new CiError(`Unknown flag ${unknown.map((k) => `--${k}`).join(', ')}. Use --min-takes, --max-bad-rate, --max-drawdown, --min-pnl, --timeout, --port, --eth or --json.`);
    const thresholds: CiThresholds = { ...CI_DEFAULTS, ...readCiConfig(process.cwd()).values, ...ciFlags(flags) };
    const timeoutSec = flags.timeout === undefined ? 300 : Number(flags.timeout);
    if (!Number.isFinite(timeoutSec) || timeoutSec <= 0) throw new CiError('--timeout must be a number of seconds.');
    const port = flags.port === undefined ? DEFAULT_PORT : Number(flags.port);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new CiError('--port must be a port number.');
    const eth = flags.eth === undefined ? '1' : String(flags.eth);
    const base = loadConfig();
    const result = await runGauntlet({
      command,
      thresholds,
      timeoutSec,
      port,
      eth,
      base,
      agentOutput: flags.verbose ? 'inherit' : 'log',
      onScenario: flags.json ? undefined : (r) => out(scenarioLine(r)),
    });
    const saved = saveGauntlet(process.cwd(), result);
    if (flags.json) out(JSON.stringify({ ready: result.ready, scenarios: result.scenarios }, null, 2));
    else {
      out(gauntletVerdict(result));
      out(`Saved ${saved.startsWith(process.cwd()) ? saved.slice(process.cwd().length + 1).split('\\').join('/') : saved}${base?.witness ? '. Next: "stuntman graduate --gauntlet .stuntman/gauntlet.json"' : ''}.`);
    }
    process.exitCode = result.ready ? 0 : 1;
  } catch (e) {
    const message = (e as Error).message;
    if (flags.json) out(JSON.stringify({ error: message }, null, 2));
    err(`stuntman: ${message}`);
    process.exitCode = 2;
  }
}

/** stuntman graduate: asks the witness for a signed 30-day graduation. Exit 1 not passing, 2 error. */
async function cmdGraduate(flags: Flags): Promise<void> {
  try {
    const known = new Set(['max-bad-rate', 'max-drawdown', 'min-takes', 'min-pnl', 'gauntlet']);
    const unknown = Object.keys(flags).filter((k) => !known.has(k));
    if (unknown.length) throw new CiError(`Unknown flag ${unknown.map((k) => `--${k}`).join(', ')}. Use --min-takes, --max-bad-rate, --max-drawdown, --min-pnl or --gauntlet <file>.`);
    const thresholds: CiThresholds = { ...CI_DEFAULTS, ...readCiConfig(process.cwd()).values, ...ciFlags(flags) };
    const cfg = loadConfig();
    if (!cfg?.witness) throw new CiError('Graduation needs a public record. Run "stuntman witness" first.');
    let gauntlet: unknown = null;
    if (flags.gauntlet !== undefined) {
      const file = flags.gauntlet === true ? GAUNTLET_FILE : String(flags.gauntlet);
      try {
        gauntlet = JSON.parse(readFileSync(file, 'utf8'));
      } catch {
        throw new CiError(`Could not read the gauntlet file ${file}. Run "stuntman gauntlet -- <your agent command>" first.`);
      }
    }
    const key = cfg.witness.split('/').pop();
    const res = await fetch(`${witnessBase()}/api/witness/graduate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key, thresholds, gauntlet }) });
    const body = (await res.json().catch(() => null)) as { error?: string; graduated?: boolean; failed?: string[]; statement?: { address: string; expiresAt: string } } | null;
    if (!res.ok || !body) throw new CiError(body?.error ?? `The witness answered ${res.status}.`);
    if (!body.graduated) {
      out(`Not graduated. ${body.failed?.length ?? 0} check${body.failed?.length === 1 ? '' : 's'} failed:`);
      for (const f of body.failed ?? []) out(`FAIL  ${f}`);
      out('Nothing was stored. Keep practicing and run it again.');
      process.exitCode = 1;
      return;
    }
    const s = body.statement!;
    const base = witnessBase();
    out(`Graduated. Signed by the witness, valid until ${s.expiresAt.slice(0, 10)}.`);
    out(`Statement: ${base}/a/${s.address}/graduation`);
    out(`Badge: [![Graduated](${base}/badge/${s.address}.svg?style=graduated)](${base}/a/${s.address})`);
  } catch (e) {
    err(`stuntman: ${(e as Error).message}`);
    process.exitCode = 2;
  }
}

/** stuntman partner new <id> --api <url>: a new partner adapter, its contract test and its registry line. */
function cmdPartner(args: string[], flags: Flags): void {
  const [sub, rawId] = args;
  if (sub !== 'new') throw new Error('Usage: stuntman partner new <id> --api <https://api.example.com>');
  const id = String(rawId ?? '').toLowerCase();
  if (!/^[a-z][a-z0-9-]{1,31}$/.test(id)) throw new Error('The partner id must be 2 to 32 lower case letters, digits and dashes, starting with a letter.');
  const api = typeof flags.api === 'string' ? flags.api.replace(/\/+$/, '') : '';
  if (!/^https:\/\/[^\s/]+/.test(api)) throw new Error('Give the partner API base URL with --api https://...');
  const root = process.cwd();
  const index = join(root, 'src', 'partners', 'index.ts');
  if (!existsSync(index)) throw new Error('Run this in a clone of github.com/stuntmanhq/stuntman: src/partners/index.ts is not here.');
  if (partnerById(id) || CONNECT_TARGET_NAMES.includes(id)) throw new Error(`"${id}" is already taken.`);
  const files: [string, string][] = [
    [join('src', 'partners', `${id}.ts`), partnerAdapterSource(id, api)],
    [join('test', `partner-${id}.test.mjs`), partnerTestSource(id)],
  ];
  for (const [rel] of files) if (existsSync(join(root, rel))) throw new Error(`${rel} already exists. Nothing was written.`);
  for (const [rel, content] of files) {
    writeFileSync(join(root, rel), content);
    out(`Wrote ${rel.split('\\').join('/')}.`);
  }
  const { importLine, registerLine } = registryLine(id);
  const lines = readFileSync(index, 'utf8').split('\n');
  const lastImport = lines.map((l) => l.startsWith('import ')).lastIndexOf(true);
  lines.splice(lastImport + 1, 0, importLine);
  const lastRegister = lines.map((l) => l.startsWith('registerPartner(')).lastIndexOf(true);
  lines.splice(lastRegister + 1, 0, registerLine);
  writeFileSync(index, lines.join('\n'));
  out(`Added ${id} to src/partners/index.ts.`);
  out('Next: practice the writes in the adapter, then "npm run build && npm test".');
}

/** stuntman memoria on|off|status|recall|sync: Memoria lessons, entirely optional. */
async function cmdMemoria(args: string[], flags: Flags): Promise<void> {
  const [sub = 'status', ...rest] = args;
  const cfg = requireConfig();
  const key = typeof flags.key === 'string' ? flags.key.trim() : '';
  const url = typeof flags.url === 'string' ? flags.url.trim() : '';
  const settings = () => memoriaSettings({ ...cfg, memoria: { ...cfg.memoria, lessons: cfg.memoria?.lessons ?? false, ...(key ? { key } : {}), ...(url ? { url } : {}) } });
  const need = () => {
    const m = settings();
    if (!m) throw new Error('Set MEMORIA_API_KEY to your Memoria API key (from memoriaagent.site), or pass --key mem_... Memoria is optional: Stuntman works the same without it.');
    return m;
  };
  switch (sub) {
    case 'on': {
      const m = need();
      const bal = await new MemoriaClient(m.url, m.key).call<{ actions?: number }>('get_balance', {});
      cfg.memoria = { lessons: true, ...(key ? { key } : cfg.memoria?.key ? { key: cfg.memoria.key } : {}), ...(url ? { url } : cfg.memoria?.url ? { url: cfg.memoria.url } : {}) };
      saveConfig(cfg);
      out(`Memoria lessons are on. Each bad practice take saves a lesson to your Memoria account in the background (the same mistake once a day). Actions left: ${bal?.actions ?? 'unknown'}.`);
      out('Each saved lesson uses 1 Memoria action. Practice never waits on Memoria. Turn it off with "stuntman memoria off".');
      return;
    }
    case 'off':
      cfg.memoria = { ...cfg.memoria, lessons: false };
      saveConfig(cfg);
      out('Memoria lessons are off. Nothing goes to Memoria.');
      return;
    case 'status': {
      const m = settings();
      if (!m) {
        out('Memoria: not set up. It is optional. To save lessons from bad takes: set MEMORIA_API_KEY, then "stuntman memoria on".');
        return;
      }
      out(`Memoria: lessons ${m.lessons ? 'on' : 'off'}, ${m.url}`);
      const bal = await new MemoriaClient(m.url, m.key).call<{ actions?: number; credits?: number }>('get_balance', {}).catch((e) => ({ error: (e as Error).message }));
      out('error' in bal ? `Could not read the balance: ${bal.error}` : `Actions left: ${bal.actions ?? 'unknown'}.`);
      return;
    }
    case 'recall': {
      const question = rest.join(' ').trim();
      if (!question) throw new Error('Ask a question, for example: stuntman memoria recall "what went wrong with TSLA swaps?"');
      const found = await recallLessons(need(), question, Number(flags.limit ?? 5));
      if (!found.length) {
        out('No lessons found for that.');
        return;
      }
      for (const f of found) out(`- ${f.note}${f.stale ? ' (stale)' : ''}\n  ${f.verification ?? ''}${f.source ? `, source: ${f.source}` : ''}`);
      return;
    }
    case 'sync': {
      const m = need();
      const takes = cfg.witness ? await remoteCall<Take[]>(cfg.witness, 'stuntman_takes', [200]) : readTakes();
      const base = cfg.witness ? new URL(cfg.witness).origin : null;
      let saved = 0;
      let skipped = 0;
      for (const t of takes.filter(isBadTake)) {
        const r = await saveLesson(m, t, base);
        if (r.saved) saved++;
        else if (/Memoria|reach/.test(r.note)) throw new Error(r.note);
        else skipped++;
      }
      out(`Saved ${saved} lesson${saved === 1 ? '' : 's'} to Memoria${skipped ? ` (${skipped} already saved or repeats)` : ''}.`);
      return;
    }
    default:
      throw new Error('Usage: stuntman memoria on|off|status|recall "<question>"|sync');
  }
}

function scoreText(sc: AgentScore, label: string): string {
  return [
    `${label}: ${sc.score}/100, grade ${sc.grade} (${sc.confidence} confidence, ${sc.inputs.takes} takes)`,
    ...sc.parts.map((p) => `  ${p.label.padEnd(10)} ${String(p.value).padStart(5)}  x${p.weight}%  ${p.detail}`),
    `Formula: ${sc.version}. See ${witnessBase()}/docs#score`,
  ].join('\n');
}

/** stuntman score [address] [--verify] [--json]: the deterministic agent score. */
async function cmdScore(args: string[], flags: Flags): Promise<void> {
  const cfg = loadConfig();
  const address = args[0] ?? (cfg?.witness ? cfg.account : undefined);
  if (!address) {
    // Local practice: the same formula over local takes. Not witnessed, so not verifiable.
    if (!cfg) throw new Error('No practice record here. Run "npx stuntman init --new" first, or give an agent address.');
    const records = readTakes().map((t) => {
      const signed = signedFields(t, cfg.chainId);
      return { signed: signed as unknown as SignedTakeRecord['signed'], digest: digestOf(signed) };
    });
    const sc = agentScore(records);
    out(flags.json ? JSON.stringify({ local: true, ...sc }, null, 2) : `${scoreText(sc, 'Score (local practice, not witnessed)')}\nTurn on witness mode ("stuntman witness") for a score anyone can verify.`);
    return;
  }
  if (!isAddress(address)) throw new Error(`${address} is not an address.`);
  if (flags.verify) {
    // A self-hosted witness signs with its own key; STUNTMAN_WITNESS_SIGNER names it.
    const check = await verifyScore(witnessBase(), address, { signer: process.env.STUNTMAN_WITNESS_SIGNER || undefined });
    if (flags.json) out(JSON.stringify({ ok: check.ok, problems: check.problems, checkedTakes: check.checkedTakes, published: check.published, recomputed: check.recomputed }, null, 2));
    else {
      out(scoreText(check.recomputed, `Score for ${checksum(address)}, recomputed here`));
      out(check.ok ? `Verified: ${check.checkedTakes} signed takes checked against the witness signature; the score and takes root match the published score.` : `Does not verify:\n${check.problems.map((p) => `  ${p}`).join('\n')}`);
    }
    if (!check.ok) process.exitCode = 1;
    return;
  }
  const sc = await fetchScore(witnessBase(), address);
  out(flags.json ? JSON.stringify(sc, null, 2) : `${scoreText(sc, `Score for ${checksum(address)}`)}\nCheck it yourself: stuntman score ${checksum(address)} --verify`);
}

const TEST_SPEC = 'stuntman.test.json';
const STARTER_SPEC = {
  project: 'my-project',
  name: 'My Project',
  url: 'https://example.com',
  suite: 'smoke',
  packs: [{ kind: 'site', url: 'https://example.com' }],
  scenarios: ['volatile', 'crash'],
  steps: [
    { name: 'Chain is Robinhood Chain', rpc: { method: 'eth_chainId' }, expect: { result: '0x1237' } },
    { name: 'Swap 5 USDG for ETH in practice', swap: { from: 'USDG', to: 'ETH', amount: '5' }, expect: { changes: { USDG: '-5' }, only: ['USDG'] } },
    { name: 'Home page screenshot', screenshot: { url: 'https://example.com' } },
  ],
}

/** stuntman test [spec] [--publish] [--json] [--out dir] [--init]: exit 0 all passed, 1 a step failed, 2 error. */
async function cmdTest(args: string[], flags: Flags): Promise<void> {
  try {
    const known = new Set(['json', 'publish', 'out', 'init', 'block', 'sandbox']);
    const unknown = Object.keys(flags).filter((k) => !known.has(k));
    if (unknown.length) throw new SpecError(`Unknown flag ${unknown.map((k) => `--${k}`).join(', ')}. Use --publish, --json, --out, --block, --sandbox or --init.`);
    const file = resolve(args[0] ?? TEST_SPEC);
    if (flags.init) {
      if (existsSync(file)) throw new SpecError(`${file} already exists.`);
      writeFileSync(file, `${JSON.stringify(STARTER_SPEC, null, 2)}\n`);
      out(`Wrote ${file}. Set "project" to your project's name, change the steps, then run: npx stuntman test`);
      return;
    }
    if (!existsSync(file)) throw new SpecError(`No ${basename(file)} here. Write a starter with: npx stuntman test --init`);
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(file, 'utf8'));
    } catch (e) {
      throw new SpecError(`${file} is not valid JSON: ${(e as Error).message}`);
    }
    const spec = checkSpec(raw);
    const cfg = loadConfig();
    const needsPractice = allSteps(spec).some((st) => st.tx || st.swap || st.trap || (st.rpc && !st.rpc.url));
    // --block repeats a run against an earlier chain state; --sandbox uses a throwaway wallet. Both leave your record alone.
    const block = flags.block !== undefined ? toBlockHex(String(flags.block)) : undefined;
    const sandboxed = !!block || !!flags.sandbox;
    const rpcUrl = cfg?.rpcUrl ?? process.env.STUNTMAN_RPC_URL ?? DEFAULT_RPC_URL;
    const chainId = cfg?.chainId ?? DEFAULT_CHAIN_ID;
    let practice: RunnerDeps['practice'];
    if (needsPractice && sandboxed) practice = await sandboxPractice(rpcUrl, chainId, block ? { block } : {});
    else if (needsPractice) {
      if (!cfg) throw new SpecError('This spec has practice steps (tx, swap, trap or rpc without url). Run "npx stuntman init --new" first, or add --sandbox.');
      const call: TestCall = cfg.witness ? <T,>(m: string, p: unknown[] = []) => remoteCall<T>(cfg.witness!, m, p) : engineCall(await createEngine(cfg));
      const actions = cfg.witness ? practiceActions(cfg.witness) : practiceActions('local', call);
      practice = {
        call,
        account: getAddress(cfg.account),
        chainId: cfg.chainId,
        witnessed: !!cfg.witness,
        send: (to, data, value) => actions.send(to, data, value),
        swap: (from, to, amount, slippage) => actions.swap(from, to, amount, slippage),
      };
    }
    const stressed = (sc: Scenario) => sandboxPractice(rpcUrl, chainId, { stress: sc, ...(block ? { block } : {}) });
    const outDir = resolve(typeof flags.out === 'string' ? flags.out : join(dirname(file), '.stuntman', 'runs'));
    const screenshot = allSteps(spec).some((st) => st.screenshot) ? await playwrightScreenshot() : null;
    const run = await runTests(spec, outDir, { practice, stressed, screenshot, runner: `stuntman ${VERSION}` });
    let published: { url: string; existing: boolean } | null = null;
    if (flags.publish) {
      if (!cfg?.witness) throw new SpecError('Publishing needs witness mode, so the run is tied to a witnessed agent. Run "npx stuntman witness" first.');
      published = await publishRun(cfg.witness, run);
    }
    if (flags.json) out(JSON.stringify({ ...run.manifest, dir: run.dir, published }, null, 2));
    else {
      out(runText(run.manifest, run.dir));
      if (published) out(`Published: ${published.url}${published.existing ? ' (already in the archive)' : ''}\nSigned by the witness now; anchored on chain at the next daily settlement.`);
      else out('Publish it to the evidence archive with: npx stuntman test --publish');
    }
    process.exitCode = run.manifest.totals.failed ? 1 : 0;
  } catch (e) {
    const message = (e as Error).message;
    if (flags.json) out(JSON.stringify({ error: message }, null, 2));
    err(`stuntman: ${message}`);
    process.exitCode = 2;
  }
}

/** Sends a run and its artifact bytes to the witness. */
async function publishRun(endpoint: string, run: RunOutput): Promise<{ url: string; existing: boolean }> {
  let total = 0;
  const files = run.files
    .filter((f) => {
      if (f.bytes.length > ARTIFACT_MAX_BYTES || total + f.bytes.length > ARTIFACTS_MAX_BYTES) return false;
      total += f.bytes.length;
      return true;
    })
    .slice(0, ARTIFACTS_MAX)
    .map((f) => ({ name: f.name, base64: Buffer.from(f.bytes).toString('base64') }));
  const res = await fetch(`${endpoint.replace(/\/$/, '')}/evidence`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ manifest: run.manifest, files }), signal: AbortSignal.timeout(60_000) });
  const body = (await res.json().catch(() => null)) as { url?: string; existing?: boolean; error?: string } | null;
  if (!res.ok || !body?.url) throw new Error(`Publishing failed: ${body?.error ?? `the witness answered ${res.status}`}`);
  return { url: body.url, existing: !!body.existing };
}

/** stuntman evidence <root|run folder> [--verify] [--json] */
async function cmdEvidence(args: string[], flags: Flags): Promise<void> {
  const target = args[0];
  if (!target) throw new Error('Usage: stuntman evidence <run root or run folder> [--verify]');
  if (!/^0x[0-9a-fA-F]{64}$/.test(target)) {
    const local = verifyRunDir(resolve(target));
    if (flags.json) out(JSON.stringify(local, null, 2));
    else out(local.ok ? `Intact: every file in ${target} matches run.json, and the root ${local.manifest.root} matches.` : `Changed since the run:\n${local.problems.map((p) => `  ${p}`).join('\n')}`);
    if (!local.ok) process.exitCode = 1;
    return;
  }
  const check = await verifyEvidence(witnessBase(), target, { signer: process.env.STUNTMAN_WITNESS_SIGNER || undefined });
  const m = check.evidence.manifest;
  if (flags.json) {
    out(JSON.stringify({ ok: check.ok, problems: check.problems, artifactsChecked: check.artifactsChecked, anchored: check.anchored, evidence: check.evidence }, null, 2));
  } else {
    out(`${m.project} / ${m.suite}: ${m.totals.passed} passed, ${m.totals.failed} failed, ${m.totals.skipped} skipped (${m.at})`);
    out(`Page: ${witnessBase()}/e/${m.root}`);
    if (check.ok) {
      out(`Verified: the root matches the manifest and artifact hashes, the record is signed by the witness, and ${check.artifactsChecked} stored artifact${check.artifactsChecked === 1 ? '' : 's'} match their hashes.`);
      out(check.anchored ? `Anchored: the Merkle proof leads to settlement ${check.evidence.anchor.settled ? check.evidence.anchor.settlement : ''}'s root.` : 'Not anchored yet: it goes into the next daily settlement.');
    } else out(`Does not verify:\n${check.problems.map((p) => `  ${p}`).join('\n')}`);
  }
  if (!check.ok) process.exitCode = 1;
}

/** stuntman project register [spec] | stuntman project [name]: the explorer. */
async function cmdProject(args: string[], flags: Flags): Promise<void> {
  const base = witnessBase();
  if (args[0] === 'register') {
    const cfg = loadConfig();
    if (!cfg?.witness) throw new Error('Registering needs witness mode: scheduled runs go through your witnessed agent. Run "npx stuntman witness" first.');
    const file = resolve(args[1] ?? TEST_SPEC);
    if (!existsSync(file)) throw new Error(`No ${basename(file)} here. Write one with: npx stuntman test --init`);
    const spec = checkSpec(JSON.parse(readFileSync(file, 'utf8')));
    const dryRun = !!flags['dry-run'];
    if (!flags.json) out(dryRun ? `Dry run of ${spec.project}: Stuntman runs it the way its schedule would, and stores nothing.` : `Registering ${spec.project}. Stuntman runs its tests now, then every day.`);
    const res = await fetch(`${cfg.witness.replace(/\/$/, '')}/project`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ spec, ...(dryRun ? { dryRun: true } : {}) }), signal: AbortSignal.timeout(150_000) });
    if (dryRun) {
      const dry = (await res.json().catch(() => null)) as { totals?: { passed: number; failed: number; skipped: number }; steps?: { name: string; status: string; reason?: string; failed: string[] }[]; error?: string } | null;
      if (!res.ok || !dry?.totals) throw new Error(`The dry run failed: ${dry?.error ?? `the witness answered ${res.status}`}`);
      if (flags.json) return out(JSON.stringify(dry, null, 2));
      out(`${dry.totals.passed} passed, ${dry.totals.failed} failed, ${dry.totals.skipped} skipped.`);
      for (const st of dry.steps ?? []) {
        if (st.status === 'passed') continue;
        out(`  ${st.status === 'skipped' ? 'SKIP' : 'FAIL'}  ${st.name}${st.reason ? `: ${st.reason}` : ''}`);
        for (const f of st.failed) out(`        ${f}`);
      }
      return;
    }
    const body = (await res.json().catch(() => null)) as { url?: string; run?: { totals?: { passed: number; failed: number; skipped: number }; skipped?: string; root?: string }; assessment?: { worst: string } | null; error?: string } | null;
    if (!res.ok || !body?.url) throw new Error(`Registering failed: ${body?.error ?? `the witness answered ${res.status}`}`);
    if (flags.json) return out(JSON.stringify(body, null, 2));
    const r = body.run;
    out(r?.totals ? `First Stuntman run: ${r.totals.passed} passed, ${r.totals.failed} failed, ${r.totals.skipped} skipped. ${base}/e/${r.root}` : `First Stuntman run skipped: ${r?.skipped}`);
    if (body.assessment) out(`Safety assessment: worst finding ${body.assessment.worst}.`);
    out(`Explorer page: ${body.url}\nEach scheduled run costs the price of one take in $STUNT credit, plus any takes its steps make.`);
    return;
  }
  if (args[0] === 'claim') return cmdClaim(args.slice(1), flags);
  const slug = args[0] ?? loadSpecName();
  if (!slug) throw new Error('Usage: stuntman project register [spec]  or  stuntman project <name>');
  const res = await fetch(`${base}/api/witness/project?project=${encodeURIComponent(slug)}`, { signal: AbortSignal.timeout(20_000) });
  const p = (await res.json().catch(() => null)) as (ProjectView & { error?: string }) | null;
  if (!res.ok || !p) throw new Error(p?.error ?? `The explorer answered ${res.status}.`);
  if (flags.json) return out(JSON.stringify(p, null, 2));
  out(`${p.name}: ${p.tier.tier}${p.score ? `, score ${p.score.score}/100` : ''}`);
  for (const r of p.tier.requirements) out(`  ${r.met ? 'met    ' : 'not yet'}  ${r.tier.padEnd(6)} ${r.label}. ${r.detail}`);
  if (p.status) out(`Last scheduled attempt: ${p.status.note}`);
  out(`${base}/p/${p.project}`);
}

/**
 * stuntman project claim <name> --contract 0x..: take over a project Stuntman added.
 * Prints a message for the contract's controlling wallet to sign; run again with
 * --at and --signature to send it. The project moves to this witnessed agent.
 */
async function cmdClaim(args: string[], flags: Flags): Promise<void> {
  const project = args[0];
  const contract = String(flags.contract ?? '');
  if (!project || !isAddress(contract)) throw new Error('Usage: stuntman project claim <name> --contract <one of its contracts>');
  const cfg = loadConfig();
  if (!cfg?.witness) throw new Error('Claiming moves the project to your witnessed agent. Run "npx stuntman witness" first.');
  const base = witnessBase();
  const view = (await (await fetch(`${base}/api/witness/project?project=${encodeURIComponent(project)}`, { signal: AbortSignal.timeout(20_000) })).json().catch(() => null)) as ProjectView | null;
  if (!view?.registered) throw new Error(`${project} is not registered.`);
  if (!view.addedByStuntman) throw new Error(`${project} is already run by its owner; only projects Stuntman added can be claimed.`);
  const claimant = typeof flags.claimant === 'string' ? flags.claimant : undefined;
  const at = typeof flags.at === 'string' ? flags.at : new Date().toISOString();
  if (!claimant || !isAddress(claimant)) throw new Error('Add --claimant <the wallet that owns or administers the contract>.');
  const statement = { kind: 'stuntman-claim', v: 1, chainId: cfg.chainId, project, contract: getAddress(contract), claimant: getAddress(claimant), newOwner: getAddress(cfg.account), at };
  const digest = statementDigest(statement);
  if (typeof flags.signature !== 'string') {
    out(`Sign this message with ${getAddress(claimant)} (personal_sign of the 32 bytes, as hex):\n\n  ${digest}\n`);
    out(`Then send it within a day:\n  npx stuntman project claim ${project} --contract ${getAddress(contract)} --claimant ${getAddress(claimant)} --at ${at} --signature <signature>`);
    return;
  }
  const res = await fetch(`${base}/api/witness/claim`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ statement, signature: flags.signature }), signal: AbortSignal.timeout(30_000) });
  const body = (await res.json().catch(() => null)) as { url?: string; error?: string } | null;
  if (!res.ok || !body?.url) throw new Error(`The claim was not accepted: ${body?.error ?? `the witness answered ${res.status}`}`);
  out(`Claimed. ${project} now belongs to ${getAddress(cfg.account)}; scheduled runs are paid from its credit. ${body.url}`);
}

/** A block number, decimal or hex, as JSON-RPC hex. */
function toBlockHex(v: string): string {
  if (!/^(0x[0-9a-fA-F]+|[0-9]+)$/.test(v)) throw new SpecError('--block takes a block number, for example 1234567 or 0x12d687.');
  return `0x${BigInt(v).toString(16)}`;
}

function loadSpecName(): string | undefined {
  try {
    return (JSON.parse(readFileSync(resolve(TEST_SPEC), 'utf8')) as { project?: string }).project;
  } catch {
    return undefined;
  }
}

/** stuntman review <project> --verdict pass|concerns --text "..." --refs 0x..,0x.. (approved reviewers). */
async function cmdReview(args: string[], flags: Flags): Promise<void> {
  const project = args[0];
  const verdict = String(flags.verdict ?? '');
  const text = typeof flags.text === 'string' ? flags.text : '';
  const refs = String(flags.refs ?? '').split(',').map((r) => r.trim()).filter(Boolean);
  const checked = String(flags.checked ?? '').split(',').map((r) => r.trim()).filter(Boolean);
  const unverified = typeof flags.unverified === 'string' ? flags.unverified : '';
  if (!project || !['pass', 'concerns'].includes(verdict) || !text || !refs.length || checked.length < 2 || !unverified)
    throw new Error(
      'Usage: stuntman review <project> --verdict pass|concerns --text "what you checked and found" --refs <run root or assessment digest>,... --checked ran-tests,read-assessment,read-contracts,used-product,read-docs (at least two) --unverified "what you could not check, or none"',
    );
  const key = (process.env.STUNTMAN_REVIEWER_KEY || loadConfig()?.practiceKey) as Hex | undefined;
  if (!key || !/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error('Set STUNTMAN_REVIEWER_KEY to your reviewer key, or use a practice-key setup.');
  const signer = privateKeyToAccount(key);
  const chainId = loadConfig()?.chainId ?? 4663;
  const statement = { kind: 'stuntman-review', v: 1, chainId, project, reviewer: signer.address, verdict, text, refs, checked, unverified, at: new Date().toISOString() };
  const signature = await signer.signMessage({ message: { raw: statementDigest(statement) } });
  const res = await fetch(`${witnessBase()}/api/witness/review`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ statement, signature }), signal: AbortSignal.timeout(30_000) });
  const body = (await res.json().catch(() => null)) as { url?: string; error?: string } | null;
  if (!res.ok || !body?.url) throw new Error(`The review was not accepted: ${body?.error ?? `the witness answered ${res.status}`}`);
  out(`Review stored, signed by you and the witness. ${body.url}`);
}

/** stuntman badge: the README line for this agent's public record. Exit 2 without one. */
function cmdBadge(flags: Flags): void {
  try {
    const unknown = Object.keys(flags).filter((k) => k !== 'style' && k !== 'format');
    if (unknown.length) throw new Error(`Unknown flag ${unknown.map((k) => `--${k}`).join(', ')}. Use --style ready|record|graduated and --format md|html|url.`);
    const style = flags.style === undefined ? 'ready' : String(flags.style);
    const format = flags.format === undefined ? 'md' : String(flags.format);
    if (style !== 'ready' && style !== 'record' && style !== 'graduated') throw new Error('--style must be ready, record or graduated.');
    if (format !== 'md' && format !== 'html' && format !== 'url') throw new Error('--format must be md, html or url.');
    const cfg = loadConfig();
    if (!cfg?.witness) throw new Error('Badges need a public record. Run "stuntman witness" first.');
    const base = new URL(cfg.witness).origin;
    const account = checksum(cfg.account);
    const image = `${base}/badge/${account}.svg${style === 'record' ? '' : `?style=${style}`}`;
    const link = `${base}/a/${account}`;
    const alt = style === 'ready' ? 'Stuntman-ready' : style === 'graduated' ? 'Graduated' : 'Stuntman record';
    out(format === 'url' ? image : format === 'html' ? `<a href="${link}"><img src="${image}" alt="${alt}"></a>` : `[![${alt}](${image})](${link})`);
  } catch (e) {
    err(`stuntman: ${(e as Error).message}`);
    process.exitCode = 2;
  }
}

async function cmdLimits(args: string[], flags: Flags): Promise<void> {
  const cfg = requireConfig();
  const sub = args[0] ?? 'show';
  const current = cfg.witness ? ((await remoteCall<Limits | null>(cfg.witness, 'stuntman_limits').catch(() => null)) ?? cfg.limits ?? null) : (cfg.limits ?? null);
  if (sub === 'show') {
    if (!current) return out('No safety limits set. Example:\n  stuntman limits set --max-trade-usd 100 --daily-loss-usd 50 --max-slippage 1 --tokens ETH,USDG,TSLA');
    out(describeLimits(current));
    out('\nPractice takes that break these are refused and marked on the record. Export them for live trading with "stuntman limits export".');
    return;
  }
  if (sub === 'set' || sub === 'clear') {
    const pick = (k: string) => (typeof flags[k] === 'string' ? flags[k] : undefined);
    const next =
      sub === 'clear'
        ? null
        : normalizeLimits({
            ...(current ?? {}),
            ...(pick('max-trade-usd') !== undefined ? { maxTradeUsd: pick('max-trade-usd') } : {}),
            ...(pick('daily-loss-usd') !== undefined ? { dailyLossUsd: pick('daily-loss-usd') } : {}),
            ...(pick('max-slippage') !== undefined ? { maxSlippagePct: pick('max-slippage') } : {}),
            ...(pick('tokens') !== undefined ? { allowTokens: pick('tokens') } : {}),
            ...(pick('contracts') !== undefined ? { allowContracts: pick('contracts') } : {}),
            ...(flags['allow-unlimited-approvals'] ? { noUnlimitedApprovals: false } : {}),
          });
    if (next) cfg.limits = next;
    else delete cfg.limits;
    saveConfig(cfg);
    if (cfg.witness) await remoteCall(cfg.witness, 'stuntman_set_limits', [next ?? {}]);
    out(next ? `Safety limits set${cfg.witness ? ' (on the witness too, shown on your public record)' : ''}:\n${describeLimits(next)}` : 'Safety limits cleared.');
    return;
  }
  if (sub === 'export') {
    if (!current) throw new Error('No safety limits to export. Set some with "stuntman limits set".');
    const json = JSON.stringify(current, null, 2);
    const format = typeof flags.format === 'string' ? flags.format : 'json';
    if (format === 'env') return out(`STUNTMAN_LIMITS='${JSON.stringify(current)}'`);
    if (format === 'code') {
      return out(
        [
          '// Live: the same limits, checked before every transaction is signed.',
          "import { guardWalletClient } from 'stuntman/guard';",
          `const limits = ${json};`,
          'const wallet = guardWalletClient(walletClient, { limits });',
          '// wallet.sendTransaction and wallet.writeContract now throw LimitError on a breach.',
        ].join('\n'),
      );
    }
    return out(json);
  }
  throw new Error('Usage: stuntman limits [show | set --max-trade-usd N --daily-loss-usd N --max-slippage PCT --tokens A,B --contracts 0x.. | clear | export --format json|env|code]');
}

async function cmdStress(args: string[], flags: Flags): Promise<void> {
  const cfg = requireConfig();
  const sub = (args[0] ?? 'show').toLowerCase();
  if (sub === 'show') {
    if (!cfg.stress) {
      return out(
        [
          'No stress test running: practice is on a calm market.',
          `Presets: ${Object.keys(STRESS_PRESETS).join(', ')}. For example: stuntman stress volatile`,
          'Or set your own: stuntman stress set --slippage 3 --feed 2 --fail 10 --latency 1500 --gas 3',
        ].join('\n'),
      );
    }
    return out(`Stress test on:\n${describeStress(cfg.stress)}\n\nTurn it off with "stuntman stress off".`);
  }
  if (sub === 'off') {
    delete cfg.stress;
    saveConfig(cfg);
    return out('Stress test off. Practice is back on a calm market.');
  }
  let next;
  if (sub === 'set') {
    const pick = (k: string) => (typeof flags[k] === 'string' ? flags[k] : undefined);
    next = normalizeStress({ ...(cfg.stress ?? {}), slippagePct: pick('slippage') ?? cfg.stress?.slippagePct, feedSkewPct: pick('feed') ?? cfg.stress?.feedSkewPct, failPct: pick('fail') ?? cfg.stress?.failPct, latencyMs: pick('latency') ?? cfg.stress?.latencyMs, gasMultiplier: pick('gas') ?? cfg.stress?.gasMultiplier });
  } else if (STRESS_PRESETS[sub]) {
    next = { ...STRESS_PRESETS[sub] };
  } else {
    throw new Error(`Unknown stress preset "${sub}". Presets: ${Object.keys(STRESS_PRESETS).join(', ')}, or "set", "show", "off".`);
  }
  cfg.stress = next;
  saveConfig(cfg);
  out(`Stress test on${STRESS_PRESETS[sub] ? ` (${sub})` : ''}:\n${describeStress(next)}`);
  out('\nIt applies to the local practice RPC and MCP tools at once. Turn it off with "stuntman stress off".');
  if (cfg.witness) out('Witness mode is on: witnessed takes run on a calm market. Turn witness off to practice bad days locally.');
}

async function cmdMcp(): Promise<void> {
  const cfg = requireConfig();
  const engine = await createEngine(cfg);
  await runMcp(engine);
}

async function main(): Promise<void> {
  const { cmd, args, flags, rest } = parseArgs(process.argv.slice(2));
  if (flags.version) return out(VERSION);
  if (flags.help || cmd === 'help') return out(HELP);
  switch (cmd) {
    case '':
      if (!loadConfig()) {
        out(HELP);
        return;
      }
      return cmdStatus();
    case 'init':
      return cmdInit(flags);
    case 'status':
      return cmdStatus();
    case 'takes':
      return cmdTakes(flags);
    case 'take':
      return cmdTake(args, flags);
    case 'balances':
      return cmdBalances(args);
    case 'fund':
      return cmdFund(args);
    case 'reset':
      return cmdReset(flags);
    case 'doctor':
      return cmdDoctor();
    case 'rpc':
      return cmdRpc(flags);
    case 'mcp':
      return cmdMcp();
    case 'connect':
      if ((args[0] ?? '').toLowerCase() === 'openclaw' && flags.install) return installOpenClawSkill(flags);
      return out(args[0] ? connectLines(args[0].toLowerCase()) : connectTargetList());
    case 'witness':
      return cmdWitness(args, flags);
    case 'send':
      return cmdSend(flags);
    case 'swap':
      return cmdSwap(args, flags);
    case 'scorecard':
      return cmdScorecard(flags);
    case 'badge':
      return cmdBadge(flags);
    case 'score':
      return cmdScore(args, flags);
    case 'test':
      return cmdTest(args, flags);
    case 'evidence':
      return cmdEvidence(args, flags);
    case 'project':
      return cmdProject(args, flags);
    case 'review':
      return cmdReview(args, flags);
    case 'gauntlet':
      return cmdGauntlet(flags, rest);
    case 'graduate':
      return cmdGraduate(flags);
    case 'partner':
      return cmdPartner(args, flags);
    case 'memoria':
      return cmdMemoria(args, flags);
    case 'limits':
      return cmdLimits(args, flags);
    case 'stress':
      return cmdStress(args, flags);
    default:
      throw new Error(`Unknown command "${cmd}". Run "stuntman help".`);
  }
}

main().catch((e: Error) => {
  err(`stuntman: ${e.message}`);
  process.exitCode = 1;
});
