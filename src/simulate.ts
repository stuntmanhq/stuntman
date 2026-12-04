// Runs one agent transaction against live chain state, without broadcasting it.
// Three backends, best first:
//   simulateV1  eth_simulateV1 (logs, native transfers, post-state reads)
//   debug       debug_traceCall with callTracer (logs, native transfers)
//   compat      eth_call with the StuntmanExecutor placed at the agent address

import { decodeFunctionResult, encodeFunctionData, numberToHex, parseAbi, type Hex } from 'viem';
import { RpcClient } from './rpc.js';
import { EXECUTOR_RUNTIME } from './executor.generated.js';
import { NATIVE_TRANSFER_ADDRESS, TOPICS, lower, topicToAddress } from './chain.js';
import type { TakeLog } from './store.js';

export type Overrides = Record<string, { balance?: Hex; nonce?: Hex; code?: Hex; stateDiff?: Record<string, Hex>; state?: Record<string, Hex> }>;

export interface SimCall {
  from: Hex;
  to: Hex;
  data: Hex;
  value: bigint;
  gas?: bigint;
}

export interface NativeMove {
  from: Hex;
  to: Hex;
  value: bigint;
}

export interface CallOutcome {
  success: boolean;
  returnData: Hex;
  gasUsed: bigint;
  logs: TakeLog[];
  nativeMoves: NativeMove[];
  error?: string;
}

/** Address with a tiny contract that returns BALANCE(address in calldata). */
export const BALANCE_READER = '0x5354554e544d414e000000000000000000000ba1' as const;
const BALANCE_READER_CODE = '0x6000353160005260206000f3' as const;

function hex(v: bigint): Hex {
  return numberToHex(v);
}

function callObject(c: SimCall): Record<string, unknown> {
  const o: Record<string, unknown> = { from: c.from, to: c.to, data: c.data, value: hex(c.value) };
  if (c.gas !== undefined) o.gas = hex(c.gas);
  return o;
}

type SimV1Call = {
  status?: string;
  returnData?: string;
  gasUsed?: string;
  logs?: Array<{ address: string; topics: string[]; data: string }>;
  error?: { code?: number; message?: string; data?: string };
};

function splitNative(logs: TakeLog[]): { logs: TakeLog[]; nativeMoves: NativeMove[] } {
  const out: TakeLog[] = [];
  const moves: NativeMove[] = [];
  for (const log of logs) {
    if (lower(log.address) === NATIVE_TRANSFER_ADDRESS && log.topics[0]?.toLowerCase() === TOPICS.transfer && log.topics.length === 3) {
      moves.push({ from: topicToAddress(log.topics[1]), to: topicToAddress(log.topics[2]), value: BigInt(log.data === '0x' ? 0 : log.data) });
    } else {
      out.push(log);
    }
  }
  return { logs: out, nativeMoves: moves };
}

/** Simulate a sequence of calls in one block; call N sees call N-1's state. */
export async function simulateV1(rpc: RpcClient, calls: SimCall[], overrides: Overrides): Promise<CallOutcome[]> {
  const merged: Overrides = { ...overrides, [BALANCE_READER]: { code: BALANCE_READER_CODE } };
  const res = await rpc.request<Array<{ calls: SimV1Call[] }>>('eth_simulateV1', [
    {
      blockStateCalls: [{ stateOverrides: merged, calls: calls.map(callObject) }],
      validation: false,
      traceTransfers: true,
    },
    'latest',
  ]);
  const block = Array.isArray(res) ? res[0] : undefined;
  if (!block || !Array.isArray(block.calls)) {
    throw new Error('eth_simulateV1 returned an unexpected shape');
  }
  return block.calls.map((c) => {
    const rawLogs: TakeLog[] = (c.logs ?? []).map((l) => ({ address: l.address as Hex, topics: l.topics as Hex[], data: l.data as Hex }));
    const { logs, nativeMoves } = splitNative(rawLogs);
    const success = c.status === '0x1';
    return {
      success,
      // Nitro returns empty returnData for a revert and puts the reason in error.
      returnData: ((c.returnData && c.returnData !== '0x' ? c.returnData : c.error?.data) ?? '0x') as Hex,
      gasUsed: c.gasUsed ? BigInt(c.gasUsed) : 0n,
      logs: success ? logs : [],
      nativeMoves: success ? nativeMoves : [],
      error: success ? undefined : c.error?.message,
    };
  });
}

/** A call that reads the ETH balance of `who` through BALANCE_READER. */
export function ethBalanceRead(from: Hex, who: Hex): SimCall {
  return { from, to: BALANCE_READER, data: (`0x${who.slice(2).toLowerCase().padStart(64, '0')}`) as Hex, value: 0n };
}

type Frame = {
  type?: string;
  from?: string;
  to?: string;
  value?: string;
  gasUsed?: string;
  output?: string;
  error?: string;
  revertReason?: string;
  calls?: Frame[];
  logs?: Array<{ address: string; topics: string[]; data: string }>;
};

export async function debugTrace(rpc: RpcClient, call: SimCall, overrides: Overrides): Promise<CallOutcome> {
  const frame = await rpc.request<Frame>('debug_traceCall', [
    callObject(call),
    'latest',
    { tracer: 'callTracer', tracerConfig: { withLog: true }, stateOverrides: overrides },
  ]);
  const logs: TakeLog[] = [];
  const nativeMoves: NativeMove[] = [];
  const walk = (f: Frame) => {
    if (f.error) return; // reverted frames leave no logs and move no value
    const type = (f.type ?? '').toUpperCase();
    const value = f.value ? BigInt(f.value) : 0n;
    if (value > 0n && f.from && f.to && (type === 'CALL' || type === 'CREATE' || type === 'CREATE2' || type === 'SELFDESTRUCT')) {
      nativeMoves.push({ from: f.from as Hex, to: f.to as Hex, value });
    }
    for (const l of f.logs ?? []) logs.push({ address: l.address as Hex, topics: l.topics as Hex[], data: l.data as Hex });
    for (const child of f.calls ?? []) walk(child);
  };
  const success = !frame.error;
  if (success) walk(frame);
  return {
    success,
    returnData: (frame.output as Hex) ?? '0x',
    gasUsed: frame.gasUsed ? BigInt(frame.gasUsed) : 0n,
    logs,
    nativeMoves,
    error: frame.error ? frame.revertReason ? `${frame.error}: ${frame.revertReason}` : frame.error : undefined,
  };
}

const EXECUTOR_ABI = parseAbi([
  'function run(address target, uint256 value, bytes data, address[] readTargets, bytes[] readData) returns (bool ok, bytes ret, uint256 gasUsed, uint256 ethAfter, bool[] readOk, bytes[] readOut)',
]);

export interface CompatOutcome {
  success: boolean;
  returnData: Hex;
  gasUsed: bigint;
  ethAfter: bigint;
  /** One outcome per entry of `reads`, taken right after the transaction ran. */
  reads: CallOutcome[];
}

/**
 * Compatibility mode: place StuntmanExecutor at the agent's address with a
 * state override, make the agent's call from there, then run `reads` as static
 * calls inside the same eth_call so they see the post-transaction state.
 */
export async function compatRun(
  rpc: RpcClient,
  call: SimCall,
  overrides: Overrides,
  ethBefore: bigint,
  reads: SimCall[],
): Promise<CompatOutcome> {
  const agent = lower(call.from);
  const merged: Overrides = { ...overrides };
  const existing = Object.entries(merged).find(([k]) => lower(k) === agent);
  const base = existing ? existing[1] : {};
  if (existing) delete merged[existing[0]];
  merged[call.from] = { ...base, code: EXECUTOR_RUNTIME, balance: hex(ethBefore) };

  const data = encodeFunctionData({
    abi: EXECUTOR_ABI,
    functionName: 'run',
    args: [call.to, call.value, call.data, reads.map((r) => r.to), reads.map((r) => r.data)],
  });
  const tx: Record<string, unknown> = { from: call.from, to: call.from, data };
  const ret = await rpc.request<Hex>('eth_call', [tx, 'latest', merged]);
  const [ok, out, gasUsed, ethAfter, readOk, readOut] = decodeFunctionResult({
    abi: EXECUTOR_ABI,
    functionName: 'run',
    data: ret,
  }) as [boolean, Hex, bigint, bigint, readonly boolean[], readonly Hex[]];
  return {
    success: ok,
    returnData: out,
    gasUsed,
    ethAfter,
    reads: reads.map((_, i) => ({ success: readOk[i], returnData: readOut[i], gasUsed: 0n, logs: [], nativeMoves: [] })),
  };
}

/** Run read-only calls against current state (with overrides) in one batch. */
export async function readNow(rpc: RpcClient, calls: SimCall[], overrides: Overrides): Promise<CallOutcome[]> {
  const results = await rpc.batch(
    calls.map((c) => ({ method: 'eth_call', params: [{ from: c.from, to: c.to, data: c.data }, 'latest', overrides] })),
  );
  return results.map((r) =>
    r instanceof Error || typeof r !== 'string'
      ? { success: false, returnData: '0x' as Hex, gasUsed: 0n, logs: [], nativeMoves: [] }
      : { success: true, returnData: r as Hex, gasUsed: 0n, logs: [], nativeMoves: [] },
  );
}
