// Practice state on disk: virtual balances, allowances, nonces and the log of takes.
// The RPC proxy and the MCP server can run at the same time, so every write goes
// through a small cross-process lock and an atomic rename.

import { dirname, join } from 'node:path';
import { hostname } from 'node:os';
import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, rmSync, statSync, appendFileSync, utimesSync } from 'node:fs';
import { ensureHome } from './config.js';

export type Hex = `0x${string}`;

export interface SlotRef {
  /** Storage slot holding the value for this holder (or owner/spender pair). */
  slot: Hex;
}

export interface TokenInfo {
  address: Hex;
  symbol: string;
  decimals: number;
  /** false when no ERC-20 metadata could be read. */
  erc20: boolean;
}

export interface Permit2Allowance {
  amount: string; // uint160 as decimal string
  expiration: number;
  nonce: number;
}

export interface AccountState {
  /** Virtual ETH balance in wei, or undefined to use the real balance. */
  eth?: string;
  /** Practice nonce: the next nonce the account will use. */
  nonce?: number;
  /** Virtual ERC-20 balances (wei-like base units, decimal strings), keyed by token. */
  tokens: Record<string, string>;
  /** Virtual ERC-20 allowances: token -> spender -> amount. */
  allowances: Record<string, Record<string, string>>;
  /** Virtual Permit2 allowances: token -> spender -> allowance. */
  permit2: Record<string, Record<string, Permit2Allowance>>;
  /** Set after a send failed for lack of practice ETH; that first miss isn't kept as a take. */
  missedFunds?: boolean;
}

/**
 * A found slot: a bare slot holds the whole value; an object holds it in a byte
 * range (see SlotField in slots.ts). null means no slot could be found.
 */
export type StoredSlot = Hex | { slot: Hex; offset: number; bytes: number; rest: Hex } | null;

/** Bumped when slot search learns new layouts, so earlier misses are tried again. */
export const SLOT_SEARCH_VERSION = 2;

export interface PracticeState {
  version: 1;
  chainId: number;
  account: Hex;
  accountState: AccountState;
  /** Token metadata cache. */
  tokens: Record<string, TokenInfo>;
  /** Discovered storage slots, keyed by `${kind}:${token}:${holder}[:${spender}]`. */
  slots: Record<string, StoredSlot>;
  /** Version of the slot search that filled `slots`; older misses are retried. */
  slotSearch?: number;
  /** Number of takes recorded so far. */
  takeCount: number;
  /** Practice transaction hash -> take id. */
  hashes: Record<string, number>;
  /** Contracts the agent deployed in practice: code and captured storage. */
  contracts: Record<string, PracticeContract>;
  /** Addresses seen around practice contracts, used to find their storage. */
  known: string[];
  /** Practice money added, for the scorecard's capital. */
  funds?: { token: string; symbol: string; decimals: number; amount: string; at: string }[];
}

export interface PracticeContract {
  code: Hex;
  storage: Record<string, Hex>;
  deployer: Hex;
  takeId: number;
}

export interface BalanceChange {
  token: Hex | 'ETH';
  symbol: string;
  decimals: number;
  before: string;
  after: string;
  delta: string;
}

export interface ApprovalChange {
  token: Hex;
  symbol: string;
  decimals: number;
  spender: Hex;
  amount: string;
  kind: 'erc20' | 'permit2';
}

export type TakeStatus = 'filled' | 'reverted' | 'rejected';

export interface TakeLog {
  address: Hex;
  topics: Hex[];
  data: Hex;
}

export interface Take {
  id: number;
  at: string;
  account: Hex;
  source: 'rpc' | 'mcp' | 'cli' | 'xochi';
  backend: 'simulateV1' | 'debug' | 'compat' | 'xochi' | 'none';
  request: { to: Hex | null; data: Hex; value: string; nonce?: number };
  status: TakeStatus;
  /** Short plain-language summary, e.g. "Swapped 50 USDG for 0.33 TSLA". */
  summary: string;
  reason?: string;
  gasUsed?: string;
  gasPrice?: string;
  gasCostWei?: string;
  changes: BalanceChange[];
  approvals: ApprovalChange[];
  notes: string[];
  txHash: Hex;
  blockNumber: string;
  blockHash: Hex;
  logs: TakeLog[];
  returnData?: Hex;
  /** Set when the take deployed a contract. */
  contractAddress?: Hex;
  /** Set on a refusal that was not saved (the first out-of-funds miss), so it has no take number. */
  unsaved?: boolean;
  /** Set when the take was refused for breaking the agent's safety limits. */
  limitBreach?: string;
  /** Set for intents settled through an intent network such as Xochi. */
  intent?: { network: string; id: string; fromChainId: number; toChainId: number; recipient: string };
}

function emptyAccount(): AccountState {
  return { tokens: {}, allowances: {}, permit2: {} };
}

export function freshState(chainId: number, account: Hex): PracticeState {
  return {
    version: 1,
    chainId,
    account,
    accountState: emptyAccount(),
    tokens: {},
    slots: {},
    slotSearch: SLOT_SEARCH_VERSION,
    takeCount: 0,
    hashes: {},
    contracts: {},
    known: [],
  };
}

export function statePath(): string {
  return join(ensureHome(), 'state.json');
}

export function takesPath(): string {
  return join(ensureHome(), 'takes.jsonl');
}

function lockPath(): string {
  return join(ensureHome(), 'state.lock');
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * A practice record held in memory for one request. The hosted witness loads an
 * agent's record from its database, runs the engine inside `withMemoryStore`,
 * then saves what changed. Outside that, everything reads and writes files.
 */
export interface MemoryStore {
  state: PracticeState | null;
  /** The most recent takes, oldest first. Earlier ones stay in the database. */
  takes: Take[];
  /** Takes looked up by hash ahead of time, for receipts of older takes. */
  byHash: Map<string, Take>;
  /** Takes added during this request. */
  added: Take[];
}

const memory = new AsyncLocalStorage<MemoryStore>();

export function withMemoryStore<T>(store: MemoryStore, fn: () => Promise<T>): Promise<T> {
  return memory.run(store, fn);
}

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/** A lock not refreshed for this long is stale: its holder refreshes it every 5s while it works. */
const LOCK_STALE_MS = 15_000;
const LOCK_WAIT_MS = 30_000;

interface LockOwner {
  pid: number;
  host: string;
  at: string;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: the process exists but belongs to someone else.
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Why a lock folder is stale, or null while its holder is still at work. */
function staleReason(path: string): { ino: number; why: string } | null {
  let st;
  try {
    st = statSync(path);
  } catch {
    return null;
  }
  try {
    const owner = JSON.parse(readFileSync(join(path, 'owner.json'), 'utf8')) as LockOwner;
    if (owner.host === hostname() && owner.pid !== process.pid && !alive(owner.pid)) return { ino: st.ino, why: `process ${owner.pid} is gone` };
  } catch {
    /* no owner yet (just created, or an older Stuntman): go by age */
  }
  if (Date.now() - st.mtimeMs > LOCK_STALE_MS) return { ino: st.ino, why: 'not refreshed in 15s' };
  return null;
}

/** Removes a stale lock, unless another process replaced it in the meantime. */
function clearStale(path: string, ino: number): void {
  const aside = `${path}.stale-${process.pid}-${Date.now()}`;
  try {
    renameSync(path, aside);
  } catch {
    return;
  }
  try {
    if (statSync(aside).ino !== ino) {
      // We moved a fresh lock another process just took: put it back.
      try {
        renameSync(aside, path);
        return;
      } catch {
        /* the path was taken again; the moved lock is gone either way */
      }
    }
  } finally {
    rmSync(aside, { recursive: true, force: true });
  }
}

/** Run fn while holding the cross-process lock. */
export async function withLock<T>(fn: () => Promise<T>): Promise<T> {
  // The hosted witness locks each agent in its database instead.
  if (memory.getStore()) return fn();
  const path = lockPath();
  const started = Date.now();
  for (;;) {
    try {
      mkdirSync(path);
      break;
    } catch {
      const stale = staleReason(path);
      if (stale) {
        clearStale(path, stale.ino);
        continue;
      }
      if (Date.now() - started > (Number(process.env.STUNTMAN_LOCK_WAIT_MS) || LOCK_WAIT_MS)) {
        throw new Error(
          `Timed out waiting for the practice state lock. Another Stuntman command is still running. If none is, delete only the folder ${path} (not the rest of ${dirname(path)}, which holds your practice key and takes).`,
        );
      }
      await sleep(25);
    }
  }
  try {
    writeFileSync(join(path, 'owner.json'), JSON.stringify({ pid: process.pid, host: hostname(), at: new Date().toISOString() } satisfies LockOwner));
  } catch {
    /* the lock still works by age */
  }
  // Long takes (a stress front-run search, a slow node) keep the lock fresh.
  const beat = setInterval(() => {
    try {
      const now = new Date();
      utimesSync(path, now, now);
    } catch {
      /* gone already */
    }
  }, 5_000);
  beat.unref();
  try {
    return await fn();
  } finally {
    clearInterval(beat);
    rmSync(path, { recursive: true, force: true });
  }
}

/** True inside a witness request, where state lives in memory. */
export const inMemory = (): boolean => !!memory.getStore();

export function readState(chainId: number, account: Hex): PracticeState {
  const mem = memory.getStore();
  if (mem && !mem.state) return freshState(chainId, account);
  const path = mem ? '' : statePath();
  if (!mem && !existsSync(path)) return freshState(chainId, account);
  const parsed = mem ? clone(mem.state as PracticeState) : (JSON.parse(readFileSync(path, 'utf8')) as PracticeState);
  // A state for a different account or chain is stale: start clean.
  if (parsed.account?.toLowerCase() !== account.toLowerCase() || parsed.chainId !== chainId) {
    return freshState(chainId, account);
  }
  parsed.accountState ??= emptyAccount();
  parsed.accountState.tokens ??= {};
  parsed.accountState.allowances ??= {};
  parsed.accountState.permit2 ??= {};
  parsed.tokens ??= {};
  parsed.slots ??= {};
  if ((parsed.slotSearch ?? 1) < SLOT_SEARCH_VERSION) {
    for (const [k, v] of Object.entries(parsed.slots)) if (v === null) delete parsed.slots[k];
    parsed.slotSearch = SLOT_SEARCH_VERSION;
  }
  parsed.hashes ??= {};
  parsed.contracts ??= {};
  parsed.known ??= [];
  return parsed;
}

export function writeState(state: PracticeState): void {
  const mem = memory.getStore();
  if (mem) {
    mem.state = clone(state);
    return;
  }
  const path = statePath();
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, path);
}

export function appendTake(take: Take): void {
  const mem = memory.getStore();
  if (mem) {
    mem.takes.push(clone(take));
    mem.added.push(clone(take));
    return;
  }
  appendFileSync(takesPath(), JSON.stringify(take) + '\n', { mode: 0o600 });
}

export function readTakes(): Take[] {
  const mem = memory.getStore();
  if (mem) return clone(mem.takes);
  const path = takesPath();
  if (!existsSync(path)) return [];
  const out: Take[] = [];
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      out.push(JSON.parse(trimmed) as Take);
    } catch {
      // A half-written last line (crash mid-append) is skipped, not fatal.
    }
  }
  return out;
}

export function findTakeByHash(hash: string): Take | undefined {
  const lower = hash.toLowerCase();
  const mem = memory.getStore();
  if (mem) return mem.takes.find((t) => t.txHash.toLowerCase() === lower) ?? mem.byHash.get(lower);
  return readTakes().find((t) => t.txHash.toLowerCase() === lower);
}

export function resetPractice(chainId: number, account: Hex): void {
  writeState(freshState(chainId, account));
  const takes = takesPath();
  if (existsSync(takes)) rmSync(takes);
}
