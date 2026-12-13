/**
 * I/O side of the `workouts_teaser@1` home card (docs/WORKOUTS_SPEC.md §10.5). Loaded lazily by
 * the feed context for clients that declare the card; never throws (null = no card; the feed's
 * `softly` budget also applies).
 *
 * Shown when: WORKOUTS_ENABLED, remote config `workouts_teaser_enabled` = true, the
 * `workouts_training` gate row is live (an open gate = nothing to sell), access state ∈ free /
 * trial_ended / pass_ended / lapsed, and not dismissed within `workouts_teaser_cooldown_days`.
 */
import type { RcPlatform } from '@/lib/remote-config/audience';
import { RemoteConfigService } from '@/lib/remote-config/service';
import { effectiveTier } from '@/lib/rewards/pro-state';
import { TrialConfig } from '@/lib/services/trial-config';
import { createAdminSupabase } from '@/lib/supabase-admin';

import { hasLoadProgression, localDateOf, repSchemeKey, toDisplay, type Equipment } from './engine';
import { workoutsEnabled } from './http';
import { NO_PLAN, WorkoutAccessService, type AccessProfileRow, type PlanSnapshot } from './services/access-service';
import {
  WORKOUTS_TEASER_CARD_TYPE,
  engineTargetText,
  isTeaserState,
  rotateSlugs,
  teaserMediaOf,
  teaserVariant,
  workoutsTeaserProps,
} from './teaser-card';
import { WORKOUTS_DEFAULT_TIMEZONE, type ExerciseMediaStored, type ProgressionRule, type WorkoutsTeaserCardProps, type WorkoutsTeaserMedia } from './types';

const DAY = 86_400_000;
/** The rewarded placement of the plan_saved "Free Pro day" (KNOWN_PLACEMENTS). */
export const TEASER_REWARDED_PLACEMENT = 'workouts_trial_ended';

export interface TeaserRequest {
  platform: RcPlatform | null;
  appVersion: string | null;
  clientTimezone: string | null;
  /** The client renders the rewarded flow (declares rewarded_offer@1 / rewarded@1). */
  rewardedSupported: boolean;
}

interface ExerciseLite {
  id: string;
  slug: string | null;
  name: string;
  media: ExerciseMediaStored | null;
  equipment_needed: string[] | null;
  load_increment_kg: number | null;
  load_increment_lb: number | null;
}

const EXERCISE_COLUMNS = 'id, slug, name, media, equipment_needed, load_increment_kg, load_increment_lb';

const soft = async <T>(run: () => Promise<T>, fallback: T): Promise<T> => {
  try {
    return await run();
  } catch {
    return fallback;
  }
};

/** Dismissed within the cooldown? (home_feed_events, like the other snoozable cards.) */
async function dismissedWithin(userId: string, days: number, now: Date): Promise<boolean> {
  if (days <= 0) return false;
  const { data, error } = await createAdminSupabase()
    .from('home_feed_events')
    .select('id')
    .eq('user_id', userId)
    .eq('card_type', WORKOUTS_TEASER_CARD_TYPE)
    .eq('event', 'dismiss')
    .gte('created_at', new Date(now.getTime() - days * DAY).toISOString())
    .limit(1);
  if (error) throw error;
  return (data ?? []).length > 0;
}

/** The admin-listed demo slugs, rotated per user per day; first one with licensed media wins. */
export async function rotationMedia(userId: string, today: string, slugs: readonly string[]): Promise<WorkoutsTeaserMedia | null> {
  const order = rotateSlugs(slugs, userId, today);
  if (order.length === 0) return null;
  const { data, error } = await createAdminSupabase()
    .from('exercises')
    .select('id, slug, name, media')
    .in('slug', order)
    .eq('is_custom', false)
    .is('created_by', null)
    .not('media', 'is', null);
  if (error) throw error;
  const bySlug = new Map(((data ?? []) as ExerciseLite[]).map((e) => [e.slug, e]));
  for (const slug of order) {
    const ex = bySlug.get(slug);
    const media = ex ? teaserMediaOf(ex) : null;
    if (media) return media;
  }
  return null;
}

/**
 * The next plan day's exercises: the first one with licensed media (hero) and the first main
 * load exercise with a calibrated engine weight (body text). Either may be null.
 */
async function nextDayFacts(userId: string, plan: PlanSnapshot, unit: 'kg' | 'lb'): Promise<{ media: WorkoutsTeaserMedia | null; target: string | null }> {
  if (!plan.next_day_id) return { media: null, target: null };
  const sb = createAdminSupabase();
  const { data: rows, error } = await sb
    .from('plan_exercises')
    .select('exercise_id, position, is_main, progression_rule, rep_min, rep_max')
    .eq('plan_day_id', plan.next_day_id)
    .order('position', { ascending: true })
    .limit(20);
  if (error) throw error;
  const planRows = (rows ?? []) as Array<{ exercise_id: string; is_main: boolean; progression_rule: ProgressionRule; rep_min: number | null; rep_max: number | null }>;
  if (planRows.length === 0) return { media: null, target: null };
  const ids = [...new Set(planRows.map((r) => r.exercise_id))];
  const [exRes, stateRes] = await Promise.all([
    sb.from('exercises').select(EXERCISE_COLUMNS).in('id', ids),
    sb.from('exercise_progress').select('exercise_id, rep_scheme, calibrated, working_weight_kg').eq('user_id', userId).in('exercise_id', ids),
  ]);
  if (exRes.error) throw exRes.error;
  const byId = new Map(((exRes.data ?? []) as ExerciseLite[]).map((e) => [e.id, e]));
  const states = (stateRes.error ? [] : (stateRes.data ?? [])) as Array<{ exercise_id: string; rep_scheme: string; calibrated: boolean; working_weight_kg: number | null }>;

  let media: WorkoutsTeaserMedia | null = null;
  for (const r of planRows) {
    const ex = byId.get(r.exercise_id);
    media = ex ? teaserMediaOf(ex) : null;
    if (media) break;
  }

  let target: string | null = null;
  for (const r of [...planRows.filter((p) => p.is_main), ...planRows.filter((p) => !p.is_main)]) {
    const ex = byId.get(r.exercise_id);
    if (!ex || (r.progression_rule !== 'double' && r.progression_rule !== 'linear')) continue;
    if (!hasLoadProgression({ equipment_needed: (ex.equipment_needed ?? []) as Equipment[], load_increment_kg: ex.load_increment_kg, load_increment_lb: ex.load_increment_lb })) continue;
    const key = repSchemeKey(r.progression_rule, r.rep_min, r.rep_max);
    const st = states.find((s) => s.exercise_id === r.exercise_id && s.rep_scheme === key);
    if (!st || !st.calibrated || st.working_weight_kg == null || Number(st.working_weight_kg) <= 0) continue;
    target = engineTargetText(ex.name, toDisplay(Number(st.working_weight_kg), unit), unit);
    if (target) break;
  }
  return { media, target };
}

/** The feed's profile row (`select('*')`), or just the id (then the access state reads it). */
export type TeaserProfile = { id: string } & Partial<AccessProfileRow>;

function localToday(now: Date, ...zones: Array<string | null | undefined>): string {
  for (const tz of zones) {
    if (!tz) continue;
    try {
      return localDateOf(now.toISOString(), tz);
    } catch {
      // invalid zone: try the next one
    }
  }
  return localDateOf(now.toISOString(), WORKOUTS_DEFAULT_TIMEZONE);
}

/**
 * Props, or null (no card). Two parallel rounds after a free Pro check, so it fits the feed's
 * 250 ms context budget: (switch, gate row, access state, cooldown, trial days, slugs, plan) →
 * (next-day media + engine target, rotation media, rewarded pass).
 */
export async function loadWorkoutsTeaserCard(profile: TeaserProfile, req: TeaserRequest, now: Date = new Date()): Promise<WorkoutsTeaserCardProps | null> {
  if (!workoutsEnabled()) return null;
  const userId = profile.id;
  const hasProfileRow = 'subscription_tier' in profile;
  // Pro (store, trial, grant, running pass) never sees the teaser: no reads.
  if (hasProfileRow && effectiveTier(profile as AccessProfileRow, now) === 'premium') return null;
  try {
    const rc = { userId, platform: req.platform, appVersion: req.appVersion, now };
    const today = localToday(now, req.clientTimezone, profile.timezone);
    const [enabled, gateLive, loaded, cooldownDays, trialDays, slugs, plan] = await Promise.all([
      RemoteConfigService.enumValue('workouts_teaser_enabled', rc),
      WorkoutAccessService.gateLive(),
      WorkoutAccessService.load(userId, { now, ...(hasProfileRow ? { profile: profile as AccessProfileRow } : {}) }),
      RemoteConfigService.value('workouts_teaser_cooldown_days', rc),
      TrialConfig.days(userId, { platform: req.platform }),
      RemoteConfigService.listValue('workouts_teaser_media_slugs', rc),
      soft(() => WorkoutAccessService.planSnapshot(userId, today), NO_PLAN),
    ]);
    // Switched off, gate open (nothing to sell), or Pro / trial / pass.
    if (enabled !== 'true' || !gateLive || !isTeaserState(loaded.result.state)) return null;
    const variant = teaserVariant(loaded.result.state, plan);
    const unit: 'kg' | 'lb' = loaded.profile?.weight_unit_preference === 'lb' ? 'lb' : 'kg';

    const [dismissed, dayFacts, rotation, passAvailable] = await Promise.all([
      dismissedWithin(userId, cooldownDays, now),
      variant === 'plan_saved' ? soft(() => nextDayFacts(userId, plan, unit), { media: null, target: null }) : Promise.resolve({ media: null, target: null }),
      soft(() => rotationMedia(userId, today, slugs), null),
      variant === 'plan_saved' && req.rewardedSupported
        ? import('@/lib/services/rewarded-pro-service').then(({ RewardedProService }) =>
            RewardedProService.passAvailable(userId, { platform: req.platform, appVersion: req.appVersion, timezone: req.clientTimezone }, TEASER_REWARDED_PLACEMENT)
          )
        : Promise.resolve(false),
    ]);
    if (dismissed) return null;

    return workoutsTeaserProps({
      state: loaded.result.state,
      trialEligible: loaded.trialEligible,
      trialDays,
      plan,
      // The next day's own demo when it has one, else the admin rotation; none → muscle map.
      media: dayFacts.media ?? rotation,
      target: dayFacts.target,
      rewardedPassAvailable: passAvailable,
    });
  } catch (err) {
    console.warn('[workouts-teaser] card failed:', (err as Error)?.message ?? err);
    return null;
  }
}
