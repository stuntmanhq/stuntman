// Memoria (memoriaagent.site): signed, shared memory for agents. An option, never
// in the way: when it's on, Stuntman saves the lesson from each bad practice take
// to the agent's Memoria account, in the background, and the agent can recall
// lessons before it trades. Nothing in Stuntman waits on Memoria or needs it.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { stuntmanHome, type StuntmanConfig } from './config.js';
import type { Take } from './store.js';
import { VERSION } from './version.js';

export const MEMORIA_URL = 'https://www.memoriaagent.site/mcp';
const TIMEOUT_MS = 15_000;
/** Lessons about market conditions go stale: they are kept but ranked lower after this. */
const LESSON_DAYS = 30;

export interface MemoriaSettings {
  url: string;
  key: string;
  lessons: boolean;
}

/** Memoria settings from the environment (MEMORIA_API_KEY, MEMORIA_URL) or the config. Null when off. */
export function memoriaSettings(cfg: StuntmanConfig | null): MemoriaSettings | null {
  const key = (process.env.MEMORIA_API_KEY ?? cfg?.memoria?.key ?? '').trim();
  if (!key) return null;
  const url = (process.env.MEMORIA_URL ? `${process.env.MEMORIA_URL.replace(/\/+$/, '').replace(/\/mcp$/, '')}/mcp` : cfg?.memoria?.url) || MEMORIA_URL;
  return { url, key, lessons: cfg?.memoria?.lessons ?? false };
}

export class MemoriaError extends Error {}

/** A small MCP client for Memoria's streamable HTTP endpoint. */
export class MemoriaClient {
  private session: string | null = null;
  private id = 0;

  constructor(
    private url: string,
    private key: string,
    private fetcher: typeof fetch = fetch,
  ) {}

  private async post(body: object): Promise<unknown> {
    const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${this.key}` };
    if (this.session) headers['mcp-session-id'] = this.session;
    let res: Response;
    try {
      res = await this.fetcher(this.url, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (e) {
      throw new MemoriaError(`Could not reach Memoria at ${this.url}: ${(e as Error).message}`);
    }
    this.session = res.headers.get('mcp-session-id') ?? this.session;
    if (res.status === 202) return null;
    const text = await res.text();
    if (res.status === 401 || res.status === 403) throw new MemoriaError('Memoria refused the API key. Check MEMORIA_API_KEY.');
    if (!res.ok) {
      let message = text.slice(0, 200);
      try {
        message = (JSON.parse(text) as { message?: string }).message ?? message;
      } catch {
        /* not JSON */
      }
      throw new MemoriaError(`Memoria answered ${res.status}: ${message}`);
    }
    // JSON, or an event stream whose data lines carry the JSON-RPC answer.
    const payload = (res.headers.get('content-type') ?? '').includes('text/event-stream')
      ? text
          .split('\n')
          .filter((l) => l.startsWith('data:'))
          .map((l) => l.slice(5).trim())
          .filter(Boolean)
          .pop() ?? 'null'
      : text;
    return JSON.parse(payload);
  }

  private async open(): Promise<void> {
    if (this.session !== null) return;
    const init = (await this.post({ jsonrpc: '2.0', id: ++this.id, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'stuntman', version: VERSION } } })) as { error?: { message: string } };
    if (init?.error) throw new MemoriaError(`Memoria: ${init.error.message}`);
    this.session ??= '';
    await this.post({ jsonrpc: '2.0', method: 'notifications/initialized' });
  }

  /** Calls a Memoria tool and returns its result, parsed. */
  async call<T>(name: string, args: Record<string, unknown>): Promise<T> {
    await this.open();
    const out = (await this.post({ jsonrpc: '2.0', id: ++this.id, method: 'tools/call', params: { name, arguments: args } })) as {
      result?: { content?: { type: string; text?: string }[]; structuredContent?: unknown; isError?: boolean };
      error?: { message: string };
    };
    if (out?.error) throw new MemoriaError(`Memoria: ${out.error.message}`);
    const text = out?.result?.content?.find((c) => c.type === 'text')?.text ?? '';
    if (out?.result?.isError) throw new MemoriaError(`Memoria: ${text}`);
    const structured = out?.result?.structuredContent as { result?: unknown } | undefined;
    if (structured !== undefined) return (structured && 'result' in structured ? structured.result : structured) as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      return text as T;
    }
  }
}

// ---------- lessons ----------

export interface Lesson {
  note: string;
  reason: string;
  topic: string;
  confidence: 'high';
  source: string;
  project: string;
  valid_until: string;
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** A bad take is one that failed, was refused, or broke a safety limit. */
export function isBadTake(take: Take): boolean {
  return take.status !== 'filled' || Boolean(take.limitBreach);
}

/** The lesson Stuntman saves from a bad take: what was tried, why it went wrong, where to check it. */
export function lessonFromTake(take: Take, recordBase: string | null): Lesson {
  const why = take.limitBreach ? `broke a safety limit: ${take.limitBreach}` : take.reason ?? (take.status === 'reverted' ? 'it reverted' : 'it was refused');
  const kind = /^swap|^approve/i.test(take.summary) ? 'swaps' : /stream/i.test(take.summary) ? 'payments' : 'transactions';
  const at = new Date(Date.parse(take.at) || Date.now());
  return {
    note: clip(`Practice take ${take.id} went wrong: ${why}. It tried: ${take.summary}.`, 1000),
    reason: 'A practice take on Stuntman failed. Check this before doing the same thing with real money.',
    topic: `stuntman/${kind}`,
    confidence: 'high',
    source: clip(recordBase ? `${recordBase}/a/${take.account}/t/${take.id}` : `Stuntman practice take ${take.id}, ${at.toISOString().slice(0, 10)} (local, not broadcast)`, 500),
    project: 'stuntman',
    valid_until: new Date(at.getTime() + LESSON_DAYS * 86_400_000).toISOString().slice(0, 10),
  };
}

/** The same mistake repeated within a day is saved once. */
function lessonKey(take: Take): string {
  return `${take.account.toLowerCase()}|${(take.limitBreach ?? take.reason ?? take.status).replace(/[0-9.]+/g, '#').slice(0, 120)}`;
}

interface Saved {
  takes: Record<string, string>;
  recent: Record<string, number>;
}

function savedPath(): string {
  return join(stuntmanHome(), 'memoria.json');
}

function readSaved(): Saved {
  try {
    return JSON.parse(readFileSync(savedPath(), 'utf8')) as Saved;
  } catch {
    return { takes: {}, recent: {} };
  }
}

function writeSaved(s: Saved): void {
  const dir = stuntmanHome();
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  // Keep the file small: the last 2000 takes and a day of repeats.
  const takes = Object.entries(s.takes).slice(-2000);
  const recent = Object.entries(s.recent).filter(([, t]) => Date.now() - t < 86_400_000);
  writeFileSync(savedPath(), `${JSON.stringify({ takes: Object.fromEntries(takes), recent: Object.fromEntries(recent) }, null, 2)}\n`);
}

/**
 * Saves the lesson from one bad take. Never throws: returns what happened, so the
 * caller can say so or stay quiet. Skips takes already saved and same-day repeats.
 */
export async function saveLesson(m: MemoriaSettings, take: Take, recordBase: string | null, client = new MemoriaClient(m.url, m.key)): Promise<{ saved: boolean; note: string }> {
  if (!isBadTake(take)) return { saved: false, note: 'filled' };
  const saved = readSaved();
  const takeKey = `${take.account.toLowerCase()}:${take.id}:${take.txHash}`;
  if (saved.takes[takeKey]) return { saved: false, note: 'already saved' };
  const key = lessonKey(take);
  if (saved.recent[key] && Date.now() - saved.recent[key] < 86_400_000) return { saved: false, note: 'same lesson saved today' };
  try {
    const out = await client.call<{ id?: string; memory_id?: string }>('save_memory', { ...lessonFromTake(take, recordBase) });
    saved.takes[takeKey] = out?.id ?? out?.memory_id ?? 'saved';
    saved.recent[key] = Date.now();
    writeSaved(saved);
    return { saved: true, note: saved.takes[takeKey] };
  } catch (e) {
    return { saved: false, note: (e as Error).message };
  }
}

/** Lessons Memoria finds for a question, from this agent's practice. */
export async function recallLessons(m: MemoriaSettings, question: string, limit = 5, client = new MemoriaClient(m.url, m.key)): Promise<{ note: string; source?: string; verification?: string; stale?: boolean }[]> {
  const out = await client.call<unknown>('find_memory', { query: question, project: 'stuntman', limit: Math.max(1, Math.min(20, limit)) });
  return Array.isArray(out) ? (out as { note: string }[]) : [];
}
