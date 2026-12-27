// A tiny Redis client for the hosted witness: Upstash's REST API in
// production, an in-memory stand-in for tests. Only the commands the witness
// uses are supported.

export type Cmd = (string | number)[];

export interface KV {
  cmd<T = unknown>(...args: Cmd): Promise<T>;
  pipeline(cmds: Cmd[]): Promise<unknown[]>;
}

/** Upstash Redis over REST. Reads the env vars Vercel's Upstash integration sets. */
export function upstashFromEnv(env: Record<string, string | undefined> = process.env): KV | null {
  const url = env.KV_REST_API_URL ?? env.UPSTASH_REDIS_REST_URL;
  const token = env.KV_REST_API_TOKEN ?? env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return null;
  const post = async (path: string, body: unknown) => {
    const res = await fetch(url.replace(/\/$/, '') + path, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`database: HTTP ${res.status}`);
    return res.json();
  };
  return {
    async cmd<T>(...args: Cmd) {
      const out = (await post('', args.map(String))) as { result?: T; error?: string };
      if (out.error) throw new Error(`database: ${out.error}`);
      return out.result as T;
    },
    async pipeline(cmds: Cmd[]) {
      if (!cmds.length) return [];
      const out = (await post('/pipeline', cmds.map((c) => c.map(String)))) as { result?: unknown; error?: string }[];
      return out.map((r) => {
        if (r.error) throw new Error(`database: ${r.error}`);
        return r.result;
      });
    },
  };
}

/** In-memory stand-in with Redis semantics, for tests and local runs. */
export function memoryKV(): KV {
  const strings = new Map<string, { v: string; exp?: number }>();
  const hashes = new Map<string, Map<string, string>>();
  const lists = new Map<string, string[]>();
  const sets = new Map<string, Set<string>>();

  const live = (k: string) => {
    const e = strings.get(k);
    if (e?.exp !== undefined && Date.now() > e.exp) {
      strings.delete(k);
      return undefined;
    }
    return e;
  };
  const hash = (k: string) => hashes.get(k) ?? (hashes.set(k, new Map()), hashes.get(k)!);
  const list = (k: string) => lists.get(k) ?? (lists.set(k, []), lists.get(k)!);
  const set = (k: string) => sets.get(k) ?? (sets.set(k, new Set()), sets.get(k)!);
  const range = (len: number, a: number, b: number): [number, number] => {
    const s = a < 0 ? Math.max(len + a, 0) : a;
    const e = b < 0 ? len + b : Math.min(b, len - 1);
    return [s, e];
  };

  const run = (args: Cmd): unknown => {
    const [name, ...rest] = args.map(String);
    const k = rest[0];
    switch (name.toUpperCase()) {
      case 'GET':
        return live(k)?.v ?? null;
      case 'SET': {
        const opts = rest.slice(2).map((o) => o.toUpperCase());
        if (opts.includes('NX') && live(k)) return null;
        const px = opts.indexOf('PX');
        const ex = opts.indexOf('EX');
        const exp = px >= 0 ? Date.now() + Number(rest[2 + px + 1]) : ex >= 0 ? Date.now() + 1000 * Number(rest[2 + ex + 1]) : undefined;
        strings.set(k, { v: rest[1], exp });
        return 'OK';
      }
      case 'EXPIRE': {
        const cur = live(k);
        if (!cur) return 0;
        strings.set(k, { v: cur.v, exp: Date.now() + 1000 * Number(rest[1]) });
        return 1;
      }
      case 'DEL': {
        let n = 0;
        for (const key of rest) n += [strings, hashes, lists, sets].some((m) => m.delete(key)) ? 1 : 0;
        return n;
      }
      case 'INCRBY': {
        const v = BigInt(live(k)?.v ?? '0') + BigInt(rest[1]);
        strings.set(k, { v: v.toString() });
        return Number(v);
      }
      case 'HINCRBY': {
        const h = hash(k);
        const v = BigInt(h.get(rest[1]) ?? '0') + BigInt(rest[2]);
        h.set(rest[1], v.toString());
        return Number(v);
      }
      case 'HSET': {
        const h = hash(k);
        for (let i = 1; i < rest.length; i += 2) h.set(rest[i], rest[i + 1]);
        return (rest.length - 1) / 2;
      }
      case 'HGET':
        return hashes.get(k)?.get(rest[1]) ?? null;
      case 'HGETALL':
        return [...(hashes.get(k) ?? new Map()).entries()].flat();
      case 'HDEL': {
        const h = hashes.get(k);
        return rest.slice(1).filter((f) => h?.delete(f)).length;
      }
      case 'RPUSH':
        list(k).push(...rest.slice(1));
        return list(k).length;
      case 'LSET': {
        const l = lists.get(k);
        const i = Number(rest[1]);
        if (!l || i < -l.length || i >= l.length) throw new Error('memoryKV: LSET index out of range');
        l[i < 0 ? l.length + i : i] = rest[2];
        return 'OK';
      }
      case 'LLEN':
        return lists.get(k)?.length ?? 0;
      case 'LRANGE': {
        const l = lists.get(k) ?? [];
        const [s, e] = range(l.length, Number(rest[1]), Number(rest[2]));
        return l.slice(s, e + 1);
      }
      case 'LTRIM': {
        const l = lists.get(k) ?? [];
        const [s, e] = range(l.length, Number(rest[1]), Number(rest[2]));
        lists.set(k, l.slice(s, e + 1));
        return 'OK';
      }
      case 'SADD': {
        const s = set(k);
        let n = 0;
        for (const m of rest.slice(1)) if (!s.has(m)) (s.add(m), n++);
        return n;
      }
      case 'SMEMBERS':
        return [...(sets.get(k) ?? [])];
      case 'SISMEMBER':
        return sets.get(k)?.has(rest[1]) ? 1 : 0;
      case 'SREM': {
        const s = sets.get(k);
        return rest.slice(1).filter((m) => s?.delete(m)).length;
      }
      case 'SCARD':
        return sets.get(k)?.size ?? 0;
      default:
        throw new Error(`memoryKV: ${name} is not supported`);
    }
  };

  return {
    async cmd<T>(...args: Cmd) {
      return run(args) as T;
    },
    async pipeline(cmds: Cmd[]) {
      return cmds.map(run);
    },
  };
}

/** Turn an HGETALL reply into an object. */
export function hashToObject(reply: unknown): Record<string, string> {
  if (!Array.isArray(reply)) return (reply as Record<string, string>) ?? {};
  const out: Record<string, string> = {};
  for (let i = 0; i < reply.length; i += 2) out[String(reply[i])] = String(reply[i + 1]);
  return out;
}
