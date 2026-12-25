/**
 * PromoService — the I/O side of promo@1 (docs/PROMO_CARD_SPEC.md §5–§7,
 * docs/ACTIVATION_JOURNEY_SPEC.md §3): the feed's per-request promo reads,
 * promo_user_state writes from the home-feed events batch, and conversion
 * hooks (first meal logged, subscription started, Fitzy opened).
 *
 * Every write is best-effort and runs after the response; nothing here may
 * fail a feed, a food log, a webhook or a Fitzy request.
 */
import { recapPossible, type RecapTrialFields, type TrialRecapPlan, type TrialRecapRequest } from '@/lib/conversion/trial-recap/rules';
import { fitzyPlanPreviewReady, warmFitzyPlanPreview } from '@/lib/fitzy/plan-warmup';
import { swrCache } from '@/lib/home-feed/cache';
import { localClock } from '@/lib/journey/meal-slots';
import { confirmedOnly } from '@/lib/meal-drafts/config';
import { LIFECYCLE_PROMO_KEY_SET, type LifecycleFeedInput } from '@/lib/pro-lifecycle';
import {
  CONVERSION_WINDOW_DAYS,
  SYSTEM_PROMO_KEYS,
  promoKeyFromCardId,
  promosConfig,
  type JourneyComebackOffer,
  type JourneyFacts,
  type JourneyTrialRecap,
  type PromoStylesConfig,
  type PromoUserState,
} from '@/lib/promos';
import { REMOTE_CONFIG_REGISTRY, RemoteConfigService, codeDefault, type IntConfigKey, type RemoteConfigContext } from '@/lib/remote-config';
import { addDays } from '@/lib/streaks/streak-calculator';
import { createAdminSupabase } from '@/lib/supabase-admin';

import { ProLifecycleService, lifecycleConfigCache, lifecycleLive, type PublishedConfig } from './pro-lifecycle-service';
import { promoStylesCache } from './promo-style-store';
import { TrialConfig } from './trial-config';

export type ConversionKind = 'meal_logged' | 'subscription_started' | 'fitzy_opened';

/** Which promos a completed action converts (PROMO_CARD_SPEC §4 completion events). */
export const CONVERSIONS: Record<ConversionKind, readonly string[]> = {
  meal_logged: ['first_meal', 'log_meal_now'],
  // The Pro lifecycle cards (pro_expiring / pro_expired / trial_expiring) open the paywall too, and
  // so does the comeback offer card (CONVERSION_SPRINT_SPEC §4.7).
  subscription_started: ['pro_value', 'fitzy_recommendations', 'trial_comeback', ...LIFECYCLE_PROMO_KEY_SET],
  fitzy_opened: ['meet_fitzy'],
};

const SEEN_DAYS_KEPT = 14;

export interface PromoEventInput {
  card_id: string;
  event: 'impression' | 'tap' | 'dismiss' | 'cta';
  promo_id?: string;
  creative_id?: string;
  button?: 'primary' | 'secondary';
  /** Already-normalised occurred_at (or null → now). */
  occurredAt: string | null;
}

interface StateRow {
  user_id: string;
  promo_key: string;
  creative_id: string | null;
  first_seen_at: string | null;
  last_seen_at: string | null;
  impressions_total: number;
  impressions_day: number;
  day: string | null;
  seen_days: string[] | null;
  dismissed_at: string | null;
  tapped_at: string | null;
  tapped_button: string | null;
  converted_at: string | null;
  updated_at?: string;
}

export function stateFromRow(r: StateRow): PromoUserState {
  return {
    promoKey: r.promo_key,
    creativeId: r.creative_id ?? null,
    impressionsTotal: Number(r.impressions_total) || 0,
    impressionsDay: Number(r.impressions_day) || 0,
    day: r.day ?? null,
    seenDays: Array.isArray(r.seen_days) ? r.seen_days : [],
    dismissedAt: r.dismissed_at ?? null,
    tappedAt: r.tapped_at ?? null,
    convertedAt: r.converted_at ?? null,
  };
}

/**
 * Pure: fold one promo's events (in order) into its state row. `localDate`
 * is the viewer's local day (impressions_day / seen_days).
 */
export function applyPromoEvents(prev: StateRow | null, userId: string, promoKey: string, events: readonly PromoEventInput[], localDate: string, nowIso: string): StateRow {
  const row: StateRow = prev
    ? { ...prev, seen_days: [...(prev.seen_days ?? [])] }
    : {
        user_id: userId,
        promo_key: promoKey,
        creative_id: null,
        first_seen_at: null,
        last_seen_at: null,
        impressions_total: 0,
        impressions_day: 0,
        day: null,
        seen_days: [],
        dismissed_at: null,
        tapped_at: null,
        tapped_button: null,
        converted_at: null,
      };
  for (const e of events) {
    const at = e.occurredAt ?? nowIso;
    if (e.creative_id) row.creative_id = e.creative_id;
    switch (e.event) {
      case 'impression':
        row.impressions_total = (row.impressions_total || 0) + 1;
        if (row.day === localDate) row.impressions_day = (row.impressions_day || 0) + 1;
        else {
          row.day = localDate;
          row.impressions_day = 1;
        }
        row.seen_days = [localDate, ...(row.seen_days ?? []).filter((d) => d !== localDate)].sort().reverse().slice(0, SEEN_DAYS_KEPT);
        row.first_seen_at = row.first_seen_at ?? at;
        row.last_seen_at = at;
        break;
      case 'dismiss':
        row.dismissed_at = at;
        break;
      case 'tap':
      case 'cta':
        row.tapped_at = at;
        row.tapped_button = e.button ?? 'primary';
        break;
    }
  }
  row.updated_at = nowIso;
  return row;
}

/** Pure: should this conversion mark the row converted? (tap within the window, not converted yet). */
export function convertsNow(row: Pick<StateRow, 'tapped_at' | 'converted_at'>, now: Date): boolean {
  if (row.converted_at || !row.tapped_at) return false;
  const tapped = Date.parse(row.tapped_at);
  return !Number.isNaN(tapped) && now.getTime() - tapped <= CONVERSION_WINDOW_DAYS * 86_400_000 && tapped <= now.getTime() + 60_000;
}

/** Pro feature keys whose gate is live (required_tier = premium). User-independent → per-instance SWR cache. */
export const liveProFeaturesCache = swrCache<Set<string>>(
  async () => {
    const { data, error } = await createAdminSupabase().from('feature_gates').select('feature_key, required_tier');
    if (error) throw error;
    return new Set(((data ?? []) as Array<{ feature_key: string; required_tier: string | null }>).filter((g) => g.required_tier === 'premium').map((g) => g.feature_key));
  },
  { ttlMs: 60_000, maxStaleMs: 3_600_000, label: 'feature gates' }
);

/** Injected I/O for the feed (unit-testable). Each is ONE indexed read. */
export interface PromoLoaders {
  journeyFacts(userId: string, localDate: string): Promise<JourneyFacts>;
  promoState(userId: string): Promise<Map<string, PromoUserState>>;
  liveProFeatures(): Promise<Set<string>>;
  /** Pro lifecycle prompts: the published config + this viewer's state (input null when prompts are off). */
  proLifecycle?(profile: Record<string, any> & { id: string }, timezone: string, now: Date): Promise<LifecycleRound>;
  /** System promo looks (only called for promo_style@1 clients). */
  promoStyles?(): Promise<PromoStylesConfig>;
  /** Trial-first teaser: does a real Fitzy weekly-plan preview exist (this or last week)? Free + ready users only. */
  fitzyPlanReady?(userId: string, localDate: string): Promise<boolean>;
  /** Produce the free plan preview after the response when it's missing (best-effort). */
  warmFitzyPlan?(userId: string, timezone: string): Promise<unknown>;
  /** Free-trial length for trial copy (remote config `trial_days` for this request). */
  trialDays?(userId: string): Promise<number>;
  /** The unopened health_sync_update push of the last 24 h, for the synced_while_away card. */
  healthSyncAway?(userId: string, now: Date): Promise<{ title: string; body: string; kind: string } | null>;
  /**
   * The person's comeback offer for the `trial_comeback` card (CONVERSION_SPRINT_SPEC §4.7): `ready`
   * or `open`, inside its window and servable on this platform, else null. Reads only. Called only
   * for a request that declared conversion@1 and passed `comebackOfferReadWanted`.
   */
  comebackOffer?(userId: string, request: ComebackOfferRequest): Promise<JourneyComebackOffer | null>;
  /**
   * The facts of the `trial_recap` card (CONVERSION_SPRINT_SPEC §7.1): the person's own counts inside
   * the trial. Reads only. Called only with the plan `trialRecapReadWanted` returned, so only for a
   * request the card can be served to, in a trial, from recapAt until the trial ends.
   */
  trialRecap?(userId: string, plan: TrialRecapPlan): Promise<JourneyTrialRecap | null>;
}

/** What the feed request says about the caller, for the offer read. */
export interface ComebackOfferRequest {
  platform: 'ios' | 'android' | 'web' | null;
  appVersion: string | null;
  country: string | null;
  now: Date;
}

/** What the promo round learns about the Pro lifecycle prompts. */
export interface LifecycleRound {
  pub: PublishedConfig;
  /** Null when the prompts are off (no per-user reads were made). */
  input: LifecycleFeedInput | null;
}

export const defaultPromoLoaders: PromoLoaders = {
  async journeyFacts(userId, localDate) {
    const supabase = createAdminSupabase();
    const [last, recent] = await Promise.all([
      confirmedOnly(supabase.from('food_log_entries')
        .select('title, meal_type, logged_at'))
        .eq('user_id', userId)
        .eq('entry_type', 'food')
        .is('deleted_at', null)
        .order('logged_at', { ascending: false })
        .limit(1),
      confirmedOnly(supabase.from('food_log_entries')
        .select('entry_type, entry_date, meal_type, logged_at'))
        .eq('user_id', userId)
        .eq('entry_type', 'food')
        .is('deleted_at', null)
        .gte('entry_date', addDays(localDate, -1))
        .lte('entry_date', addDays(localDate, 1)),
    ]);
    if (last.error) throw last.error;
    if (recent.error) throw recent.error;
    return { lastMeal: ((last.data ?? [])[0] as JourneyFacts['lastMeal']) ?? null, recentEntries: (recent.data ?? []) as JourneyFacts['recentEntries'] };
  },
  async promoState(userId) {
    const { data, error } = await createAdminSupabase().from('promo_user_state').select('*').eq('user_id', userId);
    if (error) throw error;
    return new Map(((data ?? []) as StateRow[]).map((r) => [r.promo_key, stateFromRow(r)]));
  },
  liveProFeatures: () => liveProFeaturesCache.get(),
  async proLifecycle(profile, timezone, now) {
    const pub = await lifecycleConfigCache.get();
    if (!lifecycleLive(pub)) return { pub, input: null };
    return { pub, input: await ProLifecycleService.feedInput(profile, timezone, now, pub.config) };
  },
  async promoStyles() {
    return (await promoStylesCache.get()).config;
  },
  fitzyPlanReady: (userId, localDate) => fitzyPlanPreviewReady(userId, localDate),
  warmFitzyPlan: (userId, timezone) => warmFitzyPlanPreview(userId, timezone),
  trialDays: (userId) => TrialConfig.days(userId),
  // ONE indexed read (notification_log by user + type + sent_at): the unopened health-sync push.
  async healthSyncAway(userId, now) {
    const { data, error } = await createAdminSupabase()
      .from('notification_log')
      .select('title, body, data, sent_at, opened_at')
      .eq('user_id', userId)
      .eq('notification_type', 'health_sync_update')
      .eq('suppressed', false)
      .gte('sent_at', new Date(now.getTime() - 24 * 3_600_000).toISOString())
      .order('sent_at', { ascending: false })
      .limit(1);
    if (error) throw error;
    const row = ((data ?? []) as Array<{ title: string | null; body: string | null; data: Record<string, unknown> | null; opened_at: string | null }>)[0];
    if (!row || row.opened_at || !row.title) return null;
    return { title: String(row.title), body: String(row.body ?? ''), kind: String(row.data?.kind ?? '') };
  },
  // The offers service decides everything (switches, soft stop, lockout, pricing, platform hold);
  // `peek` never creates a row and never persists an expiry. Imported lazily: the offers service
  // carries the pricing resolver, which a feed without the card never needs.
  async comebackOffer(userId, request) {
    const { ConversionOfferService } = await import('@/lib/conversion/offers/service');
    const { offers } = await ConversionOfferService.list(userId, {
      platform: request.platform,
      appVersion: request.appVersion,
      country: request.country,
      now: request.now,
      peek: true,
    });
    const offer = offers[0];
    if (!offer) return null;
    return {
      id: offer.id,
      status: offer.status,
      variant: offer.variant,
      ...(offer.platformHold ? { platformHold: true } : {}),
      ...(offer.hero ? { hero: offer.hero } : {}),
    };
  },
  // Imported lazily: only a trialist whose recap is live ever needs the recap reads.
  async trialRecap(userId, plan) {
    const { TrialRecapService } = await import('@/lib/conversion/trial-recap/service');
    return TrialRecapService.cardFacts(userId, plan);
  },
};

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

const intOrDefault = (key: IntConfigKey, ctx: RemoteConfigContext): Promise<number> => RemoteConfigService.value(key, ctx).catch(() => codeDefault(key) as number);

/**
 * The longest a comeback offer can stay live after the trial ended, whatever the keys are set to:
 * the registry maxima of `trial_comeback_open_days` and `trial_comeback_window_hours`. Past it no
 * key is read at all.
 */
export const COMEBACK_OFFER_MAX_AGE_MS =
  REMOTE_CONFIG_REGISTRY.trial_comeback_open_days.max * DAY_MS + REMOTE_CONFIG_REGISTRY.trial_comeback_window_hours.max * HOUR_MS;

/**
 * Should the feed read the comeback offer for this profile (CONVERSION_SPRINT_SPEC §4.7)? The
 * caller has already checked that the request declared conversion@1.
 *
 *  - Yes when `profiles.trial_ends_at` is in the past within `trial_comeback_open_days` plus
 *    `trial_comeback_window_hours`: the longest an offer for that ended trial can still be live.
 *  - Yes for the two kinds of account an admin can issue a test offer to (§12.3): `is_admin`, and an
 *    address on `integrity_reviewer_emails`. That offer is anchored at its issue time, not at a
 *    trial end, and the store reviewer opens it from this card.
 *  - No for everyone else: they pay no offer read.
 *
 * The two keys and the list come from the per-instance remote-config snapshot. Never throws.
 */
export async function comebackOfferReadWanted(
  profile: { id: string; trial_ends_at?: string | null; is_admin?: boolean | null; email?: string | null },
  request: Pick<ComebackOfferRequest, 'platform' | 'appVersion' | 'country' | 'now'>
): Promise<boolean> {
  const rc: RemoteConfigContext = { userId: profile.id, platform: request.platform, appVersion: request.appVersion, country: request.country };
  const endedMs = typeof profile.trial_ends_at === 'string' ? Date.parse(profile.trial_ends_at) : NaN;
  const age = request.now.getTime() - endedMs;
  if (!Number.isNaN(endedMs) && age >= 0 && age <= COMEBACK_OFFER_MAX_AGE_MS) {
    const [openDays, windowHours] = await Promise.all([intOrDefault('trial_comeback_open_days', rc), intOrDefault('trial_comeback_window_hours', rc)]);
    if (age <= openDays * DAY_MS + windowHours * HOUR_MS) return true;
  }
  if (profile.is_admin === true) return true;
  if (!profile.email) return false;
  try {
    const list = await RemoteConfigService.listValue('integrity_reviewer_emails', rc);
    // Lazy: the integrity module carries the device-check stack; only this pure matcher is used.
    const { matchesReviewerList } = await import('@/lib/integrity/enforcement');
    return matchesReviewerList(profile.email, list, { allowDomains: true });
  } catch {
    return false;
  }
}

/**
 * Should the feed read the trial recap for this profile (CONVERSION_SPRINT_SPEC §7.1)? Returns the
 * plan of the read, or null.
 *
 *  - Null without any read for a profile that is not in a trial of at least 5 days ending within
 *    the next three days (`recapPossible`): nearly everyone.
 *  - Then the reach (`trial_recap`: off, conversion@1 requests only, or every promo@1 request) from
 *    the cached remote-config snapshot, and one read of the person's quiet-hours zone to place
 *    recapAt where the trial-ending reminder will place itself (TrialRecapService.cardPlan).
 *
 * Throws when that read fails; the caller wraps it in `softly`, so a failure is "no card".
 */
export async function trialRecapReadWanted(profile: RecapTrialFields & { id: string; timezone?: string | null }, request: TrialRecapRequest): Promise<TrialRecapPlan | null> {
  if (!recapPossible(profile, request.now)) return null;
  // Lazy: the recap service is loaded only for a trialist near the end of the trial.
  const { TrialRecapService } = await import('@/lib/conversion/trial-recap/service');
  return TrialRecapService.cardPlan(profile, request);
}

/** Postgres foreign_key_violation. */
const FOREIGN_KEY_VIOLATION = '23503';

type PromoDb = ReturnType<typeof createAdminSupabase>;
type PromoDbError = { code?: string | null; message?: string | null; details?: string | null };

/**
 * After a foreign-key error on promo_user_state: which of the batch's promo keys have no `promos`
 * row (promo_user_state.promo_key references promos.key). Read from `promos`; when that read fails,
 * the one key the error itself names. Empty = the error is not about a promo key.
 */
async function promoKeysWithoutRow(supabase: PromoDb, keys: readonly string[], cause: PromoDbError): Promise<Set<string>> {
  const named = /\(promo_key\)=\(([^)]+)\)/.exec(`${cause.details ?? ''} ${cause.message ?? ''}`)?.[1];
  const fromError = new Set(named && keys.includes(named) ? [named] : []);
  const { data, error } = await supabase.from('promos').select('key').in('key', [...keys]);
  if (error) return fromError;
  const known = new Set(((data ?? []) as Array<{ key: string }>).map((r) => r.key));
  const missing = keys.filter((k) => !known.has(k));
  return missing.length > 0 ? new Set(missing) : fromError;
}

export class PromoService {
  /**
   * Fold promo events from a home-feed events batch into promo_user_state.
   * Called after the response. Only known promo keys are written.
   */
  static async recordFeedEvents(userId: string, events: readonly PromoEventInput[], timezone: string, now = new Date()): Promise<number> {
    const byKey = new Map<string, PromoEventInput[]>();
    for (const e of events) {
      const key = e.promo_id ?? promoKeyFromCardId(e.card_id);
      if (!key || !(SYSTEM_PROMO_KEYS.includes(key) || LIFECYCLE_PROMO_KEY_SET.has(key))) continue;
      byKey.set(key, [...(byKey.get(key) ?? []), e]);
    }
    if (byKey.size === 0) return 0;
    let localDate: string;
    try {
      localDate = localClock(now, timezone).date;
    } catch {
      localDate = now.toISOString().slice(0, 10);
    }
    const supabase = createAdminSupabase();
    const { data, error } = await supabase.from('promo_user_state').select('*').eq('user_id', userId).in('promo_key', [...byKey.keys()]);
    if (error) throw error;
    const existing = new Map(((data ?? []) as StateRow[]).map((r) => [r.promo_key, r]));
    const nowIso = now.toISOString();
    const rows = [...byKey.entries()].map(([key, evs]) => applyPromoEvents(existing.get(key) ?? null, userId, key, evs, localDate, nowIso));
    const { error: upsertError } = await supabase.from('promo_user_state').upsert(rows, { onConflict: 'user_id,promo_key' });
    if (!upsertError) return rows.length;
    // The batch is one statement: a promo key with no `promos` row (a code-defined promo whose seed
    // migration is not applied yet) fails every row of it, and the other promos' caps and dismissals
    // would be lost. Retry once without the keys that have no row (CONVERSION_SPRINT_SPEC §4.9).
    if ((upsertError as PromoDbError).code !== FOREIGN_KEY_VIOLATION) throw upsertError;
    const unknown = await promoKeysWithoutRow(supabase, rows.map((r) => r.promo_key), upsertError as PromoDbError);
    if (unknown.size === 0) throw upsertError;
    const kept = rows.filter((r) => !unknown.has(r.promo_key));
    console.error(
      `[promos] promo_user_state: no promos row for ${[...unknown].sort().join(', ')} (seed migration not applied?); its events were dropped, ${kept.length} other promo(s) of the batch kept`
    );
    if (kept.length === 0) return 0;
    const { error: retryError } = await supabase.from('promo_user_state').upsert(kept, { onConflict: 'user_id,promo_key' });
    if (retryError) throw retryError;
    return kept.length;
  }

  /**
   * Conversion hook: the completion event for `kind` happened. Marks the
   * matching promos converted when the user tapped them within 7 days
   * (PROMO_CARD_SPEC §12 `Promo Converted`). No-op while promos are off.
   * Never throws.
   */
  static async recordConversion(userId: string, kind: ConversionKind, now = new Date()): Promise<string[]> {
    if (!promosConfig().enabled) return [];
    try {
      const keys = CONVERSIONS[kind];
      const supabase = createAdminSupabase();
      const { data, error } = await supabase
        .from('promo_user_state')
        .select('promo_key, creative_id, tapped_at, converted_at')
        .eq('user_id', userId)
        .in('promo_key', [...keys]);
      if (error) throw error;
      const hits = ((data ?? []) as StateRow[]).filter((r) => convertsNow(r, now));
      for (const r of hits) {
        const { error: updateError } = await supabase
          .from('promo_user_state')
          .update({ converted_at: now.toISOString(), updated_at: now.toISOString() })
          .eq('user_id', userId)
          .eq('promo_key', r.promo_key);
        if (updateError) throw updateError;
        // Promo Converted {promo, creative, action} — server-recorded (no server analytics sender yet).
        console.log(`[promos] Promo Converted ${JSON.stringify({ promo: r.promo_key, creative: r.creative_id, action: kind })}`);
      }
      return hits.map((r) => r.promo_key);
    } catch (err: any) {
      console.warn(`[promos] conversion ${kind} failed for ${userId}:`, err?.message ?? err);
      return [];
    }
  }
}
