// Listing a project on the explorer, from the website:
//
//   1. sign in   the team connects any wallet and signs a short message naming their site
//   2. code      Stuntman gives that wallet a code for the site
//   3. list      the team puts the code on the site (/.well-known/stuntman.txt or a
//                <meta name="stuntman-verify"> tag) and sends the project's details;
//                Stuntman checks the site right away, builds the test file from the
//                details, and lists the project as verified by its team
//
// Proving the site is theirs is what keeps the explorer free of spam, so listing costs
// nothing. Stuntman runs and pays for the tests, the same as for projects it adds itself:
// the standard site pack, an API pack and an MCP pack when given, and a safety check of
// the listed contracts. The first run starts as soon as the project is listed.
import { createPublicClient, getAddress, http, isAddress, keccak256, toBytes, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { siteHasCode, signatureOk } from './claim-web.js';
import { assessProject, loadProject, runIndependent, type RegisteredProject } from './explorer.js';
import { isSlug } from './evidence.js';
import { checkSpec, SpecError, type TestSpec } from './test-runner.js';
import { statementDigest } from './verify.js';
import { WitnessError, type WitnessEnv } from './witness.js';

const SIGNIN_TTL = 15 * 60;
const SESSION_TTL = 7 * 24 * 3600;
const TRIES_PER_HOUR = 30;

const random = (bytes: number) => Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) => b.toString(16).padStart(2, '0')).join('');

/** A public https site, as its origin and page. */
function siteOf(raw: unknown, env?: WitnessEnv): URL {
  let u: URL;
  try {
    u = new URL(String(raw ?? '').trim());
  } catch {
    throw new WitnessError(400, 'Enter your site, starting with https://.');
  }
  // Tests run against a local server; everything else must be a public https site.
  if (env?.allowLocalFetch && u.hostname === '127.0.0.1') return u;
  if (u.protocol !== 'https:') throw new WitnessError(400, 'Your site must use https://.');
  if (u.username || u.password || u.port) throw new WitnessError(400, 'Enter your site without a port or login.');
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(u.hostname)) throw new WitnessError(400, 'Enter your public site, for example https://myapp.xyz.');
  u.hash = '';
  return u;
}

// The site's host (a public site has no port, so this is its name; local test servers differ by port).
const hostKey = (u: URL) => u.host.toLowerCase().replace(/^www\./, '');

/** The code a wallet publishes for a site: only Stuntman can work it out. */
const codeFor = (env: WitnessEnv, host: string, address: string) => keccak256(toBytes(`${env.witnessKey}:list:${host}:${address.toLowerCase()}`)).slice(2, 26);

async function limit(env: WitnessEnv, who: string) {
  const hour = new Date().toISOString().slice(0, 13);
  const k = `w:listtry:${who}:${hour}`;
  const n = Number(await env.kv.cmd('INCRBY', k, 1));
  if (n === 1) await env.kv.cmd('EXPIRE', k, 3600);
  if (n > TRIES_PER_HOUR) throw new WitnessError(429, 'Too many tries. Try again in an hour.');
}

/** A project already in the explorer for this site, if any. */
async function listedFor(env: WitnessEnv, host: string): Promise<{ slug: string; reg: RegisteredProject } | null> {
  const slugs = (await env.kv.cmd<string[]>('SMEMBERS', 'w:projects')) ?? [];
  for (const slug of slugs) {
    const reg = await loadProject(env, slug).catch(() => null);
    if (reg?.spec.url && hostKey(new URL(reg.spec.url)) === host) return { slug, reg };
  }
  return null;
}

async function notListed(env: WitnessEnv, host: string) {
  const hit = await listedFor(env, host);
  if (!hit) return;
  if (!hit.reg.claimed) throw new WitnessError(409, `${host} is already on the explorer. Claim its page instead: ${env.baseUrl}/p/${hit.slug}#claim`);
  throw new WitnessError(409, `${host} is already on the explorer, verified by its team: ${env.baseUrl}/p/${hit.slug}`);
}

/** Step 1: the message for the wallet to sign. */
export async function listStart(env: WitnessEnv, body: { address?: unknown; url?: unknown }) {
  const address = String(body.address ?? '');
  if (!isAddress(address)) throw new WitnessError(400, 'Connect a wallet first.');
  const site = siteOf(body.url, env);
  const host = hostKey(site);
  await limit(env, address.toLowerCase());
  await notListed(env, host);
  const nonce = random(16);
  const expires = new Date(Date.now() + SIGNIN_TTL * 1000).toISOString();
  const message = `Sign in to list ${host} on the Stuntman explorer.\n\nSite: ${site.origin}\nWallet: ${getAddress(address)}\nNonce: ${nonce}\nExpires: ${expires}\n\nThis costs nothing and sends no transaction.`;
  await env.kv.cmd('SET', `w:listnonce:${nonce}`, JSON.stringify({ address: getAddress(address), site: site.toString(), message }), 'EX', SIGNIN_TTL);
  return { message, nonce };
}

/** Step 2: checks the signature and hands back the code to publish, and a sign-in for 7 days. */
export async function listSignIn(env: WitnessEnv, body: { nonce?: unknown; signature?: unknown }) {
  const nonce = String(body.nonce ?? '');
  const raw = /^[0-9a-f]{32}$/.test(nonce) ? await env.kv.cmd<string | null>('GET', `w:listnonce:${nonce}`) : null;
  if (!raw) throw new WitnessError(400, 'This sign-in expired. Start again.');
  await env.kv.cmd('DEL', `w:listnonce:${nonce}`);
  const { address, site: siteRaw, message } = JSON.parse(raw) as { address: Hex; site: string; message: string };
  if (!(await signatureOk(env, address, message, String(body.signature ?? '') as Hex))) throw new WitnessError(401, 'The signature does not match the wallet.');
  const site = new URL(siteRaw);
  const host = hostKey(site);
  const token = random(24);
  await env.kv.cmd('SET', `w:listsess:${token}`, JSON.stringify({ address, site: siteRaw }), 'EX', SESSION_TTL);
  const code = codeFor(env, host, address);
  return { token, address, site: site.toString(), host, code, file: `${site.origin}/.well-known/stuntman.txt`, fileContent: `stuntman-verify=${code}`, meta: `<meta name="stuntman-verify" content="${code}">` };
}

const optionalUrl = (raw: unknown, what: string) => {
  const v = String(raw ?? '').trim();
  if (!v) return undefined;
  if (!/^https:\/\/[^\s]+$/.test(v)) throw new WitnessError(400, `${what} must start with https://.`);
  return v;
};

/** A slug from the project's name: "My DEX!" becomes "my-dex". */
export const slugFrom = (name: string) =>
  name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '');

/** The test file a listing runs: Stuntman's standard packs for what the team gave. */
export function specFrom(body: Record<string, unknown>, site: URL): TestSpec {
  const name = String(body.name ?? '').trim();
  if (!name || name.length > 60) throw new WitnessError(400, 'Give the project a name, up to 60 characters.');
  const project = slugFrom(name);
  if (!isSlug(project) || project.length < 2) throw new WitnessError(400, 'Use a name with some letters or digits in it.');
  const description = String(body.description ?? '').replace(/\s+/g, ' ').trim();
  if (description.length < 20 || description.length > 280) throw new WitnessError(400, 'Describe the project in 20 to 280 characters.');
  const api = optionalUrl(body.api, 'The API address');
  const mcp = optionalUrl(body.mcp, 'The MCP server address');
  const tool = String(body.mcpTool ?? '').trim();
  if (tool && !/^[A-Za-z0-9_.-]{1,64}$/.test(tool)) throw new WitnessError(400, 'The MCP tool to call must be a tool name, for example list_pools.');
  const contracts = [...new Set((Array.isArray(body.contracts) ? body.contracts : String(body.contracts ?? '').split(/[\s,]+/)).map((c) => String(c).trim()).filter(Boolean))];
  if (contracts.length > 10) throw new WitnessError(400, 'List up to 10 contracts.');
  const bad = contracts.find((c) => !isAddress(c));
  if (bad) throw new WitnessError(400, `${bad.slice(0, 50)} isn't a contract address.`);
  const spec = {
    project,
    name,
    url: site.toString().replace(/\/$/, ''),
    description,
    suite: 'public',
    ...(contracts.length ? { contracts: contracts.map((c) => getAddress(c)) } : {}),
    packs: [
      { kind: 'site', url: site.toString().replace(/\/$/, '') },
      ...(api ? [{ kind: 'api', url: api }] : []),
      ...(mcp ? [{ kind: 'mcp', url: mcp, ...(tool ? { tool, args: {} } : {}) }] : []),
    ],
  };
  try {
    return checkSpec(spec);
  } catch (e) {
    if (e instanceof SpecError) throw new WitnessError(400, e.message);
    throw e;
  }
}

/** Every listed contract must exist on the chain, so the safety check reads real code. */
async function contractsLive(env: WitnessEnv, contracts: string[]) {
  if (!contracts.length) return;
  const client = createPublicClient({ transport: http(env.rpcUrl, { timeout: 15_000 }) });
  const codes = await Promise.all(contracts.map((c) => client.getCode({ address: c as Hex }).catch(() => undefined)));
  const missing = contracts.filter((_, i) => !codes[i] || codes[i] === '0x');
  if (missing.length) throw new WitnessError(400, `No contract on Robinhood Chain at ${missing.join(', ')}.`);
}

/**
 * Step 3: checks the code on the site, then lists the project as verified by its team.
 * Returns at once; the first run and the safety check go in `firstRun`, for the caller
 * to wait on in the background.
 */
export async function listSubmit(env: WitnessEnv, body: Record<string, unknown>) {
  const token = String(body.token ?? '');
  const raw = /^[0-9a-f]{48}$/.test(token) ? await env.kv.cmd<string | null>('GET', `w:listsess:${token}`) : null;
  if (!raw) throw new WitnessError(401, 'Your sign-in expired. Sign in again.');
  const { address, site: siteRaw } = JSON.parse(raw) as { address: Hex; site: string };
  const site = new URL(siteRaw);
  const host = hostKey(site);
  await limit(env, address.toLowerCase());
  const spec = specFrom(body, site);
  await notListed(env, host);
  if (await loadProject(env, spec.project)) throw new WitnessError(409, `There is already a project called "${spec.project}" on the explorer. Pick another name.`);
  await contractsLive(env, spec.contracts ?? []);

  const { inFile, inMeta } = await siteHasCode(env, site, spec.url!, codeFor(env, host, address));
  if (!inFile && !inMeta) throw new WitnessError(404, `The code isn't on ${host} yet. If you just added it, give the site a minute to deploy and check again.`);

  const witness = privateKeyToAccount(env.witnessKey).address;
  const at = new Date().toISOString();
  const claim = { by: getAddress(address), method: 'website' as const, site: site.origin };
  const record = { kind: 'stuntman-listing', v: 1, chainId: env.chainId, project: spec.project, ...claim, via: inFile ? 'file' : 'meta', spec, at };
  const digest = statementDigest(record);
  const witnessSignature = await privateKeyToAccount(env.witnessKey).signMessage({ message: { raw: digest } });
  const reg: RegisteredProject = { spec, owner: witness, registeredAt: at, claimed: { ...claim, at, digest } };
  // NX: two listings racing for the same name can't both win.
  const won = await env.kv.cmd('SET', `w:project:${spec.project}:owner`, witness.toLowerCase(), 'NX');
  if (!won) throw new WitnessError(409, `There is already a project called "${spec.project}" on the explorer. Pick another name.`);
  await env.kv.pipeline([
    ['SET', `w:projspec:${spec.project}`, JSON.stringify(reg)],
    ['SADD', 'w:projects', spec.project],
    ['RPUSH', `w:claims:${spec.project}`, JSON.stringify({ record, digest, witnessSignature })],
    ['RPUSH', 'w:leaves', digest],
    ['INCRBY', 'w:evpending', 1],
    ['DEL', `w:listsess:${token}`],
    ['DEL', 'w:explorer:rows'],
  ]);
  const firstRun = async () => {
    await runIndependent(env, spec.project).catch((e) => console.error('first run', spec.project, (e as Error).message));
    if (spec.contracts?.length) await assessProject(env, spec.project).catch(() => null);
    await env.kv.cmd('DEL', 'w:explorer:rows');
  };
  return { project: spec.project, url: `${env.baseUrl}/p/${spec.project}`, firstRun };
}
