// Witness mode on the agent's side: the CLI and MCP tools send through the
// agent's hosted witness endpoint instead of simulating locally.
import { privateKeyToAccount } from 'viem/accounts';
import type { StuntmanConfig } from './config.js';
import type { Take } from './store.js';

export const DEFAULT_WITNESS_URL = 'https://stuntmanhq.xyz';

export function witnessBase(): string {
  return (process.env.STUNTMAN_WITNESS_URL || DEFAULT_WITNESS_URL).replace(/\/$/, '');
}

export class RemoteError extends Error {
  constructor(
    public code: number,
    message: string,
  ) {
    super(message);
  }
}

let nextId = 1;

/** One JSON-RPC call to the witness endpoint. */
export async function remoteCall<T>(endpoint: string, method: string, params: unknown[] = []): Promise<T> {
  let res: Response;
  try {
    res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, params }),
      signal: AbortSignal.timeout(90_000),
    });
  } catch (err) {
    throw new RemoteError(-32603, `Could not reach the witness at ${new URL(endpoint).host}: ${(err as Error).message}`);
  }
  const body = (await res.json().catch(() => null)) as { result?: T; error?: { code: number; message: string } } | null;
  if (!body) throw new RemoteError(-32603, `The witness answered HTTP ${res.status}.`);
  if (body.error) throw new RemoteError(body.error.code, body.error.message);
  return body.result as T;
}

export async function remoteTakes(endpoint: string, limit = 50): Promise<Take[]> {
  return remoteCall<Take[]>(endpoint, 'stuntman_takes', [limit]);
}

/** The take a send just made: the newest take with that hash. */
export async function remoteTake(endpoint: string, hash: string): Promise<Take | undefined> {
  return (await remoteTakes(endpoint, 5)).find((t) => t.txHash.toLowerCase() === hash.toLowerCase());
}

/** Register the practice account for witnessed practice. Needs the practice key. */
export async function registerWitness(cfg: StuntmanConfig): Promise<{ account: string; endpoint: string }> {
  if (!cfg.practiceKey) {
    throw new Error(
      `Witnessed practice needs an account that can sign. Your account ${cfg.account} is your own wallet, so sign up with it at ${witnessBase()}/witness, or run "stuntman init --new" for a practice key.`,
    );
  }
  const signer = privateKeyToAccount(cfg.practiceKey);
  const issued = new Date().toISOString();
  const message = `Stuntman witness\nAccount: ${signer.address}\nIssued: ${issued}`;
  const signature = await signer.signMessage({ message });
  let res: Response;
  try {
    res = await fetch(`${witnessBase()}/api/witness/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ account: signer.address, issued, signature }),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (err) {
    throw new Error(`Could not reach ${witnessBase()}: ${(err as Error).message}`);
  }
  const body = (await res.json().catch(() => ({}))) as { endpoint?: string; account?: string; error?: string };
  if (!res.ok || !body.endpoint) throw new Error(body.error ?? `The witness answered HTTP ${res.status}.`);
  return { account: signer.address, endpoint: body.endpoint };
}
