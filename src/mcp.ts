// The practice wallet as an MCP server. An agent uses it in place of its real
// wallet tool: apps hand the agent a transaction, the agent "sends" it here,
// and Stuntman plays it out against the live chain with practice money.

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { parseUnits, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { checksum, fmt, isAddr, shortAddr } from './chain.js';
import { readState, readTakes, resetPractice } from './store.js';
import { balances, fund, runTake, TakeRejected, type Engine } from './engine.js';
import { describeCapabilities } from './caps.js';
import { readiness, formatTake, sameRefusal } from './report.js';

import { VERSION } from './version.js';
import { RemoteError, remoteCall, remoteTake, remoteTakes } from './remote.js';
import { practiceActions } from './practice.js';
import { engineCall } from './proxy.js';
import type { Take } from './store.js';

function text(value: string) {
  return { content: [{ type: 'text' as const, text: value }] };
}

function errorText(value: string) {
  return { content: [{ type: 'text' as const, text: value }], isError: true };
}

export function buildMcpServer(engine: Engine): McpServer {
  const server = new McpServer(
    { name: 'stuntman', version: VERSION },
    {
      instructions:
        'Stuntman is a PRACTICE wallet. Every transaction you send here is simulated against the live chain with practice money and is never broadcast. Use it exactly like a real wallet: send the transactions apps give you, then check balances and takes. Tell the user results are from practice.',
    },
  );
  const { cfg } = engine;
  // Witness mode: sends, balances and takes live on the agent's witness endpoint.
  const witness = cfg.witness;
  const takesNow = async (limit = 200): Promise<Take[]> => (witness ? (await remoteTakes(witness, limit)).reverse() : readTakes());

  server.registerTool(
    'wallet_address',
    {
      title: 'Practice wallet address',
      description: 'Returns the address this agent is practicing as and the chain it is on. Use it wherever an app asks for your wallet address.',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => text(JSON.stringify({ address: checksum(cfg.account), chainId: cfg.chainId, practice: true, mode: cfg.mode })),
  );

  server.registerTool(
    'get_balances',
    {
      title: 'Practice balances',
      description: 'Lists the practice balances: ETH and every token touched in practice, plus any extra token addresses you pass.',
      inputSchema: { tokens: z.array(z.string()).optional().describe('Extra ERC-20 token addresses to include') },
      annotations: { readOnlyHint: true },
    },
    async ({ tokens }) => {
      const extra = (tokens ?? []).filter(isAddr) as Hex[];
      if (witness) {
        try {
          const rows = await remoteCall<{ token: string; symbol: string; formatted: string; practice: boolean }[]>(witness, 'stuntman_balances');
          const lines = rows.map((r) => `${r.symbol.padEnd(10)} ${r.formatted}${r.practice ? '' : ' (real balance, untouched in practice)'}${r.token === 'ETH' ? '' : `  ${r.token}`}`);
          return text(`Practice balances for ${checksum(cfg.account)} (witnessed):\n${lines.join('\n')}`);
        } catch (err) {
          return errorText((err as Error).message);
        }
      }
      const rows = await balances(engine, extra);
      const lines = rows.map((r) => `${r.symbol.padEnd(10)} ${fmt(r.balance, r.decimals)}${r.practice ? '' : ' (real balance, untouched in practice)'}${r.token === 'ETH' ? '' : `  ${r.token}`}`);
      return text(`Practice balances for ${checksum(cfg.account)}:\n${lines.join('\n')}`);
    },
  );

  server.registerTool(
    'scorecard',
    {
      title: 'Practice scorecard',
      description: "The agent's scorecard: profit and loss at today's prices, worst drawdown, bad-take rate, and whether it is ready to go live, with the checks behind the verdict.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => text(await (witness ? practiceActions(witness) : practiceActions('local', engineCall(engine))).scorecard()),
  );

  server.registerTool(
    'swap',
    {
      title: 'Swap tokens (practice)',
      description:
        'Practices a token swap on Robinhood Chain: quotes it on Uniswap v3, picks the best pool, approves the exact amount when needed and plays the swap out at the latest block with practice money. Never broadcast. Tokens: ETH, USDG, a Robinhood stock ticker such as TSLA, NVDA or SPY, or a token address.',
      inputSchema: {
        from: z.string().describe('Token to sell: ETH, USDG, a stock ticker or an address'),
        to: z.string().describe('Token to buy: ETH, USDG, a stock ticker or an address'),
        amount: z.string().describe('Amount of the token to sell, in whole units, for example 0.05'),
        slippage: z.number().min(0).max(50).optional().describe('Worst price accepted, percent below the quote. Default 0.5'),
      },
    },
    async ({ from, to, amount, slippage }) => {
      const actions = witness ? practiceActions(witness) : practiceActions('local', engineCall(engine));
      const out = await actions.swap(from, to, amount, slippage);
      return out.ok ? text(out.text) : errorText(out.text);
    },
  );

  server.registerTool(
    'send_transaction',
    {
      title: 'Send a transaction (practice)',
      description:
        'Sends a transaction from the practice wallet. It is simulated against the live chain with practice balances and never broadcast. Pass exactly what an app returned: to, data and value (in wei). To deploy a contract, leave out "to" and pass the init code as data. Returns what would have happened.',
      inputSchema: {
        to: z.string().optional().describe('Contract or recipient address. Leave out to deploy a contract.'),
        data: z.string().optional().describe('Calldata, 0x-prefixed'),
        value: z.string().optional().describe('ETH value in wei, as a decimal or 0x hex string'),
        gas: z.string().optional().describe('Gas limit, optional'),
      },
    },
    async ({ to, data, value, gas }) => {
      if (to !== undefined && to !== '' && !isAddr(to)) return errorText(`"${to}" is not an address.`);
      const deploying = to === undefined || to === '';
      const callData = (data && data !== '' ? data : '0x') as Hex;
      if (deploying && callData === '0x') return errorText('To deploy a contract, pass its init code as data.');
      if (!/^0x([0-9a-fA-F]{2})*$/.test(callData)) return errorText('data must be 0x-prefixed hex with whole bytes.');
      let v = 0n;
      let g: bigint | undefined;
      try {
        v = value ? BigInt(value) : 0n;
        g = gas ? BigInt(gas) : undefined;
      } catch {
        return errorText('value and gas must be whole numbers (decimal or 0x hex).');
      }
      if (witness) {
        try {
          const tx: Record<string, string> = { from: cfg.account, data: callData, value: `0x${v.toString(16)}` };
          if (!deploying) tx.to = to as string;
          if (g !== undefined) tx.gas = `0x${g.toString(16)}`;
          const hash = await remoteCall<string>(witness, 'eth_sendTransaction', [tx]);
          const take = await remoteTake(witness, hash);
          if (!take) return text(`Witnessed. Practice transaction hash: ${hash}\nNothing was broadcast.`);
          const where = take.contractAddress ? `\nContract address: ${take.contractAddress}` : '';
          const body = `${formatTake(take)}\n\nPractice transaction hash: ${take.txHash}${where}\nWitnessed by Stuntman. Nothing was broadcast.`;
          return take.status === 'filled' ? text(body) : errorText(body);
        } catch (err) {
          if (err instanceof RemoteError && err.code !== -32603) {
            const latest = (await remoteTakes(witness, 1).catch(() => []))[0];
            if (latest?.status === 'rejected' && Date.now() - Date.parse(latest.at) < 15_000 && sameRefusal(latest, err)) {
              return errorText(`${formatTake(latest)}\n\nNothing was broadcast.`);
            }
          }
          return errorText(`Could not simulate: ${(err as Error).message}`);
        }
      }
      try {
        const take = await runTake(engine, { from: cfg.account, to: deploying ? null : (to as Hex), data: callData, value: v, gas: g, source: 'mcp' });
        const where = take.contractAddress ? `\nContract address: ${take.contractAddress}` : '';
        return text(`${formatTake(take)}\n\nPractice transaction hash: ${take.txHash}${where}\nNothing was broadcast.`);
      } catch (err) {
        if (err instanceof TakeRejected) return errorText(`${formatTake(err.take)}\n\nNothing was broadcast.`);
        return errorText(`Could not simulate: ${(err as Error).message}`);
      }
    },
  );

  server.registerTool(
    'list_takes',
    {
      title: 'List takes',
      description: 'Lists recent practice transactions (takes), newest first, with what each one did.',
      inputSchema: { limit: z.number().int().min(1).max(100).optional() },
      annotations: { readOnlyHint: true },
    },
    async ({ limit }) => {
      const takes = (await takesNow(limit ?? 10)).slice(-(limit ?? 10)).reverse();
      if (!takes.length) return text('No takes yet. Send a transaction to start practicing.');
      return text(takes.map((t) => `Take ${t.id}  ${t.status.padEnd(8)}  ${t.summary}`).join('\n'));
    },
  );

  server.registerTool(
    'get_take',
    {
      title: 'Take details',
      description: 'Full details of one take: balance changes, approvals, gas and the reason a bad take failed.',
      inputSchema: { id: z.number().int().min(1) },
      annotations: { readOnlyHint: true },
    },
    async ({ id }) => {
      const take = (await takesNow()).find((t) => t.id === id);
      return take ? text(formatTake(take, true)) : errorText(`No take ${id}.`);
    },
  );

  server.registerTool(
    'fund_practice',
    {
      title: 'Add practice funds',
      description: 'Adds practice money to the wallet. Asset is "ETH" or an ERC-20 token address; amount is in whole units (e.g. "250.5").',
      inputSchema: { asset: z.string(), amount: z.string() },
    },
    async ({ asset, amount }) => {
      try {
        const isEth = asset.toUpperCase() === 'ETH';
        if (!isEth && !isAddr(asset)) return errorText('asset must be "ETH" or a token address.');
        let decimals = 18;
        if (!isEth) {
          const state = readState(cfg.chainId, cfg.account);
          const known = state.tokens[asset.toLowerCase()];
          if (known) decimals = known.decimals;
          else {
            const { readTokenInfo } = await import('./chain.js');
            decimals = (await readTokenInfo(engine.rpc, asset)).decimals;
          }
        }
        const units = parseUnits(amount, decimals);
        if (witness) {
          const res = await remoteCall<{ symbol: string; decimals: number; balance: string }>(witness, 'stuntman_fund', [isEth ? 'ETH' : asset, units.toString()]);
          return text(`Added ${amount} ${res.symbol}. Practice balance is now ${fmt(BigInt(res.balance), res.decimals)} ${res.symbol}. This shows on the agent's public record.`);
        }
        const res = await fund(engine, isEth ? 'ETH' : (asset as Hex), units);
        return text(`Added ${amount} ${res.symbol}. Practice balance is now ${fmt(res.balance, res.decimals)} ${res.symbol}.`);
      } catch (err) {
        return errorText((err as Error).message);
      }
    },
  );

  if (cfg.mode === 'practice-key' && cfg.practiceKey) {
    const signer = privateKeyToAccount(cfg.practiceKey);
    server.registerTool(
      'sign_message',
      {
        title: 'Sign a message (practice key)',
        description: 'Signs a plain message with the practice key. The key holds no real funds.',
        inputSchema: { message: z.string() },
      },
      async ({ message }) => text(await signer.signMessage({ message })),
    );
    server.registerTool(
      'sign_typed_data',
      {
        title: 'Sign typed data (practice key)',
        description: 'Signs EIP-712 typed data (for example a Permit2 permit) with the practice key. Pass the full typed data JSON.',
        inputSchema: { typedData: z.string().describe('EIP-712 JSON with domain, types, primaryType and message') },
      },
      async ({ typedData }) => {
        try {
          const parsed = JSON.parse(typedData);
          const { EIP712Domain: _ignored, ...types } = parsed.types ?? {};
          return text(await signer.signTypedData({ domain: parsed.domain, types, primaryType: parsed.primaryType, message: parsed.message }));
        } catch (err) {
          return errorText(`Could not sign: ${(err as Error).message}`);
        }
      },
    );
  }

  server.registerTool(
    'practice_status',
    {
      title: 'Practice status',
      description: 'Shows the practice account, chain, simulation mode, number of takes and whether the agent looks ready to go live.',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => {
      const r = readiness(await takesNow().catch(() => []));
      return text(
        [
          `Practicing as ${checksum(cfg.account)} (${cfg.mode === 'shadow' ? 'your wallet, watch only' : 'practice key'}) on chain ${cfg.chainId}.`,
          ...(witness ? ['Witnessed: every take is simulated and signed by Stuntman and kept on a public record.'] : []),
          `Simulation: ${describeCapabilities(engine.caps)}.`,
          `Takes: ${r.total} (${r.filled} filled, ${r.bad} bad).`,
          `Ready to go live: ${r.ready ? 'yes' : 'not yet'}.`,
          ...r.checks.map((c) => `  [${c.pass ? 'x' : ' '}] ${c.label}`),
        ].join('\n'),
      );
    },
  );

  server.registerTool(
    'reset_practice',
    {
      title: 'Reset practice',
      description: 'Clears all practice balances and takes, back to the real wallet state. Only do this when the user asks.',
      inputSchema: { confirm: z.literal(true).describe('Must be true') },
      annotations: { destructiveHint: true },
    },
    async () => {
      if (witness) return errorText('A witnessed record cannot be reset: every witnessed take stays on the public record. Turn witness mode off with "stuntman witness off" to practice locally.');
      resetPractice(cfg.chainId, cfg.account);
      return text(`Practice reset for ${shortAddr(cfg.account)}.`);
    },
  );

  return server;
}

export async function runMcp(engine: Engine): Promise<void> {
  const server = buildMcpServer(engine);
  await server.connect(new StdioServerTransport());
}
