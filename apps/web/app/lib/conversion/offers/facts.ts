/**
 * What a comeback offer may say about the person (docs/CONVERSION_SPRINT_SPEC.md §4.3): the saved
 * plan, or the counts inside the trial dates. Read once, when the row is created, and frozen on it.
 *
 * Only counts and plan labels leave this module. No meal contents, no measurements, no free text.
 *
 *  - saved plan: the same snapshot the `workouts_teaser@1` plan_saved card uses
 *    (WorkoutAccessService.planSnapshot), for today in the person's time zone;
 *  - meals: confirmed food entries only (`confirmedOnly`), deleted rows excluded, logged between
 *    the trial's start and end;
 *  - workouts: completed sessions only (`completedOnly` + `withWorkoutSessionColumns`), deleted
 *    rows excluded, whose exercise date is inside the trial's local dates.
 *
 * A read that fails is "nothing to say": the offer is then `generic`. Never throws.
 */
import { confirmedOnly } from '@/lib/meal-drafts/config';
import { isValidTimezone } from '@/lib/streaks/streak-calculator';
import { createAdminSupabase } from '@/lib/supabase-admin';
import { localDateOf } from '@/lib/workouts/engine/dates';
import { workoutsEnabled } from '@/lib/workouts/http';
import { completedOnly, withWorkoutSessionColumns } from '@/lib/workouts/session-columns';
import { WORKOUTS_DEFAULT_TIMEZONE } from '@/lib/workouts/types';

import { chooseVariant, msOf } from './rules';
import type { OfferFacts, OfferVariant } from './types';

export interface FactsProfile {
  timezone?: string | null;
  trial_started_at?: string | null;
  trial_ends_at?: string | null;
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String((error as { message?: unknown } | null)?.message ?? error));

function timezoneOf(profile: FactsProfile): string {
  return isValidTimezone(profile.timezone) ? profile.timezone : WORKOUTS_DEFAULT_TIMEZONE;
}

/** The saved plan to name, or null (no plan, workouts off, or the read failed). */
async function savedPlan(userId: string, profile: FactsProfile, now: Date): Promise<{ planName: string | null; weekNumber: number | null; nextDayName: string | null } | null> {
  // With workouts switched off there is no plan screen to pick up from.
  if (!workoutsEnabled()) return null;
  try {
    // Lazy: the workouts access service pulls in the entitlement service, which this folder's
    // callers (the purchase webhook among them) must not load just to reconcile an offer.
    const { WorkoutAccessService } = await import('@/lib/workouts/services/access-service');
    const today = localDateOf(now.toISOString(), timezoneOf(profile));
    const plan = await WorkoutAccessService.planSnapshot(userId, today);
    if (!plan.has_plan) return null;
    return { planName: plan.plan_name, weekNumber: plan.week_number, nextDayName: plan.next_day_name };
  } catch (error: unknown) {
    console.warn('[conversion/offers] saved plan could not be read; the offer names no plan:', message(error));
    return null;
  }
}

/** Counts inside the trial dates, or null when the trial dates are unknown or a read failed. */
async function trialCounts(userId: string, profile: FactsProfile): Promise<{ mealsLogged: number; workoutsCompleted: number } | null> {
  const startMs = msOf(profile.trial_started_at);
  const endMs = msOf(profile.trial_ends_at);
  if (startMs === null || endMs === null || endMs <= startMs) return null;
  const startIso = new Date(startMs).toISOString();
  const endIso = new Date(endMs).toISOString();
  const tz = timezoneOf(profile);
  try {
    const supabase = createAdminSupabase();
    const [meals, workouts] = await Promise.all([
      confirmedOnly(supabase.from('food_log_entries').select('id', { count: 'exact', head: true }))
        .eq('user_id', userId)
        .eq('entry_type', 'food')
        .is('deleted_at', null)
        .gte('logged_at', startIso)
        .lte('logged_at', endIso),
      withWorkoutSessionColumns((has) =>
        completedOnly(supabase.from('exercise_logs').select('id', { count: 'exact', head: true }).eq('user_id', userId), has)
          .eq('is_deleted', false)
          .gte('exercise_date', localDateOf(startIso, tz))
          .lte('exercise_date', localDateOf(endIso, tz))
      ),
    ]);
    if (meals.error) throw meals.error;
    if (workouts.error) throw workouts.error;
    return { mealsLogged: Math.max(0, meals.count ?? 0), workoutsCompleted: Math.max(0, workouts.count ?? 0) };
  } catch (error: unknown) {
    console.warn('[conversion/offers] trial activity could not be counted; the offer shows no counts:', message(error));
    return null;
  }
}

/**
 * The variant and the facts frozen on a new offer row. The activity counts are read only when
 * there is no saved plan to name.
 */
export async function loadOfferFacts(userId: string, profile: FactsProfile, now: Date): Promise<{ variant: OfferVariant; facts: OfferFacts }> {
  const plan = await savedPlan(userId, profile, now);
  const withPlan = chooseVariant({ plan, counts: null });
  if (withPlan.variant === 'saved_plan') return withPlan;
  return chooseVariant({ plan: null, counts: await trialCounts(userId, profile) });
}
