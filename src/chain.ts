// Small helpers for encoding calls, reading tokens and formatting amounts.

import {
  encodeFunctionData,
  decodeFunctionResult,
  formatUnits,
  getAddress,
  hexToString,
  isAddress,
  numberToHex,
  pad,
  parseAbi,
  type Hex,
} from 'viem';
import { RpcClient, RpcError } from './rpc.js';
import type { TokenInfo } from './store.js';

export const ERC20_ABI = parseAbi([
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address,address) view returns (uint256)',
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)',
]);

const SYMBOL_BYTES32_ABI = parseAbi(['function symbol() view returns (bytes32)']);

export const PERMIT2_ADDRESS = '0x000000000022d473030f116ddee9f6b43ac78ba3' as const;

export const PERMIT2_ABI = parseAbi([
  'function allowance(address,address,address) view returns (uint160 amount, uint48 expiration, uint48 nonce)',
]);

/** Pseudo-address used by eth_simulateV1 traceTransfers for native ETH movements. */
export const NATIVE_TRANSFER_ADDRESS = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee' as const;

export const TOPICS = {
  transfer: '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',
  approval: '0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925',
  wethDeposit: '0xe1fffcc4923d04b559f4d29a8bfc6cda04eb5b0d3c460751c2402c5c5cc9109c',
  wethWithdrawal: '0x7fcf532c15f0a6db0bd6d0e038bea71d30d808c7d98cb3bf7268a95bf5081b65',
  // Permit2: Approval(address indexed owner, address indexed token, address indexed spender, uint160 amount, uint48 expiration)
  permit2Approval: '0xda9fa7c1b00402c17d0161b249b1ab8bbec047c5a52207b9c112deffd817036b',
  // Permit2: Permit(address indexed owner, address indexed token, address indexed spender, uint160 amount, uint48 expiration, uint48 nonce)
  permit2Permit: '0xc6a377bfc4eb120024a8ac08eef205be16b817020812c73223e81d1bdb9708ec',
  // Permit2: Lockdown(address indexed owner, address token, address spender)
  permit2Lockdown: '0x89b1add15eff56b3dfe299ad94e01f2b52fbcb80ae1a3baea6ae8c04cb2b98a4',
} as const;

export function lower(addr: string): string {
  return addr.toLowerCase();
}

export function checksum(addr: string): Hex {
  return getAddress(addr) as Hex;
}

export function isAddr(value: unknown): value is Hex {
  return typeof value === 'string' && isAddress(value, { strict: false });
}

export function word(value: bigint): Hex {
  return pad(numberToHex(value), { size: 32 });
}

export function topicToAddress(topic: string): Hex {
  return checksum(`0x${topic.slice(-40)}`);
}

export function shortAddr(addr: string): string {
  return `${addr.slice(0, 6)}...${addr.slice(-4)}`;
}

/** Format base units as a short human number, trimming trailing zeros. */
export function fmt(amount: bigint, decimals: number, maxFraction = 6): string {
  const negative = amount < 0n;
  const raw = formatUnits(negative ? -amount : amount, decimals);
  const [int, frac = ''] = raw.split('.');
  const intWithCommas = int.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  let trimmed = frac.slice(0, maxFraction).replace(/0+$/, '');
  if (!trimmed && frac && /[1-9]/.test(frac) && int === '0') {
    // Tiny amounts would otherwise print as 0.
    trimmed = frac.replace(/0+$/, '').slice(0, Math.max(maxFraction, frac.search(/[1-9]/) + 2));
  }
  return `${negative ? '-' : ''}${intWithCommas}${trimmed ? `.${trimmed}` : ''}`;
}

export async function callReturn(
  rpc: RpcClient,
  to: string,
  data: Hex,
  overrides?: Record<string, unknown>,
  from?: string,
): Promise<Hex> {
  const tx: Record<string, unknown> = { to, data };
  if (from) tx.from = from;
  const params: unknown[] = [tx, 'latest'];
  if (overrides && Object.keys(overrides).length) params.push(overrides);
  return rpc.request<Hex>('eth_call', params);
}

export async function readBalanceOf(
  rpc: RpcClient,
  token: string,
  holder: string,
  overrides?: Record<string, unknown>,
): Promise<bigint | null> {
  try {
    const data = encodeFunctionData({ abi: ERC20_ABI, functionName: 'balanceOf', args: [checksum(holder)] });
    const ret = await callReturn(rpc, token, data, overrides);
    if (!ret || ret === '0x') return null;
    return decodeFunctionResult({ abi: ERC20_ABI, functionName: 'balanceOf', data: ret }) as bigint;
  } catch {
    return null;
  }
}

export async function readAllowance(
  rpc: RpcClient,
  token: string,
  owner: string,
  spender: string,
  overrides?: Record<string, unknown>,
): Promise<bigint | null> {
  try {
    const data = encodeFunctionData({ abi: ERC20_ABI, functionName: 'allowance', args: [checksum(owner), checksum(spender)] });
    const ret = await callReturn(rpc, token, data, overrides);
    if (!ret || ret === '0x') return null;
    return decodeFunctionResult({ abi: ERC20_ABI, functionName: 'allowance', data: ret }) as bigint;
  } catch {
    return null;
  }
}

export async function readPermit2Allowance(
  rpc: RpcClient,
  owner: string,
  token: string,
  spender: string,
  overrides?: Record<string, unknown>,
): Promise<{ amount: bigint; expiration: number; nonce: number } | null> {
  try {
    const data = encodeFunctionData({
      abi: PERMIT2_ABI,
      functionName: 'allowance',
      args: [checksum(owner), checksum(token), checksum(spender)],
    });
    const ret = await callReturn(rpc, PERMIT2_ADDRESS, data, overrides);
    if (!ret || ret === '0x') return null;
    const [amount, expiration, nonce] = decodeFunctionResult({ abi: PERMIT2_ABI, functionName: 'allowance', data: ret }) as [
      bigint,
      number,
      number,
    ];
    return { amount, expiration: Number(expiration), nonce: Number(nonce) };
  } catch {
    return null;
  }
}

export async function readTokenInfo(rpc: RpcClient, token: string): Promise<TokenInfo> {
  const address = checksum(token);
  const decimalsData = encodeFunctionData({ abi: ERC20_ABI, functionName: 'decimals' });
  const symbolData = encodeFunctionData({ abi: ERC20_ABI, functionName: 'symbol' });
  const [decRes, symRes] = await rpc.batch([
    { method: 'eth_call', params: [{ to: address, data: decimalsData }, 'latest'] },
    { method: 'eth_call', params: [{ to: address, data: symbolData }, 'latest'] },
  ]);

  let decimals = 18;
  let erc20 = false;
  if (!(decRes instanceof RpcError) && typeof decRes === 'string' && decRes.length >= 66) {
    try {
      decimals = Number(decodeFunctionResult({ abi: ERC20_ABI, functionName: 'decimals', data: decRes as Hex }));
      erc20 = true;
    } catch {
      // keep default
    }
  }

  let symbol = shortAddr(address);
  if (!(symRes instanceof RpcError) && typeof symRes === 'string' && symRes.length >= 66) {
    try {
      symbol = decodeFunctionResult({ abi: ERC20_ABI, functionName: 'symbol', data: symRes as Hex }) as string;
    } catch {
      try {
        const b32 = decodeFunctionResult({ abi: SYMBOL_BYTES32_ABI, functionName: 'symbol', data: symRes as Hex }) as Hex;
        symbol = hexToString(b32, { size: 32 }).replace(/\u0000+$/, '');
      } catch {
        // keep short address
      }
    }
  }
  symbol = symbol.replace(/[^\x20-\x7e]/g, '').trim().slice(0, 24) || shortAddr(address);
  return { address, symbol, decimals, erc20 };
}

export function revertReason(returnData: string | undefined): string | undefined {
  if (!returnData || returnData === '0x') return undefined;
  const sel = returnData.slice(0, 10).toLowerCase();
  try {
    if (sel === '0x08c379a0') {
      const decoded = decodeFunctionResult({
        abi: parseAbi(['function Error(string) view returns (string)']),
        functionName: 'Error',
        data: (`0x${returnData.slice(10)}`) as Hex,
      }) as string;
      return decoded;
    }
    if (sel === '0x4e487b71') {
      const code = BigInt(`0x${returnData.slice(10, 74)}`);
      const panics: Record<string, string> = {
        '1': 'assertion failed',
        '17': 'arithmetic overflow or underflow',
        '18': 'division by zero',
        '33': 'invalid enum value',
        '34': 'bad storage encoding',
        '49': 'pop on empty array',
        '50': 'array index out of bounds',
        '65': 'out of memory',
        '81': 'call to an uninitialised function',
      };
      return `panic: ${panics[code.toString()] ?? `code 0x${code.toString(16)}`}`;
    }
  } catch {
    // fall through to selector
  }
  return `custom error ${sel}`;
}
