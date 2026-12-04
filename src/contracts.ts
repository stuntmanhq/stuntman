// Contracts the agent deploys in practice. They exist only in the practice
// ledger: their code and storage are laid over the chain as state overrides,
// so later calls, quotes and reads see them like any other contract.
//
// Storage is read back with a two-block eth_simulateV1: block one runs the
// transaction, block two swaps the contract's code for a small slot reader
// (storage stays) and reads the slots a contract of that shape would use.

import { concat, keccak256, numberToHex, pad, type Hex } from 'viem';
import { RpcClient } from './rpc.js';
import { SLOTS_READER_RUNTIME } from './executor.generated.js';
import { mapSlot, nestedMapSlot, soladyAllowanceSlot, soladyBalanceSlot, vyperMapSlot, vyperNestedMapSlot } from './slots.js';
import { checksum, lower } from './chain.js';
import type { Overrides } from './simulate.js';
import type { PracticeState, TakeLog } from './store.js';

const BALANCE_READER = '0x5354554e544d414e000000000000000000000ba1' as const;
const BALANCE_READER_CODE = '0x6000353160005260206000f3' as const;
const READ_GAS = 60_000_000n;
export const MAX_KNOWN = 12;

// OpenZeppelin v5 namespaced storage roots (ERC-7201) and EIP-1967 proxy slots.
const NAMESPACES: bigint[] = [
  0x52c63247e1f47db19d5ce0460030c497f067ca4cebf71ba98eeadabe20bace00n, // ERC20
  0x9016d09d72d40fdae2fd8ceac6b6234c7706214fd39c1cd1e609a0528c199300n, // Ownable
  0x237e158222e3e6968b72b9db0d8043aacf074ad9f650f0d1606b4d82ee432c00n, // Ownable2Step
  0x02dd7bc7dec4dceedda775e58dd541e08a116c6c53815c0bd028192f7b626800n, // AccessControl
  0x9b779b17422d0df92223018b32b4d1fa46e071723d6817e2486d003becc55f00n, // ReentrancyGuard
  0xcd5ed15c6e187e77e9aee88184c21f4f2182ab5827cb3b7e07fbedcd63f03300n, // Pausable
  0xf0c57e16840df040f15088dc2f81fe391c3923bec73e23a9662efc9c229c6a00n, // Initializable
  0x5ab42ced628888259c08ac98db1eb0cf702fc1501344311d8b100cd1bfe4bb00n, // Nonces
];
const PROXY_SLOTS: Hex[] = [
  '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc', // implementation
  '0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103', // admin
  '0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50', // beacon
];

const slotHex = (v: bigint): Hex => pad(numberToHex(v), { size: 32 });

/**
 * The slots worth reading for a practice contract: plain variables, the data
 * of dynamic arrays and long strings, OpenZeppelin namespaces, proxy slots, and
 * mappings keyed by the addresses seen around it.
 */
export function storageCandidates(known: Hex[], owners: Hex[], previous: string[] = []): Hex[] {
  const out = new Set<string>(previous.map((s) => s.toLowerCase()));
  const add = (s: Hex) => out.add(s.toLowerCase());
  for (let i = 0n; i < 64n; i++) add(slotHex(i));
  for (let i = 0n; i < 16n; i++) {
    const base = BigInt(keccak256(slotHex(i)));
    for (let j = 0n; j < 4n; j++) add(slotHex(base + j));
  }
  for (const ns of NAMESPACES) for (let j = 0n; j < 6n; j++) add(slotHex(ns + j));
  for (const s of PROXY_SLOTS) add(s);
  const addrs = [...new Set(known.map(lower))].slice(0, MAX_KNOWN).map((a) => checksum(a));
  for (const a of addrs) {
    for (let i = 0n; i < 32n; i++) add(mapSlot(a, i));
    for (let i = 0n; i < 8n; i++) add(vyperMapSlot(a, i));
    add(mapSlot(a, NAMESPACES[0]));
    add(soladyBalanceSlot(a));
  }
  for (const o of [...new Set(owners.map(lower))].map((a) => checksum(a))) {
    for (const s of addrs) {
      for (let i = 0n; i < 16n; i++) add(nestedMapSlot(o, s, i));
      for (let i = 0n; i < 4n; i++) add(vyperNestedMapSlot(o, s, i));
      add(nestedMapSlot(o, s, NAMESPACES[0] + 1n));
      add(soladyAllowanceSlot(o, s));
    }
  }
  return [...out] as Hex[];
}

/** Address-shaped words at the end of init code, where constructor arguments sit. */
export function addressesInInitcode(data: Hex): Hex[] {
  const body = data.slice(2);
  const out = new Set<string>();
  // Constructor arguments are appended in 32-byte words; scan the last 16.
  for (let k = 1; k <= 16 && body.length - 64 * k >= 0; k++) {
    const w = body.slice(body.length - 64 * k, body.length - 64 * (k - 1));
    if (/^0{24}[0-9a-f]{40}$/i.test(w) && BigInt(`0x${w}`) > 0xffffffffffn) out.add(`0x${w.slice(24)}`.toLowerCase());
  }
  return [...out] as Hex[];
}

export function rememberAddresses(state: PracticeState, addrs: string[]): void {
  const next = [...addrs.map(lower), ...state.known.map(lower)];
  state.known = [...new Set(next)].filter((a) => !/^0x0{40}$/.test(a)).slice(0, MAX_KNOWN);
}

export interface RawCall {
  from: Hex;
  to?: Hex;
  data: Hex;
  value?: bigint;
  gas?: bigint;
}

export interface RawOutcome {
  status: string;
  returnData: Hex;
  gasUsed: bigint;
  logs: TakeLog[];
  error?: { message?: string; data?: string };
}

function callObject(c: RawCall): Record<string, unknown> {
  const o: Record<string, unknown> = { from: c.from, data: c.data };
  if (c.to) o.to = c.to;
  if (c.value !== undefined) o.value = numberToHex(c.value);
  if (c.gas !== undefined) o.gas = numberToHex(c.gas);
  return o;
}

/**
 * Runs `calls` on the latest block with `overrides`, then reads `slots` from
 * each target contract in a second block. Returns the call outcomes and the
 * non-zero storage of each target.
 */
export async function simulateAndCapture(
  rpc: RpcClient,
  overrides: Overrides,
  calls: RawCall[],
  reader: Hex,
  targets: Array<{ address: Hex; slots: Hex[] }>,
): Promise<{ outcomes: RawOutcome[]; storage: Map<string, Record<string, Hex>> }> {
  const block1 = { stateOverrides: { ...overrides, [BALANCE_READER]: { code: BALANCE_READER_CODE } }, calls: calls.map(callObject) };
  const blocks: unknown[] = [block1];
  if (targets.length) {
    const swap: Overrides = {};
    for (const t of targets) swap[lower(t.address)] = { code: SLOTS_READER_RUNTIME };
    blocks.push({
      stateOverrides: swap,
      calls: targets.map((t) => callObject({ from: reader, to: t.address, data: concat(t.slots), gas: READ_GAS })),
    });
  }
  const res = await rpc.request<Array<{ calls: Array<Record<string, unknown>> }>>('eth_simulateV1', [
    { blockStateCalls: blocks, validation: false, traceTransfers: true },
    'latest',
  ]);
  if (!Array.isArray(res) || !Array.isArray(res[0]?.calls)) throw new Error('eth_simulateV1 returned an unexpected shape');
  const outcomes: RawOutcome[] = res[0].calls.map((c) => ({
    status: String(c.status ?? '0x0'),
    returnData: ((c.returnData as string) ?? '0x') as Hex,
    gasUsed: c.gasUsed ? BigInt(c.gasUsed as string) : 0n,
    logs: ((c.logs as Array<{ address: string; topics: string[]; data: string }>) ?? []).map((l) => ({
      address: l.address as Hex,
      topics: l.topics as Hex[],
      data: l.data as Hex,
    })),
    error: c.error as RawOutcome['error'],
  }));
  const storage = new Map<string, Record<string, Hex>>();
  if (targets.length) {
    const reads = res[1]?.calls;
    if (!Array.isArray(reads) || reads.length !== targets.length) throw new Error('The storage read came back incomplete.');
    targets.forEach((t, i) => {
      const r = reads[i];
      const data = String(r.returnData ?? '0x').slice(2);
      if (r.status !== '0x1' || data.length !== t.slots.length * 64) throw new Error(`Could not read the storage of ${t.address}.`);
      const values: Record<string, Hex> = {};
      t.slots.forEach((s, j) => {
        const v = data.slice(j * 64, j * 64 + 64);
        if (!/^0+$/.test(v)) values[s.toLowerCase()] = `0x${v}`;
      });
      storage.set(lower(t.address), values);
    });
  }
  return { outcomes, storage };
}

export const balanceReadCall = (from: Hex, who: Hex): RawCall => ({ from, to: BALANCE_READER, data: `0x${who.slice(2).toLowerCase().padStart(64, '0')}` as Hex });

/** Which practice contracts a call could have changed. */
export function touchedContracts(state: PracticeState, to: string | null, data: Hex, logs: TakeLog[]): Hex[] {
  const contracts = Object.keys(state.contracts ?? {});
  if (!contracts.length) return [];
  const seen = new Set<string>();
  if (to) seen.add(lower(to));
  for (const l of logs) seen.add(lower(l.address));
  const body = data.slice(10);
  for (let i = 0; i + 64 <= body.length; i += 64) seen.add(`0x${body.slice(i + 24, i + 64)}`.toLowerCase());
  return contracts.filter((c) => seen.has(lower(c))) as Hex[];
}

/** The slots to read for `address`: its known shape plus what it stored before. */
export function slotsFor(state: PracticeState, address: string, account: Hex): Hex[] {
  const c = state.contracts[lower(address)];
  const owners = [account, ...(c ? [c.deployer] : []), address as Hex];
  const known = [account, address as Hex, ...(c ? [c.deployer] : []), ...(state.known as Hex[])];
  return storageCandidates(known, owners, c ? Object.keys(c.storage) : []);
}
