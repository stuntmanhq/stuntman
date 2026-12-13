// Safety assessment of a project's contracts, from on-chain reads anyone can repeat:
// is there code, is the source verified, can the code be replaced, who controls it,
// and which powerful functions the bytecode carries. Rules: stuntman-assess/v1.
import { createPublicClient, getAddress, http, keccak256, type Hex } from 'viem';

export const ASSESS_VERSION = 'stuntman-assess/v1';

export type Severity = 'ok' | 'note' | 'warn' | 'risk';

export interface Finding {
  check: string;
  severity: Severity;
  detail: string;
}

export interface Fingerprint {
  /** keccak-256 of the code that runs (the implementation's, behind a proxy). */
  code: Hex | null;
  implementation: string | null;
  controller: string | null;
}

export interface ContractAssessment {
  address: string;
  findings: Finding[];
  /** The worst severity among the findings. */
  worst: Severity;
  /** What to compare next time, to catch quiet changes. */
  fingerprint?: Fingerprint;
}

/** The chain reads the assessment needs. Replaceable in tests. */
export interface ChainReader {
  code(address: Hex): Promise<Hex | undefined>;
  storage(address: Hex, slot: Hex): Promise<Hex | undefined>;
  call(address: Hex, data: Hex): Promise<Hex | undefined>;
  /** true verified, false not verified, null unknown. */
  verified(address: Hex): Promise<boolean | null>;
  /** Checks a signature by a wallet or a smart account (EIP-1271). */
  verifySignature?(address: Hex, digest: Hex, signature: Hex): Promise<boolean>;
}

const OWNER_SELECTOR = '0x8da5cb5b';

/** Who controls a contract: owner(), else the EIP-1967 proxy admin. Null when nobody does. */
export async function controllerOf(read: ChainReader, address: string): Promise<Hex | null> {
  const a = getAddress(address);
  const raw = await read.call(a, OWNER_SELECTOR).catch(() => undefined);
  const owner = raw && raw.length >= 66 ? slotAddress(raw) : null;
  return owner ?? slotAddress(await read.storage(a, ADMIN_SLOT));
}

const IMPL_SLOT = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';
const ADMIN_SLOT = '0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103';
const BEACON_SLOT = '0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50';
const OWNER = '0x8da5cb5b';

/** Function selectors looked for in the bytecode (PUSH4 <selector>). */
const POWERS: { selectors: string[]; check: string; detail: string }[] = [
  { selectors: ['40c10f19'], check: 'mint', detail: 'Has a mint function: new tokens can be created.' },
  { selectors: ['8456cb59'], check: 'pause', detail: 'Can be paused.' },
  { selectors: ['3659cfe6', '4f1ef286'], check: 'upgrade', detail: 'Has an upgrade function: its code can be replaced.' },
  { selectors: ['f9f92be4', '44337ea1', '0ecb93c0'], check: 'blocklist', detail: 'Has a blocklist function: addresses can be blocked.' },
];
const RANK: Record<Severity, number> = { ok: 0, note: 1, warn: 2, risk: 3 };

const hasSelector = (code: string, sel: string) => code.toLowerCase().includes(`63${sel}`);
const slotAddress = (v: Hex | undefined): Hex | null => {
  if (!v || BigInt(v) === 0n) return null;
  return getAddress(`0x${v.slice(-40)}`);
};

export async function assessContract(read: ChainReader, address: string): Promise<ContractAssessment> {
  const a = getAddress(address);
  const findings: Finding[] = [];
  const code = await read.code(a);
  if (!code || code === '0x') {
    findings.push({ check: 'code', severity: 'risk', detail: 'No contract code at this address.' });
    return { address: a, findings, worst: 'risk', fingerprint: { code: null, implementation: null, controller: null } };
  }
  const verified = await read.verified(a).catch(() => null);
  findings.push(
    verified === true
      ? { check: 'verified', severity: 'ok', detail: 'Source code is verified on the explorer.' }
      : verified === false
        ? { check: 'verified', severity: 'warn', detail: 'Source code is not verified on the explorer.' }
        : { check: 'verified', severity: 'note', detail: 'Could not check source verification this time.' },
  );

  // Proxies: the code that runs lives elsewhere, and whoever holds the admin role can swap it.
  const impl = slotAddress(await read.storage(a, IMPL_SLOT));
  const beacon = slotAddress(await read.storage(a, BEACON_SLOT));
  const proxyAdmin = slotAddress(await read.storage(a, ADMIN_SLOT));
  const logic = impl ?? null;
  const logicCode = logic ? ((await read.code(logic)) ?? '0x') : code;
  const upgradeable = !!(impl || beacon) || POWERS[2].selectors.some((s) => hasSelector(logicCode, s));

  // Who controls it: owner() if it has one, else the proxy admin.
  const ownerRaw = await read.call(a, OWNER).catch(() => undefined);
  const owner = ownerRaw && ownerRaw.length >= 66 ? slotAddress(ownerRaw) : null;
  const controller = owner ?? proxyAdmin;
  let singleKey = false;
  if (ownerRaw && ownerRaw.length >= 66 && !owner) findings.push({ check: 'owner', severity: 'ok', detail: 'Ownership is renounced.' });
  else if (controller) {
    const cc = await read.code(controller);
    singleKey = !cc || cc === '0x';
    findings.push(
      singleKey
        ? { check: 'owner', severity: 'warn', detail: `Controlled by a single wallet (${controller}).` }
        : { check: 'owner', severity: 'note', detail: `Controlled by a contract (${controller}), for example a multisig or timelock.` },
    );
  } else findings.push({ check: 'owner', severity: 'ok', detail: 'No wallet controls this contract.' });

  if (upgradeable) {
    findings.push(
      singleKey
        ? { check: 'upgrade', severity: 'risk', detail: `Upgradeable, and a single wallet can replace its code${logic ? ` (code now at ${logic})` : ''}.` }
        : { check: 'upgrade', severity: 'warn', detail: `Upgradeable: its code can be replaced${logic ? ` (code now at ${logic})` : ''}.` },
    );
  }
  for (const p of POWERS) {
    if (p.check === 'upgrade' || !p.selectors.some((s) => hasSelector(logicCode, s))) continue;
    const severity: Severity = p.check === 'mint' && singleKey ? 'risk' : p.check === 'pause' ? 'note' : 'warn';
    findings.push({ check: p.check, severity, detail: p.check === 'mint' && singleKey ? 'Has a mint function, and a single wallet controls it.' : p.detail });
  }
  const worst = findings.reduce<Severity>((w, f) => (RANK[f.severity] > RANK[w] ? f.severity : w), 'ok');
  return { address: a, findings, worst, fingerprint: { code: keccak256(logicCode as Hex), implementation: logic, controller } };
}

export function chainReader(rpcUrl: string, explorer: string, fetcher: typeof fetch = fetch, blockscoutKey?: string): ChainReader {
  const client = createPublicClient({ transport: http(rpcUrl, { timeout: 15_000 }) });
  return {
    code: (address) => client.getCode({ address }),
    storage: (address, slot) => client.getStorageAt({ address, slot }),
    call: async (address, data) => (await client.call({ to: address, data }).catch(() => ({ data: undefined }))).data,
    verifySignature: (address, digest, signature) => client.verifyMessage({ address, message: { raw: digest }, signature }).catch(() => false),
    async verified(address) {
      // With a Blockscout API key, ask Blockscout's API; otherwise the explorer's own.
      const url = blockscoutKey ? `https://api.blockscout.com/4663/api/v2/smart-contracts/${address}?apikey=${encodeURIComponent(blockscoutKey)}` : `${explorer}/api/v2/smart-contracts/${address}`;
      const res = await fetcher(url, { signal: AbortSignal.timeout(10_000), headers: { accept: 'application/json' } });
      if (res.status === 404) return false;
      if (!res.ok) return null;
      const body = (await res.json().catch(() => null)) as { is_verified?: boolean } | null;
      return body ? !!body.is_verified : null;
    },
  };
}

export const worstOf = (list: { worst: Severity }[]): Severity => list.reduce<Severity>((w, c) => (RANK[c.worst] > RANK[w] ? c.worst : w), 'ok');

export interface ContractChange {
  contract: string;
  what: 'code' | 'implementation' | 'controller';
  from: string | null;
  to: string | null;
  at: string;
}

/** What changed between two assessments of the same contracts. */
export function changesBetween(before: ContractAssessment[], after: ContractAssessment[], at: string): ContractChange[] {
  const out: ContractChange[] = [];
  for (const c of after) {
    const prev = before.find((b) => b.address.toLowerCase() === c.address.toLowerCase())?.fingerprint;
    const now = c.fingerprint;
    if (!prev || !now) continue;
    for (const what of ['code', 'implementation', 'controller'] as const) {
      const a = prev[what]?.toLowerCase() ?? null;
      const b = now[what]?.toLowerCase() ?? null;
      if (a !== b) out.push({ contract: c.address, what, from: prev[what], to: now[what], at });
    }
  }
  return out;
}
