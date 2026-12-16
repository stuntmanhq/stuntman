// Community reviews: anyone with a wallet can review a project in the explorer.
//
//   1. start   the reviewer picks a rating and writes what they saw; Stuntman checks
//              they have enough $STUNT credit and hands back a message to sign that
//              holds the whole review
//   2. post    the wallet's signature over that message; Stuntman checks it, charges
//              the fee to the reviewer's credit, countersigns the review and anchors it
//
// The fee (reviewPriceUsd, paid in $STUNT) settles with the daily settlement like a
// take and is burned in full: the contract burns half, and once the treasury points at
// the witness wallet, Stuntman burns the treasury's half too (see settle in witness.ts). One review per wallet per project
// is shown; a new one replaces the old one and pays again. The project's own wallets
// and Stuntman's can't review it. Community reviews are shown apart from approved
// reviews and never change a project's score or tier.
import { formatUnits, getAddress, isAddress, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { getProject } from './explorer.js';
import { COMMUNITY_REVIEW_KIND, type CommunityReviewRecord, type StoredCommunityReview } from './community-view.js';
import { signatureOk } from './claim-web.js';
import { statementDigest } from './verify.js';
import { availableCredit, microScale, priceInToken, tokenMeta, WitnessError, type WitnessEnv } from './witness.js';

const TEXT_MIN = 20;
const TEXT_MAX = 600;
const SIGN_TTL = 15 * 60;
const STARTS_PER_HOUR = 20;

const random = (bytes: number) => Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) => b.toString(16).padStart(2, '0')).join('');

/** Trims a review to plain text: no control characters, at most one blank line in a row. */
export function cleanReviewText(raw: unknown): string {
  return String(raw ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f​-‏‪-‮⁦-⁩]/g, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const dollars = (n: number) => `$${n.toFixed(2)}`;

async function reviewable(env: WitnessEnv, slug: string, address: string) {
  const view = await getProject(env, slug);
  if (!view?.registered) throw new WitnessError(404, 'No project here.');
  const who = address.toLowerCase();
  const witness = privateKeyToAccount(env.witnessKey).address.toLowerCase();
  const own = [view.owner, view.claimed?.by].filter(Boolean).map((a) => a!.toLowerCase());
  if (who === witness || (env.house ?? []).some((h) => h.toLowerCase() === who)) throw new WitnessError(403, "Stuntman's own wallets don't review projects.");
  if (own.includes(who)) throw new WitnessError(403, "A project's own team can't review it.");
  return view;
}

async function fee(env: WitnessEnv) {
  const usd = env.launch.reviewPriceUsd ?? 0;
  if (!env.launch.credits || !(usd > 0)) return { units: 0n, usd: 0 };
  const p = await priceInToken(env, usd);
  return { units: p.units, usd };
}

async function tokenAmount(env: WitnessEnv, units: bigint) {
  const whole = Number(formatUnits(units, (await tokenMeta(env))?.decimals ?? 18));
  return `${whole.toLocaleString('en-US', { maximumFractionDigits: whole < 1 ? 6 : 2 })} $STUNT`;
}

async function needCredit(env: WitnessEnv, address: string, units: bigint) {
  if (units <= 0n) return;
  const have = await availableCredit(env, address);
  if (have >= units) return;
  throw new WitnessError(402, `A review costs ${dollars(env.launch.reviewPriceUsd)} in $STUNT (about ${await tokenAmount(env, units)}), paid from your Stuntman credit. This wallet has ${await tokenAmount(env, have)}. Add credit at stuntmanhq.xyz/witness#credit-title, then post again.`);
}

/** Step 1: checks the review and the reviewer's credit, and returns the message to sign. */
export async function communityReviewStart(env: WitnessEnv, body: { project?: unknown; address?: unknown; rating?: unknown; text?: unknown }) {
  const slug = String(body.project ?? '');
  const address = String(body.address ?? '');
  if (!isAddress(address)) throw new WitnessError(400, 'Connect a wallet first.');
  const rating = Number(body.rating);
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) throw new WitnessError(400, 'Pick a rating from 1 to 5.');
  const text = cleanReviewText(body.text);
  if (text.length < TEXT_MIN) throw new WitnessError(400, `Say a little more: at least ${TEXT_MIN} characters about what you saw.`);
  if (text.length > TEXT_MAX) throw new WitnessError(400, `Keep it under ${TEXT_MAX} characters.`);
  const view = await reviewable(env, slug, address);

  const hour = new Date().toISOString().slice(0, 13);
  const tries = Number(await env.kv.cmd('INCRBY', `w:crtry:${address.toLowerCase()}:${hour}`, 1));
  if (tries === 1) await env.kv.cmd('EXPIRE', `w:crtry:${address.toLowerCase()}:${hour}`, 3600);
  if (tries > STARTS_PER_HOUR) throw new WitnessError(429, 'Too many reviews from this wallet. Try again in an hour.');

  const price = await fee(env);
  await needCredit(env, address, price.units);
  const nonce = random(16);
  const expires = new Date(Date.now() + SIGN_TTL * 1000).toISOString();
  const cost = price.units > 0n ? `${dollars(price.usd)} in $STUNT (${await tokenAmount(env, price.units)}) from your Stuntman credit. All of it is burned.` : 'Free.';
  const message = `Review ${view.name} on the Stuntman explorer.\n\nRating: ${rating} of 5\nReview: ${text}\n\nProject: ${slug}\nWallet: ${getAddress(address)}\nFee: ${cost}\nNonce: ${nonce}\nExpires: ${expires}\n\nSigning sends no transaction.`;
  await env.kv.cmd('SET', `w:crnonce:${nonce}`, JSON.stringify({ slug, address: getAddress(address), rating, text, message, units: price.units.toString(), usd: price.usd }), 'EX', SIGN_TTL);
  return { message, nonce, fee: { usd: price.usd, units: price.units.toString() } };
}

/** Step 2: checks the signature, charges the fee and posts the review. */
export async function communityReviewPost(env: WitnessEnv, body: { nonce?: unknown; signature?: unknown }) {
  const nonce = String(body.nonce ?? '');
  const raw = /^[0-9a-f]{32}$/.test(nonce) ? await env.kv.cmd<string | null>('GET', `w:crnonce:${nonce}`) : null;
  if (!raw) throw new WitnessError(400, 'This review expired before it was signed. Post it again.');
  await env.kv.cmd('DEL', `w:crnonce:${nonce}`);
  const s = JSON.parse(raw) as { slug: string; address: Hex; rating: number; text: string; message: string; units: string; usd: number };
  await reviewable(env, s.slug, s.address);
  const signature = String(body.signature ?? '') as Hex;
  if (!(await signatureOk(env, s.address, s.message, signature))) throw new WitnessError(401, 'The signature does not match the wallet.');
  const units = BigInt(s.units);
  await needCredit(env, s.address, units);

  const record: CommunityReviewRecord = { kind: COMMUNITY_REVIEW_KIND, v: 1, chainId: env.chainId, project: s.slug, by: s.address, rating: s.rating, text: s.text, fee: { units: s.units, usd: s.usd }, at: new Date().toISOString() };
  const digest = statementDigest(record);
  const witnessSignature = await privateKeyToAccount(env.witnessKey).signMessage({ message: { raw: digest } });
  const stored: StoredCommunityReview = { record, message: s.message, signature, digest, witnessSignature };
  const ops: (string | number)[][] = [
    ['RPUSH', `w:creviews:${s.slug}`, JSON.stringify(stored)],
    ['RPUSH', 'w:leaves', digest],
    ['INCRBY', 'w:evpending', 1],
    ['DEL', 'w:explorer:rows'],
  ];
  if (units > 0n) {
    const micro = (units / microScale((await tokenMeta(env))?.decimals ?? 18)).toString();
    const who = s.address.toLowerCase();
    ops.push(['HINCRBY', 'w:due', who, micro], ['HINCRBY', 'w:reviewdue', who, micro], ['HINCRBY', `w:agent:${who}`, 'charged', micro], ['HINCRBY', 'w:stats', 'charged', micro], ['HINCRBY', 'w:stats', 'reviewFees', micro]);
  }
  await env.kv.pipeline(ops);
  return { project: s.slug, review: stored, url: `${env.baseUrl}/p/${s.slug}#community` };
}
