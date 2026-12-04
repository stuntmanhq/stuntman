// Turns the practice state into an eth_call / simulate state override, so the
// chain "looks" like the practice balances wherever the agent or an app reads it.

import { numberToHex, type Hex } from 'viem';
import { PERMIT2_ADDRESS, lower, word } from './chain.js';
import { encodeField, packPermit2 } from './slots.js';
import type { PracticeState, StoredSlot } from './store.js';
import type { Overrides } from './simulate.js';

export function slotKey(kind: 'balance' | 'allowance' | 'permit2', token: string, holder: string, spender?: string): string {
  return [kind, lower(token), lower(holder), spender ? lower(spender) : ''].filter(Boolean).join(':');
}

/** The slot and word that store `value` where `stored` says it lives. */
export function slotWrite(stored: StoredSlot | undefined, value: bigint): [Hex, Hex] | null {
  if (!stored) return null;
  if (typeof stored === 'string') return [stored, word(value)];
  const encoded = encodeField(stored, value);
  return encoded ? [stored.slot, encoded] : null;
}

export function buildOverrides(state: PracticeState): Overrides {
  const out: Overrides = {};
  const account = state.account;
  const acc = state.accountState;
  const add = (address: string, slot: Hex, value: Hex) => {
    const key = lower(address);
    out[key] ??= {};
    out[key].stateDiff ??= {};
    out[key].stateDiff![slot] = value;
  };

  if (acc.eth !== undefined) {
    out[lower(account)] = { ...(out[lower(account)] ?? {}), balance: numberToHex(BigInt(acc.eth)) };
  }

  for (const [token, amount] of Object.entries(acc.tokens)) {
    const w = slotWrite(state.slots[slotKey('balance', token, account)], BigInt(amount));
    if (w) add(token, w[0], w[1]);
  }

  for (const [token, spenders] of Object.entries(acc.allowances)) {
    for (const [spender, amount] of Object.entries(spenders)) {
      const w = slotWrite(state.slots[slotKey('allowance', token, account, spender)], BigInt(amount));
      if (w) add(token, w[0], w[1]);
    }
  }

  // Contracts deployed in practice exist only here: their code and storage.
  for (const [address, c] of Object.entries(state.contracts ?? {})) {
    const key = lower(address);
    out[key] = { ...(out[key] ?? {}), code: c.code, state: { ...c.storage } };
    delete out[key].stateDiff;
  }

  for (const [token, spenders] of Object.entries(acc.permit2)) {
    for (const [spender, a] of Object.entries(spenders)) {
      const slot = state.slots[slotKey('permit2', token, account, spender)];
      if (typeof slot === 'string') add(PERMIT2_ADDRESS, slot, packPermit2(BigInt(a.amount), BigInt(a.expiration), BigInt(a.nonce)));
    }
  }
  return out;
}

/**
 * Merge practice overrides with overrides a caller passed to eth_call. The
 * caller's values win field by field; a caller's full `state` replacement
 * drops ours for that address.
 */
export function mergeOverrides(practice: Overrides, caller: unknown): Overrides {
  if (!caller || typeof caller !== 'object') return practice;
  const out: Overrides = {};
  for (const [k, v] of Object.entries(practice)) out[lower(k)] = { ...v, stateDiff: v.stateDiff ? { ...v.stateDiff } : undefined };
  for (const [addr, raw] of Object.entries(caller as Record<string, Record<string, unknown>>)) {
    const key = lower(addr);
    const theirs = raw ?? {};
    const ours = out[key] ?? {};
    const merged: Record<string, unknown> = { ...ours, ...theirs };
    if (theirs.state) {
      delete merged.stateDiff;
    } else if (ours.stateDiff || theirs.stateDiff) {
      merged.stateDiff = { ...(ours.stateDiff ?? {}), ...((theirs.stateDiff as Record<string, Hex>) ?? {}) };
    }
    out[key] = merged as Overrides[string];
  }
  for (const v of Object.values(out)) if (v.stateDiff === undefined) delete v.stateDiff;
  return out;
}
