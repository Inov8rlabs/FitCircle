/**
 * RewardedProService — rewarded videos that unlock a Pro pass, Fitzy messages or a streak
 * shield, and Pro days for circle-round winners (docs/REWARDED_PRO_SPEC.md).
 *
 * Flow (spec §3): POST /rewards/claims creates a pending claim BEFORE the ad (eligibility +
 * caps) → the client shows the ad with SSV options {userId, customData: claimId} → the SDK's
 * reward callback calls /complete → grant now (rewarded_require_ssv = 0, or SSV already in) or
 * `pending_verification` until AdMob's callback reaches /api/ads/admob-ssv.
 *
 * Source of truth: reward_claims (migration 140). Granted rows give rewarded Pro time
 * (reward.expiresAt), today's Fitzy bonus (reward.count) and the caps. A pass pins the profile
 * like a complimentary grant (ComplimentaryGrantService.pinBest); every downgrade path holds it
 * while it runs, and `effectiveTier` makes it free the moment it ends.
 *
 * Missing table → every offer unavailable ('disabled'), claims 409, nothing else affected.
 * Dependencies are injectable (`RewardedProService.deps`) for unit tests.
 */
import { randomUUID } from 'crypto';

import { trackServerEventInBackground } from '../analytics/amplitude-server';
import { AnalyticsEvents } from '../analytics/events.generated';
import { loadAdTargeting, loadRewardedConfig } from '../rewards/config';
import {
  daysSince,
  decideOffer,
  extendedExpiry,
  feedCardProps,
  fitzyRewardedDetail,
  offerView,
  rewardedOption,
  skipAllowed,
  type OfferDecision,
  type OfferFacts,
} from '../rewards/eligibility';
import { effectiveTier, hasStoreOrTrial, isRewardPinned, proPassOf, proSourceOf, rewardProExpired, type ProfileSubscriptionFields } from '../rewards/pro-state';
import { ssvUserToken, verifyAdMobSsv } from '../rewards/ssv';
import { activeRewardPro, fitzyBonusSince, RewardStoreUnavailableError, supabaseRewardClaimStore, type RewardClaimStore } from '../rewards/store';
import {
  CLAIM_TTL_MS,
  KNOWN_PLACEMENTS,
  REWARDED_AD_UNIT,
  REWARDED_OFFERS,
  REWARDED_PASS_PRODUCT,
  RewardNotFoundError,
  RewardUnavailableError,
  isRewardedOffer,
  normalizePlacement,
  type ClaimView,
  type CreateClaimResponse,
  type FitzyRewardedDetail,
  type RewardClaimRow,
  type AdTargeting,
  type RewardedCardProps,
  type RewardedConfig,
  type RewardedOffer,
  type RewardedOption,
  type RewardsResponse,
  type UnavailableReason,
} from '../rewards/types';
import { createAdminSupabase } from '../supabase-admin';
import { allowanceTimezone, localDayWindow } from '../usage/allowance';

import { ComplimentaryGrantService } from './complimentary-grant-service';
import { NotificationOrchestrator } from './notification-orchestrator';
import { ProLifecyclePushService } from './pro-lifecycle-push-service';
import { StreakShieldService } from './streak-shield-service';
import { UsageService } from './usage-service';

const HOUR = 3_600_000;
const DAY = 86_400_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The profile columns this service reads. */
export interface RewardProfile extends ProfileSubscriptionFields {
  id: string;
  created_at?: string | null;
  timezone?: string | null;
}

const PROFILE_COLUMNS =
  'id, created_at, timezone, subscription_tier, subscription_status, subscription_platform, subscription_product_id, subscription_expires_at';

/** Request facts the remote config + local day need. */
export interface RewardRequestContext {
  platform?: 'ios' | 'android' | 'web' | null;
  appVersion?: string | null;
  /** x-client-timezone (validated or raw; invalid → profile zone → New York). */
  timezone?: string | null;
}

export interface RewardDeps {
  store: RewardClaimStore;
  now(): Date;
  uuid(): string;
  config(userId: string | null, ctx: RewardRequestContext): Promise<RewardedConfig>;
  /** Contextual ad request signals (remote config), never throws. */
  adTargeting(userId: string | null, ctx: RewardRequestContext): Promise<AdTargeting>;
  profile(userId: string): Promise<RewardProfile | null>;
  fitzyMetered(): Promise<boolean>;
  /** Free shield bank room (max − available), null when unknown. */
  shieldRoom(userId: string): Promise<number | null>;
  /** Credit one shield; returns how many were banked (0 = bank full). */
  creditShield(userId: string): Promise<number>;
  /** Re-pin the profile to the best free Pro (grants + rewarded time). */
  pinPro(userId: string): Promise<boolean>;
  /** The active complimentary/referral grant's end (null = lifetime), or undefined when none. */
  activeGrantExpiry(userId: string): Promise<string | null | undefined>;
  /** Downgrade an ended rewarded pin to free (guarded on the exact pinned state). */
  downgrade(userId: string, pinned: RewardProfile): Promise<void>;
  track(event: { name: string; userId: string; properties: Record<string, string | number | boolean>; insertId?: string }): void;
}

export const defaultRewardDeps: RewardDeps = {
  store: supabaseRewardClaimStore,
  now: () => new Date(),
  uuid: () => randomUUID(),
  config: (userId, ctx) => loadRewardedConfig({ userId, platform: ctx.platform ?? null, appVersion: ctx.appVersion ?? null }),
  adTargeting: (userId, ctx) => loadAdTargeting({ userId, platform: ctx.platform ?? null, appVersion: ctx.appVersion ?? null }),
  async profile(userId) {
    const { data, error } = await createAdminSupabase().from('profiles').select(PROFILE_COLUMNS).eq('id', userId).maybeSingle();
    if (error) throw new Error(`profile read failed: ${error.message}`);
    return (data as RewardProfile | null) ?? null;
  },
  fitzyMetered: () => UsageService.fitzyMetered(),
  async shieldRoom(userId) {
    const inv = await StreakShieldService.getInventory(userId);
    return Math.max(0, inv.rules.maxBalance - inv.available);
  },
  creditShield: (userId) => StreakShieldService.creditPurchased(userId, 1, 'rewarded_ad'),
  pinPro: (userId) => ComplimentaryGrantService.pinBest(userId),
  async activeGrantExpiry(userId) {
    const g = await ComplimentaryGrantService.activeGrant(userId);
    return g ? g.expires_at : undefined;
  },
  async downgrade(userId, pinned) {
    let q = createAdminSupabase()
      .from('profiles')
      .update({
        subscription_tier: 'free',
        subscription_status: 'cancelled',
        subscription_platform: null,
        subscription_product_id: null,
        subscription_will_renew: false,
        subscription_synced_at: new Date().toISOString(),
      })
      .eq('id', userId)
      .eq('subscription_platform', 'promotional');
    // Only the exact ended pin: a purchase or a new pass that landed meanwhile is left alone.
    if (pinned.subscription_product_id) q = q.eq('subscription_product_id', pinned.subscription_product_id);
    if (pinned.subscription_expires_at) q = q.eq('subscription_expires_at', pinned.subscription_expires_at);
    const { error } = await q;
    if (error) throw new Error(`downgrade failed: ${error.message}`);
  },
  track({ name, userId, properties, insertId }) {
    trackServerEventInBackground({ event_type: name, user_id: userId, event_properties: properties, ...(insertId ? { insert_id: insertId } : {}) }, name);
  },
};

/** Statuses that hold a slot in the caps. */
const COUNTED: RewardClaimRow['status'][] = ['granted', 'pending_verification'];
const OPEN: RewardClaimRow['status'][] = ['pending', 'pending_verification'];

interface LoadedState {
  cfg: RewardedConfig;
  profile: RewardProfile | null;
  facts: OfferFacts;
  timezone: string;
  localDay: string;
  dayStart: Date;
}

export class RewardedProService {
  static deps: RewardDeps = defaultRewardDeps;

  /** Test hook. */
  static useDeps(overrides: Partial<RewardDeps> | null): void {
    this.deps = overrides ? { ...defaultRewardDeps, ...overrides } : defaultRewardDeps;
  }

  // ------------------------------------------------------------------ state

  private static async load(
    userId: string,
    ctx: RewardRequestContext,
    opts: { profile?: RewardProfile | null; wantShield?: boolean } = {}
  ): Promise<LoadedState> {
    const d = this.deps;
    const now = d.now();
    const [cfg, profile] = await Promise.all([
      d.config(userId, ctx),
      opts.profile !== undefined ? Promise.resolve(opts.profile) : d.profile(userId),
    ]);
    const timezone = allowanceTimezone(ctx.timezone ?? null, profile?.timezone ?? null);
    const day = localDayWindow(timezone, now);
    const proSource = proSourceOf(profile, now);

    let storeAvailable = true;
    let recent: RewardClaimRow[] = [];
    if (cfg.enabled) {
      try {
        // One read covers today's caps and the rolling 7-day shield cap.
        recent = await d.store.list(userId, { statuses: COUNTED, createdSince: new Date(now.getTime() - 8 * DAY).toISOString(), limit: 200 });
      } catch (err) {
        if (!(err instanceof RewardStoreUnavailableError)) throw err;
        storeAvailable = false;
      }
    }
    const usedToday: OfferFacts['usedToday'] = {};
    for (const r of recent) {
      if (r.local_day === day.day && isRewardedOffer(r.offer)) usedToday[r.offer] = (usedToday[r.offer] ?? 0) + 1;
    }
    const weekAgo = now.getTime() - 7 * DAY;
    const shieldsThisWeek = recent.filter((r) => r.offer === 'streak_shield' && Date.parse(r.created_at) >= weekAgo).length;

    const needFitzy = cfg.enabled && storeAvailable && proSource === null && cfg.fitzyMaxPerDay > 0;
    const needShield = opts.wantShield !== false && cfg.enabled && storeAvailable && proSource === null && cfg.shieldMaxPerWeek > 0 && shieldsThisWeek < cfg.shieldMaxPerWeek;
    const [fitzyMetered, shieldRoom] = await Promise.all([
      needFitzy ? d.fitzyMetered().catch(() => false) : Promise.resolve(false),
      needShield ? d.shieldRoom(userId).catch(() => null) : Promise.resolve(null),
    ]);

    return {
      cfg,
      profile,
      timezone,
      localDay: day.day,
      dayStart: day.start,
      facts: {
        proSource,
        daysSinceSignup: daysSince(profile?.created_at, now),
        usedToday,
        shieldsThisWeek,
        fitzyMetered,
        shieldRoom,
        storeAvailable,
      },
    };
  }

  private static decisions(s: LoadedState): OfferDecision[] {
    // Not a paywall: rewarded_feed_offer = pro_pass lifts the pass signup window here.
    return REWARDED_OFFERS.map((o) => decideOffer(o, s.cfg, s.facts, null));
  }

  // ------------------------------------------------------------------ GET /rewards

  static async getRewards(userId: string, ctx: RewardRequestContext): Promise<RewardsResponse> {
    const s = await this.load(userId, ctx);
    const decisions = this.decisions(s);
    // Shield offer only listed when it can ever be offered.
    const listed = decisions.filter((d) => d.offer !== 'streak_shield' || s.cfg.shieldMaxPerWeek > 0);
    // The skip rule is the onboarding paywall's: its pass keeps the signup window.
    const pass = decideOffer('pro_pass', s.cfg, s.facts, 'onboarding_paywall');
    return {
      enabled: s.cfg.enabled && s.facts.storeAvailable,
      adUnit: REWARDED_AD_UNIT,
      proPass: proPassOf(s.profile, this.deps.now()),
      offers: listed.map((d) => offerView(d, s.cfg)),
      paywall: { skipAllowed: skipAllowed(s.cfg, pass.available) },
      adTargeting: await this.deps.adTargeting(userId, ctx),
    };
  }

  // ------------------------------------------------------------------ surfaces

  /** Paywall config additions for rewarded@1 clients (spec §3.7). Signed-out → unavailable, skip allowed. */
  static async paywallOption(userId: string | null, ctx: RewardRequestContext): Promise<{ rewardedOption: RewardedOption; skipAllowed: boolean }> {
    if (!userId) {
      const cfg = await this.deps.config(null, ctx);
      const d: OfferDecision = { offer: 'pro_pass', available: false, reason: 'disabled', remaining: 0 };
      return { rewardedOption: rewardedOption(d, cfg), skipAllowed: true };
    }
    const s = await this.load(userId, ctx, { wantShield: false });
    const pass = decideOffer('pro_pass', s.cfg, s.facts, 'paywall');
    return { rewardedOption: rewardedOption(pass, s.cfg), skipAllowed: skipAllowed(s.cfg, pass.available) };
  }

  /**
   * Can this user watch for a Pro pass right now at `placement`? (Workouts teaser `plan_saved`
   * "Free Pro day", WORKOUTS_SPEC §10.5.) Never throws: any failure → false (hide the option).
   */
  static async passAvailable(userId: string, ctx: RewardRequestContext, placement: string | null = null): Promise<boolean> {
    try {
      const s = await this.load(userId, ctx, { wantShield: false });
      return decideOffer('pro_pass', s.cfg, s.facts, placement).available;
    } catch (err: any) {
      console.warn('[rewards] passAvailable failed:', err?.message ?? err);
      return false;
    }
  }

  /** Fitzy UPGRADE_REQUIRED `details.rewarded` (spec §3.6), null when unavailable. Never throws. */
  static async fitzyDetail(userId: string, ctx: RewardRequestContext): Promise<FitzyRewardedDetail | null> {
    try {
      const s = await this.load(userId, ctx, { wantShield: false });
      return fitzyRewardedDetail(decideOffer('fitzy_messages', s.cfg, s.facts), s.cfg);
    } catch (err: any) {
      console.warn('[rewards] fitzyDetail failed:', err?.message ?? err);
      return null;
    }
  }

  /** Home feed `rewarded_offer@1` props, null = no card (spec §4). Never throws. */
  static async feedCard(
    profile: RewardProfile & Record<string, unknown>,
    info: { platform?: 'ios' | 'android' | 'web' | null; appVersion?: string | null; clientTimezone?: string | null },
    _now?: Date
  ): Promise<RewardedCardProps | null> {
    try {
      const ctx: RewardRequestContext = { platform: info.platform ?? null, appVersion: info.appVersion ?? null, timezone: info.clientTimezone ?? null };
      // Pro (incl. a running pass) never sees the card: skip every read.
      if (effectiveTier(profile, this.deps.now()) === 'premium') return null;
      // The shield bank read (getInventory) only when neither a pass nor a Fitzy unlock is available.
      const s = await this.load(profile.id, ctx, { profile, wantShield: false });
      const first = feedCardProps(this.decisions(s).filter((d) => d.offer !== 'streak_shield'), s.cfg, s.facts.proSource);
      if (first || s.cfg.shieldMaxPerWeek <= 0 || s.facts.shieldsThisWeek >= s.cfg.shieldMaxPerWeek) return first;
      const shieldRoom = await this.deps.shieldRoom(profile.id).catch(() => null);
      const shield = decideOffer('streak_shield', s.cfg, { ...s.facts, shieldRoom });
      return feedCardProps([shield], s.cfg, s.facts.proSource);
    } catch (err: any) {
      console.warn('[rewards] feedCard failed:', err?.message ?? err);
      return null;
    }
  }

  /**
   * The admin preview's typical member (no real account, no claims): the `rewarded_offer@1`
   * props a free member `daysSinceSignup` into their account gets from the live config before
   * watching anything today. Same pick as [feedCard]: a pass while the window is open, else a
   * Fitzy unlock (when Fitzy is metered), else a shield. Never throws.
   */
  static async previewFeedCard(
    profile: ProfileSubscriptionFields & { created_at?: string | null },
    info: { platform?: 'ios' | 'android' | 'web' | null; appVersion?: string | null; clientTimezone?: string | null },
    now?: Date
  ): Promise<RewardedCardProps | null> {
    try {
      const at = now ?? this.deps.now();
      // Pro (a lifecycle persona's free Pro, a pass) never sees the card.
      if (proSourceOf(profile, at) !== null) return null;
      const ctx: RewardRequestContext = { platform: info.platform ?? null, appVersion: info.appVersion ?? null, timezone: info.clientTimezone ?? null };
      const cfg = await this.deps.config(null, ctx);
      const fitzyMetered = cfg.enabled && cfg.fitzyMaxPerDay > 0 ? await this.deps.fitzyMetered().catch(() => false) : false;
      const facts: OfferFacts = {
        proSource: null,
        daysSinceSignup: daysSince(profile.created_at, at),
        usedToday: {},
        shieldsThisWeek: 0,
        fitzyMetered,
        shieldRoom: null,
        storeAvailable: true,
      };
      return feedCardProps(REWARDED_OFFERS.map((o) => decideOffer(o, cfg, facts, 'feed_card')), cfg, null);
    } catch (err: any) {
      console.warn('[rewards] previewFeedCard failed:', err?.message ?? err);
      return null;
    }
  }

  // ------------------------------------------------------------------ claims

  static async createClaim(userId: string, body: { offer?: unknown; placement?: unknown }, ctx: RewardRequestContext): Promise<CreateClaimResponse> {
    if (!isRewardedOffer(body.offer)) {
      const e: any = new Error(`offer must be one of ${REWARDED_OFFERS.join(', ')}`);
      e.code = 'VALIDATION_ERROR';
      throw e;
    }
    const offer = body.offer;
    const d = this.deps;
    const s = await this.load(userId, ctx);
    const decision = decideOffer(offer, s.cfg, s.facts, normalizePlacement(body.placement));
    if (!decision.available) throw new RewardUnavailableError(decision.reason ?? 'disabled');

    const now = d.now();
    // A pending claim the client never completed (ad closed early, app killed) is superseded so
    // the user can try again right away; it never counted toward the caps.
    try {
      const open = await d.store.list(userId, { offers: [offer], statuses: ['pending'], limit: 20 });
      for (const c of open) {
        if (!c.client_completed_at && !c.ssv_verified_at) await d.store.transition(c.id, ['pending'], { status: 'expired' });
      }
    } catch (err) {
      if (err instanceof RewardStoreUnavailableError) throw new RewardUnavailableError('disabled');
      throw err;
    }

    const id = d.uuid();
    const expiresAt = new Date(now.getTime() + CLAIM_TTL_MS).toISOString();
    const reward =
      offer === 'pro_pass'
        ? { type: 'pro_pass', hours: s.cfg.proPassHours }
        : offer === 'fitzy_messages'
          ? { type: 'fitzy_messages', count: s.cfg.fitzyMessages }
          : { type: 'streak_shield', count: 1 };
    try {
      await d.store.insert({
        id,
        user_id: userId,
        offer,
        placement: normalizePlacement(body.placement),
        status: 'pending',
        reward,
        local_day: s.localDay,
        ad_network: null,
        ad_unit_id: null,
        ssv_transaction_id: null,
        ssv_verified_at: null,
        client_completed_at: null,
        granted_at: null,
        expires_at: expiresAt,
        dedupe_key: null,
        created_at: now.toISOString(),
      });
    } catch (err) {
      if (err instanceof RewardStoreUnavailableError) throw new RewardUnavailableError('disabled');
      throw err;
    }
    // userId for AdMob is a per-claim token, never the account id (privacy: no user ID to the ad network).
    return { claimId: id, ssv: { userId: ssvUserToken(id), customData: id }, expiresAt };
  }

  private static async ownClaim(userId: string, id: string): Promise<RewardClaimRow> {
    if (!UUID_RE.test(id)) throw new RewardNotFoundError();
    let claim: RewardClaimRow | null;
    try {
      claim = await this.deps.store.get(id);
    } catch (err) {
      if (err instanceof RewardStoreUnavailableError) throw new RewardNotFoundError();
      throw err;
    }
    // Someone else's claim reads exactly like a missing one.
    if (!claim || claim.user_id.toLowerCase() !== userId.toLowerCase() || claim.offer === 'winner_pro') throw new RewardNotFoundError();
    return claim;
  }

  /** An open claim past its 30 minutes with no SSV is expired (persisted). */
  private static async expireIfStale(claim: RewardClaimRow): Promise<RewardClaimRow> {
    const now = this.deps.now();
    if (!OPEN.includes(claim.status) || claim.ssv_verified_at || !claim.expires_at || Date.parse(claim.expires_at) > now.getTime()) return claim;
    const next = await this.deps.store.transition(claim.id, OPEN, { status: 'expired' });
    return next ?? (await this.deps.store.get(claim.id)) ?? claim;
  }

  static async getClaim(userId: string, id: string, ctx: RewardRequestContext): Promise<ClaimView> {
    const claim = await this.expireIfStale(await this.ownClaim(userId, id));
    return this.view(claim, ctx);
  }

  static async completeClaim(
    userId: string,
    id: string,
    body: { adRewarded?: unknown; adNetwork?: unknown; adUnitId?: unknown },
    ctx: RewardRequestContext
  ): Promise<ClaimView> {
    const d = this.deps;
    let claim = await this.ownClaim(userId, id);
    // Idempotent: a settled claim answers with its result.
    if (!OPEN.includes(claim.status)) return this.view(claim, ctx);
    claim = await this.expireIfStale(claim);
    if (!OPEN.includes(claim.status)) return this.view(claim, ctx);

    const now = d.now();
    const str = (v: unknown, max: number) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
    const stamp: Partial<RewardClaimRow> = {
      client_completed_at: claim.client_completed_at ?? now.toISOString(),
      ad_network: claim.ad_network ?? str(body.adNetwork, 40),
      ad_unit_id: claim.ad_unit_id ?? str(body.adUnitId, 120),
    };

    if (body.adRewarded === false) {
      const rejected = await d.store.transition(claim.id, OPEN, { ...stamp, status: 'rejected', reward: { ...claim.reward, reason: 'not_rewarded' } });
      return this.view(rejected ?? (await d.store.get(claim.id)) ?? claim, ctx);
    }

    const cfg = await d.config(userId, ctx);
    if (!cfg.requireSsv || claim.ssv_verified_at) {
      await d.store.update(claim.id, stamp);
      const granted = await this.grant({ ...claim, ...stamp }, cfg, !!claim.ssv_verified_at);
      return this.view(granted, ctx);
    }
    const waiting = await d.store.transition(claim.id, ['pending'], { ...stamp, status: 'pending_verification' });
    if (!waiting) {
      // Raced with the SSV callback (or a second complete): answer with whatever it is now.
      return this.view((await d.store.get(claim.id)) ?? claim, ctx);
    }
    return this.view(waiting, ctx);
  }

  /**
   * Grant an open claim exactly once (status flip is the lock). Re-checks the caps and Pro
   * state; an ineligible claim is rejected with reward.reason. Returns the settled row.
   */
  private static async grant(claim: RewardClaimRow, cfg: RewardedConfig, verified: boolean): Promise<RewardClaimRow> {
    const d = this.deps;
    const now = d.now();
    const userId = claim.user_id;
    const reject = async (reason: UnavailableReason | 'bank_full') => {
      const row = await d.store.transition(claim.id, OPEN, { status: 'rejected', reward: { ...claim.reward, reason } });
      return row ?? (await d.store.get(claim.id)) ?? claim;
    };

    const granted = await d.store.list(userId, { offers: [claim.offer], statuses: ['granted'], createdSince: new Date(now.getTime() - 8 * DAY).toISOString(), limit: 200 });
    const others = granted.filter((r) => r.id !== claim.id);
    let reward: Record<string, unknown>;

    if (claim.offer === 'pro_pass') {
      const profile = await d.profile(userId);
      const source = proSourceOf(profile, now);
      if (source === 'store' || source === 'granted') return reject('has_pro');
      if (others.filter((r) => r.local_day === claim.local_day).length >= cfg.proPassMaxPerDay) return reject('daily_cap');
      const hours = typeof claim.reward.hours === 'number' ? (claim.reward.hours) : cfg.proPassHours;
      const current = await activeRewardPro(userId, now, d.store);
      reward = { type: 'pro_pass', hours, expiresAt: extendedExpiry(now, current?.expiresAt, hours * HOUR) };
    } else if (claim.offer === 'fitzy_messages') {
      if (others.filter((r) => r.local_day === claim.local_day).length >= cfg.fitzyMaxPerDay) return reject('daily_cap');
      reward = { type: 'fitzy_messages', count: typeof claim.reward.count === 'number' ? claim.reward.count : cfg.fitzyMessages };
    } else if (claim.offer === 'streak_shield') {
      const weekAgo = now.getTime() - 7 * DAY;
      if (others.filter((r) => Date.parse(r.created_at) >= weekAgo).length >= cfg.shieldMaxPerWeek) return reject('weekly_cap');
      const room = await d.shieldRoom(userId).catch(() => null);
      if (room !== null && room <= 0) return reject('bank_full');
      reward = { type: 'streak_shield', count: 1 };
    } else {
      return claim;
    }

    const row = await d.store.transition(claim.id, OPEN, { status: 'granted', granted_at: now.toISOString(), reward });
    if (!row) return (await d.store.get(claim.id)) ?? claim; // someone else settled it

    // Side effects after the flip (exactly once). Fitzy bonus is derived from the row itself.
    try {
      if (row.offer === 'pro_pass') await d.pinPro(userId);
      if (row.offer === 'streak_shield') {
        const banked = await d.creditShield(userId);
        if (banked <= 0) await d.store.update(row.id, { reward: { ...reward, count: 0, reason: 'bank_full' } });
      }
    } catch (err: any) {
      // The claim stays granted; a pass is re-pinned by the next holdIfGranted / GET /rewards.
      console.error('[rewards] grant side effect failed:', row.id, err?.message ?? err);
    }
    const e = AnalyticsEvents.rewardedRewardGranted({
      offer: row.offer as RewardedOffer,
      ...(row.placement && isKnownPlacement(row.placement) ? { placement: row.placement } : {}),
      claim_id: row.id,
      ...(typeof reward.hours === 'number' ? { hours: reward.hours } : {}),
      ...(typeof reward.count === 'number' ? { count: reward.count } : {}),
      verified,
    });
    d.track({ name: e.name, userId, properties: e.properties as Record<string, string | number | boolean>, insertId: `reward-granted:${row.id}` });
    return row;
  }

  private static async view(claim: RewardClaimRow, ctx: RewardRequestContext): Promise<ClaimView> {
    const d = this.deps;
    const now = d.now();
    let profile: RewardProfile | null = null;
    try {
      profile = await d.profile(claim.user_id);
    } catch {
      profile = null;
    }
    // A granted pass whose pin was lost (side effect failed) is re-pinned here.
    if (claim.status === 'granted' && claim.offer === 'pro_pass' && !proPassOf(profile, now).active && !hasStoreOrTrial(profile, now)) {
      const exp = typeof claim.reward.expiresAt === 'string' ? Date.parse(claim.reward.expiresAt) : NaN;
      if (!Number.isNaN(exp) && exp > now.getTime()) {
        try {
          await d.pinPro(claim.user_id);
          profile = await d.profile(claim.user_id);
        } catch (err: any) {
          console.error('[rewards] re-pin failed:', err?.message ?? err);
        }
      }
    }
    const tz = allowanceTimezone(ctx.timezone ?? null, profile?.timezone ?? null);
    const bonusToday = await fitzyBonusSince(claim.user_id, localDayWindow(tz, now).start, d.store);
    return {
      claimId: claim.id,
      status: claim.status,
      reward: claim.reward,
      proPass: proPassOf(profile, now),
      fitzy: { bonusToday },
    };
  }

  // ------------------------------------------------------------------ AdMob SSV

  /**
   * GET /api/ads/admob-ssv. 400 = bad signature (AdMob shows it in the console test);
   * 503 = Google's keys or our table unavailable (AdMob retries); 200 for every verified
   * callback, even an unknown / duplicate / mismatched claim (logged, nothing granted).
   */
  static async handleSsv(rawQuery: string): Promise<{ status: 200 | 400 | 503; outcome: string }> {
    const d = this.deps;
    const verified = await verifyAdMobSsv(rawQuery, d.now().getTime());
    if (!verified.ok) return { status: verified.reason === 'keys_unavailable' ? 503 : 400, outcome: verified.reason };
    const p = verified.params;
    const claimId = p.customData ?? '';
    if (!UUID_RE.test(claimId)) return { status: 200, outcome: 'no_claim' };
    let claim: RewardClaimRow | null;
    try {
      claim = await d.store.get(claimId);
    } catch (err) {
      if (err instanceof RewardStoreUnavailableError) return { status: 503, outcome: 'store_unavailable' };
      throw err;
    }
    if (!claim || claim.offer === 'winner_pro') return { status: 200, outcome: 'unknown_claim' };
    // Current apps send the per-claim token; claims created before 2026-12-06 carried the
    // account id (accepted for those only — they expire 30 minutes after creation).
    const sentUser = p.userId ?? '';
    const userOk = !!sentUser && (sentUser === ssvUserToken(claim.id) || claim.user_id.toLowerCase() === sentUser.toLowerCase());
    if (!userOk) {
      console.warn('[admob-ssv] user mismatch for claim', claim.id);
      return { status: 200, outcome: 'user_mismatch' };
    }
    if (!p.transactionId) return { status: 200, outcome: 'no_transaction' };

    const now = d.now().toISOString();
    if (claim.ssv_transaction_id !== p.transactionId) {
      const rec = await d.store.recordSsv(claim.id, p.transactionId.slice(0, 200), now);
      if (rec === 'duplicate_transaction') return { status: 200, outcome: 'duplicate_transaction' };
      if (rec === 'already_verified') return { status: 200, outcome: 'already_verified' };
      claim = { ...claim, ssv_transaction_id: p.transactionId, ssv_verified_at: now };
      if (!claim.ad_network && p.adNetwork) await d.store.update(claim.id, { ad_network: p.adNetwork.slice(0, 40) });
    }
    if (!OPEN.includes(claim.status)) return { status: 200, outcome: claim.status === 'granted' ? 'already_granted' : `claim_${claim.status}` };
    // SSV is proof the video was watched: grant even if the client never called /complete.
    const cfg = await d.config(claim.user_id, {});
    const settled = await this.grant(claim, cfg, true);
    return { status: 200, outcome: settled.status };
  }

  // ------------------------------------------------------------------ winners

  /**
   * Circle-round winners (spec §3.5): each gets `winner_pro_days` of Pro, extending running
   * free Pro; subscribers / trials / lifetime grants are recorded but not granted. Idempotent
   * per (circle, round, user). Returns the per-winner result for the wrap-up snapshot.
   * Never throws (a failure leaves that winner out).
   */
  static async grantWinners(circleId: string, roundNumber: number, winnerIds: string[]): Promise<Record<string, { days: number; granted: boolean }>> {
    const d = this.deps;
    const out: Record<string, { days: number; granted: boolean }> = {};
    for (const userId of Array.from(new Set(winnerIds))) {
      try {
        const cfg = await d.config(userId, {});
        if (cfg.winnerProDays <= 0) continue;
        const key = `winner:${circleId}:${roundNumber}:${userId}`;
        const existing = await d.store.findByDedupeKey(key);
        if (existing) {
          out[userId] = { days: Number(existing.reward.days ?? cfg.winnerProDays), granted: existing.status === 'granted' };
          continue;
        }
        const now = d.now();
        const profile = await d.profile(userId);
        if (!profile) continue;
        const grantEnd = await d.activeGrantExpiry(userId);
        const base: RewardClaimRow = {
          id: d.uuid(),
          user_id: userId,
          offer: 'winner_pro',
          placement: 'circle_round',
          status: 'granted',
          reward: { type: 'pro_days', days: cfg.winnerProDays, circleId, round: roundNumber },
          local_day: localDayWindow(allowanceTimezone(null, profile.timezone ?? null), now).day,
          ad_network: null,
          ad_unit_id: null,
          ssv_transaction_id: null,
          ssv_verified_at: null,
          client_completed_at: null,
          granted_at: now.toISOString(),
          expires_at: null,
          dedupe_key: key,
          created_at: now.toISOString(),
        };
        if (hasStoreOrTrial(profile, now) || grantEnd === null) {
          // Paying (or lifetime Pro): the badge only.
          await this.insertDeduped({ ...base, status: 'rejected', granted_at: null, reward: { ...base.reward, reason: 'has_pro' } });
          out[userId] = { days: cfg.winnerProDays, granted: false };
          continue;
        }
        const current = await activeRewardPro(userId, now, d.store);
        const ends = [current?.expiresAt, grantEnd ?? undefined].filter((x): x is string => !!x).sort((a, b) => Date.parse(b) - Date.parse(a));
        const expiresAt = extendedExpiry(now, ends[0] ?? null, cfg.winnerProDays * DAY);
        const row = await this.insertDeduped({ ...base, reward: { ...base.reward, expiresAt } });
        if (row.status === 'granted') await d.pinPro(userId);
        out[userId] = { days: cfg.winnerProDays, granted: row.status === 'granted' };
      } catch (err: any) {
        if (!(err instanceof RewardStoreUnavailableError)) console.error('[rewards] winner grant failed:', circleId, userId, err?.message ?? err);
      }
    }
    return out;
  }

  private static async insertDeduped(row: RewardClaimRow): Promise<RewardClaimRow> {
    try {
      return await this.deps.store.insert(row);
    } catch (err) {
      if (err instanceof RewardStoreUnavailableError) throw err;
      const existing = row.dedupe_key ? await this.deps.store.findByDedupeKey(row.dedupe_key) : null;
      if (existing) return existing;
      throw err;
    }
  }

  // ------------------------------------------------------------------ expiry

  /**
   * An ended rewarded pin (pass or winner days): hold a longer grant / newer rewarded time,
   * else downgrade to free now. Returns true when the profile changed. Never throws.
   */
  static async settleExpired(userId: string, now: Date = this.deps.now()): Promise<boolean> {
    const d = this.deps;
    try {
      const profile = await d.profile(userId);
      if (!profile || !rewardProExpired(profile, now)) return false;
      if (!(await d.pinPro(userId))) await d.downgrade(userId, profile);
      if (profile.subscription_product_id === REWARDED_PASS_PRODUCT && profile.subscription_expires_at) {
        this.recordPassExpired(userId, profile.subscription_expires_at);
      }
      return true;
    } catch (err: any) {
      console.error('[rewards] settleExpired failed:', userId, err?.message ?? err);
      return false;
    }
  }

  /** Server `Pro Pass Expired` (one per pass end, deduped by insert_id across the lazy and cron paths). */
  static recordPassExpired(userId: string, expiresAt: string): void {
    try {
      const e = AnalyticsEvents.proPassExpired({});
      this.deps.track({ name: e.name, userId, properties: e.properties as Record<string, string | number | boolean>, insertId: `pro-pass-expired:${userId}:${expiresAt}` });
    } catch {
      // analytics only
    }
  }

  // ------------------------------------------------------------------ push (spec §7)

  /**
   * Hourly (from /api/cron/pro-lifecycle): "Your Pro pass ends in 3 hours" for passes ending
   * within 3 h (and > 30 min away) whose last claim was ≥ 6 h. One push per pass end
   * (dedupeKey pro_pass_ending:<user>:<end>). Cap, quiet hours and the journey toggle apply
   * (quiet hours → the next hourly run retries while the window lasts).
   */
  static async runPassEndingPushes(opts: { now?: Date; dryRun?: boolean } = {}): Promise<{ candidates: number; sent: number; outcomes: Record<string, number> }> {
    const d = this.deps;
    const now = opts.now ?? d.now();
    const summary = { candidates: 0, sent: 0, outcomes: {} as Record<string, number> };
    const bump = (k: string) => (summary.outcomes[k] = (summary.outcomes[k] ?? 0) + 1);
    const { data, error } = await createAdminSupabase()
      .from('profiles')
      .select('id, subscription_tier, subscription_platform, subscription_product_id, subscription_expires_at')
      .eq('subscription_platform', 'promotional')
      .eq('subscription_product_id', REWARDED_PASS_PRODUCT)
      .in('subscription_tier', ['premium', 'enterprise'])
      .gt('subscription_expires_at', new Date(now.getTime() + 30 * 60_000).toISOString())
      .lte('subscription_expires_at', new Date(now.getTime() + 3 * HOUR).toISOString())
      .limit(500);
    if (error) throw new Error(`pass-ending candidates: ${error.message}`);
    for (const p of (data ?? []) as RewardProfile[]) {
      summary.candidates++;
      try {
        if (!isRewardPinned(p) || !p.subscription_expires_at) continue;
        const cfg = await d.config(p.id, {});
        if (!cfg.enabled) {
          bump('disabled');
          continue;
        }
        const claims = await d.store.list(p.id, { offers: ['pro_pass'], statuses: ['granted'], limit: 20 });
        const endMs = Date.parse(p.subscription_expires_at);
        const last = claims.find((c) => typeof c.reward.expiresAt === 'string' && Math.abs(Date.parse(c.reward.expiresAt) - endMs) < 1000);
        const hours = typeof last?.reward.hours === 'number' ? (last.reward.hours) : null;
        if (hours === null || hours < 6) {
          bump(hours === null ? 'unknown_pass' : 'short_pass');
          continue;
        }
        const endsAt = new Date(endMs).toISOString();
        const type = 'pro_pass_ending';
        const dedupeKey = `${type}:${p.id}:${endsAt}`;
        if (await ProLifecyclePushService.alreadySent(p.id, type, dedupeKey)) {
          bump('already_sent');
          continue;
        }
        // "Tap to keep Pro" only when the Keep Pro chip can really extend the pass.
        const s = await this.load(p.id, {}, { wantShield: false });
        if (!decideOffer('pro_pass', s.cfg, s.facts, 'pro_pass_chip').available) {
          bump('no_extension');
          continue;
        }
        const left = Math.max(1, Math.round((endMs - now.getTime()) / HOUR));
        const title = `Your Pro pass ends in ${left === 1 ? '1 hour' : `${left} hours`}`;
        // Never "unlimited" about scans (docs/CONVERSION_SPRINT_SPEC.md §8.6). This is the body that is sent.
        const body = 'Keep Fitzy plans and scan every meal. Tap to keep Pro.';
        if (opts.dryRun) {
          bump('would_send');
          continue;
        }
        const res = await NotificationOrchestrator.send(p.id, type, { dedupeKey, title, body, proEndsAt: endsAt });
        if (res.sent) summary.sent++;
        bump(res.sent ? 'sent' : (res.reason ?? 'not_sent'));
      } catch (err: any) {
        console.error('[rewards] pass-ending push failed:', p.id, err?.message ?? err);
        bump('error');
      }
    }
    return summary;
  }
}

function isKnownPlacement(p: string): p is (typeof KNOWN_PLACEMENTS)[number] {
  return (KNOWN_PLACEMENTS as readonly string[]).includes(p);
}
