/**
 * Rewarded Pro wire + storage types (docs/REWARDED_PRO_SPEC.md). Field names and enum values
 * here ARE the client contract (iOS / Android build against them): never rename.
 */

/** Offers a user can watch a video for. */
export const REWARDED_OFFERS = ['pro_pass', 'fitzy_messages', 'streak_shield'] as const;
export type RewardedOffer = (typeof REWARDED_OFFERS)[number];

/** reward_claims.offer: the video offers plus the server-issued circle-round winner grant. */
export type ClaimOffer = RewardedOffer | 'winner_pro';

export const CLAIM_STATUSES = ['pending', 'pending_verification', 'granted', 'rejected', 'expired'] as const;
export type ClaimStatus = (typeof CLAIM_STATUSES)[number];

/** Why an offer is unavailable (spec §3.1). */
export type UnavailableReason = 'daily_cap' | 'weekly_cap' | 'window_closed' | 'has_pro' | 'disabled';

/**
 * Placements the clients send (spec §3.2, §6.5). Unknown values are stored as null, never rejected.
 * Workouts 1.2.0 (WORKOUTS_SPEC §10): `workout_start` (the start-session paywall), `workout_plan_save`
 * (the save-your-plan paywall), `workouts_teaser` (Home feed teaser card), `workouts_trial_ended`
 * (plan_saved teaser "Free Pro day" + ended sheet): the 403 paywall's placement equals its trigger.
 * None of them is a PAYWALL_PLACEMENT: the feed-offer rule (rewarded_feed_offer) applies to them.
 * Must stay a subset of the tracking plan's `rewarded_placement` enum (RewardedPlacement).
 */
export const KNOWN_PLACEMENTS = [
  'onboarding_paywall',
  'feed_card',
  'fitzy_limit',
  'paywall',
  'pro_pass_chip',
  'workout_plan',
  'food_scan_limit',
  'workout_start',
  'workout_plan_save',
  'workouts_teaser',
  'workouts_trial_ended',
] as const;

/** The client capability (X-Client-Features) and the home-feed card type. */
export const REWARDED_CLIENT_FEATURE = 'rewarded@1';
export const REWARDED_CARD_TYPE = 'rewarded_offer';
export const REWARDED_CARD_VERSION = 1;

/** profiles.subscription_product_id values for rewarded Pro time (subscription_platform = 'promotional'). */
export const REWARDED_PASS_PRODUCT = 'rewarded_pass';
export const WINNER_PRO_PRODUCT = 'winner_pro';

/** Ad unit key the clients map to their platform's rewarded ad unit id. */
export const REWARDED_AD_UNIT = 'rewarded';

/** A pending claim may be completed for this long after creation. */
export const CLAIM_TTL_MS = 30 * 60_000;

export type RewardPayload =
  | { type: 'pro_pass'; hours: number; expiresAt?: string }
  | { type: 'fitzy_messages'; count: number }
  | { type: 'streak_shield'; count: number }
  | { type: 'pro_days'; days: number; expiresAt?: string };

/** A reward_claims row (the columns the service reads/writes). */
export interface RewardClaimRow {
  id: string;
  user_id: string;
  offer: ClaimOffer;
  placement: string | null;
  status: ClaimStatus;
  reward: Record<string, unknown>;
  local_day: string;
  ad_network: string | null;
  ad_unit_id: string | null;
  ssv_transaction_id: string | null;
  ssv_verified_at: string | null;
  client_completed_at: string | null;
  granted_at: string | null;
  expires_at: string | null;
  dedupe_key: string | null;
  created_at: string;
}

export interface RewardedConfig {
  enabled: boolean;
  proPassHours: number;
  proPassWindowDays: number;
  proPassMaxPerDay: number;
  fitzyMessages: number;
  fitzyMaxPerDay: number;
  shieldMaxPerWeek: number;
  requireSsv: boolean;
  skipAllowed: boolean;
  winnerProDays: number;
  /** rewarded_feed_offer: 'pro_pass' = the pass for every free user outside paywalls. */
  feedOffer: 'auto' | 'pro_pass';
}

export interface ProPassView {
  active: boolean;
  expiresAt?: string;
}

export interface OfferView {
  offer: RewardedOffer;
  available: boolean;
  reward: RewardPayload;
  title: string;
  cta: string;
  remainingToday: number;
  reason?: UnavailableReason;
}

export interface RewardsResponse {
  enabled: boolean;
  adUnit: string;
  proPass: ProPassView;
  offers: OfferView[];
  paywall: { skipAllowed: boolean };
  adTargeting: AdTargeting;
}

export interface CreateClaimResponse {
  claimId: string;
  ssv: { userId: string; customData: string };
  expiresAt: string;
}

export interface ClaimView {
  claimId: string;
  status: ClaimStatus;
  reward: Record<string, unknown>;
  proPass: ProPassView;
  fitzy: { bonusToday: number };
}

/** Paywall config `rewardedOption` (spec §3.7). */
export interface RewardedOption {
  offer: 'pro_pass';
  hours: number;
  available: boolean;
  cta: string;
  reason?: UnavailableReason;
}

/** Fitzy UPGRADE_REQUIRED `details.rewarded` (spec §3.6). */
export interface FitzyRewardedDetail {
  offer: 'fitzy_messages';
  count: number;
  available: true;
  cta: string;
}

/** Home feed card props (spec §4). */
export interface RewardedCardProps {
  offer: RewardedOffer;
  title: string;
  body: string;
  cta: string;
  reward: RewardPayload;
  /**
   * Optional, additive (rewarded_offer@1): clients that know the style draw the celebratory
   * Pro pass card; older clients ignore these and draw title / body / cta.
   */
  style?: 'celebrate';
  /** Small uppercase label above the title, e.g. "FREE PRO DAY". */
  eyebrow?: string;
  /** What the reward unlocks, 2-3 short lines (only real Pro features). */
  perks?: string[];
  /** One line under the button, e.g. "One short video · no purchase needed". */
  note?: string;
}

/** Contextual ad request signals (remote config ads_keywords / ads_content_urls). Hints only. */
export interface AdTargeting {
  keywords: string[];
  /** AdRequest content URL; null = none. */
  contentUrl: string | null;
  neighboringContentUrls: string[];
}

/** 409 REWARD_UNAVAILABLE. */
export class RewardUnavailableError extends Error {
  constructor(public readonly reason: UnavailableReason) {
    super(`Reward unavailable: ${reason}`);
    this.name = 'RewardUnavailableError';
  }
}

export class RewardNotFoundError extends Error {
  constructor() {
    super('Claim not found');
    this.name = 'RewardNotFoundError';
  }
}

export function isRewardedOffer(v: unknown): v is RewardedOffer {
  return typeof v === 'string' && (REWARDED_OFFERS as readonly string[]).includes(v);
}

/** Stored placement: a known value, else any short snake_case token, else null. */
export function normalizePlacement(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const s = v.trim().toLowerCase();
  return /^[a-z][a-z0-9_]{0,39}$/.test(s) ? s : null;
}
