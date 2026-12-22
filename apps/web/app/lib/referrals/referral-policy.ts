/**
 * Referral program rules — the single source of truth for every number in
 * docs/REFERRALS_SPEC.md §2. Services read these; clients receive them via the
 * hub payload (`program`) and never hardcode them.
 */

import { isStarterSquadCircle } from '../squads/matching';

export const REFERRAL_POLICY = {
  /** Pro days the inviter earns per qualified friend. */
  inviterRewardDays: 7,
  /** Qualified friends needed for Lifetime Pro. */
  lifetimeThreshold: 100,
  /** A new account can be attributed this long after it was created. */
  attributionWindowDays: 7,
  /**
   * A friend counts once they've checked in on this many DIFFERENT days — a
   * real habit start, not a throwaway signup (and the progress bar gives the
   * inviter a natural reason to cheer them on).
   */
  qualifyingDays: 3,
  /** …within this many days of attribution. */
  qualifyWindowDays: 14,
  /** More qualifications than this for one inviter in 24h ⇒ held for review. */
  velocityPer24h: 10,
} as const;

/** Pro days the invitee earns once they qualify (0 disables). Env-tunable. */
export function inviteeRewardDays(): number {
  const raw = process.env.REFERRAL_INVITEE_REWARD_DAYS;
  if (raw === undefined || raw === '') return 7;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? Math.min(n, 30) : 7;
}

export interface Milestone {
  count: number;
  key: string;
  title: string;
  blurb: string;
}

export const MILESTONES: readonly Milestone[] = [
  { count: 1, key: 'first_friend', title: 'First Recruit', blurb: "Your first friend is in. That's how it starts." },
  { count: 3, key: 'crew', title: 'Crew', blurb: "Three's a crew. Accountability unlocked." },
  { count: 5, key: 'full_circle', title: 'Full Circle', blurb: 'Five friends. Your circle is complete.' },
  { count: 10, key: 'squad_leader', title: 'Squad Leader', blurb: 'Ten people moving because of you.' },
  { count: 25, key: 'captain', title: 'Captain', blurb: "You're building a movement." },
  { count: 50, key: 'legend', title: 'Legend', blurb: 'Halfway to forever.' },
  { count: 100, key: 'lifetime', title: 'Lifetime Pro', blurb: '100 friends. Pro is yours for life.' },
];

/** Grant `granted_by` markers on complimentary_grants rows owned by the program. */
export const REFERRAL_GRANT = {
  timeBoxed: 'referral-program',
  lifetime: 'referral-lifetime',
} as const;

/** Throwaway-inbox domains: one maintained list (lib/validation/disposable-email.ts). */
export { DISPOSABLE_EMAIL_DOMAINS, isDisposableEmail } from '../validation/disposable-email';

/**
 * Circles where the owner earns no referral credit.
 *
 * A circle invite without a member's personal code is normally credited to the
 * circle's creator. That is wrong for circles nobody invited anyone into: starter
 * circles are filled by matching and owned by a FitCircle account, so crediting
 * the owner would hand one account a referral for every person who joins by code.
 * A member who shares such a circle with their own code is still credited.
 *
 * Add a category here to exempt it; `ReferralService.resolve` is the only reader.
 */
export function isReferralCreditExemptCircle(
  circle: { is_official?: unknown; metadata?: unknown } | null | undefined
): boolean {
  return isStarterSquadCircle(circle);
}
