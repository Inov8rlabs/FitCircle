/**
 * Read-side plan + training-profile helpers shared by finish (rotation, engine evaluation),
 * reminders, recap, volume and recovery (docs/WORKOUTS_SPEC.md §2, §5.1, §5.2, §6.9).
 * Plain queries only (no embeds); the plan CRUD lives with the plans service.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { estimateDayMinutes, type UserContext } from '@/lib/workouts/engine';
import type {
  EquipmentProfile,
  Equipment,
  ExerciseProgressRow,
  PlanDayRow,
  PlanExerciseRow,
  TrainingProfileRow,
  WorkoutPlanRow,
} from '@/lib/workouts/types';

import { effectiveLimitations } from './limitations';
import { check, chunks, loadExercises, type ExerciseRecord } from './sessions-common';
import { isDeloadWeek as scheduleIsDeloadWeek, planWeekNumber } from './today-schedule';

export interface PlanTree {
  plan: WorkoutPlanRow;
  /** Ordered by position. */
  days: PlanDayRow[];
  exercisesByDay: Map<string, PlanExerciseRow[]>;
  exercises: Map<string, ExerciseRecord>;
}

const PLAN_COLUMNS =
  'id, user_id, name, source, template_key, template_version, goal, status, schedule_mode, rotation_index, block_weeks, ' +
  'deload_every_weeks, started_on, today_override, skipped_on, deload_week_of, origin_proposal_id, version, created_at, updated_at';

export async function loadTrainingProfile(sb: SupabaseClient, userId: string): Promise<TrainingProfileRow | null> {
  const res = await sb.from('training_profiles').select('*').eq('user_id', userId).maybeSingle();
  return (check(res, 'trainingProfile') as TrainingProfileRow | null) ?? null;
}

/** Active equipment profile ∪ bodyweight, limitations, experience (§2.1, §4.3). */
export function userContextOf(profile: TrainingProfileRow | null): UserContext {
  const key = profile?.active_equipment_profile ?? 'gym';
  const profiles = (profile?.equipment_profiles ?? []);
  const entry = profiles.find((p) => p.key === key);
  const equipment = new Set<Equipment>(
    entry?.equipment ?? (['barbell', 'dumbbell', 'kettlebell', 'cable', 'machine', 'smith', 'bench', 'pull_up_bar', 'band', 'cardio_machine', 'other'] as Equipment[])
  );
  equipment.add('bodyweight');
  return { equipment, limitations: effectiveLimitations(profile), experience: profile?.experience ?? 'beginner' };
}

export async function loadActivePlan(sb: SupabaseClient, userId: string): Promise<WorkoutPlanRow | null> {
  const res = await sb.from('workout_plans').select(PLAN_COLUMNS).eq('user_id', userId).eq('status', 'active').limit(1);
  const rows = (check(res, 'activePlan') as unknown as WorkoutPlanRow[] | null) ?? [];
  return rows[0] ?? null;
}

export async function loadPlanTree(sb: SupabaseClient, plan: WorkoutPlanRow): Promise<PlanTree> {
  const daysRes = await sb.from('plan_days').select('id, plan_id, position, name, weekday, notes, created_at, updated_at').eq('plan_id', plan.id);
  const days = ((check(daysRes, 'planDays') as PlanDayRow[] | null) ?? []).sort((a, b) => a.position - b.position);
  const exercisesByDay = new Map<string, PlanExerciseRow[]>();
  for (const part of chunks(days.map((d) => d.id))) {
    const res = await sb.from('plan_exercises').select('*').in('plan_day_id', part);
    for (const pe of (check(res, 'planExercises') as PlanExerciseRow[] | null) ?? []) {
      exercisesByDay.set(pe.plan_day_id, [...(exercisesByDay.get(pe.plan_day_id) ?? []), normalizePe(pe)]);
    }
  }
  for (const list of exercisesByDay.values()) list.sort((a, b) => a.position - b.position);
  const exercises = await loadExercises(sb, [...exercisesByDay.values()].flat().map((pe) => pe.exercise_id));
  return { plan, days, exercisesByDay, exercises };
}

export function normalizePe(pe: PlanExerciseRow): PlanExerciseRow {
  const n = (v: unknown) => (v === null || v === undefined ? null : Number(v));
  return {
    ...pe,
    target_sets: Number(pe.target_sets ?? 3),
    rep_min: n(pe.rep_min),
    rep_max: n(pe.rep_max),
    target_seconds: n(pe.target_seconds),
    target_rir: Number(pe.target_rir ?? 2),
    rest_seconds: Number(pe.rest_seconds ?? 90),
  };
}

export async function loadPlanExercisesById(sb: SupabaseClient, ids: readonly string[]): Promise<Map<string, PlanExerciseRow>> {
  const out = new Map<string, PlanExerciseRow>();
  for (const part of chunks([...new Set(ids)])) {
    const res = await sb.from('plan_exercises').select('*').in('id', part);
    for (const pe of (check(res, 'planExercisesById') as PlanExerciseRow[] | null) ?? []) out.set(pe.id, normalizePe(pe));
  }
  return out;
}

export async function loadPlan(sb: SupabaseClient, planId: string): Promise<WorkoutPlanRow | null> {
  const res = await sb.from('workout_plans').select(PLAN_COLUMNS).eq('id', planId).maybeSingle();
  return (check(res, 'plan') as unknown as WorkoutPlanRow | null) ?? null;
}

/** §5.2 week number (1-based; null if never started) — the Today implementation (`today-schedule.ts`). */
export function weekNumber(plan: Pick<WorkoutPlanRow, 'started_on'>, today: string): number | null {
  return planWeekNumber(plan.started_on, today);
}

/**
 * §5.2 deload week (callers apply it to Pro only). `lastDeloadAt` = max `last_deload_at` over the
 * plan's main exercises in exercise_progress. Delegates to Today's rule so the session finish
 * and Today never disagree about the deload week.
 */
export function isDeloadWeek(
  plan: Pick<WorkoutPlanRow, 'started_on' | 'deload_every_weeks' | 'deload_week_of'>,
  today: string,
  lastDeloadAt: string | null
): boolean {
  return scheduleIsDeloadWeek({
    today,
    started_on: plan.started_on,
    deload_every_weeks: plan.deload_every_weeks,
    deload_week_of: plan.deload_week_of,
    last_deload_at: lastDeloadAt,
  });
}

export async function lastDeloadOfMains(sb: SupabaseClient, userId: string, tree: PlanTree): Promise<string | null> {
  const mainIds = [...tree.exercisesByDay.values()].flat().filter((pe) => pe.is_main).map((pe) => pe.exercise_id);
  if (mainIds.length === 0) return null;
  const res = await sb.from('exercise_progress').select('exercise_id, last_deload_at').eq('user_id', userId).in('exercise_id', [...new Set(mainIds)]);
  const rows = (check(res, 'lastDeload') as Pick<ExerciseProgressRow, 'last_deload_at'>[] | null) ?? [];
  return rows.map((r) => r.last_deload_at).filter((d): d is string => !!d).sort().pop() ?? null;
}

/**
 * The plan day due today (§5.1 steps 4–6, without the session checks):
 * swap override → rotation index → fixed weekday; null = rest / no days.
 */
export function dueDay(tree: Pick<PlanTree, 'plan' | 'days'>, today: string, isoWeekday: number): PlanDayRow | null {
  const { plan, days } = tree;
  if (days.length === 0) return null;
  const override = plan.today_override;
  if (override && override.date === today) {
    const d = days.find((x) => x.id === override.plan_day_id);
    if (d) return d;
  }
  if (plan.schedule_mode === 'fixed') return days.find((d) => d.weekday === isoWeekday) ?? null;
  const n = days.length;
  return days[((plan.rotation_index % n) + n) % n];
}

/** §5.6 estimate of a day as planned (no warm-ups known server-side here). */
export function dayEstimateMinutes(exercises: readonly PlanExerciseRow[]): number {
  return estimateDayMinutes(
    exercises.map((pe) => ({
      key: pe.id,
      position: pe.position,
      is_main: pe.is_main,
      target_sets: pe.target_sets,
      rep_max: pe.rep_max,
      target_seconds: pe.target_seconds,
      rest_seconds: pe.rest_seconds,
      superset_group: pe.superset_group,
    }))
  );
}

/** Sessions the plan expects per week (§3.10): rotation → days_per_week, fixed → weekday count. */
export function sessionsPlanned(tree: Pick<PlanTree, 'plan' | 'days'>, profile: Pick<TrainingProfileRow, 'days_per_week'> | null): number {
  if (tree.plan.schedule_mode === 'fixed') return tree.days.filter((d) => d.weekday != null).length || tree.days.length;
  return profile?.days_per_week ?? tree.days.length;
}
