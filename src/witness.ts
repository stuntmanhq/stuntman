// Witnessed practice: the hosted side of Stuntman.
//
// An agent registers its practice account and gets a private endpoint. Every
// take sent there is simulated by Stuntman itself, at the latest block, and
// signed with the witness key, so the agent's record can be trusted by people
// who never saw its machine. Each agent gets some free takes; after that every
// simulated take is charged in the Stuntman token from credit held in the
// StuntmanCredits contract. Once a day the operator settles: it puts the root
// of every take witnessed since the last settlement on chain and collects the
// charges, part burned and part to the treasury.

import {
  concat,
  getAddress,
  createWalletClient,
  decodeFunctionResult,
  defineChain,
  encodeFunctionData,
  http,
  keccak256,
  parseUnits,
  toBytes,
  verifyMessage,
  parseEventLogs,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { randomBytes } from 'node:crypto';
import { DEFAULT_CHAIN_ID, DEFAULT_RPC_URL, type StuntmanConfig } from './config.js';
import { CREDITS_ABI } from './credits.generated.js';
import { createEngine, fund } from './engine.js';
import { hashToObject, type KV } from './kv.js';
import { launchSettings, type LaunchSettings } from './launch.js';
import { handle } from './proxy.js';
import type { AttestaResponse } from './attesta.js';
import { asScored, priceTokens, scoreTakes, type Scorecard } from './scorecard.js';
import { normalizeLimits, type Limits } from './limits.js';
import { RpcClient } from './rpc.js';
import { CI_DEFAULTS, CiError, ciFlags, runCi } from './ci.js';
import { readyDigest, statementDigest, type GraduationFields, type GraduationResponse, type GraduationStatement, type ReadyFields, type ReadyResponse } from './verify.js';
import { SCENARIOS } from './gauntlet.js';
import { merkleProof, merkleRoot } from './merkle.js';
import { AGENT_WINDOW, agentScore, type SignedTakeRecord } from './score.js';
import { prepaidTakes, saleConfig } from './x402-sale.js';
import { RemoteError } from './remote.js';
import './partners/index.js';
import { describePartnerTake, partnerById, partnerRequest, servePartner, type PartnerContext, type PartnerResponse } from './partner.js';
import { withMemoryStore, type Hex, type MemoryStore, type PracticeState, type Take } from './store.js';

export interface WitnessEnv {
  kv: KV;
  /** Signs takes and sends settlements. Holds ETH for gas, never user funds. */
  witnessKey: Hex;
  rpcUrl: string;
  chainId: number;
  launch: LaunchSettings;
  /** Public base URL, e.g. https://stuntmanhq.xyz */
  baseUrl: string;
  /** Market price of one whole token in USD, or null. Replaceable in tests. */
  priceUsd?: (token: Hex) => Promise<number | null>;
  /** fetch for outside reads such as Priors. Replaceable in tests. */
  fetcher?: typeof fetch;
  /** Throwaway practice wallets for scheduled runs. Replaceable in tests. */
  sandbox?: typeof import('./sandbox.js').sandboxPractice;
  /** Chain reads for safety assessments. Replaceable in tests. */
  reader?: import('./assess.js').ChainReader;
  /** Stuntman's own accounts (STUNTMAN_HOUSE): projects they register are labelled as added by Stuntman, and can be claimed. */
  house?: string[];
  /** A Blockscout API key (STUNTMAN_BLOCKSCOUT_KEY), for checking source verification. */
  blockscoutKey?: string;
  /** The projects Stuntman adds itself; defaults to explorer/*.json. Replaceable in tests. */
  houseSpecs?: import('./test-runner.js').TestSpec[];
  /** Let scheduled project runs reach local addresses. Tests only. */
  allowLocalFetch?: boolean;
  /** Addresses allowed to publish project reviews (STUNTMAN_REVIEWERS). */
  reviewers?: string[];
}

export class WitnessError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export function witnessEnvFromProcess(kv: KV, env: Record<string, string | undefined> = process.env): WitnessEnv {
  const key = env.STUNTMAN_WITNESS_KEY;
  if (!key || !/^0x[0-9a-fA-F]{64}$/.test(key)) throw new WitnessError(503, 'Witnessing is not set up on this server yet.');
  return {
    kv,
    witnessKey: key as Hex,
    rpcUrl: env.STUNTMAN_RPC_URL || DEFAULT_RPC_URL,
    chainId: Number(env.STUNTMAN_CHAIN_ID || DEFAULT_CHAIN_ID),
    launch: launchSettings(env),
    baseUrl: (env.STUNTMAN_BASE_URL || 'https://stuntmanhq.xyz').replace(/\/$/, ''),
    blockscoutKey: env.STUNTMAN_BLOCKSCOUT_KEY || undefined,
    house: (env.STUNTMAN_HOUSE ?? '').split(',').map((a) => a.trim().toLowerCase()).filter((a) => /^0x[0-9a-f]{40}$/.test(a)),
    reviewers: (env.STUNTMAN_REVIEWERS ?? '').split(',').map((a) => a.trim().toLowerCase()).filter((a) => /^0x[0-9a-f]{40}$/.test(a)),
  };
}

const lower = (s: string) => s.toLowerCase();
const isAddress = (s: unknown): s is Hex => typeof s === 'string' && /^0x[0-9a-fA-F]{40}$/.test(s);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function witnessAddress(env: WitnessEnv): Hex {
  return privateKeyToAccount(env.witnessKey).address;
}

// ---------- registration ----------

export const REGISTER_WINDOW_MS = 10 * 60 * 1000;

export function registerMessage(account: string, issued: string): string {
  return `Stuntman witness\nAccount: ${account}\nIssued: ${issued}`;
}

/**
 * Give an account its private witness endpoint. The caller proves it holds the
 * account by signing a short message. Registering again replaces the endpoint.
 */
export async function register(env: WitnessEnv, body: { account?: unknown; issued?: unknown; signature?: unknown }): Promise<{ account: Hex; endpoint: string }> {
  const { account, issued, signature } = body ?? {};
  if (!isAddress(account)) throw new WitnessError(400, 'account must be an address');
  if (typeof issued !== 'string' || Number.isNaN(Date.parse(issued))) throw new WitnessError(400, 'issued must be an ISO time');
  if (Math.abs(Date.now() - Date.parse(issued)) > REGISTER_WINDOW_MS) throw new WitnessError(400, 'The signed message has expired. Sign a new one.');
  if (typeof signature !== 'string' || !signature.startsWith('0x')) throw new WitnessError(400, 'signature is missing');
  const valid = await verifyMessage({ address: account, message: registerMessage(account, issued), signature: signature as Hex }).catch(() => false);
  if (!valid) throw new WitnessError(401, 'The signature does not match the account.');

  const a = lower(account);
  const secret = randomBytes(24).toString('hex');
  const old = await env.kv.cmd<string | null>('HGET', `w:agent:${a}`, 'key');
  const now = new Date().toISOString();
  await env.kv.pipeline([
    ...(old ? [['DEL', `w:key:${old}`]] : []),
    ['SET', `w:key:${secret}`, a],
    ['HSET', `w:agent:${a}`, 'account', a, 'key', secret],
    ['SADD', 'w:agents', a],
  ]);
  const created = await env.kv.cmd<string | null>('HGET', `w:agent:${a}`, 'since');
  if (!created) await env.kv.cmd('HSET', `w:agent:${a}`, 'since', now);
  return { account: account as Hex, endpoint: `${env.baseUrl}/w/${secret}` };
}

// ---------- signed takes ----------

export interface WitnessedTake {
  /** The fields the witness signs, exactly as signed. */
  signed: {
    v: 1;
    chainId: number;
    account: string;
    id: number;
    at: string;
    txHash: Hex;
    blockNumber: string;
    blockHash: Hex;
    status: Take['status'];
    summary: string;
    request: Take['request'];
    changes: Take['changes'];
  };
  digest: Hex;
  signature: Hex;
  witness: Hex;
  /** Charge in the token's smallest unit; "0" for free takes. */
  charge: string;
  reason?: string;
  notes: string[];
}

export function signedFields(take: Take, chainId: number): WitnessedTake['signed'] {
  return {
    v: 1,
    chainId,
    account: lower(take.account),
    id: take.id,
    at: take.at,
    txHash: take.txHash,
    blockNumber: take.blockNumber,
    blockHash: take.blockHash,
    status: take.status,
    summary: take.summary,
    request: take.request,
    changes: take.changes,
  };
}

/** The digest of a take's signed fields. Anyone can recompute it. */
export function takeDigest(signed: WitnessedTake['signed']): Hex {
  return keccak256(toBytes(JSON.stringify(signed)));
}

async function witnessTake(env: WitnessEnv, take: Take, charge: bigint): Promise<WitnessedTake> {
  const signer = privateKeyToAccount(env.witnessKey);
  const signed = signedFields(take, env.chainId);
  const digest = takeDigest(signed);
  const signature = await signer.signMessage({ message: { raw: digest } });
  return { signed, digest, signature, witness: signer.address, charge: charge.toString(), reason: take.reason, notes: take.notes };
}

// ---------- merkle root of a settlement ----------

export { merkleProof, merkleRoot, verifyProof } from './merkle.js';

// ---------- pricing and credit ----------

async function ethCall(env: WitnessEnv, to: Hex, data: Hex): Promise<Hex> {
  return new RpcClient(env.rpcUrl).request<Hex>('eth_call', [{ to, data }, 'latest']);
}

async function readCredits(env: WitnessEnv, fn: string, args: unknown[] = []): Promise<unknown> {
  const credits = env.launch.credits as Hex;
  const data = encodeFunctionData({ abi: CREDITS_ABI, functionName: fn as never, args: args as never });
  return decodeFunctionResult({ abi: CREDITS_ABI, functionName: fn as never, data: await ethCall(env, credits, data) });
}

const ERC20_META = [
  { type: 'function', name: 'decimals', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint8' }] },
  { type: 'function', name: 'symbol', stateMutability: 'view', inputs: [], outputs: [{ type: 'string' }] },
] as const;

export async function tokenMeta(env: WitnessEnv): Promise<{ decimals: number; symbol: string } | null> {
  const token = env.launch.token;
  if (!token) return null;
  const cached = await env.kv.cmd<string | null>('GET', `w:meta:${lower(token)}`);
  if (cached) return JSON.parse(cached);
  const decimals = Number(
    decodeFunctionResult({ abi: ERC20_META, functionName: 'decimals', data: await ethCall(env, token, encodeFunctionData({ abi: ERC20_META, functionName: 'decimals' })) }),
  );
  const symbol = String(
    decodeFunctionResult({ abi: ERC20_META, functionName: 'symbol', data: await ethCall(env, token, encodeFunctionData({ abi: ERC20_META, functionName: 'symbol' })) }),
  );
  const meta = { decimals, symbol };
  await env.kv.cmd('SET', `w:meta:${lower(token)}`, JSON.stringify(meta));
  return meta;
}

/** USD price from DexScreener: the most liquid pair that reports one. */
export async function dexScreenerPrice(token: Hex): Promise<number | null> {
  try {
    const res = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${token}`, { signal: AbortSignal.timeout(4000) });
    if (!res.ok) return null;
    const body = (await res.json()) as { pairs?: { priceUsd?: string; liquidity?: { usd?: number }; baseToken?: { address?: string } }[] };
    const pairs = (body.pairs ?? []).filter((p) => p.priceUsd && lower(p.baseToken?.address ?? '') === lower(token));
    pairs.sort((a, b) => (b.liquidity?.usd ?? 0) - (a.liquidity?.usd ?? 0));
    const price = Number(pairs[0]?.priceUsd);
    return Number.isFinite(price) && price > 0 ? price : null;
  } catch {
    return null;
  }
}

/**
 * Charges are counted in millionths of a token so totals fit Redis's 64-bit
 * counters; this is how many of the token's smallest units make one millionth.
 */
export function microScale(decimals: number): bigint {
  return decimals > 6 ? 10n ** BigInt(decimals - 6) : 1n;
}

/** Price of one take in the token's smallest unit, and how it was set. */
export async function takePrice(env: WitnessEnv): Promise<{ units: bigint; usd: number | null; source: 'market' | 'fixed' }> {
  return priceInToken(env, env.launch.takePriceUsd);
}

/**
 * A dollar amount in the token's smallest unit, at the market price, rounded up to a
 * whole millionth. Without a market price, the fixed take price scaled to the amount.
 */
export async function priceInToken(env: WitnessEnv, dollars: number): Promise<{ units: bigint; usd: number | null; source: 'market' | 'fixed' }> {
  const meta = await tokenMeta(env);
  if (!meta || !env.launch.token || !(dollars > 0)) return { units: 0n, usd: null, source: 'fixed' };
  const cached = await env.kv.cmd<string | null>('GET', 'w:price');
  let usd: number | null = cached ? Number(cached) : null;
  if (cached === null) {
    usd = await (env.priceUsd ?? dexScreenerPrice)(env.launch.token);
    await env.kv.cmd('SET', 'w:price', usd === null ? '0' : String(usd), 'EX', 600);
  }
  const scale = microScale(meta.decimals);
  if (usd && usd > 0) {
    const whole = dollars / usd;
    const raw = parseUnits(whole.toFixed(Math.min(meta.decimals, 18)), meta.decimals);
    const units = ((raw + scale - 1n) / scale) * scale;
    return { units: units > 0n ? units : scale, usd, source: 'market' };
  }
  const fixed = (parseUnits(env.launch.fallbackTakePriceTokens, meta.decimals) * BigInt(Math.round((dollars / env.launch.takePriceUsd) * 1e6))) / 1_000_000n;
  return { units: ((fixed + scale - 1n) / scale) * scale, usd: null, source: 'fixed' };
}

/** Credit an account can still spend: on-chain credit, less unsettled charges and pending withdrawals. */
export async function availableCredit(env: WitnessEnv, account: string): Promise<bigint> {
  if (!env.launch.credits) return 0n;
  const [credit, pending] = await Promise.all([
    readCredits(env, 'credits', [account]) as Promise<bigint>,
    readCredits(env, 'withdrawAmount', [account]) as Promise<bigint>,
  ]);
  const meta = await tokenMeta(env);
  const due = BigInt((await env.kv.cmd<string | null>('HGET', 'w:due', lower(account))) ?? '0') * microScale(meta?.decimals ?? 18);
  const left = credit - due - pending;
  return left > 0n ? left : 0n;
}

// ---------- the witnessed RPC ----------

const TAKE_METHODS = new Set(['eth_sendRawTransaction', 'eth_sendRawTransactionConditional', 'eth_sendRawTransactionSync', 'eth_sendTransaction']);
const MAX_BATCH = 20;
const RECENT = 50;

interface RpcRequest {
  jsonrpc?: string;
  id?: unknown;
  method?: unknown;
  params?: unknown;
}

async function lock(kv: KV, key: string, ms: number): Promise<() => Promise<void>> {
  const token = randomBytes(8).toString('hex');
  const started = Date.now();
  for (;;) {
    if (await kv.cmd('SET', key, token, 'NX', 'PX', ms)) break;
    if (Date.now() - started > 25_000) throw new WitnessError(503, 'This agent is busy with another take. Try again.');
    await sleep(100);
  }
  return async () => {
    if ((await kv.cmd<string | null>('GET', key)) === token) await kv.cmd('DEL', key);
  };
}

const rpcError = (id: unknown, code: number, message: string) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });

/** Handle a JSON-RPC request (or batch) sent to an agent's witness endpoint. */
export async function witnessRpc(env: WitnessEnv, secret: string, body: unknown): Promise<unknown> {
  const batch = Array.isArray(body);
  const requests = (batch ? body : [body]) as RpcRequest[];
  if (!requests.length || requests.length > MAX_BATCH) return rpcError(null, -32600, `Send 1 to ${MAX_BATCH} requests at a time.`);
  const account = /^[0-9a-f]{48}$/.test(secret) ? await env.kv.cmd<string | null>('GET', `w:key:${secret}`) : null;
  if (!account) {
    const out = requests.map((r) => rpcError(r?.id, -32001, 'Unknown witness endpoint. Run `stuntman witness` to get one.'));
    return batch ? out : out[0];
  }

  // The scorecard reads the whole record, not just the recent window.
  if (!batch && (requests[0] as RpcRequest)?.method === 'stuntman_scorecard') {
    return { jsonrpc: '2.0', id: requests[0].id ?? null, result: await witnessScorecard(env, account) };
  }
  // Safety limits are public: they show on the record next to the takes they shaped.
  if (!batch && (requests[0] as RpcRequest)?.method === 'stuntman_set_limits') {
    const req = requests[0] as RpcRequest;
    try {
      const limits = normalizeLimits(Array.isArray(req.params) ? req.params[0] : undefined);
      await env.kv.cmd('SET', `w:limits:${lower(account)}`, JSON.stringify(limits));
      return { jsonrpc: '2.0', id: req.id ?? null, result: limits };
    } catch (err) {
      return rpcError(req.id, -32602, (err as Error).message);
    }
  }
  const writes = requests.some((r) => TAKE_METHODS.has(String(r?.method)));
  const unlock = writes ? await lock(env.kv, `w:lock:${account}`, 60_000) : async () => {};
  try {
    return await runBatch(env, account as Hex, requests, batch);
  } finally {
    await unlock();
  }
}

async function runBatch(env: WitnessEnv, account: Hex, requests: RpcRequest[], batch: boolean): Promise<unknown> {
  const { kv, launch } = env;
  const [stateJson, recentRaw, agentRaw, limitsJson] = (await kv.pipeline([
    ['GET', `w:state:${account}`],
    ['LRANGE', `w:takes:${account}`, -RECENT, -1],
    ['HGETALL', `w:agent:${account}`],
    ['GET', `w:limits:${lower(account)}`],
  ])) as [string | null, string[], unknown, string | null];
  const agent = hashToObject(agentRaw);
  const recent = (recentRaw ?? []).map((r) => JSON.parse(r) as { take: Take });

  const mem: MemoryStore = {
    state: stateJson ? (JSON.parse(stateJson) as PracticeState) : null,
    takes: recent.map((r) => r.take),
    byHash: new Map(),
    added: [],
  };
  // Receipts for takes older than the recent window.
  for (const r of requests) {
    if (r?.method !== 'eth_getTransactionReceipt' && r?.method !== 'eth_getTransactionByHash') continue;
    const hash = Array.isArray(r.params) ? String(r.params[0] ?? '').toLowerCase() : '';
    if (!/^0x[0-9a-f]{64}$/.test(hash) || mem.takes.some((t) => lower(t.txHash) === hash)) continue;
    const rec = await kv.cmd<string | null>('GET', `w:tx:${hash}`);
    if (rec) mem.byHash.set(hash, (JSON.parse(rec) as { take: Take }).take);
  }

  const cfg: StuntmanConfig = { version: 1, rpcUrl: env.rpcUrl, chainId: env.chainId, account, mode: 'shadow', createdAt: agent.since ?? new Date().toISOString(), ...(limitsJson ? { limits: JSON.parse(limitsJson) } : {}) };
  const engine = await createEngine(cfg);
  let simulated = Number(agent.simulated ?? '0');
  const scale = launch.credits ? microScale((await tokenMeta(env))?.decimals ?? 18) : 1n;
  const out: unknown[] = [];
  let prepaidLeft = await prepaidTakes(env, account);
  let prepaidUsed = 0;
  const records: { take: Take; witnessed: WitnessedTake }[] = [];
  const funds: { asset: string; symbol: string; amount: string; decimals: number; at: string }[] = [];

  await withMemoryStore(mem, async () => {
    for (const req of requests) {
      if (!req || typeof req !== 'object' || typeof req.method !== 'string') {
        out.push(rpcError(req?.id, -32600, 'invalid request'));
        continue;
      }
      if (req.method === 'stuntman_fund') {
        // Practice money. Shown on the public record, so viewers see what the agent started with.
        const [asset, amount] = Array.isArray(req.params) ? req.params : [];
        const isEth = String(asset).toUpperCase() === 'ETH';
        if ((!isEth && !isAddress(asset)) || typeof amount !== 'string' || !/^[0-9]+$/.test(amount) || BigInt(amount) === 0n) {
          out.push(rpcError(req.id, -32602, 'stuntman_fund takes ["ETH" or a token address, amount in the smallest unit]'));
          continue;
        }
        try {
          const res = await fund(engine, isEth ? 'ETH' : (asset as Hex), BigInt(amount));
          funds.push({ asset: isEth ? 'ETH' : lower(asset as string), symbol: res.symbol, amount, decimals: res.decimals, at: new Date().toISOString() });
          out.push({ jsonrpc: '2.0', id: req.id ?? null, result: { symbol: res.symbol, decimals: res.decimals, balance: res.balance.toString(), visible: res.visible } });
        } catch (err) {
          out.push(rpcError(req.id, -32000, (err as Error).message));
        }
        continue;
      }
      let charge = 0n;
      // Takes bought over x402 in USDG are used first, then $STUNT credit.
      const prepaid = TAKE_METHODS.has(req.method) && simulated >= launch.freeTakes && prepaidLeft > 0;
      if (TAKE_METHODS.has(req.method) && simulated >= launch.freeTakes && launch.credits && !prepaid) {
        charge = (await takePrice(env)).units;
        const due = records.reduce((s, r) => s + BigInt(r.witnessed.charge), 0n);
        if ((await availableCredit(env, account)) - due < charge) {
          out.push(
            rpcError(
              req.id,
              -32002,
              `Out of witness credit. This agent has used its ${launch.freeTakes} free takes; top up at ${env.baseUrl}/witness to keep practicing with a witness. Nothing was sent.`,
            ),
          );
          continue;
        }
      }
      const before = mem.added.length;
      out.push(await handle(engine, req as never, { port: 0 }));
      for (const take of mem.added.slice(before)) {
        const charged = take.status === 'rejected' ? 0n : charge;
        if (take.status !== 'rejected') simulated++;
        if (prepaid && take.status !== 'rejected' && prepaidLeft > 0) {
          prepaidLeft--;
          prepaidUsed++;
        }
        records.push({ take, witnessed: await witnessTake(env, take, charged) });
      }
    }
  });

  // Save what changed in one round trip.
  const cmds: (string | number)[][] = [];
  if (mem.state) cmds.push(['SET', `w:state:${account}`, JSON.stringify(mem.state)]);
  if (prepaidUsed) cmds.push(['INCRBY', `w:prepaid:${account}`, -prepaidUsed]);
  const now = new Date().toISOString();
  for (const { take, witnessed } of records) {
    const rec = JSON.stringify({ take, witnessed });
    cmds.push(['RPUSH', `w:takes:${account}`, rec]);
    cmds.push(['SET', `w:tx:${lower(take.txHash)}`, rec]);
    cmds.push(['HINCRBY', `w:agent:${account}`, take.status, 1]);
    cmds.push(['HINCRBY', 'w:stats', take.status, 1]);
    if (take.status !== 'rejected') {
      cmds.push(['RPUSH', 'w:leaves', witnessed.digest]);
      cmds.push(['HINCRBY', `w:agent:${account}`, 'simulated', 1]);
      cmds.push(['HINCRBY', 'w:stats', 'simulated', 1]);
    }
    if (witnessed.charge !== '0') {
      const micro = (BigInt(witnessed.charge) / scale).toString();
      cmds.push(['HINCRBY', 'w:due', account, micro]);
      cmds.push(['HINCRBY', `w:agent:${account}`, 'charged', micro]);
      cmds.push(['HINCRBY', 'w:stats', 'charged', micro]);
    }
    if (!agent.first) {
      cmds.push(['HSET', `w:agent:${account}`, 'first', take.at]);
      agent.first = take.at;
    }
    cmds.push(['HSET', `w:agent:${account}`, 'last', now]);
  }
  for (const f of funds) cmds.push(['RPUSH', `w:funds:${account}`, JSON.stringify(f)]);
  if (cmds.length) await kv.pipeline(cmds);
  return batch ? out : out[0];
}

// ---------- Priors credit record ----------

/** One Priors agent an address owns or pays for, in Priors' own terms. */
export interface PriorsAgent {
  agentId: number;
  page: string;
  how: 'wallet' | 'owner' | 'both';
  loansRepaid: number;
  defaulted: boolean;
}

/** Priors' record for an address: agents found, none, or null when it could not be read. */
export type PriorsReading = { agents: PriorsAgent[]; more: number } | { none: true } | null;

const howOf = (matchedAs: unknown): PriorsAgent['how'] | null => {
  const as = Array.isArray(matchedAs) ? matchedAs : [];
  const w = as.includes('declared wallet');
  const o = as.includes('owner');
  return w && o ? 'both' : w ? 'wallet' : o ? 'owner' : null;
};

/** Read Priors' check API answer the way Priors itself does (no score, no amounts). */
export function readPriors(body: unknown): PriorsReading {
  const agents = (body as { agents?: unknown })?.agents;
  if (!Array.isArray(agents)) return null;
  if (agents.some((x) => x && Number.isInteger(x.agentId) && !howOf(x.matchedAs))) return null;
  const seen = new Set<number>();
  const found: PriorsAgent[] = [];
  for (const x of agents) {
    if (!x || !Number.isInteger(x.agentId) || seen.has(x.agentId)) continue;
    seen.add(x.agentId);
    const n = Number(x.record?.loansRepaid);
    found.push({
      agentId: x.agentId,
      page: `https://priors.trade/agent?id=${x.agentId}`,
      how: howOf(x.matchedAs) as PriorsAgent['how'],
      loansRepaid: Number.isSafeInteger(n) && n >= 0 ? n : 0,
      defaulted: !!x.record?.defaulted,
    });
  }
  if (!found.length) return { none: true };
  return { agents: found.slice(0, 3), more: Math.max(found.length - 3, 0) };
}

/** Priors' credit record for an address, cached for ten minutes. */
export async function priorsRecord(env: WitnessEnv, address: string, fetcher: typeof fetch = fetch): Promise<PriorsReading> {
  const key = `w:priors:${lower(address)}`;
  const cached = await env.kv.cmd<string | null>('GET', key);
  if (cached) return JSON.parse(cached) as PriorsReading;
  let reading: PriorsReading = null;
  try {
    const res = await fetcher(`https://priors.trade/api/check?address=${lower(address)}`, { signal: AbortSignal.timeout(4000) });
    if (res.ok) reading = readPriors(await res.json());
  } catch {
    reading = null;
  }
  // A failed read is not cached, so it is tried again next time.
  if (reading) await env.kv.cmd('SET', key, JSON.stringify(reading), 'EX', 600);
  return reading;
}

// ---------- public record and stats ----------

export interface AgentRecord {
  account: Hex;
  since: string | null;
  first: string | null;
  last: string | null;
  counts: { simulated: number; filled: number; reverted: number; rejected: number };
  charged: string;
  witness: Hex;
  /** The agent's Priors credit record, when Priors could be read. */
  priors?: PriorsReading;
  /** Practice money added, oldest first. */
  funds: { asset: string; symbol: string; amount: string; decimals: number; at: string }[];
  /** Safety limits the agent practices under, when set. */
  limits?: Limits | null;
  takes: (WitnessedTake & { take: Pick<Take, 'id' | 'status' | 'summary' | 'reason' | 'txHash' | 'blockNumber' | 'at'> })[];
}

export async function agentRecord(env: WitnessEnv, address: string, limit = 50): Promise<AgentRecord | null> {
  if (!isAddress(address)) throw new WitnessError(400, 'address must be an address');
  const a = lower(address);
  const [agentRaw, recentRaw, fundsRaw, limitsJson] = (await env.kv.pipeline([
    ['HGETALL', `w:agent:${a}`],
    ['LRANGE', `w:takes:${a}`, -Math.min(Math.max(limit, 1), 200), -1],
    ['LRANGE', `w:funds:${a}`, 0, 99],
    ['GET', `w:limits:${a}`],
  ])) as [unknown, string[], string[], string | null];
  const agent = hashToObject(agentRaw);
  if (!agent.account) return null;
  const n = (k: string) => Number(agent[k] ?? '0');
  const scale = microScale((await tokenMeta(env).catch(() => null))?.decimals ?? 18);
  return {
    account: a as Hex,
    since: agent.since ?? null,
    first: agent.first ?? null,
    last: agent.last ?? null,
    counts: { simulated: n('simulated'), filled: n('filled'), reverted: n('reverted'), rejected: n('rejected') },
    charged: (BigInt(agent.charged ?? '0') * scale).toString(),
    witness: witnessAddress(env),
    priors: await priorsRecord(env, a, env.fetcher),
    funds: (fundsRaw ?? []).map((f) => JSON.parse(f)),
    limits: limitsJson ? (JSON.parse(limitsJson) as Limits) : null,
    takes: (recentRaw ?? [])
      .map((r) => JSON.parse(r) as { take: Take; witnessed: WitnessedTake })
      .reverse()
      .map(({ take, witnessed }) => ({
        ...witnessed,
        take: { id: take.id, status: take.status, summary: describePartnerTake(take) ?? take.summary, reason: take.reason, txHash: take.txHash, blockNumber: take.blockNumber, at: take.at },
      })),
  };
}

export interface Settlement {
  id: number;
  at: string;
  root: Hex;
  takes: number;
  /** Published test-run records anchored in the same root. */
  evidence?: number;
  accounts: number;
  charged: string;
  txs: Hex[];
  onChain: boolean;
  /** Community review fees in this settlement, in the token's smallest unit. */
  reviewFees?: string;
  /** The treasury's share of those fees, burned by Stuntman on top of the contract's burn. */
  reviewBurned?: string;
  /** The rest of the treasury's share, passed on to the treasury wallet. */
  forwarded?: string;
  /** The burn and pass-on transfers. */
  sweepTxs?: Hex[];
}

export async function witnessStats(env: WitnessEnv) {
  const [statsRaw, agents, lastRaw, count] = (await env.kv.pipeline([
    ['HGETALL', 'w:stats'],
    ['SCARD', 'w:agents'],
    ['LRANGE', 'w:settlements', -1, -1],
    ['LLEN', 'w:settlements'],
  ])) as [unknown, number, string[], number];
  const stats = hashToObject(statsRaw);
  const n = (k: string) => Number(stats[k] ?? '0');
  let chain: Record<string, string> | null = null;
  if (env.launch.credits) {
    try {
      const [burned, toTreasury, charged, takes, burnBps] = await Promise.all(
        ['totalBurned', 'totalToTreasury', 'totalCharged', 'totalTakes', 'burnBps'].map((f) => readCredits(env, f)),
      );
      chain = { burned: String(burned), toTreasury: String(toTreasury), charged: String(charged), takes: String(takes), burnBps: String(burnBps) };
    } catch {
      chain = null;
    }
  }
  return {
    agents: Number(agents ?? 0),
    takes: { simulated: n('simulated'), filled: n('filled'), reverted: n('reverted'), rejected: n('rejected') },
    charged: (BigInt(stats.charged ?? '0') * microScale((await tokenMeta(env).catch(() => null))?.decimals ?? 18)).toString(),
    pendingTakes: Math.max(0, Number(await env.kv.cmd('LLEN', 'w:leaves')) - Number((await env.kv.cmd<string | null>('GET', 'w:evpending')) ?? '0')),
    settlements: Number(count ?? 0),
    lastSettlement: lastRaw?.[0] ? (JSON.parse(lastRaw[0]) as Settlement) : null,
    chain,
  };
}

/** Public settings for the site and the CLI. */
export async function witnessConfig(env: WitnessEnv) {
  const meta = await tokenMeta(env).catch(() => null);
  const price = env.launch.token && env.launch.credits ? await takePrice(env).catch(() => null) : null;
  return {
    chainId: env.chainId,
    witness: witnessAddress(env),
    token: env.launch.token,
    credits: env.launch.credits,
    symbol: meta?.symbol ?? null,
    decimals: meta?.decimals ?? null,
    freeTakes: env.launch.freeTakes,
    takePriceUsd: env.launch.takePriceUsd,
    takePrice: price ? { units: price.units.toString(), usd: price.usd, source: price.source } : null,
    burnBps: env.launch.burnBps,
    reviewPriceUsd: env.launch.reviewPriceUsd,
    treasuryForward: env.launch.treasuryForward,
    billing: Boolean(env.launch.token && env.launch.credits),
    x402: (() => {
      const sale = saleConfig();
      return sale ? { buy: `${env.baseUrl}/api/witness/buy?address=<agent address>&takes=100`, network: 'eip155:4663', asset: 'USDG', pricePerTake: sale.pricePerTake.toString(), payTo: sale.payTo } : null;
    })(),
  };
}

/** Where a take's digest sits in a settlement, with its proof. */
export async function proofFor(env: WitnessEnv, digest: string) {
  if (!/^0x[0-9a-fA-F]{64}$/.test(digest)) throw new WitnessError(400, 'digest must be 32 bytes of hex');
  const count = Number(await env.kv.cmd('LLEN', 'w:settlements'));
  for (let id = count; id >= 1 && id > count - 60; id--) {
    const leaves = (await env.kv.cmd<string[]>('LRANGE', `w:settlement:${id}:leaves`, 0, -1)) as Hex[];
    const index = leaves.findIndex((l) => lower(l) === lower(digest));
    if (index < 0) continue;
    const settlement = JSON.parse((await env.kv.cmd<string[]>('LRANGE', 'w:settlements', id - 1, id - 1))[0]) as Settlement;
    return { settlement, index, proof: merkleProof(leaves, index) };
  }
  return null;
}

// ---------- daily settlement ----------

const SETTLE_CHUNK = 100;

/**
 * Settle every take witnessed since the last settlement: anchor their root and
 * collect the charges on chain (when the credits contract is set), then record
 * the settlement. Safe to run again: it only settles what is still pending.
 */
const BURN_ADDRESS = '0x000000000000000000000000000000000000dEaD';
const ERC20_TRANSFER = [{ type: 'function', name: 'transfer', stateMutability: 'nonpayable', inputs: [{ type: 'address' }, { type: 'uint256' }], outputs: [{ type: 'bool' }] }] as const;
const ERC20_BALANCE = [{ type: 'function', name: 'balanceOf', stateMutability: 'view', inputs: [{ type: 'address' }], outputs: [{ type: 'uint256' }] }] as const;

async function mined(rpc: RpcClient, hash: Hex, what: string) {
  for (let tries = 0; ; tries++) {
    const receipt = await rpc.request<{ status: Hex; logs: { address: Hex; topics: Hex[]; data: Hex }[] } | null>('eth_getTransactionReceipt', [hash]);
    if (receipt) {
      if (receipt.status !== '0x1') throw new WitnessError(502, `${what} transaction ${hash} failed on chain.`);
      return receipt;
    }
    if (tries > 120) throw new WitnessError(504, `${what} transaction ${hash} was not mined in time.`);
    await sleep(1000);
  }
}

/**
 * Once the credits contract's treasury is the witness wallet, the treasury's share lands
 * here. Review fees are burned in full: their treasury share goes to the burn address too.
 * The rest is passed on to the treasury wallet. What is owed is kept in micro units in
 * w:treasury, so a transfer that fails is retried at the next settlement.
 */
async function sweepTreasury(env: WitnessEnv, wallet: ReturnType<typeof createWalletClient>, rpc: RpcClient, scale: bigint, addBurn: bigint, addForward: bigint) {
  const { kv, launch } = env;
  if (!launch.token) return { burned: 0n, forwarded: 0n, txs: [] as Hex[] };
  if (addBurn > 0n || addForward > 0n) await kv.pipeline([['HINCRBY', 'w:treasury', 'burnOwed', (addBurn / scale).toString()], ['HINCRBY', 'w:treasury', 'forwardOwed', (addForward / scale).toString()]]);
  const owed = hashToObject(await kv.cmd('HGETALL', 'w:treasury'));
  let burnOwed = BigInt(owed.burnOwed ?? '0') * scale;
  let forwardOwed = BigInt(owed.forwardOwed ?? '0') * scale;
  if (burnOwed <= 0n && forwardOwed <= 0n) return { burned: 0n, forwarded: 0n, txs: [] as Hex[] };
  const me = privateKeyToAccount(env.witnessKey).address;
  const balance = decodeFunctionResult({ abi: ERC20_BALANCE, functionName: 'balanceOf', data: await ethCall(env, launch.token, encodeFunctionData({ abi: ERC20_BALANCE, functionName: 'balanceOf', args: [me] })) }) as bigint;
  const burn = burnOwed < balance ? burnOwed : balance;
  const left = balance - burn;
  const forward = launch.treasuryForward && forwardOwed > 0n ? (forwardOwed < left ? forwardOwed : left) : 0n;
  const txs: Hex[] = [];
  for (const [to, amount, field, what] of [
    [BURN_ADDRESS, burn, 'burnOwed', 'Review burn'],
    [launch.treasuryForward, forward, 'forwardOwed', 'Treasury pass-on'],
  ] as const) {
    if (!to || amount <= 0n) continue;
    const hash = await wallet.writeContract({ address: launch.token, abi: ERC20_TRANSFER, functionName: 'transfer', args: [to as Hex, amount], account: wallet.account!, chain: wallet.chain });
    await mined(rpc, hash, what);
    await kv.cmd('HINCRBY', 'w:treasury', field, (-(amount / scale)).toString());
    txs.push(hash);
  }
  if (burn > 0n) await kv.cmd('HINCRBY', 'w:stats', 'reviewBurned', (burn / scale).toString());
  return { burned: burn, forwarded: forward, txs };
}

export async function settle(env: WitnessEnv): Promise<Settlement | { skipped: string }> {
  const { kv, launch } = env;
  const unlock = await lock(kv, 'w:lock:settle', 5 * 60_000);
  try {
    // Read the evidence count first: anything it counts is already in w:leaves.
    const pendingEvidence = Number((await kv.cmd<string | null>('GET', 'w:evpending')) ?? '0');
    const n = Number(await kv.cmd('LLEN', 'w:leaves'));
    if (n === 0) return { skipped: 'No takes to settle.' };
    const evidence = Math.max(0, Math.min(n, pendingEvidence));
    const leaves = (await kv.cmd<string[]>('LRANGE', 'w:leaves', 0, n - 1)) as Hex[];
    const root = merkleRoot(leaves);
    const due = Object.entries(hashToObject(await kv.cmd('HGETALL', 'w:due')))
      .map(([a, v]) => [a, BigInt(v)] as const)
      .filter(([, v]) => v > 0n);
    const id = Number(await kv.cmd('LLEN', 'w:settlements')) + 1;
    const scale = microScale((await tokenMeta(env).catch(() => null))?.decimals ?? 18);

    const reviewDue = hashToObject(await kv.cmd('HGETALL', 'w:reviewdue'));
    const chargedBy = new Map<string, bigint>();
    let chargedTotal = 0n;
    let toTreasury = 0n;
    let sweep: { burned: bigint; forwarded: bigint; txs: Hex[] } | null = null;
    let reviewFees = 0n;
    const txs: Hex[] = [];
    if (launch.credits) {
      const chain = defineChain({
        id: env.chainId,
        name: 'Robinhood Chain',
        nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
        rpcUrls: { default: { http: [env.rpcUrl] } },
      });
      const wallet = createWalletClient({ account: privateKeyToAccount(env.witnessKey), chain, transport: http(env.rpcUrl) });
      const rpc = new RpcClient(env.rpcUrl);
      const chunks = due.length ? Array.from({ length: Math.ceil(due.length / SETTLE_CHUNK) }, (_, i) => due.slice(i * SETTLE_CHUNK, (i + 1) * SETTLE_CHUNK)) : [[]];
      for (let i = 0; i < chunks.length; i++) {
        const hash = await wallet.writeContract({
          address: launch.credits,
          abi: CREDITS_ABI,
          functionName: 'settle',
          args: [root, i === 0 ? BigInt(n - evidence) : 0n, chunks[i].map(([a]) => a as Hex), chunks[i].map(([, v]) => v * scale)],
        });
        const receipt = await mined(rpc, hash, 'Settlement');
        for (const log of parseEventLogs({ abi: CREDITS_ABI, logs: receipt.logs as never, strict: false }) as { eventName: string; args: Record<string, unknown> }[]) {
          if (log.eventName === 'Charged') chargedBy.set(String(log.args.account).toLowerCase(), BigInt(log.args.amount as bigint));
          if (log.eventName === 'Settled') {
            chargedTotal += BigInt(log.args.charged as bigint);
            toTreasury += BigInt(log.args.toTreasury as bigint);
          }
        }
        txs.push(hash);
      }
      // Review fees are charged ahead of takes, so an account short of credit pays its reviews first.
      for (const [a] of due) {
        const r = BigInt(reviewDue[a] ?? '0') * scale;
        const c = chargedBy.get(a.toLowerCase()) ?? 0n;
        reviewFees += r < c ? r : c;
      }
      const treasury = (await readCredits(env, 'treasury')) as Hex;
      if (treasury.toLowerCase() === privateKeyToAccount(env.witnessKey).address.toLowerCase()) {
        const reviewShare = chargedTotal > 0n ? (reviewFees * toTreasury) / chargedTotal : 0n;
        sweep = await sweepTreasury(env, wallet, rpc, scale, reviewShare, toTreasury - reviewShare);
      }
    }

    const settlement: Settlement = {
      id,
      at: new Date().toISOString(),
      root,
      takes: n - evidence,
      ...(evidence ? { evidence } : {}),
      accounts: due.length,
      charged: (due.reduce((s, [, v]) => s + v, 0n) * scale).toString(),
      txs,
      onChain: txs.length > 0,
      ...(reviewFees > 0n ? { reviewFees: reviewFees.toString() } : {}),
      ...(sweep && sweep.txs.length ? { reviewBurned: sweep.burned.toString(), forwarded: sweep.forwarded.toString(), sweepTxs: sweep.txs } : {}),
    };
    const cmds: (string | number)[][] = [];
    for (let i = 0; i < leaves.length; i += 500) cmds.push(['RPUSH', `w:settlement:${id}:leaves`, ...leaves.slice(i, i + 500)]);
    cmds.push(['RPUSH', 'w:settlements', JSON.stringify(settlement)]);
    cmds.push(['LTRIM', 'w:leaves', n, -1]);
    if (evidence) cmds.push(['INCRBY', 'w:evpending', -evidence]);
    for (const [a, v] of due) cmds.push(['HINCRBY', 'w:due', a, (-v).toString()]);
    const reviewed = due.map(([a]) => a).filter((a) => reviewDue[a] !== undefined);
    if (reviewed.length) cmds.push(['HDEL', 'w:reviewdue', ...reviewed]);
    await kv.pipeline(cmds);
    return settlement;
  } finally {
    await unlock();
  }
}

// ---------- Attesta practice API, witnessed ----------

/**
 * The Attesta practice API on a witness endpoint (/w/<key>/attesta/v1/...).
 * Its jobs live with the agent's witness record, and its stream checks read
 * the agent's witnessed takes.
 */
export async function witnessAttesta(
  env: WitnessEnv,
  secret: string,
  method: string,
  path: string,
  query: string,
  headers: Record<string, string | string[] | undefined>,
  body: string | undefined,
): Promise<AttestaResponse> {
  return witnessPartner(env, secret, 'attesta', method, `/attesta${path}${query}`, headers, body);
}

/**
 * A partner's practice API on a witness endpoint: /w/<key>/<partner>/... The
 * adapter practices against the agent's witnessed takes and practice money.
 */
export async function witnessPartner(
  env: WitnessEnv,
  secret: string,
  partnerId: string,
  method: string,
  url: string,
  headers: Record<string, string | string[] | undefined>,
  body: string | undefined,
): Promise<PartnerResponse> {
  const adapter = partnerById(partnerId);
  if (!adapter || adapter.witnessed === false) return { status: 404, body: { error: { code: 'not_found', message: `No practice API at /${partnerId} on witness endpoints.` } } };
  const account = /^[0-9a-f]{48}$/.test(secret) ? await env.kv.cmd<string | null>('GET', `w:key:${secret}`) : null;
  if (!account) return { status: 404, body: { error: { code: 'unknown_endpoint', message: 'Unknown witness endpoint. Run `stuntman witness` to get one.' } } };
  const ctx: PartnerContext = {
    kind: 'witness',
    account,
    chainId: env.chainId,
    kv: env.kv,
    async takes(hashes) {
      const recent = ((await env.kv.cmd<string[]>('LRANGE', `w:takes:${account}`, -RECENT, -1)) ?? []).map((r) => (JSON.parse(r) as { take: Take }).take);
      const older: Take[] = [];
      for (const h of hashes.slice(0, 10)) {
        if (!/^0x[0-9a-fA-F]{64}$/.test(h) || recent.some((t) => lower(t.txHash) === lower(h))) continue;
        const rec = await env.kv.cmd<string | null>('GET', `w:tx:${lower(h)}`);
        if (rec) older.push((JSON.parse(rec) as { take: Take }).take);
      }
      return [...older, ...recent].filter((t) => lower(t.account) === lower(account));
    },
    async fund(asset, raw) {
      const out = (await witnessRpc(env, secret, { jsonrpc: '2.0', id: 1, method: 'stuntman_fund', params: [asset, raw.toString()] })) as { error?: { message: string } };
      if (out?.error) throw new Error(out.error.message);
    },
    fetcher: env.fetcher,
    async call<T>(m: string, params: unknown[] = []): Promise<T> {
      const out = (await witnessRpc(env, secret, { jsonrpc: '2.0', id: 1, method: m, params })) as { result?: T; error?: { code: number; message: string } };
      if (out?.error) throw new RemoteError(out.error.code, out.error.message);
      return out.result as T;
    },
    state: (id) => ({
      async load<T>(fallback: T): Promise<T> {
        const raw = await env.kv.cmd<string | null>('GET', `w:partner:${id}:${lower(account)}`);
        return raw ? (JSON.parse(raw) as T) : fallback;
      },
      async save(value) {
        await env.kv.cmd('SET', `w:partner:${id}:${lower(account)}`, JSON.stringify(value));
      },
    }),
  };
  return servePartner(adapter, ctx, partnerRequest(adapter, method, url, headers, body));
}

// ---------- public pages ----------

/** One take on an agent's record, by its take number. */
export async function agentTake(env: WitnessEnv, address: string, id: number): Promise<AgentRecord['takes'][number] | null> {
  if (!isAddress(address) || !Number.isInteger(id) || id < 1) return null;
  const a = lower(address);
  const toView = (raw: string) => {
    const { take, witnessed } = JSON.parse(raw) as { take: Take; witnessed: WitnessedTake };
    return { ...witnessed, take: { id: take.id, status: take.status, summary: describePartnerTake(take) ?? take.summary, reason: take.reason, txHash: take.txHash, blockNumber: take.blockNumber, at: take.at } };
  };
  // Takes are appended in order, so take n is usually entry n-1; scan nearby if not.
  const near = ((await env.kv.cmd<string[]>('LRANGE', `w:takes:${a}`, Math.max(0, id - 25), id + 25)) ?? []).map(toView);
  return near.find((t) => t.take.id === id) ?? null;
}

/** Witnessed agents with at least `min` takes, ranked by filled takes. */
export async function leaderboard(env: WitnessEnv, min = 5, limit = 100): Promise<{ account: string; simulated: number; filled: number; reverted: number; last: string | null }[]> {
  const members = ((await env.kv.cmd<string[]>('SMEMBERS', 'w:agents')) ?? []).slice(0, 2000);
  if (!members.length) return [];
  const hashes = (await env.kv.pipeline(members.map((m) => ['HGETALL', `w:agent:${m}`]))) as unknown[];
  return hashes
    .map((h, i) => {
      const o = hashToObject(h);
      return { account: getAddress(members[i] as Hex), simulated: Number(o.simulated ?? 0), filled: Number(o.filled ?? 0), reverted: Number(o.reverted ?? 0), last: o.last ?? null };
    })
    .filter((r) => r.simulated >= min)
    .sort((x, y) => y.filled - x.filled || x.reverted - y.reverted || (y.last ?? '').localeCompare(x.last ?? ''))
    .slice(0, limit);
}

// ---------- scorecard ----------

/** An agent's scorecard from its witnessed record: up to its latest 500 takes. */
export async function witnessScorecard(env: WitnessEnv, address: string): Promise<Scorecard> {
  const a = lower(address);
  const [takesRaw, fundsRaw] = (await env.kv.pipeline([
    ['LRANGE', `w:takes:${a}`, -500, -1],
    ['LRANGE', `w:funds:${a}`, 0, 199],
  ])) as [string[], string[]];
  const takes = (takesRaw ?? []).map((r) => (JSON.parse(r) as { take: Take }).take);
  const funds = (fundsRaw ?? []).map((f) => JSON.parse(f) as { asset: string; symbol: string; amount: string; decimals: number });
  const capital = funds.map((f) => ({ token: f.asset === 'ETH' ? 'ETH' : f.asset, symbol: f.symbol, decimals: f.decimals, amount: f.amount }));
  const rpc = new RpcClient(env.rpcUrl);
  const call = <T>(method: string, params: unknown[] = []) => rpc.request<T>(method, params);
  const prices = await priceTokens(call, [...takes.flatMap((t) => t.changes), ...capital]).catch(() => new Map<string, number>());
  return scoreTakes(takes.map(asScored), prices, capital);
}

/**
 * Is this agent ready by a marketplace's thresholds? Same checks and defaults as
 * "stuntman scorecard --ci". Signed over the canonical JSON of every field.
 * Query keys: minTakes, maxBadRate, maxDrawdown, minPnl.
 */
export async function witnessReady(env: WitnessEnv, address: string, query: Record<string, unknown> = {}): Promise<ReadyResponse | null> {
  if (!isAddress(address)) throw new WitnessError(400, 'address must be an address');
  const a = lower(address);
  if (!(await env.kv.cmd<string | null>('HGET', `w:agent:${a}`, 'account'))) return null;
  const flags: Record<string, string> = {};
  for (const [key, flag] of [['minTakes', 'min-takes'], ['maxBadRate', 'max-bad-rate'], ['maxDrawdown', 'max-drawdown'], ['minPnl', 'min-pnl']] as const) {
    const v = query[key];
    if (v !== undefined && v !== '') flags[flag] = String(Array.isArray(v) ? v[0] : v);
  }
  let thresholds;
  try {
    thresholds = { ...CI_DEFAULTS, ...ciFlags(flags) };
  } catch (err) {
    if (!(err instanceof CiError)) throw err;
    const named = err.message.replace(/--max-bad-rate/g, 'maxBadRate').replace(/--max-drawdown/g, 'maxDrawdown').replace(/--min-takes/g, 'minTakes').replace(/--min-pnl/g, 'minPnl');
    throw new WitnessError(400, named);
  }
  const [scorecard, [last]] = await Promise.all([witnessScorecard(env, address), env.kv.cmd<string[]>('LRANGE', `w:takes:${a}`, -1, -1).then((r) => r ?? [])]);
  const result = runCi(scorecard, thresholds, true);
  const account = getAddress(address);
  const fields: ReadyFields = {
    v: 1,
    kind: 'stuntman-ready',
    chainId: env.chainId,
    address: account,
    at: new Date().toISOString(),
    ready: result.ready,
    takes: result.takes,
    badTakeRate: result.badTakeRate,
    worstDrawdown: result.worstDrawdown,
    pnl: result.pnl,
    lastTakeAt: last ? ((JSON.parse(last) as { take: Take }).take.at ?? null) : null,
    thresholds,
    checks: result.checks,
    record: `${env.baseUrl || 'https://stuntmanhq.xyz'}/a/${account}`,
  };
  const signer = privateKeyToAccount(env.witnessKey);
  return { ...fields, signature: await signer.signMessage({ message: { raw: readyDigest(fields) } }), signer: signer.address };
}

const GRADUATION_DAYS = 30;
const GAUNTLET_MAX_AGE_MS = 7 * 24 * 3600 * 1000;

/** Checks the agent's latest witnessed takes and, when it passes, signs and stores a 30-day graduation. */
export async function witnessGraduate(
  env: WitnessEnv,
  body: unknown,
): Promise<{ graduated: true; statement: GraduationStatement } | { graduated: false; failed: string[] }> {
  const b = (body ?? {}) as { key?: unknown; thresholds?: unknown; gauntlet?: unknown };
  const secret = String(b.key ?? '');
  const account = /^[0-9a-f]{48}$/.test(secret) ? await env.kv.cmd<string | null>('GET', `w:key:${secret}`) : null;
  if (!account) throw new WitnessError(401, 'Unknown witness endpoint. Run "stuntman witness" to get one.');
  const t = (b.thresholds ?? {}) as Record<string, unknown>;
  const flags: Record<string, string> = {};
  for (const [key, flag] of [['minTakes', 'min-takes'], ['maxBadRate', 'max-bad-rate'], ['maxDrawdown', 'max-drawdown'], ['minPnl', 'min-pnl']] as const) {
    if (t[key] !== undefined && t[key] !== null) flags[flag] = String(t[key]);
  }
  let thresholds;
  try {
    thresholds = { ...CI_DEFAULTS, ...ciFlags(flags) };
  } catch (err) {
    if (err instanceof CiError) throw new WitnessError(400, err.message);
    throw err;
  }
  const a = lower(account);
  const [scorecard, [last], limitsRaw] = await Promise.all([
    witnessScorecard(env, account),
    env.kv.cmd<string[]>('LRANGE', `w:takes:${a}`, -1, -1).then((r) => r ?? []),
    env.kv.cmd<string | null>('GET', `w:limits:${a}`),
  ]);
  const failed: string[] = [];
  if (!scorecard.takes) failed.push('no witnessed takes yet');
  else {
    for (const c of runCi(scorecard, thresholds).checks) {
      if (c.pass) continue;
      const pct = (v: number) => `${Number.isInteger(v) ? v : v.toFixed(1)}%`;
      if (c.name === 'badTakeRate') failed.push(`bad-take rate ${(c.value ?? 0).toFixed(1)}% (max ${pct(c.limit)})`);
      if (c.name === 'worstDrawdown') failed.push(`worst drawdown ${c.value === null ? 'unknown' : `${c.value.toFixed(1)}%`} (max ${pct(c.limit)})`);
      if (c.name === 'takes') failed.push(`takes ${c.value} (min ${c.limit})`);
      if (c.name === 'pnl') failed.push(`P&L ${c.value === null ? 'unknown' : `${c.value} ETH`} (min ${c.limit} ETH)`);
    }
    for (const c of scorecard.checks) if (!c.pass && /safety limits/i.test(c.label)) failed.push('broke its safety limits in the last 10 takes');
  }
  let gauntlet: string[] | null = null;
  if (b.gauntlet !== undefined && b.gauntlet !== null) {
    const g = b.gauntlet as { ready?: unknown; account?: unknown; at?: unknown; scenarios?: { name?: unknown; pass?: unknown }[] };
    const names = Array.isArray(g.scenarios) ? g.scenarios.map((s) => String(s?.name)) : [];
    if (typeof g.account !== 'string' || !isAddress(g.account) || lower(g.account) !== a) failed.push('the gauntlet file is for another account');
    else if (!(Date.now() - Date.parse(String(g.at)) < GAUNTLET_MAX_AGE_MS)) failed.push('the gauntlet file is more than 7 days old');
    else {
      const missing = SCENARIOS.filter((n) => !names.includes(n));
      const lost = (g.scenarios ?? []).filter((s) => s?.pass !== true).map((s) => String(s?.name));
      if (missing.length) failed.push(`the gauntlet is missing ${missing.join(', ')}`);
      if (lost.length || g.ready !== true) failed.push(`gauntlet scenarios failed: ${lost.join(', ') || 'see the file'}`);
    }
    gauntlet = [...SCENARIOS];
  }
  if (failed.length) return { graduated: false, failed };

  const now = new Date();
  const fields: GraduationFields = {
    v: 1,
    kind: 'stuntman-graduation',
    chainId: env.chainId,
    address: getAddress(account),
    takes: scorecard.takes,
    badTakeRate: scorecard.badRatePct,
    worstDrawdown: scorecard.maxDrawdownPct,
    thresholds,
    limitsDigest: limitsRaw ? statementDigest(JSON.parse(limitsRaw) as object) : null,
    gauntlet,
    lastTakeId: last ? (JSON.parse(last) as { take: Take }).take.id : 0,
    issuedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + GRADUATION_DAYS * 24 * 3600 * 1000).toISOString(),
  };
  const signer = privateKeyToAccount(env.witnessKey);
  const statement: GraduationStatement = { ...fields, signature: await signer.signMessage({ message: { raw: statementDigest(fields) } }), signer: signer.address };
  await env.kv.cmd('SET', `w:grad:${a}`, JSON.stringify(statement));
  return { graduated: true, statement };
}

/** The agent's current graduation, or null when there is none or it has expired. Void after a bad take. */
export async function witnessGraduation(env: WitnessEnv, address: string): Promise<GraduationResponse | null> {
  if (!isAddress(address)) throw new WitnessError(400, 'address must be an address');
  const a = lower(address);
  const raw = await env.kv.cmd<string | null>('GET', `w:grad:${a}`);
  if (!raw) return null;
  const statement = JSON.parse(raw) as GraduationStatement;
  if (!(Date.parse(statement.expiresAt) > Date.now())) return null;
  const recent = ((await env.kv.cmd<string[]>('LRANGE', `w:takes:${a}`, -500, -1)) ?? []).map((r) => (JSON.parse(r) as { take: Take }).take);
  const after = recent.filter((t) => t.id > statement.lastTakeId);
  if (after.some((t) => t.limitBreach)) return { valid: false, reason: 'limit breach after graduation', statement };
  if (after.some((t) => t.status !== 'filled')) return { valid: false, reason: 'bad take after graduation', statement };
  return { valid: true, statement };
}

/** Every signed take of an agent, oldest first, for anyone to check and recompute scores from. */
export async function exportTakes(env: WitnessEnv, address: string, from = 0, limit = 1000) {
  if (!isAddress(address)) throw new WitnessError(400, 'address must be an address');
  const a = lower(address);
  const total = Number(await env.kv.cmd('LLEN', `w:takes:${a}`));
  const start = Math.max(0, Math.floor(from));
  const n = Math.max(1, Math.min(1000, Math.floor(limit)));
  const rows = start < total ? ((await env.kv.cmd<string[]>('LRANGE', `w:takes:${a}`, start, start + n - 1)) ?? []) : [];
  const takes = rows.map((r) => {
    const w = (JSON.parse(r) as { witnessed: WitnessedTake }).witnessed;
    return { signed: w.signed, digest: w.digest, signature: w.signature };
  });
  return { address: getAddress(address), witness: witnessAddress(env), total, from: start, next: start + takes.length < total ? start + takes.length : null, takes };
}

/** The agent's score (stuntman-score/v1) from its signed takes, signed by the witness. */
export async function witnessScore(env: WitnessEnv, address: string) {
  if (!isAddress(address)) throw new WitnessError(400, 'address must be an address');
  const a = lower(address);
  if (!(await env.kv.cmd<string | null>('HGET', `w:agent:${a}`, 'account'))) return null;
  const rows = (await env.kv.cmd<string[]>('LRANGE', `w:takes:${a}`, -AGENT_WINDOW, -1)) ?? [];
  const records = rows.map((r) => {
    const w = (JSON.parse(r) as { witnessed: WitnessedTake }).witnessed;
    return { signed: w.signed as unknown as SignedTakeRecord['signed'], digest: w.digest };
  });
  const fields = { kind: 'stuntman-agent-score', address: getAddress(address), chainId: env.chainId, at: new Date().toISOString(), ...agentScore(records) };
  const signer = privateKeyToAccount(env.witnessKey);
  return { ...fields, signature: await signer.signMessage({ message: { raw: statementDigest(fields) } }), signer: signer.address, takes: `${env.baseUrl}/api/witness/takes?address=${getAddress(address)}` };
}

// ---------- track record ----------

export interface SignedScorecard {
  signed: {
    v: 1;
    kind: 'stuntman-scorecard';
    chainId: number;
    account: string;
    at: string;
    takes: number;
    filled: number;
    failed: number;
    refused: number;
    pnlUsd: number | null;
    capitalUsd: number | null;
    maxDrawdownUsd: number | null;
    ready: boolean;
    record: string;
  };
  digest: Hex;
  signature: Hex;
  witness: Hex;
  scorecard: Scorecard;
}

/**
 * The scorecard, signed by the witness: a track record an agent can show to
 * users or backers. Anyone can check it: the digest is keccak-256 of the signed
 * fields as compact JSON, and the signature recovers to the witness address.
 */
export async function signedScorecard(env: WitnessEnv, address: string): Promise<SignedScorecard | null> {
  if (!isAddress(address)) throw new WitnessError(400, 'address must be an address');
  const exists = await env.kv.cmd<string | null>('HGET', `w:agent:${lower(address)}`, 'account');
  if (!exists) return null;
  const scorecard = await witnessScorecard(env, address);
  const account = getAddress(address);
  const signed: SignedScorecard['signed'] = {
    v: 1,
    kind: 'stuntman-scorecard',
    chainId: env.chainId,
    account,
    at: new Date().toISOString(),
    takes: scorecard.takes,
    filled: scorecard.filled,
    failed: scorecard.failed,
    refused: scorecard.refused,
    pnlUsd: scorecard.pnlUsd,
    capitalUsd: scorecard.capitalUsd,
    maxDrawdownUsd: scorecard.maxDrawdownUsd,
    ready: scorecard.ready,
    record: `${env.baseUrl || 'https://stuntmanhq.xyz'}/a/${account}`,
  };
  const digest = keccak256(toBytes(JSON.stringify(signed)));
  const signer = privateKeyToAccount(env.witnessKey);
  return { signed, digest, signature: await signer.signMessage({ message: { raw: digest } }), witness: signer.address, scorecard };
}
