// Small helpers for the witness pages: the browser wallet (EIP-1193), reads
// from Robinhood Chain, ABI encoding for the few calls we make, and the
// public witness API. No libraries, so the CSP stays strict.

export const CHAIN_ID = 4663;
export const RPC = 'https://rpc.mainnet.chain.robinhood.com';
export const EXPLORER = 'https://robinhoodchain.blockscout.com';

const CHAIN_PARAMS = {
  chainId: '0x1237',
  chainName: 'Robinhood Chain',
  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: [RPC],
  blockExplorerUrls: [EXPLORER],
};

// ---------- formatting ----------

export const isAddress = (s) => typeof s === 'string' && /^0x[0-9a-fA-F]{40}$/.test(s);
export const short = (a) => (a ? `${a.slice(0, 6)}...${a.slice(-4)}` : '');

export function formatUnits(value, decimals, max = 4) {
  const v = BigInt(value);
  const neg = v < 0n;
  const abs = neg ? -v : v;
  const base = 10n ** BigInt(decimals);
  const whole = abs / base;
  let frac = (abs % base).toString().padStart(decimals, '0').slice(0, max).replace(/0+$/, '');
  if (!frac && whole === 0n && abs > 0n) return `${neg ? '-' : ''}<0.${'0'.repeat(Math.max(max - 1, 0))}1`;
  return `${neg ? '-' : ''}${whole.toLocaleString('en-US')}${frac ? `.${frac}` : ''}`;
}

export function parseUnits(text, decimals) {
  const s = String(text).trim();
  if (!/^\d+(\.\d+)?$/.test(s)) throw new Error('Enter a number, for example 250 or 12.5.');
  const [w, f = ''] = s.split('.');
  if (f.length > decimals) throw new Error(`Use at most ${decimals} decimal places.`);
  return BigInt(w) * 10n ** BigInt(decimals) + BigInt((f + '0'.repeat(decimals)).slice(0, decimals) || '0');
}

export function when(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

// ---------- ABI encoding ----------

const word = (hex) => hex.replace(/^0x/, '').padStart(64, '0');
export const encAddress = (a) => word(a.toLowerCase());
export const encUint = (v) => word(BigInt(v).toString(16));

export function call(selector, ...words) {
  return `0x${selector.replace(/^0x/, '')}${words.join('')}`;
}

export const SEL = {
  approve: '095ea7b3',
  allowance: 'dd62ed3e',
  balanceOf: '70a08231',
  decimals: '313ce567',
  symbol: '95d89b41',
  deposit: '47e7ef24',
  credits: 'fe5ff468',
  withdrawAmount: '4f420151',
  withdrawAt: '75cbda24',
  requestWithdraw: '745400c9',
  withdraw: '3ccfd60b',
};

export function decodeString(hex) {
  const h = hex.replace(/^0x/, '');
  if (h.length < 128) return '';
  const len = Number(BigInt(`0x${h.slice(64, 128)}`));
  const bytes = h.slice(128, 128 + len * 2);
  return new TextDecoder().decode(new Uint8Array(bytes.match(/../g)?.map((b) => parseInt(b, 16)) ?? []));
}

// ---------- chain reads ----------

let rid = 1;
export async function rpc(method, params = []) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(RPC, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: rid++, method, params }),
    });
    if (res.status === 429 && attempt < 3) {
      await new Promise((r) => setTimeout(r, 400 * 2 ** attempt));
      continue;
    }
    if (!res.ok) throw new Error(`Robinhood Chain RPC answered HTTP ${res.status}.`);
    const body = await res.json();
    if (body.error) throw new Error(body.error.message);
    return body.result;
  }
}

export const read = (to, data) => rpc('eth_call', [{ to, data }, 'latest']);
export const readUint = async (to, data) => BigInt(await read(to, data));

export async function tokenInfo(token) {
  const [d, s] = await Promise.all([read(token, call(SEL.decimals)), read(token, call(SEL.symbol))]);
  return { decimals: Number(BigInt(d)), symbol: decodeString(s) || 'token' };
}

export async function waitForReceipt(hash, onTick) {
  for (let i = 0; i < 120; i++) {
    const r = await rpc('eth_getTransactionReceipt', [hash]).catch(() => null);
    if (r) {
      if (r.status !== '0x1') throw new Error('The transaction failed on chain.');
      return r;
    }
    onTick?.(i);
    await new Promise((res) => setTimeout(res, 1500));
  }
  throw new Error('The transaction was not confirmed in time. Check it on the explorer.');
}

// ---------- browser wallet ----------

export function hasWallet() {
  return typeof window !== 'undefined' && !!window.ethereum;
}

export async function connect() {
  if (!hasWallet()) throw new Error('No browser wallet found. Open this page in a wallet browser or install a wallet extension.');
  const [account] = await window.ethereum.request({ method: 'eth_requestAccounts' });
  if (!account) throw new Error('The wallet did not share an account.');
  await ensureChain();
  return account;
}

export async function ensureChain() {
  const current = await window.ethereum.request({ method: 'eth_chainId' });
  if (Number(current) === CHAIN_ID) return;
  try {
    await window.ethereum.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: CHAIN_PARAMS.chainId }] });
  } catch (err) {
    if (err?.code === 4902 || /unrecognized|not been added|unknown chain/i.test(err?.message ?? '')) {
      await window.ethereum.request({ method: 'wallet_addEthereumChain', params: [CHAIN_PARAMS] });
    } else {
      throw new Error('Switch your wallet to Robinhood Chain to continue.');
    }
  }
}

export async function sendTx(from, tx) {
  await ensureChain();
  return window.ethereum.request({ method: 'eth_sendTransaction', params: [{ from, ...tx }] });
}

export async function signMessage(account, message) {
  const hex = `0x${Array.from(new TextEncoder().encode(message), (b) => b.toString(16).padStart(2, '0')).join('')}`;
  return window.ethereum.request({ method: 'personal_sign', params: [hex, account] });
}

export function walletError(err) {
  if (err?.code === 4001 || /rejected|denied|cancel/i.test(err?.message ?? '')) return 'You cancelled in your wallet. Nothing was sent.';
  return err?.message?.split('\n')[0] ?? 'Something went wrong.';
}

// ---------- witness API ----------

export async function api(path, init) {
  const res = await fetch(path, init);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error ?? `The witness server answered HTTP ${res.status}.`);
  return body;
}

export const witnessConfig = () => api('/api/witness/config');
