// Bull Streams on Robinhood Chain: the payment rail Attesta GPU rentals run on.
// The contracts are not verified on an explorer; the selector, the word layout
// of createStream and the StreamCreated event below match what Attesta checks
// against live Bull responses and logs.

import { lower } from './chain.js';
import type { Take, TakeLog } from './store.js';

export const BULL_STREAMS = '0x80ad26c36aacfc4b846b8b81aa2c7acc762f9e39';
export const USDG = '0x5fc5360d0400a0fd4f2af552add042d716f1d168';
export const USDG_DECIMALS = 6;
export const CREATE_STREAM = '0x7257808e';
export const STREAM_CREATED = '0x11329d7d55d43657768c9720255d640f43a18c79f1564b25e33492456fe95cc8';

const word = (data: string, i: number) => data.slice(10 + i * 64, 10 + (i + 1) * 64);
const wordAddr = (data: string, i: number) => `0x${word(data, i).slice(24)}`;
const wordInt = (data: string, i: number) => BigInt(`0x${word(data, i) || '0'}`);

export interface CreateStreamCall {
  payee: string;
  arbiter: string;
  asset: string;
  amount: bigint;
  durationSeconds: number;
  feeWei: bigint;
}

/** createStream calldata on Bull Streams, or null for any other call. */
export function decodeCreateStream(to: string | null | undefined, data: string): CreateStreamCall | null {
  if (!to || lower(to) !== BULL_STREAMS || !data.toLowerCase().startsWith(CREATE_STREAM) || data.length < 10 + 8 * 64) return null;
  return {
    payee: wordAddr(data, 0),
    arbiter: wordAddr(data, 1),
    asset: wordAddr(data, 2),
    amount: wordInt(data, 3),
    durationSeconds: Number(wordInt(data, 5)),
    feeWei: wordInt(data, 7),
  };
}

export interface CreatedStream {
  id: string;
  payer: string;
  payee: string;
  arbiter: string;
  asset: string;
  amount: bigint;
  start: number;
  end: number;
}

/** The StreamCreated events in a set of logs. */
export function streamsCreated(logs: TakeLog[]): CreatedStream[] {
  const out: CreatedStream[] = [];
  for (const l of logs) {
    if (lower(l.address) !== BULL_STREAMS || l.topics[0]?.toLowerCase() !== STREAM_CREATED || l.topics.length < 4) continue;
    const d = l.data.slice(2);
    const w = (i: number) => d.slice(i * 64, (i + 1) * 64);
    out.push({
      id: BigInt(l.topics[1]).toString(),
      payer: `0x${l.topics[2].slice(26)}`,
      payee: `0x${l.topics[3].slice(26)}`,
      arbiter: `0x${w(0).slice(24)}`,
      asset: `0x${w(1).slice(24)}`,
      amount: BigInt(`0x${w(2) || '0'}`),
      start: Number(BigInt(`0x${w(3) || '0'}`)),
      end: Number(BigInt(`0x${w(4) || '0'}`)),
    });
  }
  return out;
}

/** Whole USDG from 6-decimal units, without trailing zeros. */
export function usdg(raw: bigint): string {
  const neg = raw < 0n;
  const v = neg ? -raw : raw;
  const whole = v / 10n ** 6n;
  const frac = (v % 10n ** 6n).toString().padStart(6, '0').replace(/0+$/, '');
  return `${neg ? '-' : ''}${whole}${frac ? `.${frac}` : ''}`;
}

/** 6-decimal units from a whole USDG amount such as "12.5". */
export function usdgRaw(whole: string | number): bigint {
  const s = String(whole).trim();
  if (!/^\d+(\.\d{1,6})?$/.test(s)) throw new Error(`${s} is not a USDG amount`);
  const [w, f = ''] = s.split('.');
  return BigInt(w) * 10n ** 6n + BigInt(f.padEnd(6, '0'));
}

function minutes(seconds: number): string {
  if (seconds % 3600 === 0) return `${seconds / 3600} h`;
  if (seconds % 60 === 0) return `${seconds / 60} min`;
  return `${seconds} s`;
}

/** Names for payees Stuntman knows, such as the stand-ins its Attesta practice API uses. */
const names = new Map<string, string>();
export function nameAddress(address: string, name: string): void {
  names.set(lower(address), name);
}
export function knownName(address: string): string | undefined {
  if (lower(address) === BULL_STREAMS) return 'Bull Streams';
  const named = names.get(lower(address));
  if (named) return named;
  // Stand-in payees from Stuntman's Attesta practice API all start with "STUNTMAN".
  if (lower(address).startsWith('0x5354554e544d414e')) return 'an Attesta GPU provider (practice)';
  return undefined;
}

/** A plain-words summary for a filled take that opened a Bull stream. */
export function describeBullTake(take: Pick<Take, 'request' | 'logs' | 'status'>): string | null {
  if (take.status !== 'filled') return null;
  const call = decodeCreateStream(take.request.to, take.request.data);
  if (!call) return null;
  const created = streamsCreated(take.logs)[0];
  const asset = lower(call.asset) === USDG ? `${usdg(call.amount)} USDG` : `${call.amount} units of ${call.asset}`;
  const payee = knownName(call.payee) ?? `${call.payee.slice(0, 6)}…${call.payee.slice(-4)}`;
  return `Opened a ${asset} Bull stream to ${payee} over ${minutes(call.durationSeconds)}${created ? ` (stream ${created.id})` : ''}`;
}
