/**
 * FeedContext builder (spec §5 context.ts): one round of parallel, fail-soft
 * lookups. Every loader has a timeout; a failure or timeout leaves its fields
 * `null` ("unknown") — the feed still renders, hints just don't fire.
 *
 * The profile comes from the auth middleware (`profiles.*`), so timezone,
 * created_at and subscription tier cost nothing extra.
 */
import type { CampaignRow } from '@/lib/campaigns/model';
import type { QuickSaveCardProps } from '@/lib/quick-save/types';
import { effectiveTier, type ProfileSubscriptionFields } from '@/lib/rewards/pro-state';
import type { RewardedCardProps } from '@/lib/rewards/types';
import { CampaignService, featuredCampaign, viewerToday } from '@/lib/services/campaign-service';
import { ChatInboxService, type ChatInbox } from '@/lib/services/chat-inbox-service';
import { FeatureFlagService } from '@/lib/services/feature-flag-service';
import { ProfileCompletionService } from '@/lib/services/profile-completion-service';
import { VitalsService } from '@/lib/services/vitals-service';
import type { StarterSquadCardProps } from '@/lib/squads/types';
import { isValidTimezone } from '@/lib/streaks/streak-calculator';
import { createAdminSupabase } from '@/lib/supabase-admin';
import type { WorkoutTodayCardProps, WorkoutsTeaserCardProps } from '@/lib/workouts/types';

import { swrCache } from './cache';
import type { AppPlatform, ChatUnreadHint, FeedContext, ProfileCompletionFeedHint } from './types';

/**
 * Context budget. The loaders run in one parallel round; anything slower than
 * this is treated as unknown (null) so the feed answers on time — the home
 * feed is the apps' first screen and must keep a tight P95.
 */
export const CONTEXT_LOADER_TIMEOUT_MS = 250;
/** Budget for the promo journey-facts / promo-state reads (they decide the time-of-day meal card). */
export const PROMO_LOADER_TIMEOUT_MS = 600;

/**
 * User-independent tables, cached per instance (fresh 30 s, served stale up
 * to 10 min while refreshing). Warm requests spend no round trips on them.
 */
export const activeCampaignsCache = swrCache<CampaignRow[]>(() => CampaignService.fetchActiveRows(), {
  ttlMs: 30_000,
  maxStaleMs: 600_000,
  label: 'campaigns',
});

const FEED_FLAGS = ['referrals', 'subscriptions'] as const;
type FlagRow = { name: string; is_enabled: boolean | null; allowed_user_ids: string[] | null; allowed_tiers: string[] | null; rollout_percentage: number | null };

export const feedFlagsCache = swrCache<Map<string, FlagRow>>(
  async () => {
    const { data, error } = await createAdminSupabase()
      .from('feature_flags')
      .select('name, is_enabled, allowed_user_ids, allowed_tiers, rollout_percentage')
      .in('name', [...FEED_FLAGS]);
    if (error) throw error;
    return new Map(((data ?? []) as FlagRow[]).map((r) => [r.name, r]));
  },
  { ttlMs: 30_000, maxStaleMs: 600_000, label: 'feature flags' }
);

/** Same decision FeatureFlagService.isFeatureEnabled makes, from the cached row + the auth profile. */
async function flagOn(name: (typeof FEED_FLAGS)[number], profile: FeedProfile): Promise<boolean> {
  const flags = await feedFlagsCache.get();
  const tier = 'subscription_tier' in profile ? ((profile.subscription_tier as string | null) ?? null) : undefined;
  return FeatureFlagService.evaluate(flags.get(name), profile.id, tier).enabled === true;
}

/** Local hour from which a not-yet-checked-in streak counts as "at risk". */
export const STREAK_AT_RISK_HOUR = 18;

export type FeedProfile = Record<string, any> & { id: string };

export interface FeedRequestInfo {
  platform: AppPlatform | null;
  appVersion: string | null;
  appBuild: number | null;
  /** x-client-timezone (already validated) or null. */
  clientTimezone: string | null;
  /**
   * ISO alpha-2 from Vercel's edge (x-vercel-ip-country), upper-case; absent when the header is
   * missing or malformed. The comeback offer read uses it so the Home card is decided for the
   * same country as GET /api/mobile/offers (docs/CONVERSION_SPRINT_SPEC.md §4.7).
   */
  ipCountry?: string | null;
}

export interface CampaignHint {
  present: boolean;
  slug: string | null;
  phase: string | null;
}

/** Injected I/O so the builder is unit-testable. */
export interface ContextLoaders {
  campaign(profile: FeedProfile, timezone: string): Promise<CampaignHint>;
  referralProgramEnabled(profile: FeedProfile): Promise<boolean>;
  subscriptionsEnabled(profile: FeedProfile): Promise<boolean>;
  activeCircleCount(userId: string): Promise<number>;
  checkedIn(userId: string, localDate: string): Promise<boolean>;
  waterTodayMl(userId: string, timezone: string, profile: FeedProfile): Promise<number>;
  /** Unread chat summary (only called for clients that declare circle_chat). */
  chatUnread?(userId: string): Promise<ChatUnreadHint>;
  /** Profile completion (only called for clients that declare profile_completion). */
  profileCompletion?(profile: FeedProfile, now: Date): Promise<ProfileCompletionFeedHint>;
  /** Rewarded offer card props, null = no offer (only called for clients that declare rewarded_offer@1). */
  rewardedOffer?(profile: FeedProfile, info: FeedRequestInfo, now: Date): Promise<RewardedCardProps | null>;
  /** workout_today card props, null = no card (only called for clients that declare workout_today@1). */
  workoutToday?(profile: FeedProfile, info: FeedRequestInfo, now: Date): Promise<WorkoutTodayCardProps | null>;
  /** workouts_teaser card props, null = no card (only called for clients that declare workouts_teaser@1). */
  workoutsTeaser?(profile: FeedProfile, info: FeedRequestInfo, now: Date, opts: { rewardedSupported: boolean }): Promise<WorkoutsTeaserCardProps | null>;
  /** quick_save card props, null = no card (only called for clients that declare quick_save@1). */
  quickSave?(profile: FeedProfile, info: FeedRequestInfo, local: { timezone: string; date: string; hour: number }, now: Date): Promise<QuickSaveCardProps | null>;
  /** starter_squad card props, null = no card (only called for clients that declare starter_squad@1). */
  starterSquad?(profile: FeedProfile, info: FeedRequestInfo, now: Date): Promise<StarterSquadCardProps | null>;
}

/** /chats inbox → the circle_chat card hint. Pure. */
export function chatUnreadHint(inbox: ChatInbox): ChatUnreadHint {
  const target = inbox.chats.find((c) => c.circle_id === inbox.default_circle_id) ?? null;
  const unreadTarget = target && !target.muted && target.unread_count > 0 ? target : null;
  return {
    total_unread: inbox.total_unread,
    circles_with_unread: inbox.chats.filter((c) => !c.muted && c.unread_count > 0).length,
    circle_id: unreadTarget?.circle_id ?? null,
    circle_name: unreadTarget?.circle_name ?? null,
    unread_count: unreadTarget?.unread_count ?? 0,
    sender_display_name: unreadTarget?.last_message?.sender_display_name ?? null,
    preview: unreadTarget?.last_message?.preview ?? null,
  };
}

export const defaultContextLoaders: ContextLoaders = {
  async campaign(profile, timezone) {
    const rows = await activeCampaignsCache.get();
    const home = featuredCampaign(rows, profile.id, viewerToday(profile as any, timezone));
    return home ? { present: true, slug: home.slug, phase: home.phase } : { present: false, slug: null, phase: null };
  },
  // = ReferralService.isProgramEnabled: referrals AND subscriptions.
  async referralProgramEnabled(profile) {
    const [referrals, subscriptions] = await Promise.all([flagOn('referrals', profile), flagOn('subscriptions', profile)]);
    return referrals && subscriptions;
  },
  // = EntitlementService.areSubscriptionsEnabled.
  subscriptionsEnabled: (profile) => flagOn('subscriptions', profile),
  async activeCircleCount(userId) {
    const { count, error } = await createAdminSupabase()
      .from('fitcircle_members')
      .select('fitcircle_id', { count: 'exact', head: true })
      .eq('user_id', userId)
      .eq('status', 'active');
    if (error) throw error;
    return count ?? 0;
  },
  async checkedIn(userId, localDate) {
    const { data, error } = await createAdminSupabase()
      .from('streak_claims')
      .select('id')
      .eq('user_id', userId)
      .eq('claim_date', localDate)
      .limit(1);
    if (error) throw error;
    return (data ?? []).length > 0;
  },
  async waterTodayMl(userId, timezone, profile) {
    const today = await VitalsService.getHydrationToday(userId, { timezone, profile: profile as { timezone?: string | null; preferences?: unknown } });
    return today.todayMl ?? 0;
  },
  async chatUnread(userId) {
    return chatUnreadHint(await ChatInboxService.listChats(userId));
  },
  profileCompletion: (profile, now) => ProfileCompletionService.feedHint(profile, now),
  // Lazy: the rewards service pulls in the grant / usage services.
  rewardedOffer: (profile, info, now) =>
    import('@/lib/services/rewarded-pro-service').then(({ RewardedProService }) => RewardedProService.feedCard(profile, info, now)),
  // Lazy: keeps the workouts services out of the feed's import graph.
  workoutToday: (profile, info, now) =>
    import('@/lib/workouts/home-card-loader').then(({ loadWorkoutTodayCard }) => loadWorkoutTodayCard(profile.id, info.clientTimezone, now)),
  workoutsTeaser: (profile, info, now, opts) =>
    import('@/lib/workouts/teaser-card-loader').then(({ loadWorkoutsTeaserCard }) =>
      loadWorkoutsTeaserCard(
        profile,
        { platform: info.platform, appVersion: info.appVersion, clientTimezone: info.clientTimezone, rewardedSupported: opts.rewardedSupported },
        now
      )
    ),
  quickSave: (profile, info, local, now) =>
    import('@/lib/services/quick-save-service').then(({ QuickSaveService }) =>
      QuickSaveService.feedCard(
        profile,
        {
          platform: info.platform,
          appVersion: info.appVersion,
          timezone: local.timezone,
          localDate: local.date,
          localHour: local.hour,
          checkedInToday: null,
        },
        now
      )
    ),
  starterSquad: (profile, info, now) =>
    import('@/lib/services/starter-squad-service').then(({ StarterSquadService }) =>
      StarterSquadService.feedCard(
        profile,
        { platform: info.platform, appVersion: info.appVersion, clientTimezone: info.clientTimezone },
        now
      )
    ),
};

// ---------------------------------------------------------------------------
// Request parsing
// ---------------------------------------------------------------------------

type HeaderSource = { headers: { get(name: string): string | null } };

export function parsePlatform(raw: string | null | undefined): AppPlatform | null {
  const v = (raw ?? '').trim().toLowerCase();
  return v === 'ios' || v === 'android' || v === 'web' ? v : null;
}

/**
 * X-App-Platform (spec) or X-Platform (what Android already sends),
 * X-App-Version, X-App-Build, x-client-timezone. Missing → null.
 */
export function readRequestInfo(request: HeaderSource): FeedRequestInfo {
  const h = request.headers;
  const version = (h.get('x-app-version') ?? '').trim().slice(0, 32) || null;
  const buildRaw = (h.get('x-app-build') ?? '').trim();
  const build = /^\d{1,9}$/.test(buildRaw) ? Number(buildRaw) : null;
  const tz = h.get('x-client-timezone');
  const country = (h.get('x-vercel-ip-country') ?? '').trim().toUpperCase();
  return {
    platform: parsePlatform(h.get('x-app-platform') ?? h.get('x-platform')),
    appVersion: version,
    appBuild: build,
    clientTimezone: isValidTimezone(tz) ? tz : null,
    ...(/^[A-Z]{2}$/.test(country) ? { ipCountry: country } : {}),
  };
}

// ---------------------------------------------------------------------------
// Local time
// ---------------------------------------------------------------------------

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export function localParts(now: Date, timezone: string): { date: string; hour: number; weekday: number } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hourCycle: 'h23',
    weekday: 'short',
  }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  return {
    date: `${get('year')}-${get('month')}-${get('day')}`,
    hour: Number(get('hour')) % 24,
    weekday: Math.max(0, WEEKDAYS.indexOf(get('weekday'))),
  };
}

/** Resolve the user's timezone: client header → profile → UTC. */
export function resolveTimezone(info: FeedRequestInfo, profile: FeedProfile): string {
  if (info.clientTimezone) return info.clientTimezone;
  if (isValidTimezone(profile.timezone)) return profile.timezone;
  return 'UTC';
}

// ---------------------------------------------------------------------------
// Builder
// ---------------------------------------------------------------------------

/** Resolve to the loader's value, or null on error/timeout. Never throws. */
export async function softly<T>(run: () => Promise<T>, timeoutMs = CONTEXT_LOADER_TIMEOUT_MS): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(run),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
      }),
    ]);
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function daysSince(createdAt: unknown, now: Date): number | null {
  if (typeof createdAt !== 'string' && !(createdAt instanceof Date)) return null;
  const t = new Date(createdAt as string).getTime();
  if (Number.isNaN(t)) return null;
  return Math.max(0, Math.floor((now.getTime() - t) / 86_400_000));
}

export function proFromProfile(profile: FeedProfile): boolean | null {
  if (!('subscription_tier' in profile)) return null;
  // Ended rewarded Pro time is free immediately (REWARDED_PRO_SPEC §3.5).
  return effectiveTier(profile as ProfileSubscriptionFields) === 'premium';
}

export async function buildFeedContext(
  profile: FeedProfile,
  info: FeedRequestInfo,
  opts: {
    loaders?: ContextLoaders;
    now?: Date;
    timeoutMs?: number;
    wantChat?: boolean;
    wantProfileCompletion?: boolean;
    wantRewarded?: boolean;
    wantWorkoutToday?: boolean;
    wantWorkoutsTeaser?: boolean;
    wantQuickSave?: boolean;
    wantStarterSquad?: boolean;
    /** The client renders the rewarded flow (teaser "Free Pro day"). */
    rewardedSupported?: boolean;
  } = {}
): Promise<FeedContext> {
  const loaders = opts.loaders ?? defaultContextLoaders;
  const now = opts.now ?? new Date();
  const timezone = resolveTimezone(info, profile);
  const local = localParts(now, timezone);
  const t = opts.timeoutMs;
  const userId = profile.id;

  const chatLoader = loaders.chatUnread;
  const completionLoader = loaders.profileCompletion;
  const rewardedLoader = loaders.rewardedOffer;
  const workoutLoader = loaders.workoutToday;
  const teaserLoader = loaders.workoutsTeaser;
  const quickSaveLoader = loaders.quickSave;
  const starterSquadLoader = loaders.starterSquad;
  const [
    campaign,
    referralProgramEnabled,
    subscriptionsEnabled,
    circleCount,
    checkedInToday,
    waterMl,
    chatUnread,
    profileCompletion,
    rewardedOffer,
    workoutToday,
    workoutsTeaser,
    quickSave,
    starterSquad,
  ] = await Promise.all([
    softly(() => loaders.campaign(profile, timezone), t),
    softly(() => loaders.referralProgramEnabled(profile), t),
    softly(() => loaders.subscriptionsEnabled(profile), t),
    softly(() => loaders.activeCircleCount(userId), t),
    softly(() => loaders.checkedIn(userId, local.date), t),
    softly(() => loaders.waterTodayMl(userId, timezone, profile), t),
    opts.wantChat && chatLoader ? softly(() => chatLoader.call(loaders, userId), t) : Promise.resolve(null),
    opts.wantProfileCompletion && completionLoader ? softly(() => completionLoader.call(loaders, profile, now), t) : Promise.resolve(null),
    opts.wantRewarded && rewardedLoader ? softly(() => rewardedLoader.call(loaders, profile, info, now), t) : Promise.resolve(null),
    opts.wantWorkoutToday && workoutLoader ? softly(() => workoutLoader.call(loaders, profile, info, now), t) : Promise.resolve(null),
    opts.wantWorkoutsTeaser && teaserLoader
      ? softly(() => teaserLoader.call(loaders, profile, info, now, { rewardedSupported: opts.rewardedSupported === true }), t)
      : Promise.resolve(null),
    opts.wantQuickSave && quickSaveLoader
      ? softly(() => quickSaveLoader.call(loaders, profile, info, { timezone, date: local.date, hour: local.hour }, now), t)
      : Promise.resolve(null),
    opts.wantStarterSquad && starterSquadLoader
      ? softly(() => starterSquadLoader.call(loaders, profile, info, now), t)
      : Promise.resolve(null),
  ]);

  const isPro = proFromProfile(profile);
  return {
    userId,
    now,
    platform: info.platform,
    appVersion: info.appVersion,
    appBuild: info.appBuild,
    timezone,
    localDate: local.date,
    localHour: local.hour,
    localWeekday: local.weekday,
    daysSinceSignup: daysSince(profile.created_at, now),
    isPro,
    subscriptionsEnabled,
    hasCircle: circleCount === null ? null : circleCount > 0,
    circleCount,
    campaign,
    referralProgramEnabled,
    checkedInToday,
    streakAtRisk: checkedInToday === false && local.hour >= STREAK_AT_RISK_HOUR,
    waterLoggedToday: waterMl === null ? null : waterMl > 0,
    adsEligible: isPro === null ? null : !isPro,
    ...(opts.wantChat ? { chatUnread } : {}),
    ...(opts.wantProfileCompletion ? { profileCompletion } : {}),
    ...(opts.wantRewarded ? { rewardedOffer } : {}),
    ...(opts.wantWorkoutToday ? { workoutToday } : {}),
    ...(opts.wantWorkoutsTeaser ? { workoutsTeaser } : {}),
    ...(opts.wantQuickSave ? { quickSave } : {}),
    ...(opts.wantStarterSquad ? { starterSquad } : {}),
  };
}
