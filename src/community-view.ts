// Community reviews as stored and shown; posting them lives in community.ts.
import type { Hex } from 'viem';

export const COMMUNITY_REVIEW_KIND = 'stuntman-community-review';
/** How many of the latest stored reviews a page reads. */
export const COMMUNITY_SHOWN = 300;

export interface CommunityReviewRecord {
  kind: typeof COMMUNITY_REVIEW_KIND;
  v: 1;
  chainId: number;
  project: string;
  by: Hex;
  rating: number;
  text: string;
  /** The fee in the token's smallest unit, and its dollar price. */
  fee: { units: string; usd: number };
  at: string;
}

export interface StoredCommunityReview {
  record: CommunityReviewRecord;
  /** The reviewer's signature over the message that held the review. */
  message: string;
  signature: Hex;
  digest: Hex;
  witnessSignature: Hex;
}

/** A project's community reviews: the latest from each wallet, newest first, and the average rating. */
export function summarizeCommunity(rows: string[]): { reviews: StoredCommunityReview[]; average: number | null } {
  const latest = new Map<string, StoredCommunityReview>();
  for (const r of rows) {
    const rev = JSON.parse(r) as StoredCommunityReview;
    latest.set(rev.record.by.toLowerCase(), rev);
  }
  const reviews = [...latest.values()].sort((a, b) => b.record.at.localeCompare(a.record.at));
  const average = reviews.length ? Math.round((reviews.reduce((n, r) => n + r.record.rating, 0) / reviews.length) * 10) / 10 : null;
  return { reviews, average };
}
