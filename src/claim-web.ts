// Claiming a page Stuntman added, from the website:
//
//   1. sign in   the team connects any wallet and signs a short message, so the
//                page knows who is claiming it (smart-contract wallets work too)
//   2. code      Stuntman gives that wallet a code for this project
//   3. verify    the team puts the code on the project's own site, at
//                /.well-known/stuntman.txt or in a <meta name="stuntman-verify"> tag,
//                and Stuntman checks the site right away, past any cache
//
// The sign-in lasts 7 days, so a site that takes a while to deploy can be checked
// again later. A claim marks the page as verified by the team, with the wallet that
// claimed it; Stuntman keeps running and paying for the tests.
import { createPublicClient, getAddress, http, isAddress, keccak256, recoverMessageAddress, toBytes, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { getProject, publicFetch, type RegisteredProject } from './explorer.js';
import { statementDigest } from './verify.js';
import { WitnessError, type WitnessEnv } from './witness.js';

const SIGNIN_TTL = 15 * 60;
const SESSION_TTL = 7 * 24 * 3600;
const TRIES_PER_HOUR = 30;

const random = (bytes: number) => Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) => b.toString(16).padStart(2, '0')).join('');

async function claimable(env: WitnessEnv, slug: string) {
  const view = await getProject(env, slug);
  if (!view?.registered) throw new WitnessError(404, 'No project here.');
  if (!view.addedByStuntman) throw new WitnessError(409, view.claimed ? 'This page is already verified by its team.' : 'This page is run by its own team.');
  const raw = await env.kv.cmd<string | null>('GET', `w:projspec:${slug}`);
  const reg = JSON.parse(raw!) as RegisteredProject;
  if (!reg.spec.url) throw new WitnessError(400, 'This project has no website on record to verify.');
  return { view, reg, site: new URL(reg.spec.url) };
}

async function limit(env: WitnessEnv, slug: string) {
  const hour = new Date().toISOString().slice(0, 13);
  const n = Number(await env.kv.cmd('INCRBY', `w:claimtry:${slug}:${hour}`, 1));
  if (n === 1) await env.kv.cmd('EXPIRE', `w:claimtry:${slug}:${hour}`, 3600);
  if (n > TRIES_PER_HOUR) throw new WitnessError(429, 'Too many tries for this page. Try again in an hour.');
}

/** The code a wallet publishes for a project: only Stuntman can work it out. */
const codeFor = (env: WitnessEnv, slug: string, address: string) => keccak256(toBytes(`${env.witnessKey}:claim:${slug}:${address.toLowerCase()}`)).slice(2, 26);

/**
 * Looks for a code on a site, past any cache, so a freshly deployed file is seen as soon
 * as it is live: in /.well-known/stuntman.txt or a <meta name="stuntman-verify"> tag on `page`.
 */
export async function siteHasCode(env: WitnessEnv, site: URL, page: string, code: string) {
  const f = publicFetch(env);
  const bust = `stuntman=${random(6)}`;
  const opts = { headers: { 'cache-control': 'no-cache', pragma: 'no-cache' }, signal: AbortSignal.timeout(10_000) };
  const text = (url: string, max: number) =>
    f(url, opts)
      .then(async (r) => (r.ok ? (await r.text()).slice(0, max) : ''))
      .catch(() => '');
  const [file, home] = await Promise.all([text(`${site.origin}/.well-known/stuntman.txt?${bust}`, 10_000), text(`${page}${page.includes('?') ? '&' : '?'}${bust}`, 500_000)]);
  const inFile = file.includes(code);
  const inMeta = [...home.matchAll(/<meta\s+[^>]*name=["']stuntman-verify["'][^>]*>/gi)].some((m) => m[0].includes(code));
  return { inFile, inMeta };
}

/** Step 1: the message for the wallet to sign. */
export async function claimStart(env: WitnessEnv, slug: string, address: unknown) {
  if (typeof address !== 'string' || !isAddress(address)) throw new WitnessError(400, 'Connect a wallet first.');
  const { view } = await claimable(env, slug);
  await limit(env, slug);
  const nonce = random(16);
  const expires = new Date(Date.now() + SIGNIN_TTL * 1000).toISOString();
  const message = `Sign in to claim ${view.name} on the Stuntman explorer.\n\nProject: ${slug}\nWallet: ${getAddress(address)}\nNonce: ${nonce}\nExpires: ${expires}\n\nThis costs nothing and sends no transaction.`;
  await env.kv.cmd('SET', `w:claimnonce:${nonce}`, JSON.stringify({ slug, address: getAddress(address), message }), 'EX', SIGNIN_TTL);
  return { message, nonce };
}

export async function signatureOk(env: WitnessEnv, address: Hex, message: string, signature: Hex): Promise<boolean> {
  // Plain wallets recover directly; smart-contract wallets (EIP-1271) need the chain.
  const who = await recoverMessageAddress({ message, signature }).catch(() => null);
  if (who && who.toLowerCase() === address.toLowerCase()) return true;
  return createPublicClient({ transport: http(env.rpcUrl, { timeout: 15_000 }) })
    .verifyMessage({ address, message, signature })
    .catch(() => false);
}

/** Step 2: checks the signature and hands back the code to publish, and a sign-in for 7 days. */
export async function claimSignIn(env: WitnessEnv, body: { nonce?: unknown; signature?: unknown }) {
  const nonce = String(body.nonce ?? '');
  const raw = /^[0-9a-f]{32}$/.test(nonce) ? await env.kv.cmd<string | null>('GET', `w:claimnonce:${nonce}`) : null;
  if (!raw) throw new WitnessError(400, 'This sign-in expired. Start again.');
  await env.kv.cmd('DEL', `w:claimnonce:${nonce}`);
  const { slug, address, message } = JSON.parse(raw) as { slug: string; address: Hex; message: string };
  const { site } = await claimable(env, slug);
  if (!(await signatureOk(env, address, message, String(body.signature ?? '') as Hex))) throw new WitnessError(401, 'The signature does not match the wallet.');
  const token = random(24);
  await env.kv.cmd('SET', `w:claimsess:${token}`, JSON.stringify({ slug, address }), 'EX', SESSION_TTL);
  const code = codeFor(env, slug, address);
  return { token, address, code, file: `${site.origin}/.well-known/stuntman.txt`, fileContent: `stuntman-verify=${code}`, meta: `<meta name="stuntman-verify" content="${code}">`, host: site.host };
}

/** Step 3: looks for the code on the project's site, now. Can be repeated while the site deploys. */
export async function claimVerify(env: WitnessEnv, body: { token?: unknown }) {
  const token = String(body.token ?? '');
  const raw = /^[0-9a-f]{48}$/.test(token) ? await env.kv.cmd<string | null>('GET', `w:claimsess:${token}`) : null;
  if (!raw) throw new WitnessError(401, 'Your sign-in expired. Sign in again.');
  const { slug, address } = JSON.parse(raw) as { slug: string; address: string };
  const { reg, site } = await claimable(env, slug);
  await limit(env, slug);
  const code = codeFor(env, slug, address);
  const { inFile, inMeta } = await siteHasCode(env, site, reg.spec.url!, code);
  if (!inFile && !inMeta) throw new WitnessError(404, `The code isn't on ${site.host} yet. If you just added it, give the site a minute to deploy and check again.`);

  const at = new Date().toISOString();
  const claim = { by: getAddress(address), method: 'website' as const, site: site.origin };
  const record = { kind: 'stuntman-claim', v: 2, chainId: env.chainId, project: slug, ...claim, via: inFile ? 'file' : 'meta', at };
  const digest = statementDigest(record);
  const witnessSignature = await privateKeyToAccount(env.witnessKey).signMessage({ message: { raw: digest } });
  const next: RegisteredProject = { ...reg, claimed: { ...claim, at, digest } };
  await env.kv.pipeline([
    ['SET', `w:projspec:${slug}`, JSON.stringify(next)],
    ['RPUSH', `w:claims:${slug}`, JSON.stringify({ record, digest, witnessSignature })],
    ['RPUSH', 'w:leaves', digest],
    ['INCRBY', 'w:evpending', 1],
    ['DEL', `w:claimsess:${token}`],
    ['DEL', 'w:explorer:rows'],
  ]);
  return { project: slug, claimed: next.claimed, url: `${env.baseUrl}/p/${slug}` };
}
