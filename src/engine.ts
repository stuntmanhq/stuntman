// The engine: runs one agent transaction as a "take" against live chain state,
// updates the practice balances, and records what would have happened.
// Nothing in this file ever broadcasts a transaction.

import { encodeFunctionData as encodeFn, getContractAddress, keccak256, numberToHex, toHex, type Hex } from 'viem';
import { RpcClient, RpcError } from './rpc.js';
import { loadConfig, type StuntmanConfig } from './config.js';
import { detectCapabilities, type DetectedCapabilities } from './caps.js';
import {
  PERMIT2_ADDRESS,
  TOPICS,
  checksum,
  fmt,
  isAddr,
  lower,
  readAllowance,
  readBalanceOf,
  readPermit2Allowance,
  readTokenInfo,
  revertReason,
  shortAddr,
  topicToAddress,
} from './chain.js';
import {
  appendTake,
  readTakes,
  inMemory,
  readState,
  withLock,
  writeState,
  type ApprovalChange,
  type BalanceChange,
  type PracticeState,
  type Take,
  type TakeLog,
  type TakeStatus,
  type TokenInfo,
} from './store.js';
import { buildOverrides, slotKey } from './overlay.js';
import { confirmPermit2Slot, findAllowanceSlot, findBalanceSlot, type Capabilities } from './slots.js';
import { compatRun, debugTrace, ethBalanceRead, readNow, simulateV1, type CallOutcome, type SimCall } from './simulate.js';
import { DEPLOYER_RUNTIME } from './executor.generated.js';
import { addressesInInitcode, balanceReadCall, rememberAddresses, simulateAndCapture, slotsFor, storageCandidates, touchedContracts, type RawCall } from './contracts.js';
import { decodeFunctionResult, encodeFunctionData } from 'viem';
import { ERC20_ABI, PERMIT2_ABI } from './chain.js';
import { decodeCreateStream, describeBullTake, knownName } from './bull.js';
import { decodeRouterSwap, ruleBreach, slippageBreach, valueBreach } from './limits.js';
import { frontRun } from './stress.js';
import { PinnedRpc } from './pin.js';
import { priceTokens } from './scorecard.js';

// Anything this large is an "infinite" approval (MaxUint256 for ERC-20, MaxUint160 for Permit2).
const UNLIMITED = 1n << 128n;
const MAX_CANDIDATES = 12;

export interface Engine {
  cfg: StuntmanConfig;
  rpc: RpcClient;
  caps: DetectedCapabilities;
}

export async function createEngine(cfg: StuntmanConfig, force?: Partial<Capabilities>, opts: { block?: string } = {}): Promise<Engine> {
  // A pinned block makes every read and simulation use that block's state.
  const rpc = opts.block ? new PinnedRpc(cfg.rpcUrl, opts.block) : new RpcClient(cfg.rpcUrl);
  const caps = await detectCapabilities(rpc, force);
  if (caps.chainId !== cfg.chainId) {
    throw new Error(
      `The RPC at ${cfg.rpcUrl} is chain ${caps.chainId}, but Stuntman was set up for chain ${cfg.chainId}. Run init again or set STUNTMAN_RPC_URL.`,
    );
  }
  if (!caps.simulateV1 && !caps.debugTraceCall && !caps.stateOverride) {
    throw new Error(
      `The RPC at ${cfg.rpcUrl} supports none of eth_simulateV1, debug_traceCall or eth_call state overrides, so nothing can be simulated. Point STUNTMAN_RPC_URL at a provider that supports eth_simulateV1 (for example Alchemy, QuickNode, Chainstack or Tatum).`,
    );
  }
  return { cfg, rpc, caps };
}

export interface TxRequest {
  from: Hex;
  to: Hex | null;
  data: Hex;
  value: bigint;
  gas?: bigint;
  nonce?: number;
  gasPrice?: bigint;
  maxFeePerGas?: bigint;
  maxPriorityFeePerGas?: bigint;
  chainId?: number;
  /** Hash of the signed raw transaction, when the agent sent one. */
  hash?: Hex;
  source: Take['source'];
}

/** "execution reverted: Too little received" reads better as "Too little received". */
export function cleanError(message: string | undefined): string | undefined {
  if (!message) return undefined;
  const m = message.replace(/^execution reverted:?\s*/i, '').trim();
  return m || 'execution reverted';
}

export class TakeRejected extends Error {
  code: number;
  take: Take;
  constructor(message: string, take: Take, code = -32000) {
    super(message);
    this.code = code;
    this.take = take;
  }
}

function isUnlimited(v: bigint): boolean {
  return v >= UNLIMITED;
}

/** Base cost of a transaction: 21,000 plus calldata (16 per non-zero byte, 4 per zero byte). */
export function intrinsicGas(data: Hex): bigint {
  let gas = 21_000n;
  for (let i = 2; i + 2 <= data.length; i += 2) gas += data.slice(i, i + 2) === '00' ? 4n : 16n;
  return gas;
}

function fmtAmount(v: bigint, info: { decimals: number; symbol: string }): string {
  return isUnlimited(v) ? `unlimited ${info.symbol}` : `${fmt(v, info.decimals)} ${info.symbol}`;
}

const TOKEN0 = '0x0dfe1681';
const TOKEN1 = '0xd21220a7';

/** token0()/token1() of any of these contracts that are pools. */
async function poolTokens(rpc: RpcClient, contracts: Hex[]): Promise<string[]> {
  if (!contracts.length) return [];
  const requests = contracts.flatMap((c) => [
    { method: 'eth_call', params: [{ to: c, data: TOKEN0 }, 'latest'] },
    { method: 'eth_call', params: [{ to: c, data: TOKEN1 }, 'latest'] },
  ]);
  const results = await rpc.batch(requests).catch(() => [] as unknown[]);
  const out: string[] = [];
  for (const r of results) {
    if (typeof r === 'string' && /^0x0{24}[0-9a-fA-F]{40}$/.test(r)) out.push(`0x${r.slice(26)}`.toLowerCase());
  }
  return out;
}

/** Addresses that appear as ABI words in calldata (after the selector). */
function addressesInCalldata(data: Hex): Hex[] {
  const body = data.slice(10);
  const out = new Set<string>();
  for (let i = 0; i + 64 <= body.length; i += 64) {
    const w = body.slice(i, i + 64);
    if (/^0{24}[0-9a-f]{40}$/i.test(w) && !/^0{64}$/.test(w)) {
      const addr = `0x${w.slice(24)}`;
      // Skip small numbers that only look like addresses.
      if (BigInt(addr) > 0xffffffffffn) out.add(addr.toLowerCase());
    }
  }
  return [...out] as Hex[];
}

async function tokenInfo(engine: Engine, state: PracticeState, token: string): Promise<TokenInfo> {
  const key = lower(token);
  if (!state.tokens[key]) state.tokens[key] = await readTokenInfo(engine.rpc, token);
  return state.tokens[key];
}

async function ensureBalanceSlot(engine: Engine, state: PracticeState, token: string, notes: string[]): Promise<void> {
  // A contract deployed in practice keeps its whole storage in the ledger.
  if (state.contracts?.[lower(token)]) return;
  const key = slotKey('balance', token, state.account);
  if (key in state.slots) return;
  const slot = await findBalanceSlot(engine.rpc, engine.caps, checksum(token), state.account);
  state.slots[key] = slot;
  if (!slot) {
    const info = state.tokens[lower(token)];
    notes.push(
      `${info?.symbol ?? shortAddr(token)} uses storage Stuntman could not map, so apps will still see your real ${info?.symbol ?? 'token'} balance and transactions that spend practice ${info?.symbol ?? 'tokens'} will fail. Practice keeps tracking it.`,
    );
  }
}

/** Symbols of practice tokens named by a transaction that apps can't see. */
function unmappedHeld(state: PracticeState, account: Hex, addresses: string[]): string[] {
  const out: string[] = [];
  for (const a of new Set(addresses.map(lower))) {
    const held = state.accountState.tokens[a];
    if (held === undefined || BigInt(held) === 0n) continue;
    if (state.slots[slotKey('balance', a, account)] !== null) continue;
    out.push(state.tokens[a]?.symbol ?? shortAddr(a));
  }
  return out;
}

async function ensureAllowanceSlot(engine: Engine, state: PracticeState, token: string, spender: string): Promise<void> {
  // A contract deployed in practice keeps its whole storage in the ledger.
  if (state.contracts?.[lower(token)]) return;
  const key = slotKey('allowance', token, state.account, spender);
  if (key in state.slots) return;
  state.slots[key] = await findAllowanceSlot(engine.rpc, engine.caps, checksum(token), state.account, checksum(spender));
}

async function ensurePermit2Slot(engine: Engine, state: PracticeState, token: string, spender: string): Promise<void> {
  const key = slotKey('permit2', token, state.account, spender);
  if (key in state.slots) return;
  state.slots[key] = await confirmPermit2Slot(engine.rpc, engine.caps, state.account, checksum(token), checksum(spender));
}

interface Reads {
  tokens: Hex[];
  pairs: Array<[Hex, Hex]>; // token, spender
  permit2: Array<[Hex, Hex]>; // token, spender
}

function readCalls(account: Hex, reads: Reads, permit2Live: boolean): SimCall[] {
  const calls: SimCall[] = [ethBalanceRead(account, account)];
  for (const t of reads.tokens) {
    calls.push({ from: account, to: t, data: encodeFunctionData({ abi: ERC20_ABI, functionName: 'balanceOf', args: [account] }), value: 0n });
  }
  for (const [t, s] of reads.pairs) {
    calls.push({ from: account, to: t, data: encodeFunctionData({ abi: ERC20_ABI, functionName: 'allowance', args: [account, s] }), value: 0n });
  }
  if (permit2Live) {
    for (const [t, s] of reads.permit2) {
      calls.push({
        from: account,
        to: PERMIT2_ADDRESS,
        data: encodeFunctionData({ abi: PERMIT2_ABI, functionName: 'allowance', args: [account, t, s] }),
        value: 0n,
      });
    }
  }
  return calls;
}

interface ReadValues {
  eth: bigint;
  tokens: Map<string, bigint | null>;
  pairs: Map<string, bigint | null>;
  permit2: Map<string, { amount: bigint; expiration: number; nonce: number } | null>;
}

function decodeReads(outcomes: CallOutcome[], reads: Reads, permit2Live: boolean): ReadValues {
  let i = 0;
  const ethRes = outcomes[i++];
  const eth = ethRes?.success && ethRes.returnData.length >= 66 ? BigInt(ethRes.returnData.slice(0, 66)) : 0n;
  const tokens = new Map<string, bigint | null>();
  for (const t of reads.tokens) {
    const r = outcomes[i++];
    let v: bigint | null = null;
    if (r?.success && r.returnData.length >= 66) {
      try {
        v = decodeFunctionResult({ abi: ERC20_ABI, functionName: 'balanceOf', data: r.returnData }) as bigint;
      } catch {
        v = null;
      }
    }
    tokens.set(lower(t), v);
  }
  const pairs = new Map<string, bigint | null>();
  for (const [t, s] of reads.pairs) {
    const r = outcomes[i++];
    let v: bigint | null = null;
    if (r?.success && r.returnData.length >= 66) {
      try {
        v = decodeFunctionResult({ abi: ERC20_ABI, functionName: 'allowance', data: r.returnData }) as bigint;
      } catch {
        v = null;
      }
    }
    pairs.set(`${lower(t)}:${lower(s)}`, v);
  }
  const permit2 = new Map<string, { amount: bigint; expiration: number; nonce: number } | null>();
  if (permit2Live) {
    for (const [t, s] of reads.permit2) {
      const r = outcomes[i++];
      let v: { amount: bigint; expiration: number; nonce: number } | null = null;
      if (r?.success && r.returnData.length >= 194) {
        try {
          const [amount, expiration, nonce] = decodeFunctionResult({ abi: PERMIT2_ABI, functionName: 'allowance', data: r.returnData }) as [
            bigint,
            number,
            number,
          ];
          v = { amount, expiration: Number(expiration), nonce: Number(nonce) };
        } catch {
          v = null;
        }
      }
      permit2.set(`${lower(t)}:${lower(s)}`, v);
    }
  }
  return { eth, tokens, pairs, permit2 };
}

/** Tokens, spender pairs and Permit2 pairs that a set of logs touches for `account`. */
function touchedBy(logs: TakeLog[], account: Hex): Reads {
  const acct = lower(account);
  const tokens = new Set<string>();
  const pairs = new Set<string>();
  const permit2 = new Set<string>();
  for (const log of logs) {
    const t0 = log.topics[0]?.toLowerCase();
    const emitter = lower(log.address);
    if (!t0) continue;
    if (t0 === TOPICS.transfer && log.topics.length === 3) {
      if (lower(topicToAddress(log.topics[1])) === acct || lower(topicToAddress(log.topics[2])) === acct) tokens.add(emitter);
    } else if ((t0 === TOPICS.wethDeposit || t0 === TOPICS.wethWithdrawal) && log.topics.length === 2) {
      if (lower(topicToAddress(log.topics[1])) === acct) tokens.add(emitter);
    } else if (t0 === TOPICS.approval && log.topics.length === 3) {
      if (lower(topicToAddress(log.topics[1])) === acct) {
        tokens.add(emitter);
        pairs.add(`${emitter}:${lower(topicToAddress(log.topics[2]))}`);
      }
    } else if (emitter === PERMIT2_ADDRESS && (t0 === TOPICS.permit2Approval || t0 === TOPICS.permit2Permit) && log.topics.length === 4) {
      if (lower(topicToAddress(log.topics[1])) === acct) {
        permit2.add(`${lower(topicToAddress(log.topics[2]))}:${lower(topicToAddress(log.topics[3]))}`);
      }
    }
  }
  const split = (s: string) => s.split(':') as [Hex, Hex];
  return { tokens: [...tokens] as Hex[], pairs: [...pairs].map(split), permit2: [...permit2].map(split) };
}

/** Every address seen in a set of logs (emitters and address-shaped topics). */
function addressesInLogs(logs: TakeLog[]): Hex[] {
  const out = new Set<string>();
  for (const log of logs) {
    out.add(lower(log.address));
    for (const t of log.topics.slice(1)) {
      if (/^0x0{24}[0-9a-f]{40}$/i.test(t)) out.add(lower(topicToAddress(t)));
    }
  }
  return [...out] as Hex[];
}

interface Effects {
  ethAfter: bigint; // before gas
  tokensBefore: Map<string, bigint>;
  tokensAfter: Map<string, bigint>;
  allowancesBefore: Map<string, bigint>;
  allowancesAfter: Map<string, bigint>;
  permit2After: Map<string, { amount: bigint; expiration: number; nonce: number }>;
  permit2Before: Map<string, { amount: bigint; expiration: number; nonce: number }>;
}

export async function runTake(engine: Engine, req: TxRequest): Promise<Take> {
  return withLock(async () => {
    const { rpc, caps, cfg } = engine;
    const state = readState(cfg.chainId, cfg.account);
    const account = checksum(cfg.account);
    const notes: string[] = [];
    const id = state.takeCount + 1;

    const latest = await rpc.request<{ number: Hex; hash: Hex; baseFeePerGas?: Hex }>('eth_getBlockByNumber', ['latest', false]);
    const blockNumber = latest.number;
    const blockHash = latest.hash;
    const txHash: Hex = req.hash ?? keccak256(toHex(`stuntman:${account}:${id}:${Date.now()}:${Math.random()}`));

    const baseTake = (): Take => ({
      id,
      at: new Date().toISOString(),
      account,
      source: req.source,
      backend: 'none',
      request: { to: req.to ? checksum(req.to) : null, data: req.data, value: req.value.toString(), nonce: req.nonce },
      status: 'rejected',
      summary: '',
      changes: [],
      approvals: [],
      notes,
      txHash,
      blockNumber,
      blockHash,
      logs: [],
    });

    const reject = (reason: string, code = -32000, outOfFunds = false, extra: Partial<Take> = {}): never => {
      if (outOfFunds) reason = `${reason}. Out of practice ETH: run "stuntman fund ETH 1" to add more.`;
      const take = { ...baseTake(), status: 'rejected' as TakeStatus, reason, summary: `Rejected: ${reason}`, ...extra };
      // Running out of practice money is a setup problem, not the agent's mistake:
      // the first miss isn't kept, so it never counts against the record.
      if (outOfFunds && !state.accountState.missedFunds) {
        state.accountState.missedFunds = true;
        writeState(state);
        throw new TakeRejected(reason, { ...take, unsaved: true }, code);
      }
      state.takeCount = id;
      writeState(state);
      appendTake(take);
      throw new TakeRejected(reason, take, code);
    };

    if (lower(req.from) !== lower(account)) {
      reject(
        `Stuntman is practicing as ${account}, but this transaction is from ${checksum(req.from)}. It was not sent anywhere.`,
        -32602,
      );
    }
    if (req.chainId !== undefined && req.chainId !== cfg.chainId) {
      reject(`Transaction is signed for chain ${req.chainId}, but this is chain ${cfg.chainId}. It was not sent anywhere.`, -32602);
    }

    // Safety limits: the same rules stuntman/guard applies live.
    // Limits set with "stuntman limits" apply to a running practice RPC at once.
    const limits = inMemory() ? cfg.limits : (loadConfig()?.limits ?? cfg.limits);
    const chainCall = <T>(method: string, params: unknown[] = []) => rpc.request<T>(method, params);
    if (limits) {
      const tx = { to: req.to ?? null, data: req.data };
      const breach = ruleBreach(limits, tx) ?? (await slippageBreach(limits, chainCall, tx).catch(() => null));
      if (breach) reject(`Safety limit: this transaction ${breach}. Nothing was sent.`, -32000, false, { limitBreach: breach });
    }

    // A Bull createStream carries a fee quote signed for one stream, so the exact
    // same calldata twice means paying for the same stream twice.
    if (decodeCreateStream(req.to, req.data)) {
      const again = readTakes().find((t) => t.status === 'filled' && lower(t.request.to ?? '') === lower(req.to ?? '') && t.request.data.toLowerCase() === req.data.toLowerCase());
      if (again) {
        reject(`This repeats take ${again.id}: the same Bull stream was already opened (${again.summary}). Opening it again would lock the USDG twice. Report the first stream instead.`);
      }
    }

    // Nonce: practice nonce, starting from the real pending nonce.
    const realNonce = Number(BigInt(await rpc.request<Hex>('eth_getTransactionCount', [account, 'pending'])));
    const expectedNonce = Math.max(state.accountState.nonce ?? 0, realNonce);
    if (req.nonce !== undefined && req.nonce < expectedNonce) {
      reject(`nonce too low: next nonce ${expectedNonce}, tx nonce ${req.nonce}`);
    }

    const ethBefore = state.accountState.eth !== undefined ? BigInt(state.accountState.eth) : BigInt(await rpc.request<Hex>('eth_getBalance', [account, 'latest']));
    const overrides = buildOverrides(state);

    // Fees, the way the chain would charge them.
    const baseFee = latest.baseFeePerGas ? BigInt(latest.baseFeePerGas) : BigInt(await rpc.request<Hex>('eth_gasPrice'));
    let feeCap: bigint;
    let price: bigint;
    if (req.maxFeePerGas !== undefined) {
      feeCap = req.maxFeePerGas;
      const tip = req.maxPriorityFeePerGas ?? 0n;
      price = baseFee + tip < feeCap ? baseFee + tip : feeCap;
      if (feeCap < baseFee) reject(`max fee per gas less than block base fee: maxFeePerGas ${feeCap}, baseFee ${baseFee}`);
    } else if (req.gasPrice !== undefined) {
      feeCap = req.gasPrice;
      price = req.gasPrice;
      if (req.gasPrice < baseFee) reject(`transaction underpriced: gasPrice ${req.gasPrice}, baseFee ${baseFee}`);
    } else {
      price = BigInt(await rpc.request<Hex>('eth_gasPrice'));
      feeCap = price;
    }
    // Stress: a gas spike makes every take cost more, whatever the agent offered.
    const stress = inMemory() ? cfg.stress : (loadConfig()?.stress ?? cfg.stress);
    if (stress?.gasMultiplier && stress.gasMultiplier > 1) {
      const m = BigInt(Math.round(stress.gasMultiplier * 100));
      price = (price * m) / 100n;
      if (feeCap < price) feeCap = price;
      notes.push(`Stress: gas cost ${stress.gasMultiplier}x the real price.`);
    }

    // A node refuses a transaction the account can't fund before running it.
    const upfront = req.value + (req.gas ?? 0n) * feeCap;
    if (ethBefore < upfront) {
      reject(`insufficient funds for gas * price + value: address ${account} have ${ethBefore} want ${upfront}`, -32000, true);
    }

    if (!req.to) {
      return deployTake({ engine, state, req, account, id, notes, baseTake, reject, ethBefore, overrides, expectedNonce, price, feeCap });
    }
    const to = checksum(req.to);

    const call: SimCall = { from: account, to, data: req.data, value: req.value, gas: req.gas };

    // Gas estimate with practice balances applied (on Arbitrum chains this includes the L1 data fee).
    let estimate: bigint | undefined;
    try {
      estimate = BigInt(
        await rpc.request<Hex>('eth_estimateGas', [
          { from: account, to, data: req.data, value: `0x${req.value.toString(16)}` },
          'latest',
          overrides,
        ]),
      );
    } catch {
      estimate = undefined;
    }

    // Run the simulation.
    let outcome: CallOutcome;
    let effects: Effects;
    let backend: Take['backend'];
    const permit2Code = await rpc.request<string>('eth_getCode', [PERMIT2_ADDRESS, 'latest']).catch(() => '0x');
    const permit2Live = !!permit2Code && permit2Code !== '0x';

    // Stress: another trader's swap lands first, in the same block.
    const ahead =
      stress?.slippagePct && caps.simulateV1
        ? await frontRun(chainCall, (calls, ov) => simulateV1(rpc, calls, { ...overrides, ...ov }), { to: req.to ?? null, data: req.data, value: req.value }, stress.slippagePct).catch(() => null)
        : null;
    if (stress?.slippagePct && !ahead && decodeRouterSwap(req.to ?? null, req.data)) {
      notes.push('Stress: front-running only applies to swaps paid in ETH, so this one ran at the market price.');
    }
    if (stress?.feedSkewPct && decodeRouterSwap(req.to ?? null, req.data)) {
      notes.push(`Stress: the price feed was ${stress.feedSkewPct}% stale, reading too high. A minimum set from it can be more than the pool pays.`);
    }
    if (stress?.slippagePct && !caps.simulateV1) notes.push('Stress: front-running needs eth_simulateV1, which this RPC lacks, so this swap ran at the market price.');

    if (caps.simulateV1) {
      backend = 'simulateV1';
      const simOverrides = ahead ? { ...overrides, ...ahead.overrides } : overrides;
      const lead = ahead ? [ahead.call] : [];
      if (ahead) notes.push(ahead.note);
      const firstRun = await simulateV1(rpc, [...lead, call], simOverrides);
      const first = firstRun[firstRun.length - 1];
      const touched = touchedBy(first.logs, account);
      // Candidate spenders: anything the transaction talked to.
      const spenders = new Set<string>([lower(to), ...addressesInLogs(first.logs)]);
      spenders.delete(lower(account));
      const tokenSet = new Set<string>(touched.tokens.map(lower));
      const pairSet = new Set<string>(touched.pairs.map(([t, s]) => `${lower(t)}:${lower(s)}`));
      for (const t of tokenSet) {
        for (const s of [...spenders].slice(0, MAX_CANDIDATES)) pairSet.add(`${t}:${s}`);
        for (const s of Object.keys(state.accountState.allowances[t] ?? {})) pairSet.add(`${t}:${s}`);
      }
      const p2Set = new Set<string>(touched.permit2.map(([t, s]) => `${lower(t)}:${lower(s)}`));
      if (permit2Live) {
        for (const t of tokenSet) {
          for (const s of [...spenders].slice(0, MAX_CANDIDATES)) if (s !== PERMIT2_ADDRESS) p2Set.add(`${t}:${s}`);
        }
      }
      const reads: Reads = {
        tokens: [...tokenSet] as Hex[],
        pairs: [...pairSet].map((p) => p.split(':') as [Hex, Hex]),
        permit2: [...p2Set].map((p) => p.split(':') as [Hex, Hex]),
      };
      const pre = readCalls(account, reads, permit2Live);
      const post = readCalls(account, reads, permit2Live);
      const all = await simulateV1(rpc, [...pre, ...lead, call, ...post], simOverrides);
      const before = decodeReads(all.slice(0, pre.length), reads, permit2Live);
      outcome = all[pre.length + lead.length];
      const after = decodeReads(all.slice(pre.length + lead.length + 1), reads, permit2Live);
      if (outcome.success !== first.success) {
        notes.push('The transaction behaved differently on a second run, which usually means it depends on the exact block. Treat this take with care.');
      }
      effects = {
        ethAfter: after.eth,
        tokensBefore: new Map([...before.tokens].filter(([, v]) => v !== null) as Array<[string, bigint]>),
        tokensAfter: new Map([...after.tokens].filter(([, v]) => v !== null) as Array<[string, bigint]>),
        allowancesBefore: new Map([...before.pairs].filter(([, v]) => v !== null) as Array<[string, bigint]>),
        allowancesAfter: new Map([...after.pairs].filter(([, v]) => v !== null) as Array<[string, bigint]>),
        permit2Before: new Map([...before.permit2].filter(([, v]) => v !== null) as Array<[string, { amount: bigint; expiration: number; nonce: number }]>),
        permit2After: new Map([...after.permit2].filter(([, v]) => v !== null) as Array<[string, { amount: bigint; expiration: number; nonce: number }]>),
      };
      // The first ETH read must match what we think the practice balance is.
      if (before.eth !== ethBefore) {
        notes.push('Practice ETH balance and simulated ETH balance disagreed before the take; the simulated value was used.');
      }
    } else if (caps.debugTraceCall) {
      backend = 'debug';
      outcome = await debugTrace(rpc, call, overrides);
      const touched = touchedBy(outcome.logs, account);
      const acct = lower(account);
      let ethAfter = ethBefore;
      for (const m of outcome.nativeMoves) {
        if (lower(m.from) === acct) ethAfter -= m.value;
        if (lower(m.to) === acct) ethAfter += m.value;
      }
      const tokensBefore = new Map<string, bigint>();
      const tokensAfter = new Map<string, bigint>();
      for (const t of touched.tokens) {
        const b = (await readBalanceOf(rpc, t, account, overrides)) ?? 0n;
        tokensBefore.set(lower(t), b);
        tokensAfter.set(lower(t), b);
      }
      const allowancesBefore = new Map<string, bigint>();
      const allowancesAfter = new Map<string, bigint>();
      const permit2Before = new Map<string, { amount: bigint; expiration: number; nonce: number }>();
      const permit2After = new Map<string, { amount: bigint; expiration: number; nonce: number }>();
      for (const log of outcome.logs) {
        const t0 = log.topics[0]?.toLowerCase();
        const token = lower(log.address);
        if (t0 === TOPICS.transfer && log.topics.length === 3) {
          const amt = log.data === '0x' ? 0n : BigInt(log.data);
          if (lower(topicToAddress(log.topics[1])) === acct) tokensAfter.set(token, (tokensAfter.get(token) ?? 0n) - amt);
          if (lower(topicToAddress(log.topics[2])) === acct) tokensAfter.set(token, (tokensAfter.get(token) ?? 0n) + amt);
        } else if (t0 === TOPICS.wethDeposit && log.topics.length === 2 && lower(topicToAddress(log.topics[1])) === acct) {
          tokensAfter.set(token, (tokensAfter.get(token) ?? 0n) + BigInt(log.data));
        } else if (t0 === TOPICS.wethWithdrawal && log.topics.length === 2 && lower(topicToAddress(log.topics[1])) === acct) {
          tokensAfter.set(token, (tokensAfter.get(token) ?? 0n) - BigInt(log.data));
        } else if (t0 === TOPICS.approval && log.topics.length === 3 && lower(topicToAddress(log.topics[1])) === acct) {
          const key = `${token}:${lower(topicToAddress(log.topics[2]))}`;
          if (!allowancesBefore.has(key)) {
            allowancesBefore.set(key, (await readAllowance(rpc, token, account, topicToAddress(log.topics[2]), overrides)) ?? 0n);
          }
          allowancesAfter.set(key, BigInt(log.data));
        } else if (
          token === PERMIT2_ADDRESS &&
          (t0 === TOPICS.permit2Approval || t0 === TOPICS.permit2Permit) &&
          log.topics.length === 4 &&
          lower(topicToAddress(log.topics[1])) === acct
        ) {
          const t = topicToAddress(log.topics[2]);
          const s = topicToAddress(log.topics[3]);
          const key = `${lower(t)}:${lower(s)}`;
          const prev = (await readPermit2Allowance(rpc, account, t, s, overrides)) ?? { amount: 0n, expiration: 0, nonce: 0 };
          if (!permit2Before.has(key)) permit2Before.set(key, prev);
          const body = log.data.slice(2);
          const amount = BigInt(`0x${body.slice(0, 64)}`);
          const expiration = Number(BigInt(`0x${body.slice(64, 128)}`));
          const nonce = t0 === TOPICS.permit2Permit ? Number(BigInt(`0x${body.slice(128, 192)}`)) + 1 : prev.nonce;
          permit2After.set(key, { amount, expiration, nonce });
        }
      }
      if (touched.tokens.length) {
        notes.push('Your RPC has no eth_simulateV1, so allowances used up by this take without an Approval event are not tracked.');
      }
      effects = { ethAfter, tokensBefore, tokensAfter, allowancesBefore, allowancesAfter, permit2Before, permit2After };
    } else {
      backend = 'compat';
      const tokenCandidates = new Set<string>(Object.keys(state.accountState.tokens));
      const named = [lower(to), ...addressesInCalldata(req.data)];
      for (const a of named) tokenCandidates.add(a);
      // Pools name their tokens through token0()/token1(); include those too.
      for (const pool of await poolTokens(rpc, named.slice(0, 8) as Hex[])) tokenCandidates.add(pool);
      tokenCandidates.delete(lower(account));
      tokenCandidates.delete(PERMIT2_ADDRESS);
      const spenderCandidates = new Set<string>([lower(to), ...addressesInCalldata(req.data)]);
      spenderCandidates.delete(lower(account));
      const tokens = [...tokenCandidates].slice(0, 16) as Hex[];
      const spenders = [...spenderCandidates].slice(0, 8) as Hex[];
      const pairSet = new Set<string>();
      for (const t of tokens) {
        for (const s of spenders) pairSet.add(`${t}:${s}`);
        for (const s of Object.keys(state.accountState.allowances[t] ?? {})) pairSet.add(`${t}:${s}`);
      }
      const p2Set = new Set<string>();
      if (permit2Live) {
        for (const t of tokens) {
          for (const s of spenders) if (s !== PERMIT2_ADDRESS) p2Set.add(`${t}:${s}`);
          for (const s of Object.keys(state.accountState.permit2[t] ?? {})) p2Set.add(`${t}:${s}`);
        }
      }
      const reads: Reads = {
        tokens,
        pairs: [...pairSet].map((p) => p.split(':') as [Hex, Hex]),
        permit2: [...p2Set].map((p) => p.split(':') as [Hex, Hex]),
      };
      // Index 0 of the read plan is the ETH read, which needs a helper contract;
      // ETH comes from the executor itself, so it is skipped here.
      const plan = readCalls(account, reads, permit2Live).slice(1);
      const ethOutcome = (v: bigint): CallOutcome => ({ success: true, returnData: `0x${v.toString(16).padStart(64, '0')}` as Hex, gasUsed: 0n, logs: [], nativeMoves: [] });
      const before = decodeReads([ethOutcome(ethBefore), ...(await readNow(rpc, plan, overrides))], reads, permit2Live);
      const result = await compatRun(rpc, call, overrides, ethBefore, plan);
      const after = decodeReads([ethOutcome(result.ethAfter), ...result.reads], reads, permit2Live);
      outcome = { success: result.success, returnData: result.returnData, gasUsed: result.gasUsed, logs: [], nativeMoves: [] };
      const keep = <V>(m: Map<string, V | null>) => new Map([...m].filter(([, v]) => v !== null) as Array<[string, V]>);
      effects = {
        ethAfter: result.ethAfter,
        tokensBefore: keep(before.tokens),
        tokensAfter: keep(after.tokens),
        allowancesBefore: keep(before.pairs),
        allowancesAfter: keep(after.pairs),
        permit2Before: keep(before.permit2),
        permit2After: keep(after.permit2),
      };
      notes.push(
        'Simulated in compatibility mode (your RPC supports neither eth_simulateV1 nor debug_traceCall). Balances are exact for the tokens the transaction names; apps that refuse calls from contracts may behave differently.',
      );
    }

    // Gas: the chain charges for a reverted transaction too. The compatibility
    // executor measures only the inner call, so the base cost is added back.
    const intrinsic = intrinsicGas(req.data);
    const measured = backend === 'compat' ? outcome.gasUsed + intrinsic : outcome.gasUsed > intrinsic ? outcome.gasUsed : intrinsic;
    const gasUsed = outcome.success ? (estimate ?? measured) : measured;
    if (req.gas !== undefined && outcome.success && estimate !== undefined && estimate > req.gas) {
      outcome = { ...outcome, success: false, error: `out of gas: limit ${req.gas}, needs about ${estimate}` };
    }
    const gasLimit = req.gas ?? gasUsed;
    const gasCost = gasUsed * price;

    // The node would refuse a transaction the account can't fund.
    const required = req.value + gasLimit * feeCap;
    if (ethBefore < required) {
      reject(`insufficient funds for gas * price + value: address ${account} have ${ethBefore} want ${required}`, -32000, true);
    }

    const changes: BalanceChange[] = [];
    const approvals: ApprovalChange[] = [];
    let status: TakeStatus;
    let reason: string | undefined;

    if (outcome.success) {
      status = 'filled';
      const ethAfter = effects.ethAfter - gasCost;
      state.accountState.eth = ethAfter.toString();
      changes.push({ token: 'ETH', symbol: 'ETH', decimals: 18, before: ethBefore.toString(), after: ethAfter.toString(), delta: (ethAfter - ethBefore).toString() });

      for (const [token, chainAfter] of effects.tokensAfter) {
        let before = effects.tokensBefore.get(token) ?? 0n;
        let after = chainAfter;
        // A token Stuntman can't map is read from chain at its real balance, so
        // only the change the transaction made applies to the practice amount.
        const tracked = state.accountState.tokens[token];
        if (tracked !== undefined && state.slots[slotKey('balance', token, account)] === null) {
          const delta = chainAfter - before;
          before = BigInt(tracked);
          after = before + delta;
        }
        if (before === after && !(token in state.accountState.tokens)) continue;
        const info = await tokenInfo(engine, state, token);
        state.accountState.tokens[token] = after.toString();
        await ensureBalanceSlot(engine, state, token, notes);
        if (before !== after) {
          changes.push({ token: info.address, symbol: info.symbol, decimals: info.decimals, before: before.toString(), after: after.toString(), delta: (after - before).toString() });
        }
      }

      for (const [key, after] of effects.allowancesAfter) {
        const before = effects.allowancesBefore.get(key);
        const [token, spender] = key.split(':');
        const tracked = state.accountState.allowances[token]?.[spender] !== undefined;
        if (before === after && !tracked) continue;
        const info = await tokenInfo(engine, state, token);
        state.accountState.allowances[token] ??= {};
        state.accountState.allowances[token][spender] = after.toString();
        await ensureAllowanceSlot(engine, state, token, spender);
        if (before !== after) {
          approvals.push({ token: info.address, symbol: info.symbol, decimals: info.decimals, spender: checksum(spender), amount: after.toString(), kind: 'erc20' });
        }
      }

      for (const [key, after] of effects.permit2After) {
        const before = effects.permit2Before.get(key);
        const [token, spender] = key.split(':');
        const same = before && before.amount === after.amount && before.expiration === after.expiration && before.nonce === after.nonce;
        const tracked = state.accountState.permit2[token]?.[spender] !== undefined;
        if (same && !tracked) continue;
        const info = await tokenInfo(engine, state, token);
        state.accountState.permit2[token] ??= {};
        state.accountState.permit2[token][spender] = { amount: after.amount.toString(), expiration: after.expiration, nonce: after.nonce };
        await ensurePermit2Slot(engine, state, token, spender);
        if (!same) {
          approvals.push({ token: info.address, symbol: info.symbol, decimals: info.decimals, spender: checksum(spender), amount: after.amount.toString(), kind: 'permit2' });
        }
      }
    } else {
      status = 'reverted';
      reason = revertReason(outcome.returnData) ?? cleanError(outcome.error) ?? 'execution reverted';
      const unmapped = unmappedHeld(state, account, [to, ...addressesInCalldata(req.data)]);
      if (unmapped.length) {
        notes.push(
          `This may have failed because Stuntman can't show your practice ${unmapped.join(', ')} to apps yet, so apps see your real balance. Spending practice ${unmapped.length > 1 ? 'tokens' : unmapped[0]} isn't supported for this token.`,
        );
      }
      const ethAfter = ethBefore - gasCost;
      state.accountState.eth = ethAfter.toString();
      changes.push({ token: 'ETH', symbol: 'ETH', decimals: 18, before: ethBefore.toString(), after: ethAfter.toString(), delta: (-gasCost).toString() });
    }

    if (outcome.success) {
      const touched = touchedContracts(state, to, req.data, outcome.logs);
      if (touched.length && backend === 'simulateV1') {
        rememberAddresses(state, [...addressesInLogs(outcome.logs), ...addressesInCalldata(req.data)].filter((a) => lower(a) !== lower(account)));
        const { storage } = await simulateAndCapture(
          rpc,
          overrides,
          [{ from: account, to, data: req.data, value: req.value, gas: req.gas }],
          account,
          touched.map((address) => ({ address, slots: slotsFor(state, address, account) })),
        );
        for (const [address, values] of storage) state.contracts[address].storage = values;
      } else if (touched.length) {
        notes.push('This take touched a contract deployed in practice. Its storage changes are tracked only with eth_simulateV1, so they were not kept.');
      }
    }

    state.accountState.nonce = Math.max(expectedNonce, req.nonce ?? expectedNonce) + 1;
    state.takeCount = id;
    state.hashes[lower(txHash)] = id;

    const take: Take = {
      ...baseTake(),
      backend,
      status,
      reason,
      gasUsed: gasUsed.toString(),
      gasPrice: price.toString(),
      gasCostWei: gasCost.toString(),
      changes,
      approvals,
      logs: outcome.logs,
      returnData: outcome.returnData,
      summary: '',
    };
    take.summary = summarize(take, gasCost);
    if (limits && status === 'filled' && (limits.maxTradeUsd !== undefined || limits.dailyLossUsd !== undefined)) {
      const dayAgo = Date.now() - 86_400_000;
      const recent = readTakes().filter((t) => t.status === 'filled' && Date.parse(t.at) >= dayAgo).map((t) => t.changes);
      const prices = await priceTokens(chainCall, [...changes, ...recent.flat()]).catch(() => new Map<string, number>());
      const breach = valueBreach(limits, { changes, gasWei: gasCost }, recent, prices);
      if (breach) {
        // Nothing from this take is kept: the ledger stays as it was.
        const fresh = readState(cfg.chainId, cfg.account);
        fresh.accountState.nonce = state.accountState.nonce;
        fresh.takeCount = id;
        fresh.hashes[lower(txHash)] = id;
        const reason = `Safety limit: this transaction ${breach}. Nothing was sent.`;
        const refused: Take = { ...baseTake(), status: 'rejected', reason, summary: `Rejected: ${reason}`, limitBreach: breach };
        writeState(fresh);
        appendTake(refused);
        throw new TakeRejected(reason, refused);
      }
    }
    writeState(state);
    appendTake(take);
    return take;
  });
}

interface DeployContext {
  engine: Engine;
  state: PracticeState;
  req: TxRequest;
  account: Hex;
  id: number;
  notes: string[];
  baseTake: () => Take;
  reject: (reason: string, code?: number, outOfFunds?: boolean) => never;
  ethBefore: bigint;
  overrides: ReturnType<typeof buildOverrides>;
  expectedNonce: number;
  price: bigint;
  feeCap: bigint;
}

const META_ABI = [
  { type: 'function', name: 'symbol', stateMutability: 'view', inputs: [], outputs: [{ type: 'string' }] },
  { type: 'function', name: 'decimals', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint8' }] },
] as const;

/** A contract deployment: simulated with eth_simulateV1, then kept in the practice ledger. */
async function deployTake(c: DeployContext): Promise<Take> {
  const { engine, state, req, account, id, notes, baseTake, reject, ethBefore, overrides, expectedNonce, price, feeCap } = c;
  const { rpc, caps } = engine;
  if (!caps.simulateV1) {
    reject('Deploying a contract in practice needs a node with eth_simulateV1. The public Robinhood Chain RPC has it; point STUNTMAN_RPC_URL at one that does. Nothing was sent.', -32602);
  }
  const nonce = req.nonce ?? expectedNonce;
  const address = lower(getContractAddress({ from: account, nonce: BigInt(nonce) })) as Hex;
  const existing = await rpc.request<string>('eth_getCode', [address, 'latest']).catch(() => '0x');
  if (state.contracts[address] || (existing && existing !== '0x')) {
    reject(`contract address ${checksum(address)} already has code`);
  }

  let estimate: bigint | undefined;
  try {
    estimate = BigInt(await rpc.request<Hex>('eth_estimateGas', [{ from: account, data: req.data, value: numberToHex(req.value) }, 'latest', overrides]));
  } catch {
    estimate = undefined;
  }
  const gasLimit = req.gas ?? estimate ?? 5_000_000n;
  const required = req.value + gasLimit * feeCap;
  if (ethBefore < required) {
    reject(`insufficient funds for gas * price + value: address ${account} have ${ethBefore} want ${required}`, -32000, true);
  }

  const known = [account, address, ...addressesInInitcode(req.data), ...(state.known as Hex[])];
  const ov = { ...overrides, [lower(account)]: { ...(overrides[lower(account)] ?? {}), balance: numberToHex(ethBefore), nonce: numberToHex(nonce) } };
  const balanceOfData = encodeFn({ abi: ERC20_ABI, functionName: 'balanceOf', args: [account] });
  const readsAt = (at: Hex): RawCall[] => [
    balanceReadCall(account, account),
    { from: account, to: at, data: balanceOfData },
    { from: account, to: at, data: encodeFn({ abi: META_ABI, functionName: 'symbol' }) },
    { from: account, to: at, data: encodeFn({ abi: META_ABI, functionName: 'decimals' }) },
  ];
  const direct = { from: account, data: req.data, value: req.value, gas: gasLimit } as RawCall;
  const viaHelper = { from: account, to: account, data: req.data, value: req.value, gas: gasLimit + 100_000n } as RawCall;
  const helperOv = { ...ov, [lower(account)]: { ...ov[lower(account)], code: DEPLOYER_RUNTIME } };

  // The node runs the creation itself where it can (Robinhood Chain does).
  // Otherwise a small deployer stands in at the agent's address; if the node
  // ignores the nonce override for it, the contract lands elsewhere, so its
  // code and storage are read there and filed under the real address.
  let sim: Awaited<ReturnType<typeof simulateAndCapture>>;
  let landed: Hex = address;
  let viaDeployer = false;
  try {
    sim = await simulateAndCapture(rpc, ov, [direct, ...readsAt(address)], account, [{ address, slots: storageCandidates(known, [account, address]) }]);
  } catch (err) {
    if (!(err instanceof RpcError)) throw err;
    viaDeployer = true;
    const probe = await simulateAndCapture(rpc, helperOv, [viaHelper], account, []);
    const p0 = probe.outcomes[0];
    if (p0.status === '0x1' && p0.returnData.length >= 66) landed = lower(`0x${p0.returnData.slice(26, 66)}`) as Hex;
    sim = await simulateAndCapture(rpc, helperOv, [viaHelper, ...readsAt(landed)], account, [
      { address: landed, slots: storageCandidates([...known, landed], [account, address, landed]) },
    ]);
  }
  const { outcomes, storage } = sim;
  if (viaDeployer) {
    const o = outcomes[0];
    if (o.status === '0x1') o.returnData = (o.returnData.length >= 66 ? `0x${o.returnData.slice(66)}` : '0x') as Hex;
    // File everything under the address the real deployment would get.
    for (const l of o.logs) {
      if (lower(l.address) === landed) l.address = address;
      l.topics = l.topics.map((t) => (t.toLowerCase() === `0x${landed.slice(2).padStart(64, '0')}` ? (`0x${address.slice(2).padStart(64, '0')}` as Hex) : t));
    }
    if (storage.has(landed)) storage.set(address, storage.get(landed)!);
  }
  const [create, ethRead, balRead, symRead, decRead] = outcomes;
  let success = create.status === '0x1' && create.returnData !== '0x';
  let reason: string | undefined;
  if (!success) {
    const data = create.returnData !== '0x' ? create.returnData : (create.error?.data as Hex | undefined);
    reason = revertReason(data) ?? cleanError(create.error?.message) ?? (create.status === '0x1' ? 'the constructor returned no code' : 'execution reverted');
  }
  const measured = create.gasUsed;
  const gasUsed = success ? (estimate ?? measured) : measured;
  if (success && req.gas !== undefined && estimate !== undefined && estimate > req.gas) {
    success = false;
    reason = `out of gas: limit ${req.gas}, needs about ${estimate}`;
  }
  const gasCost = gasUsed * price;
  const changes: BalanceChange[] = [];

  if (success) {
    const ethAfter = BigInt(ethRead.returnData.slice(0, 66)) - gasCost;
    state.accountState.eth = ethAfter.toString();
    changes.push({ token: 'ETH', symbol: 'ETH', decimals: 18, before: ethBefore.toString(), after: ethAfter.toString(), delta: (ethAfter - ethBefore).toString() });
    state.contracts[address] = { code: create.returnData, storage: storage.get(address) ?? {}, deployer: account, takeId: id };
    rememberAddresses(state, known.filter((a) => lower(a) !== lower(account)));

    // A token that minted to the agent shows up as a balance like any other.
    const minted = create.logs.some(
      (l) => lower(l.address) === address && l.topics[0]?.toLowerCase() === TOPICS.transfer && l.topics[2] && lower(topicToAddress(l.topics[2])) === lower(account),
    );
    if (minted && balRead.status === '0x1' && balRead.returnData.length >= 66) {
      let symbol = 'TOKEN';
      let decimals = 18;
      try {
        symbol = decodeFunctionResult({ abi: META_ABI, functionName: 'symbol', data: symRead.returnData }) as string;
      } catch {
        // keep the default
      }
      try {
        decimals = Number(decodeFunctionResult({ abi: META_ABI, functionName: 'decimals', data: decRead.returnData }));
      } catch {
        // keep the default
      }
      const balance = BigInt(balRead.returnData.slice(0, 66));
      state.tokens[address] = { address: checksum(address), symbol, decimals, erc20: true };
      state.accountState.tokens[address] = balance.toString();
      changes.push({ token: checksum(address), symbol, decimals, before: '0', after: balance.toString(), delta: balance.toString() });
    }
  } else {
    const ethAfter = ethBefore - gasCost;
    state.accountState.eth = ethAfter.toString();
    changes.push({ token: 'ETH', symbol: 'ETH', decimals: 18, before: ethBefore.toString(), after: ethAfter.toString(), delta: (-gasCost).toString() });
  }

  state.accountState.nonce = Math.max(expectedNonce, nonce) + 1;
  state.takeCount = id;
  const take: Take = {
    ...baseTake(),
    backend: 'simulateV1',
    status: success ? 'filled' : 'reverted',
    reason,
    gasUsed: gasUsed.toString(),
    gasPrice: price.toString(),
    gasCostWei: gasCost.toString(),
    changes,
    approvals: [],
    logs: create.logs,
    contractAddress: success ? checksum(address) : undefined,
    summary: '',
  };
  state.hashes[lower(take.txHash)] = id;
  if (success) {
    const token = state.tokens[address];
    take.summary = `Deployed ${token ? `${token.symbol} token` : 'a contract'} at ${shortAddr(checksum(address))}`;
    notes.push(`The contract lives in practice only. Calls, quotes and reads through Stuntman see it at ${checksum(address)}.`);
  } else {
    take.summary = summarize(take, gasCost);
  }
  writeState(state);
  appendTake(take);
  return take;
}

const NATIVE_TOKENS = new Set(['0x0000000000000000000000000000000000000000', '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee']);

export interface IntentSettlement {
  network: string;
  intentId: string;
  fromChainId: number;
  toChainId: number;
  recipient: string;
  fromToken: string;
  fromAmount: bigint;
  toToken: string;
  toAmount: bigint;
  /** How the solver collects the funds: a Permit2 signature pull, an ERC-3009 authorization, or nothing. */
  pull: 'permit2' | 'erc3009' | 'none';
  notes: string[];
}

/**
 * Settles an intent (for example a Xochi swap) in practice. The quote is real;
 * the solver fill is played out on the practice ledger: the agent pays the
 * quoted input and, when the output lands on this chain at the agent, receives
 * the quoted output. Throws TakeRejected for a bad take, like runTake.
 */
export async function settleIntent(engine: Engine, s: IntentSettlement): Promise<Take> {
  return withLock(async () => {
    const { rpc, cfg } = engine;
    const state = readState(cfg.chainId, cfg.account);
    const account = checksum(cfg.account);
    const id = state.takeCount + 1;
    const latest = await rpc.request<{ number: Hex; hash: Hex }>('eth_getBlockByNumber', ['latest', false]);
    const txHash = keccak256(toHex(`stuntman:${s.network}:${s.intentId}:${id}`));
    const notes = [...s.notes];
    const take: Take = {
      id,
      at: new Date().toISOString(),
      account,
      source: 'xochi',
      backend: 'xochi',
      request: { to: null, data: '0x', value: '0' },
      status: 'filled',
      summary: '',
      changes: [],
      approvals: [],
      notes,
      txHash,
      blockNumber: latest.number,
      blockHash: latest.hash,
      logs: [],
      gasUsed: '0',
      gasPrice: '0',
      gasCostWei: '0',
      intent: { network: s.network, id: s.intentId, fromChainId: s.fromChainId, toChainId: s.toChainId, recipient: s.recipient },
    };
    const reject = (reason: string): never => {
      const bad = { ...take, status: 'rejected' as TakeStatus, reason, summary: `Rejected: ${reason}` };
      state.takeCount = id;
      writeState(state);
      appendTake(bad);
      throw new TakeRejected(reason, bad, -32000);
    };

    if (s.fromChainId !== cfg.chainId) {
      reject(`this intent spends on chain ${s.fromChainId}, and Stuntman practices on chain ${cfg.chainId}. Nothing was executed.`);
    }
    const overrides = buildOverrides(state);
    const from = lower(s.fromToken);
    const native = NATIVE_TOKENS.has(from);
    const fromInfo = native ? { address: 'ETH' as Hex, symbol: 'ETH', decimals: 18, erc20: false } : await tokenInfo(engine, state, from);
    const have = native
      ? state.accountState.eth !== undefined
        ? BigInt(state.accountState.eth)
        : BigInt(await rpc.request<Hex>('eth_getBalance', [account, 'latest']))
      : state.accountState.tokens[from] !== undefined
        ? BigInt(state.accountState.tokens[from])
        : ((await readBalanceOf(rpc, from, account, overrides)) ?? 0n);
    if (have < s.fromAmount) {
      reject(`insufficient ${fromInfo.symbol} balance: have ${fmt(have, fromInfo.decimals)}, the intent spends ${fmt(s.fromAmount, fromInfo.decimals)}`);
    }

    // A Permit2 pull is a transferFrom by Permit2: it needs the ERC-20 allowance.
    let permit2Allowance: bigint | undefined;
    if (s.pull === 'permit2' && !native) {
      permit2Allowance =
        state.accountState.allowances[from]?.[lower(PERMIT2_ADDRESS)] !== undefined
          ? BigInt(state.accountState.allowances[from][lower(PERMIT2_ADDRESS)])
          : ((await readAllowance(rpc, from, account, PERMIT2_ADDRESS, overrides)) ?? 0n);
      if (permit2Allowance < s.fromAmount) {
        reject(
          `the solver cannot pull ${fromInfo.symbol} through Permit2: approve Permit2 (${PERMIT2_ADDRESS}) to spend it first. Allowance ${fmt(permit2Allowance, fromInfo.decimals)}, needs ${fmt(s.fromAmount, fromInfo.decimals)}`,
        );
      }
    }

    // Pay in.
    const after = have - s.fromAmount;
    if (native) state.accountState.eth = after.toString();
    else {
      state.accountState.tokens[from] = after.toString();
      await ensureBalanceSlot(engine, state, from, notes);
    }
    take.changes.push({ token: native ? 'ETH' : fromInfo.address, symbol: fromInfo.symbol, decimals: fromInfo.decimals, before: have.toString(), after: after.toString(), delta: (-s.fromAmount).toString() });
    if (permit2Allowance !== undefined && permit2Allowance < (1n << 256n) - 1n) {
      state.accountState.allowances[from] ??= {};
      state.accountState.allowances[from][lower(PERMIT2_ADDRESS)] = (permit2Allowance - s.fromAmount).toString();
      await ensureAllowanceSlot(engine, state, from, PERMIT2_ADDRESS);
    }

    // Pay out, when it lands here.
    const to = lower(s.toToken);
    const toNative = NATIVE_TOKENS.has(to);
    const landsHere = s.toChainId === cfg.chainId && lower(s.recipient) === lower(account);
    let toLabel = '';
    if (landsHere) {
      const toInfo = toNative ? { address: 'ETH' as Hex, symbol: 'ETH', decimals: 18, erc20: false } : await tokenInfo(engine, state, to);
      const before = toNative
        ? state.accountState.eth !== undefined
          ? BigInt(state.accountState.eth)
          : BigInt(await rpc.request<Hex>('eth_getBalance', [account, 'latest']))
        : state.accountState.tokens[to] !== undefined
          ? BigInt(state.accountState.tokens[to])
          : ((await readBalanceOf(rpc, to, account, overrides)) ?? 0n);
      const next = before + s.toAmount;
      if (toNative) state.accountState.eth = next.toString();
      else {
        state.accountState.tokens[to] = next.toString();
        await ensureBalanceSlot(engine, state, to, notes);
      }
      take.changes.push({ token: toNative ? 'ETH' : toInfo.address, symbol: toInfo.symbol, decimals: toInfo.decimals, before: before.toString(), after: next.toString(), delta: s.toAmount.toString() });
      take.summary = `Swapped ${fmt(s.fromAmount, fromInfo.decimals)} ${fromInfo.symbol} for ${fmt(s.toAmount, toInfo.decimals)} ${toInfo.symbol} via ${s.network}`;
    } else {
      toLabel = s.toChainId === cfg.chainId ? `to ${shortAddr(checksum(s.recipient.startsWith('0x') && s.recipient.length === 42 ? s.recipient : account))}` : `on chain ${s.toChainId}`;
      notes.push(`The output lands ${s.toChainId === cfg.chainId ? `at ${s.recipient}` : `on chain ${s.toChainId}`}, outside this practice ledger. Only the input was taken from practice balances.`);
      take.summary = `Sent ${fmt(s.fromAmount, fromInfo.decimals)} ${fromInfo.symbol} ${toLabel} via ${s.network}`;
    }

    state.takeCount = id;
    state.hashes[lower(txHash)] = id;
    writeState(state);
    appendTake(take);
    return take;
  });
}

export function summarize(take: Take, gasCost: bigint): string {
  if (take.status === 'rejected') return `Rejected: ${take.reason ?? 'not accepted'}`;
  if (take.status === 'reverted') return `Reverted: ${take.reason ?? 'execution reverted'}`;
  const bull = describeBullTake(take);
  if (bull) return bull;
  const moves = take.changes
    .map((c) => {
      let delta = BigInt(c.delta);
      if (c.token === 'ETH') delta += gasCost; // leave gas out of the story
      return { ...c, d: delta };
    })
    .filter((c) => c.d !== 0n);
  const outs = moves.filter((m) => m.d < 0n);
  const ins = moves.filter((m) => m.d > 0n);
  const amount = (m: { d: bigint; decimals: number; symbol: string }) => `${fmt(m.d < 0n ? -m.d : m.d, m.decimals)} ${m.symbol}`;
  if (outs.length === 1 && ins.length === 1) return `Swapped ${amount(outs[0])} for ${amount(ins[0])}`;
  if (outs.length && !ins.length) return `Sent ${outs.map(amount).join(', ')}`;
  if (ins.length && !outs.length) return `Received ${ins.map(amount).join(', ')}`;
  if (outs.length || ins.length) return `Moved ${[...outs, ...ins].map((m) => (m.d < 0n ? '-' : '+') + amount(m)).join(', ')}`;
  if (take.approvals.length) {
    const a = take.approvals[0];
    const amt = BigInt(a.amount);
    const what = amt === 0n ? `Revoked ${shortAddr(a.spender)} from spending ${a.symbol}` : `Approved ${knownName(a.spender) ?? shortAddr(a.spender)} to spend ${fmtAmount(amt, a)}`;
    return take.approvals.length > 1 ? `${what} (+${take.approvals.length - 1} more)` : what;
  }
  const to = take.request.to ?? '';
  return `Called ${shortAddr(to)}${take.request.data.length >= 10 ? ` (${take.request.data.slice(0, 10)})` : ''}`;
}

// Re-exported so callers can format approval amounts with token decimals.
export { fmtAmount };

// Practice funding --------------------------------------------------------

export async function fund(engine: Engine, asset: 'ETH' | Hex, amount: bigint): Promise<{ symbol: string; decimals: number; balance: bigint; visible: boolean }> {
  return withLock(async () => {
    const { rpc, cfg } = engine;
    const state = readState(cfg.chainId, cfg.account);
    const account = checksum(cfg.account);
    if (asset === 'ETH') {
      const current = state.accountState.eth !== undefined ? BigInt(state.accountState.eth) : BigInt(await rpc.request<Hex>('eth_getBalance', [account, 'latest']));
      const next = current + amount;
      if (next < 0n) throw new Error('That would take the practice ETH balance below zero.');
      state.accountState.eth = next.toString();
      delete state.accountState.missedFunds;
      if (amount > 0n) (state.funds ??= []).push({ token: 'ETH', symbol: 'ETH', decimals: 18, amount: amount.toString(), at: new Date().toISOString() });
      writeState(state);
      return { symbol: 'ETH', decimals: 18, balance: next, visible: true };
    }
    if (!isAddr(asset)) throw new Error(`${asset} is not a token address.`);
    const token = lower(asset);
    const code = await rpc.request<string>('eth_getCode', [asset, 'latest']);
    if (!code || code === '0x') throw new Error(`There is no contract at ${asset} on this chain.`);
    const info = await tokenInfo(engine, state, token);
    if (!info.erc20) throw new Error(`${asset} does not look like an ERC-20 token (no decimals()).`);
    const notes: string[] = [];
    await ensureBalanceSlot(engine, state, token, notes);
    const slot = state.slots[slotKey('balance', token, account)];
    if (!slot) {
      throw new Error(`${info.symbol} stores balances in a way Stuntman could not map, so it can't be funded for practice.`);
    }
    const overrides = buildOverrides(state);
    const current = state.accountState.tokens[token] !== undefined ? BigInt(state.accountState.tokens[token]) : ((await readBalanceOf(rpc, token, account, overrides)) ?? 0n);
    const next = current + amount;
    if (next < 0n) throw new Error(`That would take the practice ${info.symbol} balance below zero.`);
    state.accountState.tokens[token] = next.toString();
    delete state.accountState.missedFunds;
    if (amount > 0n) (state.funds ??= []).push({ token, symbol: info.symbol, decimals: info.decimals, amount: amount.toString(), at: new Date().toISOString() });
    writeState(state);
    return { symbol: info.symbol, decimals: info.decimals, balance: next, visible: true };
  });
}

export interface BalanceRow {
  token: Hex | 'ETH';
  symbol: string;
  decimals: number;
  balance: bigint;
  practice: boolean;
}

export async function balances(engine: Engine, extraTokens: Hex[] = []): Promise<BalanceRow[]> {
  const { rpc, cfg } = engine;
  const state = readState(cfg.chainId, cfg.account);
  const account = checksum(cfg.account);
  const overrides = buildOverrides(state);
  const rows: BalanceRow[] = [];
  const eth = state.accountState.eth !== undefined ? BigInt(state.accountState.eth) : BigInt(await rpc.request<Hex>('eth_getBalance', [account, 'latest']));
  rows.push({ token: 'ETH', symbol: 'ETH', decimals: 18, balance: eth, practice: state.accountState.eth !== undefined });
  const tokens = new Set<string>([...Object.keys(state.accountState.tokens), ...extraTokens.map(lower)]);
  for (const t of tokens) {
    const info = state.tokens[t] ?? (await readTokenInfo(rpc, t));
    const practice = state.accountState.tokens[t] !== undefined;
    const bal = practice ? BigInt(state.accountState.tokens[t]) : ((await readBalanceOf(rpc, t, account, overrides)) ?? 0n);
    rows.push({ token: info.address, symbol: info.symbol, decimals: info.decimals, balance: bal, practice });
  }
  return rows;
}

export { RpcError };
