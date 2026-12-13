// A throwaway practice wallet: fresh address, practice money, state held in
// memory only. Stuntman's scheduled project runs and bad-day scenarios use one,
// so they never touch anyone's practice record or witnessed takes.
import { getAddress, keccak256, toHex, type Hex } from 'viem';
import type { StuntmanConfig } from './config.js';
import { createEngine, fund } from './engine.js';
import { practiceActions } from './practice.js';
import { engineCall } from './proxy.js';
import { PRESETS, type Stress } from './stress.js';
import { withMemoryStore, type MemoryStore } from './store.js';
import { USDG } from './swap.js';
import type { Practice, Scenario } from './test-runner.js';

export interface SandboxOptions {
  stress?: Scenario;
  block?: string;
  /** Practice money to start with, in whole units. */
  eth?: string;
  usdg?: string;
}

export async function sandboxPractice(rpcUrl: string, chainId: number, opts: SandboxOptions = {}): Promise<Practice> {
  const account = getAddress(`0x${keccak256(toHex(`stuntman sandbox ${Date.now()} ${Math.random()}`)).slice(26)}`) as Hex;
  const stress: Stress | undefined = opts.stress ? PRESETS[opts.stress] : undefined;
  const cfg: StuntmanConfig = { version: 1, rpcUrl, chainId, account, mode: 'shadow', createdAt: new Date().toISOString(), ...(stress ? { stress } : {}) };
  const mem: MemoryStore = { state: null, takes: [], byHash: new Map(), added: [] };
  const inside = <T>(fn: () => Promise<T>) => withMemoryStore(mem, fn);
  const engine = await createEngine(cfg, undefined, opts.block ? { block: opts.block } : {});
  const direct = engineCall(engine);
  const call = <T,>(method: string, params: unknown[] = []) => inside(() => direct<T>(method, params));
  await inside(async () => {
    await fund(engine, 'ETH', BigInt(Math.round(Number(opts.eth ?? '1') * 1e6)) * 10n ** 12n);
    const decimals = Number(BigInt(await engine.rpc.request<Hex>('eth_call', [{ to: USDG, data: '0x313ce567' }, 'latest'])));
    await fund(engine, USDG as Hex, BigInt(Math.round(Number(opts.usdg ?? '1000') * 100)) * 10n ** BigInt(decimals - 2));
  });
  const actions = practiceActions('local', call);
  return {
    call,
    account,
    chainId,
    witnessed: false,
    send: (to, data, value) => actions.send(to, data, value),
    swap: (from, to, amount, slippage) => actions.swap(from, to, amount, slippage),
  };
}

export const describeSandbox = (opts: SandboxOptions) => `a fresh practice wallet with ${opts.eth ?? '1'} ETH and ${opts.usdg ?? '1000'} USDG${opts.stress ? ` on a ${opts.stress} day` : ''}${opts.block ? ` at block ${BigInt(opts.block).toString()}` : ''}`;
