/**
 * Rewarded Pro time on the profile entitlement cache (docs/REWARDED_PRO_SPEC.md §3.5). Pure.
 *
 * A rewarded pass (or a circle-round winner grant) pins the profile exactly like a
 * complimentary grant: tier premium, status active, platform 'promotional', product
 * 'rewarded_pass' (or 'winner_pro'), expires_at = the end of the rewarded time.
 *
 * The hourly /api/cron/referrals sweep downgrades expired promotional Pro, but a 24-hour pass
 * must stop at its end, not up to an hour later: every read that decides Pro goes through
 * `effectiveTier`, which reports free the moment rewarded time has ended, before any cron.
 */
import { REWARDED_PASS_PRODUCT, WINNER_PRO_PRODUCT, type ProPassView } from './types';

export interface ProfileSubscriptionFields {
  subscription_tier?: string | null;
  subscription_status?: string | null;
  subscription_platform?: string | null;
  subscription_product_id?: string | null;
  subscription_expires_at?: string | null;
}

/** Columns a caller must select for these helpers. */
export const PROFILE_SUBSCRIPTION_COLUMNS = 'subscription_tier, subscription_status, subscription_platform, subscription_product_id, subscription_expires_at';

const premiumTier = (tier: string | null | undefined) => tier === 'premium' || tier === 'enterprise';
const ms = (iso: string | null | undefined): number | null => {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : t;
};

export function isRewardProduct(productId: string | null | undefined): boolean {
  return productId === REWARDED_PASS_PRODUCT || productId === WINNER_PRO_PRODUCT;
}

/** The profile is pinned to rewarded Pro time (pass or winner days), expired or not. */
export function isRewardPinned(p: ProfileSubscriptionFields): boolean {
  return premiumTier(p.subscription_tier) && p.subscription_platform === 'promotional' && isRewardProduct(p.subscription_product_id);
}

/** Rewarded Pro time pinned on the profile has ended (the cron has not downgraded it yet). */
export function rewardProExpired(p: ProfileSubscriptionFields, now: Date = new Date()): boolean {
  if (!isRewardPinned(p)) return false;
  const exp = ms(p.subscription_expires_at);
  return exp !== null && exp <= now.getTime();
}

/** 'premium' | 'free' as every gate should see it: ended rewarded time is free. */
export function effectiveTier(p: ProfileSubscriptionFields | null | undefined, now: Date = new Date()): 'free' | 'premium' {
  if (!p || !premiumTier(p.subscription_tier)) return 'free';
  return rewardProExpired(p, now) ? 'free' : 'premium';
}

/** Entitlements / rewards `proPass`. */
export function proPassOf(p: ProfileSubscriptionFields | null | undefined, now: Date = new Date()): ProPassView {
  if (!p || !premiumTier(p.subscription_tier)) return { active: false };
  if (p.subscription_platform !== 'promotional' || p.subscription_product_id !== REWARDED_PASS_PRODUCT) return { active: false };
  const exp = ms(p.subscription_expires_at);
  if (exp === null || exp <= now.getTime()) return { active: false };
  return { active: true, expiresAt: new Date(exp).toISOString() };
}

/** A live App Store / Play / web subscription or store trial (a real subscriber). */
export function hasStoreOrTrial(p: ProfileSubscriptionFields | null | undefined, now: Date = new Date()): boolean {
  if (!p || !premiumTier(p.subscription_tier)) return false;
  if (!p.subscription_platform || p.subscription_platform === 'promotional') return false;
  const exp = ms(p.subscription_expires_at);
  return exp === null || exp > now.getTime();
}

/**
 * Where the user's Pro comes from right now:
 *  store    live store / web subscription or trial
 *  granted  complimentary / referral grant (admin, invites) — or any other promotional Pro
 *  rewarded rewarded pass or winner days (still running)
 *  null     free (incl. ended rewarded time)
 */
export function proSourceOf(p: ProfileSubscriptionFields | null | undefined, now: Date = new Date()): 'store' | 'granted' | 'rewarded' | null {
  if (effectiveTier(p, now) !== 'premium' || !p) return null;
  if (hasStoreOrTrial(p, now)) return 'store';
  if (p.subscription_platform === 'promotional' && isRewardProduct(p.subscription_product_id)) return 'rewarded';
  if (p.subscription_platform === 'promotional') {
    // An expired complimentary pin waits for the hourly sweep; it is not Pro worth protecting.
    const exp = ms(p.subscription_expires_at);
    if (exp !== null && exp <= now.getTime()) return null;
    return 'granted';
  }
  // Premium with no platform (legacy rows): treat as a grant.
  return 'granted';
}
