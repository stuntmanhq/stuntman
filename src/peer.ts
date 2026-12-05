// Loading an agent framework the user installed, plus the zod copy it uses,
// so tool schemas are built with the same zod the framework reads them with.
import { createRequire } from 'node:module';
import * as ownZod from 'zod';
import type { ZodLike } from './practice.js';

const requireHere = createRequire(import.meta.url);

export async function loadPeer<T>(pkg: string, install: string, entry = pkg): Promise<{ mod: T; z: ZodLike }> {
  let path: string;
  try {
    path = requireHere.resolve(entry);
  } catch {
    throw new Error(`This needs ${pkg}. Install it with: npm install ${install}`);
  }
  const mod = (await import(entry)) as T;
  let z: ZodLike;
  try {
    z = createRequire(path)('zod') as ZodLike;
  } catch {
    z = ownZod as unknown as ZodLike;
  }
  return { mod, z };
}
