// Detects what the upstream node can do, once per process.

import { RpcClient } from './rpc.js';
import type { Capabilities } from './slots.js';

const PROBE_ADDRESS = '0x5354554e544d414e00000000000000000000c0de';
// PUSH1 1, PUSH1 0, MSTORE, PUSH1 32, PUSH1 0, RETURN  -> returns uint256(1)
const RETURN_ONE = '0x600160005260206000f3';
const ONE = '0x0000000000000000000000000000000000000000000000000000000000000001';

export interface DetectedCapabilities extends Capabilities {
  chainId: number;
  checkedAt: string;
}

const cache = new Map<string, Promise<DetectedCapabilities>>();

export function detectCapabilities(rpc: RpcClient, force?: Partial<Capabilities>): Promise<DetectedCapabilities> {
  const key = rpc.url + JSON.stringify(force ?? {});
  let p = cache.get(key);
  if (!p) {
    p = runDetection(rpc, force);
    cache.set(key, p);
    p.catch(() => cache.delete(key));
  }
  return p;
}

async function runDetection(rpc: RpcClient, force?: Partial<Capabilities>): Promise<DetectedCapabilities> {
  const chainIdHex = await rpc.request<string>('eth_chainId');
  const chainId = Number(BigInt(chainIdHex));

  const [stateOverride, simulateV1, debugTraceCall] = await Promise.all([
    rpc
      .request<string>('eth_call', [{ to: PROBE_ADDRESS, data: '0x' }, 'latest', { [PROBE_ADDRESS]: { code: RETURN_ONE } }])
      .then((r) => r === ONE)
      .catch(() => false),
    rpc
      .request<unknown>('eth_simulateV1', [
        {
          blockStateCalls: [
            {
              stateOverrides: { [PROBE_ADDRESS]: { code: RETURN_ONE } },
              calls: [{ from: '0x0000000000000000000000000000000000000001', to: PROBE_ADDRESS, data: '0x' }],
            },
          ],
          validation: false,
          traceTransfers: true,
        },
        'latest',
      ])
      .then((r) => {
        const calls = Array.isArray(r) ? (r[0] as { calls?: Array<{ status?: string; returnData?: string }> })?.calls : undefined;
        return Array.isArray(calls) && calls[0]?.status === '0x1' && calls[0]?.returnData === ONE;
      })
      .catch(() => false),
    rpc
      .request<unknown>('debug_traceCall', [
        { to: PROBE_ADDRESS, data: '0x' },
        'latest',
        { tracer: 'callTracer', tracerConfig: { withLog: true }, stateOverrides: { [PROBE_ADDRESS]: { code: RETURN_ONE } } },
      ])
      .then((r) => typeof r === 'object' && r !== null && (r as { output?: string }).output === ONE)
      .catch(() => false),
  ]);

  return {
    chainId,
    stateOverride: force?.stateOverride ?? stateOverride,
    simulateV1: force?.simulateV1 ?? simulateV1,
    debugTraceCall: force?.debugTraceCall ?? debugTraceCall,
    checkedAt: new Date().toISOString(),
  };
}

export function describeCapabilities(c: Capabilities): string {
  if (c.simulateV1) return 'full (eth_simulateV1)';
  if (c.debugTraceCall) return 'full (debug_traceCall)';
  if (c.stateOverride) return 'compatibility (eth_call overrides)';
  return 'unsupported';
}
