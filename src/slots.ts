// Finds which storage slot holds a token balance or allowance, so practice values
// can be shown to every app that reads them (balanceOf, allowance, quotes).
//
// Strategy:
// 1. If the node supports debug_traceCall, trace the read and take the exact
//    slots it loaded.
// 2. Otherwise try the common layouts (Solidity and Vyper mappings at slots
//    0..63, OpenZeppelin v5 namespaced storage, Solady).
// Every candidate is confirmed by overriding it with a probe value and checking
// that the read returns that value, or a byte range of it: some tokens pack the
// balance into part of a slot (Paxos USDG keeps a uint64 balance beside
// rewards data). Nothing unconfirmed is ever used.

import { concat, encodeAbiParameters, encodeFunctionData, decodeFunctionResult, keccak256, pad, type Hex } from 'viem';
import { RpcClient, RpcError } from './rpc.js';
import { ERC20_ABI, PERMIT2_ABI, PERMIT2_ADDRESS, checksum, word } from './chain.js';

const PERMIT2_PROBE_AMOUNT = 0x5354554e544d414e0000002an;
const PERMIT2_PROBE_EXPIRATION = 0x5354554en;
const PERMIT2_PROBE_NONCE = 0x2an;

// 32 bytes with no zero byte and no repeats, so any byte range of it is unique.
const FIELD_PROBE = 0x53a4c7e1f29b6d0e8f71c3a5d2b94e67a1f8c3e5b7d9f2a4c6e8b1d3f5a7c9e2n;
const MIN_FIELD_BYTES = 4;

/** Where a value lives in its slot: `offset` and `bytes` count bytes from the low end. */
export interface SlotField {
  slot: Hex;
  offset: number;
  bytes: number;
  /** The slot's other bits as they were on chain, kept when the field is written. */
  rest: Hex;
}

/** The byte range of FIELD_PROBE that a read returned, if any. Full width first. */
export function fieldOf(returned: bigint): { offset: number; bytes: number } | null {
  for (let bytes = 32; bytes >= MIN_FIELD_BYTES; bytes--) {
    for (let offset = 0; offset + bytes <= 32; offset++) {
      const mask = (1n << BigInt(bytes * 8)) - 1n;
      if (((FIELD_PROBE >> BigInt(offset * 8)) & mask) === returned) return { offset, bytes };
    }
  }
  return null;
}

/** The slot word that stores `value` in `field`, keeping the slot's other bits. */
export function encodeField(field: Pick<SlotField, 'offset' | 'bytes' | 'rest'>, value: bigint): Hex | null {
  const width = BigInt(field.bytes * 8);
  if (value < 0n || value >= 1n << width) return null;
  const shift = BigInt(field.offset * 8);
  const mask = ((1n << width) - 1n) << shift;
  return word((BigInt(field.rest) & ~mask) | (value << shift));
}

const OZ_ERC20_NAMESPACE = 0x52c63247e1f47db19d5ce0460030c497f067ca4cebf71ba98eeadabe20bace00n;
const SOLADY_BALANCE_SEED = '0x87a211a2';
const SOLADY_ALLOWANCE_SEED = '0x7f5e9f20';

export function mapSlot(key: Hex, slot: bigint): Hex {
  return keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [key, slot]));
}

export function vyperMapSlot(key: Hex, slot: bigint): Hex {
  return keccak256(encodeAbiParameters([{ type: 'uint256' }, { type: 'address' }], [slot, key]));
}

export function nestedMapSlot(outerKey: Hex, innerKey: Hex, slot: bigint): Hex {
  const outer = mapSlot(outerKey, slot);
  return keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'bytes32' }], [innerKey, outer]));
}

export function vyperNestedMapSlot(outerKey: Hex, innerKey: Hex, slot: bigint): Hex {
  const outer = vyperMapSlot(outerKey, slot);
  return keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'address' }], [outer, innerKey]));
}

export function soladyBalanceSlot(owner: Hex): Hex {
  return keccak256(concat([owner, '0x0000000000000000', SOLADY_BALANCE_SEED]));
}

export function soladyAllowanceSlot(owner: Hex, spender: Hex): Hex {
  return keccak256(concat([owner, '0x0000000000000000', SOLADY_ALLOWANCE_SEED, spender]));
}

export function balanceCandidates(holder: Hex): Hex[] {
  const h = checksum(holder);
  const out: Hex[] = [];
  for (let i = 0n; i < 64n; i++) out.push(mapSlot(h, i));
  for (let i = 0n; i < 64n; i++) out.push(vyperMapSlot(h, i));
  out.push(mapSlot(h, OZ_ERC20_NAMESPACE));
  out.push(soladyBalanceSlot(h));
  return out;
}

export function allowanceCandidates(owner: Hex, spender: Hex): Hex[] {
  const o = checksum(owner);
  const s = checksum(spender);
  const out: Hex[] = [];
  for (let i = 0n; i < 64n; i++) out.push(nestedMapSlot(o, s, i));
  for (let i = 0n; i < 64n; i++) out.push(vyperNestedMapSlot(o, s, i));
  out.push(nestedMapSlot(o, s, OZ_ERC20_NAMESPACE + 1n));
  out.push(soladyAllowanceSlot(o, s));
  return out;
}

/** Permit2: allowance[owner][token][spender] lives in mapping slot 1 of the canonical deployment. */
export function permit2AllowanceSlot(owner: Hex, token: Hex, spender: Hex): Hex {
  const l1 = mapSlot(checksum(owner), 1n);
  const l2 = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'bytes32' }], [checksum(token), l1]));
  return keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'bytes32' }], [checksum(spender), l2]));
}

export function packPermit2(amount: bigint, expiration: bigint, nonce: bigint): Hex {
  const packed = (nonce << 208n) | (expiration << 160n) | (amount & ((1n << 160n) - 1n));
  return word(packed);
}

export interface Capabilities {
  simulateV1: boolean;
  debugTraceCall: boolean;
  stateOverride: boolean;
}

async function tracedSlots(rpc: RpcClient, to: Hex, data: Hex): Promise<Hex[]> {
  try {
    const res = await rpc.request<Record<string, { storage?: Record<string, string> }>>('debug_traceCall', [
      { to, data },
      'latest',
      { tracer: 'prestateTracer' },
    ]);
    const entry = Object.entries(res ?? {}).find(([addr]) => addr.toLowerCase() === to.toLowerCase());
    return entry?.[1]?.storage ? (Object.keys(entry[1].storage) as Hex[]) : [];
  } catch {
    return [];
  }
}

async function confirm(
  rpc: RpcClient,
  target: Hex,
  data: Hex,
  candidates: Hex[],
  probe: Hex,
  matches: (ret: Hex) => boolean,
): Promise<Hex | null> {
  // Probe in batches of 32 to keep request sizes friendly to public nodes.
  for (let i = 0; i < candidates.length; i += 32) {
    const chunk = candidates.slice(i, i + 32);
    const results = await rpc.batch(
      chunk.map((slot) => ({
        method: 'eth_call',
        params: [{ to: target, data }, 'latest', { [target]: { stateDiff: { [slot]: probe } } }],
      })),
    );
    for (let j = 0; j < chunk.length; j++) {
      const r = results[j];
      if (r instanceof RpcError || typeof r !== 'string') continue;
      try {
        if (matches(r as Hex)) return chunk[j];
      } catch {
        // not a match
      }
    }
  }
  return null;
}

/** Like confirm, but also finds a value packed into part of a slot. */
async function confirmField(rpc: RpcClient, target: Hex, data: Hex, candidates: Hex[]): Promise<SlotField | null> {
  const probe = word(FIELD_PROBE);
  for (let i = 0; i < candidates.length; i += 32) {
    const chunk = candidates.slice(i, i + 32);
    const results = await rpc.batch(
      chunk.map((slot) => ({
        method: 'eth_call',
        params: [{ to: target, data }, 'latest', { [target]: { stateDiff: { [slot]: probe } } }],
      })),
    );
    for (let j = 0; j < chunk.length; j++) {
      const r = results[j];
      if (r instanceof RpcError || typeof r !== 'string' || r.length < 66) continue;
      const field = fieldOf(BigInt(r.slice(0, 66)));
      if (!field) continue;
      const slot = chunk[j];
      const rest = field.bytes === 32 ? word(0n) : ((await rpc.request<Hex>('eth_getStorageAt', [target, slot, 'latest']).catch(() => null)) ?? null);
      if (rest === null) continue;
      // Confirm the encoding round-trips with a second, ordinary value.
      const check = 123456789n;
      const encoded = encodeField({ ...field, rest }, check);
      if (!encoded) continue;
      const back = await rpc
        .request<Hex>('eth_call', [{ to: target, data }, 'latest', { [target]: { stateDiff: { [slot]: encoded } } }])
        .catch(() => null);
      if (!back || back.length < 66 || BigInt(back.slice(0, 66)) !== check) continue;
      return { slot, offset: field.offset, bytes: field.bytes, rest: pad(rest, { size: 32 }) };
    }
  }
  return null;
}

function ordered(traced: Hex[], candidates: Hex[]): Hex[] {
  const seen = new Set<string>();
  return [...traced, ...candidates]
    .map((s) => pad(s, { size: 32 }))
    .filter((s) => {
      const k = s.toLowerCase();
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
}

export async function findBalanceSlot(rpc: RpcClient, caps: Capabilities, token: Hex, holder: Hex): Promise<SlotField | null> {
  if (!caps.stateOverride) return null;
  const data = encodeFunctionData({ abi: ERC20_ABI, functionName: 'balanceOf', args: [checksum(holder)] });
  const traced = caps.debugTraceCall ? await tracedSlots(rpc, token, data) : [];
  return confirmField(rpc, token, data, ordered(traced, balanceCandidates(holder)));
}

export async function findAllowanceSlot(
  rpc: RpcClient,
  caps: Capabilities,
  token: Hex,
  owner: Hex,
  spender: Hex,
): Promise<SlotField | null> {
  if (!caps.stateOverride) return null;
  const data = encodeFunctionData({ abi: ERC20_ABI, functionName: 'allowance', args: [checksum(owner), checksum(spender)] });
  const traced = caps.debugTraceCall ? await tracedSlots(rpc, token, data) : [];
  return confirmField(rpc, token, data, ordered(traced, allowanceCandidates(owner, spender)));
}

export async function confirmPermit2Slot(
  rpc: RpcClient,
  caps: Capabilities,
  owner: Hex,
  token: Hex,
  spender: Hex,
): Promise<Hex | null> {
  if (!caps.stateOverride) return null;
  const code = await rpc.request<string>('eth_getCode', [PERMIT2_ADDRESS, 'latest']).catch(() => '0x');
  if (!code || code === '0x') return null;
  const data = encodeFunctionData({
    abi: PERMIT2_ABI,
    functionName: 'allowance',
    args: [checksum(owner), checksum(token), checksum(spender)],
  });
  const slot = permit2AllowanceSlot(owner, token, spender);
  const probe = packPermit2(PERMIT2_PROBE_AMOUNT, PERMIT2_PROBE_EXPIRATION, PERMIT2_PROBE_NONCE);
  return confirm(rpc, PERMIT2_ADDRESS, data, [slot], probe, (ret) => {
    const [amount, expiration, nonce] = decodeFunctionResult({ abi: PERMIT2_ABI, functionName: 'allowance', data: ret }) as [
      bigint,
      number,
      number,
    ];
    return amount === PERMIT2_PROBE_AMOUNT && BigInt(expiration) === PERMIT2_PROBE_EXPIRATION && BigInt(nonce) === PERMIT2_PROBE_NONCE;
  });
}
