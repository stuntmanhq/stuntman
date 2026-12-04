#!/usr/bin/env node
// Stuntman command line. `npx stuntman` with no arguments shows where you are.

import { existsSync } from 'node:fs';
import { parseUnits, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import {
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
import { balances, createEngine, fund } from './engine.js';
import { readState, readTakes, resetPractice, statePath, takesPath, writeState } from './store.js';
import { formatTake, readiness } from './report.js';
import { startProxy } from './proxy.js';
import { runMcp } from './mcp.js';
import { VERSION } from './version.js';

type Flags = Record<string, string | boolean>;

function parseArgs(argv: string[]): { cmd: string; args: string[]; flags: Flags } {
  const args: string[] = [];
  const flags: Flags = {};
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
  return { cmd: args.shift() ?? '', args, flags };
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
  stuntman init --address <wallet>   Practise as your wallet (watch only)
  stuntman init --new                Practise with a new key that can sign messages
    --rpc <url>                      Node to read from (default: Robinhood Chain)
    --eth <amount>                   Start with this much practice ETH

Connect your agent
  stuntman mcp                       Practice wallet as an MCP server (stdio)
  stuntman rpc [--port 8545]         Practice RPC for agents that send their own transactions
  stuntman connect [claude|codex|json|raxol]  Print the setup line for your agent

Watch the takes
  stuntman takes [--limit 20]        Recent takes
  stuntman take <id>                 One take in full
  stuntman balances [token ...]      Practice balances
  stuntman status                    Account, simulation mode and go-live checklist

Practice money
  stuntman fund ETH <amount>
  stuntman fund <token address> <amount>
  stuntman reset --yes               Clear practice balances and takes

Other
  stuntman doctor                    Check what your RPC supports
  stuntman --version

Settings live in ${stuntmanHome()}. Set STUNTMAN_RPC_URL to use another node.`;

function connectLines(target: string): string {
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
  switch (target) {
    case 'claude':
      return `claude mcp add stuntman -- ${shellLine}`;
    case 'codex':
      return `codex mcp add stuntman -- ${shellLine}`;
    case 'json':
      return json;
    case 'raxol':
      return [
        '# Raxol agents: on-chain sends go through the practice RPC,',
        `# and Xochi intents through the practice gateway. Run "${rpc}" first.`,
        `RPC_ROBINHOOD=http://127.0.0.1:${DEFAULT_PORT}`,
        `ORDER_XOCHI_URL=http://127.0.0.1:${DEFAULT_PORT}/xochi`,
        '',
        '# In code, the Xochi config raxol_payments takes:',
        `%{base_url: "http://127.0.0.1:${DEFAULT_PORT}/xochi", auth: {:member, token}}`,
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
      ].join('\n');
  }
}

async function cmdInit(flags: Flags): Promise<void> {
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
    throw new Error('Pass --address <your wallet address> to practise as your wallet, or --new for a fresh practice key.');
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

  if (typeof flags.eth === 'string') {
    const engine = await createEngine(cfg);
    const res = await fund(engine, 'ETH', parseUnits(flags.eth, 18));
    out(`Practice ETH set to ${fmt(res.balance, 18)}.`);
  }

  out(`Stuntman is set up.`);
  out(`  Practising as  ${account}${mode === 'shadow' ? ' (your wallet, watch only: nothing can be signed or sent)' : ' (new practice key, holds no real funds)'}`);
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
  const state = readState(cfg.chainId, cfg.account);
  const r = readiness(readTakes());
  out(`Practising as ${checksum(cfg.account)} on chain ${cfg.chainId}`);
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
  if (state.takeCount === 0) {
    out('');
    out('No takes yet. Connect your agent with "npx stuntman connect" and let it trade.');
  }
}

async function cmdTakes(flags: Flags): Promise<void> {
  requireConfig();
  const limit = Math.max(1, Number(flags.limit ?? 20));
  const takes = readTakes().slice(-limit).reverse();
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
  requireConfig();
  const id = Number(args[0]);
  const take = readTakes().find((t) => t.id === id);
  if (!take) throw new Error(`No take ${args[0] ?? ''}. Run "stuntman takes" to see them.`);
  out(flags.json ? JSON.stringify(take, null, 2) : formatTake(take, true));
}

async function cmdBalances(args: string[]): Promise<void> {
  const cfg = requireConfig();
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
  const [asset, amount] = args;
  if (!asset || !amount) throw new Error('Usage: stuntman fund ETH <amount>  or  stuntman fund <token address> <amount>');
  const engine = await createEngine(cfg);
  const isEth = asset.toUpperCase() === 'ETH';
  if (!isEth && !isAddr(asset)) throw new Error(`${asset} is not ETH or a token address.`);
  const decimals = isEth ? 18 : (await readTokenInfo(engine.rpc, asset)).decimals;
  const res = await fund(engine, isEth ? 'ETH' : (asset as Hex), parseUnits(amount, decimals));
  out(`Added ${amount} ${res.symbol}. Practice balance: ${fmt(res.balance, res.decimals)} ${res.symbol}.`);
}

async function cmdReset(flags: Flags): Promise<void> {
  const cfg = requireConfig();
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
  const engine = await createEngine(cfg);
  const port = Number(flags.port ?? process.env.STUNTMAN_PORT ?? DEFAULT_PORT);
  const host = typeof flags.host === 'string' ? flags.host : '127.0.0.1';
  // Make sure a state file exists so other processes see the same account.
  if (!existsSync(statePath())) writeState(readState(cfg.chainId, cfg.account));
  await startProxy(engine, {
    port,
    host,
    onTake: (t) => err(`Take ${t.id}  ${t.status === 'filled' ? 'filled' : 'bad   '}  ${t.summary}`),
    onError: (m) => err(`Error: ${m}`),
  });
  err(`Stuntman practice RPC on http://${host}:${port}`);
  err(`Practising as ${checksum(cfg.account)} on chain ${cfg.chainId}, reads from ${cfg.rpcUrl}`);
  err(`Simulation: ${describeCapabilities(engine.caps)}. Nothing sent here is ever broadcast.`);
  err(`Xochi practice gateway on http://${host}:${port}/xochi (quotes from ${xochiUrl()}, executes stay here).`);
  err('Press Ctrl+C to stop.');
}

async function cmdMcp(): Promise<void> {
  const cfg = requireConfig();
  const engine = await createEngine(cfg);
  await runMcp(engine);
}

async function main(): Promise<void> {
  const { cmd, args, flags } = parseArgs(process.argv.slice(2));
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
      return out(connectLines(args[0] ?? 'all'));
    default:
      throw new Error(`Unknown command "${cmd}". Run "stuntman help".`);
  }
}

main().catch((e: Error) => {
  err(`stuntman: ${e.message}`);
  process.exitCode = 1;
});
