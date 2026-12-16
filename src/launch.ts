// Launch settings for witnessed practice. The token and credits contract
// addresses are the only things to fill in at launch; until the credits
// contract is set, witnessing runs free and settlements are kept off-chain.
import type { Hex } from './store.js';

export interface LaunchSettings {
  /** The Stuntman token on Robinhood Chain. */
  token: Hex | null;
  /** The StuntmanCredits contract that holds prepaid credit. */
  credits: Hex | null;
  /** Witnessed takes each agent gets before paying. */
  freeTakes: number;
  /** Price of one witnessed take, in US dollars, paid in the token. */
  takePriceUsd: number;
  /** Price of one community review of a project, in US dollars, paid in the token. */
  reviewPriceUsd: number;
  /**
   * Where Stuntman passes on the treasury's share once the credits contract's treasury
   * points at the witness wallet. Review fees are burned in full first; the rest goes here.
   */
  treasuryForward: Hex | null;
  /** Whole tokens per take when no market price can be read. */
  fallbackTakePriceTokens: string;
  /** Share of every charge that is burned, in basis points (set on the contract). */
  burnBps: number;
}

export const LAUNCH: LaunchSettings = {
  /** $STUNT */
  token: '0xfadcdbb63b0326a772e18c5955028f2c23e81651',
  /** StuntmanCredits on Robinhood Chain */
  credits: '0xA9846E958f65D2A0f9Cc69A27650c793a5E9A529',
  freeTakes: 25,
  takePriceUsd: 0.01,
  reviewPriceUsd: 0.5,
  treasuryForward: '0x3ee23d3763c30af3e57b2b61cb79dadf22d3cbd6',
  fallbackTakePriceTokens: '10',
  burnBps: 5000,
};

const addr = (v: string | undefined): Hex | null => (v && /^0x[0-9a-fA-F]{40}$/.test(v) ? (v as Hex) : null);

/** Launch settings with any environment overrides applied. */
export function launchSettings(env: Record<string, string | undefined> = process.env): LaunchSettings {
  return {
    ...LAUNCH,
    // "none" turns a setting off, for local runs away from Robinhood Chain.
    token: env.STUNTMAN_TOKEN === 'none' ? null : (addr(env.STUNTMAN_TOKEN) ?? LAUNCH.token),
    credits: env.STUNTMAN_CREDITS === 'none' ? null : (addr(env.STUNTMAN_CREDITS) ?? LAUNCH.credits),
    freeTakes: env.STUNTMAN_FREE_TAKES !== undefined ? Number(env.STUNTMAN_FREE_TAKES) : LAUNCH.freeTakes,
    takePriceUsd: env.STUNTMAN_TAKE_PRICE_USD !== undefined ? Number(env.STUNTMAN_TAKE_PRICE_USD) : LAUNCH.takePriceUsd,
    reviewPriceUsd: env.STUNTMAN_REVIEW_PRICE_USD !== undefined ? Number(env.STUNTMAN_REVIEW_PRICE_USD) : LAUNCH.reviewPriceUsd,
    treasuryForward: (env.STUNTMAN_TREASURY_FORWARD as Hex | undefined) || LAUNCH.treasuryForward,
  };
}
