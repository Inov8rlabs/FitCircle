/**
 * Per-exercise progress charts (docs/WORKOUTS_SPEC.md §3.9): best set + volume (free),
 * capped-Epley e1RM series (Pro `workouts_analytics`), engine block (Pro `workouts_progression`).
 * Never zero-fills: a date appears only when the user trained that exercise that day.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { EntitlementService } from '@/lib/services/entitlement-service';
import { createAdminSupabase } from '@/lib/supabase-admin';
import { addDays, epley, workingSets, type PerformedSet } from '@/lib/workouts/engine';
import {
  PROGRESSION_REASON_TEXT,
  type ExerciseProgressRow,
  type ProgressEngineBlock,
  type ProgressRange,
  type ProgressResponse,
  type ProgressionReason,
} from '@/lib/workouts/types';

import { loadExerciseHistory, type HistoryLog } from './prs-service';
import { WorkoutHttpError, exerciseVisibleTo, loadExercises, localParts, round2, toExerciseRef } from './sessions-common';

const RANGE_DAYS: Record<ProgressRange, number | null> = { '12w': 84, '6m': 183, '1y': 365, all: null };

export interface ProgressPoint {
  date: string;
  best: { weight_kg: number; reps: number } | null;
  volume_kg: number;
  e1rm_kg: number | null;
}

/** One point per date (pure). Several logs on one date merge: best/e1rm max, volume sum. */
export function progressPoints(logs: readonly Pick<HistoryLog, 'exercise_date' | 'sets'>[], tracking: string): ProgressPoint[] {
  const byDate = new Map<string, ProgressPoint>();
  for (const log of logs) {
    const S = workingSets(log.sets).filter((s) => Number(s.reps ?? 0) >= 1);
    if (S.length === 0) continue;
    const p = byDate.get(log.exercise_date) ?? { date: log.exercise_date, best: null, volume_kg: 0, e1rm_kg: null };
    for (const s of S) {
      const w = tracking === 'reps_only' ? 0 : Math.max(0, Number(s.weight_kg ?? 0));
      const r = Number(s.reps ?? 0);
      if (!p.best || w > p.best.weight_kg || (w === p.best.weight_kg && r > p.best.reps)) p.best = { weight_kg: w, reps: r };
      if (tracking !== 'assisted') p.volume_kg += w * r;
      const e = tracking === 'weight_reps' ? epley(w, r) : null;
      if (e !== null && (p.e1rm_kg === null || e > p.e1rm_kg)) p.e1rm_kg = e;
    }
    byDate.set(log.exercise_date, p);
  }
  return [...byDate.values()]
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((p) => ({ ...p, volume_kg: round2(p.volume_kg), e1rm_kg: p.e1rm_kg === null ? null : round2(p.e1rm_kg) }));
}

export class WorkoutProgressService {
  static async exerciseProgress(
    userId: string,
    exerciseId: string,
    range: ProgressRange,
    timezone: string,
    sb: SupabaseClient = createAdminSupabase()
  ): Promise<ProgressResponse> {
    const ex = (await loadExercises(sb, [exerciseId])).get(exerciseId);
    if (!ex || !exerciseVisibleTo(ex, userId)) throw new WorkoutHttpError(404, 'NOT_FOUND', 'Exercise not found');

    const [analytics, progression] = await Promise.all([
      EntitlementService.isFeatureAllowed(userId, 'workouts_analytics').catch(() => false),
      EntitlementService.isFeatureAllowed(userId, 'workouts_progression').catch(() => false),
    ]);

    const days = RANGE_DAYS[range];
    const since = days === null ? null : addDays(localParts(new Date(), timezone).date, -days);
    const logs = ((await loadExerciseHistory(sb, userId, [exerciseId])).get(exerciseId) ?? []).filter((l) => !since || l.exercise_date >= since);
    const points = progressPoints(logs, ex.tracking_type);

    return {
      exercise: toExerciseRef(ex),
      range,
      best_set_series: points.filter((p) => p.best).map((p) => ({ date: p.date, weight_kg: p.best!.weight_kg, reps: p.best!.reps })),
      volume_series: points.filter((p) => p.volume_kg > 0).map((p) => ({ date: p.date, volume_kg: p.volume_kg })),
      e1rm_series: analytics ? points.filter((p) => p.e1rm_kg !== null).map((p) => ({ date: p.date, e1rm_kg: p.e1rm_kg! })) : [],
      locked: { e1rm_series: !analytics },
      engine: progression ? await this.engineBlock(sb, userId, exerciseId) : null,
    };
  }

  /** Most recently evaluated engine state of the exercise (any rep scheme). */
  static async engineBlock(sb: SupabaseClient, userId: string, exerciseId: string): Promise<ProgressEngineBlock | null> {
    const { data } = await sb
      .from('exercise_progress')
      .select('mode, working_weight_kg, rep_min, rep_max, stall_count, last_decision, last_performed_at, updated_at')
      .eq('user_id', userId)
      .eq('exercise_id', exerciseId)
      .order('updated_at', { ascending: false })
      .limit(1);
    const row = ((data ?? []) as Partial<ExerciseProgressRow>[])[0];
    if (!row) return null;
    const reason = (row.last_decision?.reason ?? null);
    return {
      mode: row.mode!,
      working_weight_kg: row.working_weight_kg == null ? null : Number(row.working_weight_kg),
      rep_min: row.rep_min ?? null,
      rep_max: row.rep_max ?? null,
      stall_count: Number(row.stall_count ?? 0),
      last_reason: reason,
      last_reason_text: reason ? PROGRESSION_REASON_TEXT[reason] ?? null : null,
    };
  }
}
