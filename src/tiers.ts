// Explorer tiers (stuntman-tiers/v1). Worked out from Stuntman's own scheduled
// runs, the latest safety assessment and reviews; self-published runs never count.
// A tier is never kept for free: when a rule stops holding, the tier drops.
import type { Severity } from './assess.js';
import type { RunSummary } from './score.js';

export const TIERS_VERSION = 'stuntman-tiers/v1';
export type Tier = 'listed' | 'tested' | 'proven';

const DAY = 24 * 3600_000;
/** A Stuntman run must be this recent for the project to count as tested. */
export const TESTED_WITHIN_DAYS = 3;
export const PROVEN_DAYS = 30;
export const PROVEN_CLEAN_SHARE = 0.9;
export const ASSESSED_WITHIN_DAYS = 7;

export interface TierInput {
  runs: (RunSummary & { independent?: boolean })[];
  assessment: { at: string; worst: Severity } | null;
  reviews: { at: string; verdict: 'pass' | 'concerns' }[];
  now: Date;
}

export interface Requirement {
  tier: 'tested' | 'proven';
  label: string;
  met: boolean;
  detail: string;
}

export interface TierResult {
  version: typeof TIERS_VERSION;
  tier: Tier;
  requirements: Requirement[];
}

const clean = (r: RunSummary) => r.failed === 0 && r.passed > 0;

export function tierOf({ runs, assessment, reviews, now }: TierInput): TierResult {
  const t = now.getTime();
  const own = runs.filter((r) => r.independent).sort((a, b) => a.at.localeCompare(b.at));
  const latest = own[own.length - 1];
  const recent = !!latest && t - Date.parse(latest.at) <= TESTED_WITHIN_DAYS * DAY;
  const window = own.filter((r) => t - Date.parse(r.at) <= PROVEN_DAYS * DAY);
  const cleanShare = window.length ? window.filter(clean).length / window.length : 0;
  const ageDays = own.length ? (t - Date.parse(own[0].at)) / DAY : 0;
  const assessedRecently = !!assessment && t - Date.parse(assessment.at) <= ASSESSED_WITHIN_DAYS * DAY;
  const sortedReviews = [...reviews].sort((a, b) => a.at.localeCompare(b.at));
  const lastReview = sortedReviews[sortedReviews.length - 1];
  const pct = (n: number) => `${Math.round(n * 100)}%`;

  const requirements: Requirement[] = [
    { tier: 'tested', label: 'Stuntman ran its tests recently', met: recent, detail: latest ? `Last Stuntman run ${Math.max(0, Math.floor((t - Date.parse(latest.at)) / DAY))} day(s) ago; needs one within ${TESTED_WITHIN_DAYS} days.` : 'No Stuntman run yet. Register the project for scheduled testing.' },
    { tier: 'tested', label: 'The latest Stuntman run passed every step', met: !!latest && clean(latest), detail: latest ? `${latest.passed} passed, ${latest.failed} failed.` : 'No Stuntman run yet.' },
    { tier: 'proven', label: `Tested by Stuntman for ${PROVEN_DAYS} days`, met: ageDays >= PROVEN_DAYS, detail: `${Math.floor(ageDays)} of ${PROVEN_DAYS} days.` },
    { tier: 'proven', label: `${pct(PROVEN_CLEAN_SHARE)} of Stuntman runs clean over ${PROVEN_DAYS} days`, met: window.length > 0 && cleanShare >= PROVEN_CLEAN_SHARE, detail: window.length ? `${pct(cleanShare)} of ${window.length} runs passed every step.` : 'No runs in the window.' },
    { tier: 'proven', label: 'Safety assessment with no risk findings', met: assessedRecently && assessment!.worst !== 'risk', detail: assessment ? (assessedRecently ? (assessment.worst === 'risk' ? 'The latest assessment has risk findings.' : 'The latest assessment has no risk findings.') : `The latest assessment is older than ${ASSESSED_WITHIN_DAYS} days.`) : 'Not assessed yet. List the contracts in the spec.' },
    { tier: 'proven', label: 'Reviewed, with no open concerns', met: !!lastReview && lastReview.verdict === 'pass', detail: lastReview ? (lastReview.verdict === 'pass' ? `${reviews.length} review(s); the latest passes.` : 'The latest review raises concerns.') : 'No review yet.' },
  ];
  const tested = requirements.filter((r) => r.tier === 'tested').every((r) => r.met);
  const proven = tested && requirements.filter((r) => r.tier === 'proven').every((r) => r.met);
  return { version: TIERS_VERSION, tier: proven ? 'proven' : tested ? 'tested' : 'listed', requirements };
}
