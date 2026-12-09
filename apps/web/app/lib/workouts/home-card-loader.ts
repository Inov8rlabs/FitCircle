/**
 * I/O side of the `workout_today@1` home card (docs/WORKOUTS_SPEC.md §3.12.8): loads Today
 * (§3.6) and the no_plan dismissal snooze, then builds the props (`home-card.ts`). Loaded
 * lazily by the feed context; any failure → null (the card is simply not shown; the feed's
 * `softly` budget also applies).
 */
import { createAdminSupabase } from '@/lib/supabase-admin';
import type { WorkoutTodayCardProps } from '@/lib/workouts/types';

import { WORKOUT_TODAY_CARD_TYPE, WORKOUT_TODAY_NO_PLAN_SNOOZE_MS, workoutCardEnabled, workoutTodayCardProps } from './home-card';
import { WorkoutTodayService } from './services/today-service';

/** Was the card dismissed in the last 7 days? (home_feed_events, like profile_completion) */
async function noPlanSnoozed(userId: string, now: Date): Promise<boolean> {
  const { data, error } = await createAdminSupabase()
    .from('home_feed_events')
    .select('id')
    .eq('user_id', userId)
    .eq('card_type', WORKOUT_TODAY_CARD_TYPE)
    .eq('event', 'dismiss')
    .gte('created_at', new Date(now.getTime() - WORKOUT_TODAY_NO_PLAN_SNOOZE_MS).toISOString())
    .limit(1);
  if (error) throw error;
  return (data ?? []).length > 0;
}

export async function loadWorkoutTodayCard(userId: string, clientTimezone: string | null, now: Date): Promise<WorkoutTodayCardProps | null> {
  if (!workoutCardEnabled()) return null;
  try {
    const today = await WorkoutTodayService.get(userId, clientTimezone, { now });
    if (today.kind !== 'workout' && today.kind !== 'in_progress' && today.kind !== 'no_plan') return null;
    const snoozed = today.kind === 'no_plan' ? await noPlanSnoozed(userId, now) : false;
    return workoutTodayCardProps(today, { noPlanSnoozed: snoozed });
  } catch {
    return null; // 142 not applied, Today failed: no card
  }
}
