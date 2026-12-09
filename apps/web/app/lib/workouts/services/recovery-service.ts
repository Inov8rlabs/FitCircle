/**
 * Recovery v1-lite (docs/WORKOUTS_SPEC.md §6.10, Pro `workouts_analytics`, paywall `workout_recovery`).
 * Hard sets of the last 72 h (decayed) + synced cardio → per-muscle score/state; `suggested_day`
 * for rotation plans when today's day hits a fatigued primary muscle. Copy is never medical.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { EntitlementService } from '@/lib/services/entitlement-service';
import { createAdminSupabase } from '@/lib/supabase-admin';
import { addDays, recoveryReport, suggestRecoveryDay, type CardioLogInput, type StrengthLogInput } from '@/lib/workouts/engine';
import type { MuscleGroup, RecoveryResponse } from '@/lib/workouts/types';

import { localParts, premiumRequired } from './sessions-common';
import { dueDay, loadActivePlan, loadPlanTree, type PlanTree } from './sessions-plan';
import { loadLogsInRange, type RangeLog } from './volume-service';

/** Pure: engine inputs from completed logs (strength trees + cardio rows). */
export function recoveryInputs(logs: readonly RangeLog[]): { strength: StrengthLogInput[]; cardio: CardioLogInput[] } {
  const strength: StrengthLogInput[] = [];
  const cardio: CardioLogInput[] = [];
  for (const l of logs) {
    if (l.tree.length > 0) {
      strength.push({
        ended_at: l.ended_at ?? (l.started_at ? new Date(Date.parse(l.started_at) + Number(l.duration_minutes ?? 0) * 60_000).toISOString() : `${l.exercise_date}T12:00:00.000Z`),
        exercises: l.tree.filter((t) => t.exercise).map((t) => ({ exercise: t.exercise!, sets: t.sets })),
      });
    } else if (l.category === 'cardio' && l.exercise_type) {
      const end = l.ended_at ?? (l.started_at ? new Date(Date.parse(l.started_at) + Number(l.duration_minutes ?? 0) * 60_000).toISOString() : `${l.exercise_date}T12:00:00.000Z`);
      cardio.push({ exercise_type: l.exercise_type, duration_minutes: Number(l.duration_minutes ?? 0), ended_at: end });
    }
  }
  return { strength, cardio };
}

/** Primary muscles of a day's main exercises (all exercises when the day has no mains). */
export function dayPrimaryMuscles(tree: PlanTree, dayId: string): MuscleGroup[] {
  const list = tree.exercisesByDay.get(dayId) ?? [];
  const mains = list.filter((pe) => pe.is_main);
  const source = mains.length > 0 ? mains : list;
  return [...new Set(source.flatMap((pe) => tree.exercises.get(pe.exercise_id)?.primary_muscle_groups ?? []))];
}

export class WorkoutRecoveryService {
  static async current(
    userId: string,
    timezone: string,
    opts: { now?: Date; skipGate?: boolean } = {},
    sb: SupabaseClient = createAdminSupabase()
  ): Promise<RecoveryResponse> {
    if (!opts.skipGate && !(await EntitlementService.isFeatureAllowed(userId, 'workouts_analytics'))) {
      throw premiumRequired('workouts_analytics', 'workout_recovery');
    }
    const now = opts.now ?? new Date();
    const local = localParts(now, timezone);
    const logs = await loadLogsInRange(sb, userId, addDays(local.date, -4), addDays(local.date, 1));
    const muscles = recoveryReport({ now: now.toISOString(), ...recoveryInputs(logs) });

    let suggested: RecoveryResponse['suggested_day'] = null;
    const plan = await loadActivePlan(sb, userId).catch(() => null);
    if (plan && plan.schedule_mode === 'rotation') {
      const tree = await loadPlanTree(sb, plan);
      const today = dueDay(tree, local.date, local.isoWeekday);
      suggested = suggestRecoveryDay({
        schedule_mode: plan.schedule_mode,
        today_day_id: today?.id ?? null,
        days: tree.days.map((d) => ({ id: d.id, name: d.name, position: d.position, primary_muscles: dayPrimaryMuscles(tree, d.id) })),
        muscles,
      });
    }
    return { as_of: now.toISOString(), muscles, suggested_day: suggested };
  }
}
