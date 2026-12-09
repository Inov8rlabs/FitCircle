/**
 * Weekly hard sets per muscle (docs/WORKOUTS_SPEC.md §3.9 volume, §6.9). Pro `workouts_analytics`.
 * Actual = completed working sets of the Monday–Sunday local week; planned = the active plan's
 * weekly volume (rotation plans scaled by days_per_week / day_count).
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { EntitlementService } from '@/lib/services/entitlement-service';
import { createAdminSupabase } from '@/lib/supabase-admin';
import { addDays, countHardSets, mondayOf, plannedWeeklyVolume, volumeBand, volumeReport, type MuscleTotals, type PerformedSet } from '@/lib/workouts/engine';
import type { VolumeResponse } from '@/lib/workouts/types';

import { badRequest, check, chunks, loadExercises, localParts, premiumRequired, type ExerciseRecord } from './sessions-common';
import { loadActivePlan, loadPlanTree, loadTrainingProfile, type PlanTree } from './sessions-plan';
import { loadSetsFor, type TreeExercise } from './sessions-store';

export interface RangeLog {
  id: string;
  exercise_date: string;
  ended_at: string | null;
  started_at: string | null;
  plan_id: string | null;
  duration_minutes: number;
  category: string | null;
  exercise_type: string | null;
  has_exercise_log: boolean | null;
  tree: TreeExercise[];
}

/** Completed logs of a user in [from, to] (local dates) with their structured trees. */
export async function loadLogsInRange(
  sb: SupabaseClient,
  userId: string,
  from: string,
  to: string,
  opts: { structuredOnly?: boolean } = {}
): Promise<RangeLog[]> {
  let q = sb
    .from('exercise_logs')
    .select('id, exercise_date, ended_at, started_at, plan_id, duration_minutes, category, exercise_type, has_exercise_log')
    .eq('user_id', userId)
    .eq('status', 'completed')
    .eq('is_deleted', false)
    .gte('exercise_date', from)
    .lte('exercise_date', to);
  if (opts.structuredOnly) q = q.eq('has_exercise_log', true);
  const logs = ((check(await q.order('exercise_date', { ascending: true }).limit(1000), 'range.logs') as Omit<RangeLog, 'tree'>[] | null) ?? []).map((l) => ({ ...l, tree: [] as TreeExercise[] }));
  const structured = logs.filter((l) => l.has_exercise_log);
  if (structured.length === 0) return logs;
  const weRows: Array<{ id: string; exercise_log_id: string; exercise_id: string; position: number; plan_exercise_id?: string | null }> = [];
  for (const part of chunks(structured.map((l) => l.id))) {
    weRows.push(...((check(await sb.from('workout_exercises').select('id, exercise_log_id, exercise_id, position, plan_exercise_id').in('exercise_log_id', part), 'range.we') as typeof weRows | null) ?? []));
  }
  const sets = await loadSetsFor(sb, weRows.map((w) => w.id));
  const exercises = await loadExercises(sb, weRows.map((w) => w.exercise_id));
  const byLog = new Map(logs.map((l) => [l.id, l]));
  for (const w of weRows) {
    byLog.get(w.exercise_log_id)?.tree.push({
      row: w as unknown as TreeExercise['row'],
      sets: sets.get(w.id) ?? [],
      exercise: exercises.get(w.exercise_id) ?? null,
    });
  }
  return logs;
}

export function hardSetsOf(logs: readonly RangeLog[]): MuscleTotals {
  return countHardSets(
    logs.flatMap((l) =>
      l.tree
        .filter((t) => t.exercise)
        .map((t) => ({
          exercise: { primary_muscle_groups: t.exercise!.primary_muscle_groups ?? [], secondary_muscle_groups: t.exercise!.secondary_muscle_groups ?? [] },
          sets: t.sets as PerformedSet[],
        }))
    )
  );
}

export function plannedVolumeOf(tree: PlanTree | null, daysPerWeek: number | null): MuscleTotals | null {
  if (!tree) return null;
  const muscles = (r: ExerciseRecord | undefined) => ({ primary_muscle_groups: r?.primary_muscle_groups ?? [], secondary_muscle_groups: r?.secondary_muscle_groups ?? [] });
  return plannedWeeklyVolume({
    schedule_mode: tree.plan.schedule_mode,
    days_per_week: daysPerWeek,
    days: tree.days.map((d) => ({
      exercises: (tree.exercisesByDay.get(d.id) ?? []).map((pe) => ({ exercise: muscles(tree.exercises.get(pe.exercise_id)), target_sets: pe.target_sets })),
    })),
  });
}

/** `week` must be a Monday; default = the current local week. */
export function resolveWeek(week: string | undefined, timezone: string, now: Date = new Date()): string {
  if (!week) return mondayOf(localParts(now, timezone).date);
  if (mondayOf(week) !== week) throw badRequest('week must be a Monday (YYYY-MM-DD)', { week: 'Expected a Monday' });
  return week;
}

export class WorkoutVolumeService {
  static async weekly(
    userId: string,
    weekParam: string | undefined,
    timezone: string,
    sb: SupabaseClient = createAdminSupabase()
  ): Promise<VolumeResponse> {
    if (!(await EntitlementService.isFeatureAllowed(userId, 'workouts_analytics'))) {
      throw premiumRequired('workouts_analytics', 'workout_analytics');
    }
    const week = resolveWeek(weekParam, timezone);
    const [logs, profile, plan] = await Promise.all([
      loadLogsInRange(sb, userId, week, addDays(week, 6), { structuredOnly: true }),
      loadTrainingProfile(sb, userId).catch(() => null),
      loadActivePlan(sb, userId).catch(() => null),
    ]);
    const tree = plan ? await loadPlanTree(sb, plan) : null;
    const band = volumeBand(profile?.experience ?? null);
    const planned = plannedVolumeOf(tree, profile?.days_per_week ?? null);
    return {
      week_of: week,
      band,
      muscles: volumeReport(hardSetsOf(logs), band, planned ?? {}).map((m) => ({
        muscle: m.muscle,
        hard_sets: m.hard_sets,
        planned_sets: m.planned_sets ?? 0,
        status: m.status,
      })),
    };
  }
}
