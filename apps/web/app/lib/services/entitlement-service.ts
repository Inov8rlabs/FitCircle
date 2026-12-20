import { logIgnoredQueryError } from '@/lib/api/route-errors';

import type { CampaignRow } from '../campaigns/model';
import { TIER_LIMITS, LEGACY_LIMITS } from '../config/tier-limits';
import { activeOffer, memberSinceFrom, MEMBER_EVENT_TYPES, proBadgeFor, type SubscriptionEventRow } from '../entitlements/pro-badge';
import { swrCache } from '../home-feed/cache';
import { RemoteConfigService } from '../remote-config/service';
import { Wave0Flags } from '@/lib/wave0/flags';
import { effectiveTier, proPassOf, rewardProExpired } from '../rewards/pro-state';
import { isValidTimezone } from '../streaks/streak-calculator';
import { createAdminSupabase } from '../supabase-admin';
import {
  type EntitlementLimits,
  type EntitlementsResponse,
  type FeatureEntitlement,
  type SubscriptionTier,
  ALL_FEATURE_KEYS,
} from '../types/body-composition';
import { DEFAULT_ALLOWANCE_TIMEZONE, UNLIMITED_FITZY_ALLOWANCE, unmeteredFoodScanAllowance, type FoodScanAllowance } from '../usage/allowance';

import { CampaignService } from './campaign-service';
import { FeatureFlagService } from './feature-flag-service';
import { UsageService } from './usage-service';

/**
 * EntitlementService — server-driven feature gating (BODY_COMP_BUILD_CONTRACT §2).
 *
 * Source of truth is the `feature_gates` table (feature_key → required_tier) plus
 * `profiles.subscription_tier`. Everything ships FREE today; flipping a gate row to
 * 'premium' (service-role only, no client writes) makes:
 *  - gated API routes return 403 PREMIUM_REQUIRED via `requireFeature`
 *  - clients show their lock state via GET /api/mobile/entitlements (`allowed: false`)
 * with zero client releases and nothing hardcoded.
 *
 * Fail-open by design: a missing gate row (unseeded environment) is treated as free —
 * gating must stay invisible until Ani explicitly flips a gate.
 */
/**
 * Campaign rows for the Pro-badge offer (user-independent): per instance,
 * fresh 30 s, served stale up to 10 min while refreshing — same policy as the
 * home feed's campaign cache, so Admin Tools edits show within ~30 s.
 */
export const proOfferCampaignsCache = swrCache<CampaignRow[]>(() => CampaignService.fetchActiveRows(), {
  ttlMs: 30_000,
  maxStaleMs: 600_000,
  label: 'pro-badge campaigns',
});

export class EntitlementService {
  /**
   * Full entitlement map for a user — the payload of GET /api/mobile/entitlements.
   * `timezone` (x-client-timezone) only decides which local day a campaign offer
   * is live on; absent → UTC.
   */
  static async getEntitlements(userId: string, opts: { timezone?: string | null; now?: Date } = {}): Promise<EntitlementsResponse> {
    const supabase = createAdminSupabase();
    const now = opts.now ?? new Date();
    const timezone = isValidTimezone(opts.timezone) ? opts.timezone : 'UTC';
    // Allowance windows use the request zone, else the profile zone, else New York (§2.1) —
    // pass the raw value through so UsageService can apply that fallback.
    const requestTz = isValidTimezone(opts.timezone) ? opts.timezone : null;
    const [{ data: profileRow }, { data: gates }, flag, trialGate, extras] = await Promise.all([
      supabase
        .from('profiles')
        .select(
          'subscription_tier, subscription_status, subscription_platform, subscription_product_id, subscription_expires_at, subscription_will_renew'
        )
        .eq('id', userId)
        .maybeSingle(),
      supabase.from('feature_gates').select('feature_key, required_tier'),
      // Master switch for the subscription surface — fail-closed on any error.
      FeatureFlagService.isFeatureEnabled('subscriptions', userId, supabase).catch(() => ({
        enabled: false,
      })),
      // Migration 112 columns, read separately so a missing column (or any
      // error) can never break the core entitlement read: unknown → no trial
      // date, gate 'none' (fail open, ONBOARDING_V2 §5.5).
      readTrialAndGate(supabase, userId),
      // Pro badge + member since (USER_TARGETS_CONTRACT §4). Never throws.
      readBadgeInputs(supabase, userId, now, timezone),
    ]);

    // A rewarded pass (or winner days) that has ended is free NOW, not at the next hourly sweep
    // (REWARDED_PRO_SPEC §3.5): settle it (re-pin a longer grant, else downgrade) and re-read.
    let profile = profileRow;
    if (profile && rewardProExpired(profile, now)) {
      try {
        const { RewardedProService } = await import('./rewarded-pro-service');
        await RewardedProService.settleExpired(userId, now);
        const { data: fresh } = await supabase
          .from('profiles')
          .select('subscription_tier, subscription_status, subscription_platform, subscription_product_id, subscription_expires_at, subscription_will_renew')
          .eq('id', userId)
          .maybeSingle();
        if (fresh) profile = fresh;
      } catch (e: unknown) {
        console.error('[EntitlementService] settling an ended rewarded pass failed:', e instanceof Error ? e.message : String(e));
      }
    }
    const tier = effectiveTier(profile, now);

    const features: Record<string, FeatureEntitlement> = {};
    for (const gate of gates ?? []) {
      const requiredTier = normalizeTier(gate.required_tier);
      features[gate.feature_key as string] = {
        allowed: requiredTier === 'free' || tier === 'premium',
        requiredTier,
      };
    }
    // Any known key missing from the table (unseeded env) defaults to free/allowed.
    for (const key of ALL_FEATURE_KEYS) {
      if (!features[key]) features[key] = { allowed: true, requiredTier: 'free' };
    }

    // Free-tier limits from remote config (TRIAL_FIRST_SPEC §5–§6): only resolved for free users
    // with the gate live; the food allowance adds one count query.
    const live = (k: string) => features[k]?.requiredTier === 'premium';
    // Workouts 1.2.0 Pro gate (docs/WORKOUTS_SPEC.md §10.4): `workouts_access` block. Lazy import
    // (the workouts access service depends on this one); fail-soft → the block is omitted.
    const workoutsLocked = features.workouts_training?.allowed === false;
    const workoutsAccess = import('../workouts/services/access-service')
      .then(({ WorkoutAccessService }) => WorkoutAccessService.block(userId, { locked: workoutsLocked, now, timezone: requestTz }))
      .catch((e: unknown) => {
        console.error('[EntitlementService] workouts_access failed:', e instanceof Error ? e.message : String(e));
        return null;
      });
    const [fitzyFree, foodAi, foodScans, fitzyAllowance, clientConfig] = await Promise.all([
      tier === 'free' && live('fitzy_unlimited')
        ? Promise.all([
            UsageService.freeFitzyLimit(userId).catch(() => TIER_LIMITS.free.fitzyMessagesPerDay),
            // + messages unlocked by rewarded videos today (REWARDED_PRO_SPEC §3.5).
            UsageService.fitzyBonusToday(userId, requestTz).catch(() => 0),
          ]).then(([base, bonus]) => base + bonus)
        : Promise.resolve(null),
      UsageService.foodAiAllowance(userId, tier, live('food_ai_unlimited')).catch(() => ({
        total: tier === 'free' && live('food_ai_unlimited') ? TIER_LIMITS.free.foodAiAnalysesTotal : null,
        remaining: null,
      })),
      // 1.1.5 allowances (ENGAGEMENT_115_SPEC §2.3, §3.3). Never fail the entitlement read.
      UsageService.foodScanAllowance(userId, tier, live('food_ai_unlimited'), requestTz).catch((e: unknown) => {
        console.error('[EntitlementService] foodScanAllowance failed:', e instanceof Error ? e.message : String(e));
        return null;
      }),
      UsageService.fitzyAllowanceFor(userId, tier, live('fitzy_unlimited'), requestTz).catch((e: unknown) => {
        console.error('[EntitlementService] fitzyAllowance failed:', e instanceof Error ? e.message : String(e));
        return null;
      }),
      readClientConfig(userId),
    ]);
    // Legacy meter: 1.1.5 requests (daily allowance resolved > 0) see what the next scan may use;
    // every other request keeps the lifetime remaining (1.1.2–1.1.4 pre-gate on it).
    const foodAiRemaining =
      foodScans && foodScans.dailyLimit !== null && foodScans.remaining !== null ? foodScans.remaining : foodAi.remaining;

    const subscriptionsEnabled = flag.enabled === true;
    const trial = trialState(tier, profile?.subscription_status, profile?.subscription_expires_at, trialGate.trialEndsAt);
    const workouts = await workoutsAccess;
    return {
      ...(workouts ? { workouts_access: workouts } : {}),
      tier,
      features,
      limits: {
        ...computeLimits(tier, features),
        ...(fitzyFree !== null ? { fitzyMessagesPerDay: fitzyFree } : {}),
        foodAiAnalysesTotal: foodAi.total,
        foodAiAnalysesRemaining: foodAiRemaining,
      },
      allowances: {
        foodScans: foodScans ?? fallbackFoodScans(tier === 'free' && live('food_ai_unlimited'), tier, foodAi, requestTz ?? DEFAULT_ALLOWANCE_TIMEZONE),
        fitzy: fitzyAllowance ?? { ...UNLIMITED_FITZY_ALLOWANCE },
      },
      clientConfig,
      // Additive (1.1.0): the Home crown marker + "member since" for Pro status.
      proBadge: proBadgeFor({
        offer: extras.offer,
        isPro: tier === 'premium',
        isTrial: trial.isTrial || profile?.subscription_status === 'trialing',
        subscriptionsEnabled,
        paywallLastOpenedAt: extras.paywallLastOpenedAt,
      }),
      memberSince: memberSinceFrom(extras.events, trialGate.trialStartedAt),
      subscription: {
        status: profile?.subscription_status ?? null,
        platform: profile?.subscription_platform ?? null,
        productId: profile?.subscription_product_id ?? null,
        expiresAt: profile?.subscription_expires_at ?? null,
        willRenew: profile?.subscription_will_renew ?? false,
        source: subscriptionSource(tier, profile?.subscription_platform, profile?.subscription_product_id),
        isTrial: trial.isTrial,
        trialEndsAt: trial.trialEndsAt,
      },
      subscriptionsEnabled,
      gate: trialGate.gate,
      locked: isLocked(trialGate.gate, tier, subscriptionsEnabled),
      proPass: proPassOf(profile, now),
    };
  }

  /** Is the subscription surface live for this user? Fail-closed. */
  static async areSubscriptionsEnabled(userId: string): Promise<boolean> {
    try {
      const supabase = createAdminSupabase();
      const flag = await FeatureFlagService.isFeatureEnabled('subscriptions', userId, supabase);
      return flag.enabled === true;
    } catch {
      return false;
    }
  }

  /** Is a single feature allowed for this user? Missing gate row → allowed (free). */
  static async isFeatureAllowed(userId: string, featureKey: string): Promise<boolean> {
    const supabase = createAdminSupabase();
    const { data: gate, error: gateError } = await supabase
      .from('feature_gates')
      .select('required_tier')
      .eq('feature_key', featureKey)
      .maybeSingle();
    logIgnoredQueryError('EntitlementService.isFeatureAllowed', gateError);

    if (!gate || normalizeTier(gate.required_tier) === 'free') return true;

    const { data: profile, error: profileError } = await supabase
      .from('profiles')
      .select('subscription_tier, subscription_platform, subscription_product_id, subscription_expires_at')
      .eq('id', userId)
      .maybeSingle();
    logIgnoredQueryError('EntitlementService.isFeatureAllowed', profileError);
    return effectiveTier(profile) === 'premium';
  }

  /**
   * Server-side enforcement for gated routes: throws Error('PREMIUM_REQUIRED')
   * (mapped to 403 {error:{code:'PREMIUM_REQUIRED'}} by the route boilerplate).
   */
  static async requireFeature(userId: string, featureKey: string): Promise<void> {
    const allowed = await this.isFeatureAllowed(userId, featureKey);
    if (!allowed) throw new Error('PREMIUM_REQUIRED');
  }
}

/**
 * profiles.subscription_tier predates this feature (001 allows 'enterprise'); the API
 * contract only speaks free|premium, so any paid-looking tier collapses to 'premium'.
 * Exported so other services (e.g. StreakShieldService) share the same collapse.
 */
export function normalizeTier(raw: string | null | undefined): SubscriptionTier {
  return raw === 'premium' || raw === 'enterprise' ? 'premium' : 'free';
}

type OnboardingGate = 'none' | 'subscription_required';

/**
 * allowances.foodScans when the allowance read failed: the lifetime numbers already read
 * (never 'unlimited' for a metered free user).
 */
function fallbackFoodScans(
  metered: boolean,
  tier: SubscriptionTier,
  lifetime: { total: number | null; remaining: number | null },
  timezone: string
): FoodScanAllowance {
  if (!metered) return unmeteredFoodScanAllowance(tier === 'premium' ? 'unlimited' : 'legacy', timezone);
  const remaining = lifetime.remaining ?? 0;
  return {
    mode: remaining > 0 ? 'starter' : 'exhausted',
    remaining,
    starterTotal: lifetime.total,
    starterRemaining: remaining,
    dailyLimit: null,
    dailyRemaining: null,
    resetsAt: null,
    timezone,
  };
}

/** entitlements.clientConfig (ENGAGEMENT_115_SPEC §1.3, §8). Fail-soft to the code defaults (both on). */
async function readClientConfig(userId: string): Promise<{
  mealSharePrompt: boolean;
  streakSaveOffer: boolean;
  wave0Q5: boolean;
  onboardingBlueprint: boolean;
  starterSquad: boolean;
  quickSave: boolean;
  webWorkouts: boolean;
}> {
  const [mealSharePrompt, streakSaveOffer, wave0] = await Promise.all([
    RemoteConfigService.enumValue('meal_share_prompt', { userId }).catch(() => 'on'),
    RemoteConfigService.enumValue('streak_save_offer', { userId }).catch(() => 'on'),
    Wave0Flags.resolve({ userId }),
  ]);
  return {
    mealSharePrompt: mealSharePrompt !== 'off',
    streakSaveOffer: streakSaveOffer !== 'off',
    wave0Q5: wave0.master,
    onboardingBlueprint: wave0.onboardingBlueprint,
    starterSquad: wave0.starterSquad,
    quickSave: wave0.quickSave,
    webWorkouts: wave0.webWorkouts,
  };
}

/** profiles.trial_ends_at + onboarding_gate (migration 112). Never throws. */
async function readTrialAndGate(
  supabase: ReturnType<typeof createAdminSupabase>,
  userId: string
): Promise<{ trialEndsAt: string | null; trialStartedAt: string | null; gate: OnboardingGate }> {
  try {
    const { data, error } = await supabase
      .from('profiles')
      .select('trial_ends_at, trial_started_at, onboarding_gate')
      .eq('id', userId)
      .maybeSingle();
    if (error || !data) return { trialEndsAt: null, trialStartedAt: null, gate: 'none' };
    return {
      trialEndsAt: typeof data.trial_ends_at === 'string' ? data.trial_ends_at : null,
      trialStartedAt: typeof data.trial_started_at === 'string' ? data.trial_started_at : null,
      gate: data.onboarding_gate === 'subscription_required' ? 'subscription_required' : 'none',
    };
  } catch {
    return { trialEndsAt: null, trialStartedAt: null, gate: 'none' };
  }
}

/**
 * Inputs for proBadge + memberSince, each read fail-soft (a missing column or
 * table, or any error, yields "unknown" — never a failed entitlement read):
 *  - the active offer (Admin Tools campaign, else env),
 *  - profiles.paywall_last_opened_at (migration 115),
 *  - the user's purchase events (subscription_events).
 */
async function readBadgeInputs(
  supabase: ReturnType<typeof createAdminSupabase>,
  userId: string,
  now: Date,
  timezone: string
): Promise<{ offer: ReturnType<typeof activeOffer>; paywallLastOpenedAt: string | null; events: SubscriptionEventRow[] }> {
  const [offer, paywallLastOpenedAt, events] = await Promise.all([
    proOfferCampaignsCache
      .get()
      .catch(() => [] as CampaignRow[])
      .then((rows) => activeOffer(rows ?? [], now, timezone))
      .catch(() => null),
    (async () => {
      try {
        const { data, error } = await supabase.from('profiles').select('paywall_last_opened_at').eq('id', userId).maybeSingle();
        return !error && typeof data?.paywall_last_opened_at === 'string' ? (data.paywall_last_opened_at) : null;
      } catch {
        return null;
      }
    })(),
    (async () => {
      try {
        const { data, error } = await supabase
          .from('subscription_events')
          .select('type, store, environment, event_timestamp, raw')
          .eq('user_id', userId)
          .in('type', [...MEMBER_EVENT_TYPES])
          .order('event_timestamp', { ascending: true })
          .limit(50);
        return error ? [] : ((data ?? []) as SubscriptionEventRow[]);
      } catch {
        return [];
      }
    })(),
  ]);
  return { offer, paywallLastOpenedAt, events };
}

/**
 * In a free trial = status 'trialing' with Pro access. The end date is the
 * recorded trial end, else the current period end (a trial's period ends when
 * the trial does).
 */
export function trialState(
  tier: SubscriptionTier,
  status: string | null | undefined,
  expiresAt: string | null | undefined,
  trialEndsAt: string | null
): { isTrial: boolean; trialEndsAt: string | null } {
  const isTrial = tier === 'premium' && status === 'trialing';
  return { isTrial, trialEndsAt: isTrial ? (trialEndsAt ?? expiresAt ?? null) : null };
}

/**
 * Locked screen (ONBOARDING_V2 §5.5): the hard gate is set and the user has no
 * Pro. Never locks while the subscription surface is switched off — there would
 * be no way to subscribe.
 */
export function isLocked(gate: OnboardingGate, tier: SubscriptionTier, subscriptionsEnabled: boolean): boolean {
  return gate === 'subscription_required' && tier !== 'premium' && subscriptionsEnabled;
}

/**
 * Display quotas, respecting gate darkness: while a gate is dark the LEGACY
 * limit applies to everyone (identical to pre-subscription behavior); once
 * live, the tier's limit. Infinity serializes as null ("unlimited").
 */
function computeLimits(
  tier: SubscriptionTier,
  features: Record<string, FeatureEntitlement>
): EntitlementLimits {
  const live = (key: string) => features[key]?.requiredTier === 'premium';
  const asJson = (n: number) => (Number.isFinite(n) ? n : null);
  return {
    foodAiParsesPerDay: asJson(
      live('food_ai_unlimited') ? TIER_LIMITS[tier].foodAiParsesPerDay : LEGACY_LIMITS.foodAiParsesPerDay
    ),
    fitzyMessagesPerDay: asJson(
      live('fitzy_unlimited') ? TIER_LIMITS[tier].fitzyMessagesPerDay : LEGACY_LIMITS.fitzyMessagesPerDay
    ),
    maxActiveCreatedCircles: asJson(
      live('circles_unlimited') ? TIER_LIMITS[tier].maxActiveCreatedCircles : Number.POSITIVE_INFINITY
    ),
    historyDays: asJson(
      live('history_extended') ? TIER_LIMITS[tier].historyDays : Number.POSITIVE_INFINITY
    ),
  };
}

/**
 * Where premium comes from, for "Pro until … · earned by inviting friends".
 * Promotional grants pin product_id to 'referral' or 'complimentary'
 * (ComplimentaryGrantService.applyToProfile), rewarded Pro to 'rewarded_pass' / 'winner_pro'.
 */
export function subscriptionSource(
  tier: SubscriptionTier,
  platform: string | null | undefined,
  productId: string | null | undefined
): 'store' | 'referral' | 'complimentary' | 'rewarded_pass' | null {
  if (tier !== 'premium') return null;
  if (platform === 'promotional') {
    if (productId === 'referral') return 'referral';
    // A video pass (REWARDED_PRO_SPEC §3.5). Circle-round winner days ('winner_pro') read as complimentary.
    if (productId === 'rewarded_pass') return 'rewarded_pass';
    return 'complimentary';
  }
  return platform ? 'store' : null;
}
