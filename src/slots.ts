// Finds which storage slot holds a token balance or allowance, so practice values
// can be shown to every app that reads them (balanceOf, allowance, quotes).
//
// Strategy:
// 1. If the node supports debug_traceCall, trace the read and take the exact
//    slots it loaded.
// 2. Otherwise try the common layouts (Solidity and Vyper mappings at slots
//    0..63, OpenZeppelin v5 namespaced storage, Solady).
// Every candidate is confirmed by overriding it with a probe value and checking
// that the read returns that value. Nothing unconfirmed is ever used.

import { concat, encodeAbiParameters, encodeFunctionData, decodeFunctionResult, keccak256, pad, type Hex } from 'viem';
import { RpcClient, RpcError } from './rpc.js';
import { ERC20_ABI, PERMIT2_ABI, PERMIT2_ADDRESS, checksum, word } from './chain.js';

const PROBE = 0x5354554e544d414e000000000000002an; // "STUNTMAN" ... 42
const PERMIT2_PROBE_AMOUNT = 0x5354554e544d414e0000002an;
const PERMIT2_PROBE_EXPIRATION = 0x5354554en;
const PERMIT2_PROBE_NONCE = 0x2an;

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

export async function findBalanceSlot(rpc: RpcClient, caps: Capabilities, token: Hex, holder: Hex): Promise<Hex | null> {
  if (!caps.stateOverride) return null;
  const data = encodeFunctionData({ abi: ERC20_ABI, functionName: 'balanceOf', args: [checksum(holder)] });
  const probe = word(PROBE);
  const isProbe = (ret: Hex) =>
    (decodeFunctionResult({ abi: ERC20_ABI, functionName: 'balanceOf', data: ret }) as bigint) === PROBE;
  const traced = caps.debugTraceCall ? await tracedSlots(rpc, token, data) : [];
  const seen = new Set<string>();
  const ordered = [...traced, ...balanceCandidates(holder)].filter((s) => {
    const k = pad(s, { size: 32 }).toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  return confirm(rpc, token, data, ordered.map((s) => pad(s, { size: 32 })), probe, isProbe);
}

export async function findAllowanceSlot(
  rpc: RpcClient,
  caps: Capabilities,
  token: Hex,
  owner: Hex,
  spender: Hex,
): Promise<Hex | null> {
  if (!caps.stateOverride) return null;
  const data = encodeFunctionData({ abi: ERC20_ABI, functionName: 'allowance', args: [checksum(owner), checksum(spender)] });
  const probe = word(PROBE);
  const isProbe = (ret: Hex) =>
    (decodeFunctionResult({ abi: ERC20_ABI, functionName: 'allowance', data: ret }) as bigint) === PROBE;
  const traced = caps.debugTraceCall ? await tracedSlots(rpc, token, data) : [];
  const seen = new Set<string>();
  const ordered = [...traced, ...allowanceCandidates(owner, spender)].filter((s) => {
    const k = pad(s, { size: 32 }).toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  return confirm(rpc, token, data, ordered.map((s) => pad(s, { size: 32 })), probe, isProbe);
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
