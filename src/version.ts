// The version comes from package.json, so the CLI always reports the release it shipped in.
import { createRequire } from 'node:module';

export const VERSION: string = (createRequire(import.meta.url)('../package.json') as { version: string }).version;
