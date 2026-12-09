/**
 * Pure plan-building helpers shared by templates, plans and today
 * (docs/WORKOUTS_SPEC.md §3.0 PlanDraft / Plan, §3.5 PlanWrite defaults, §5.6 estimates).
 * No I/O.
 */
import {
  beginnerLinearRule,
  defaultProgressionRule,
  defaultRestSeconds,
  estimateDayMinutes,
  type ShortenExercise,
} from '@/lib/workouts/engine';
import type { PlanWriteDayInput, PlanWriteExerciseInput } from '@/lib/workouts/schemas';
import type {
  ExerciseRow,
  Experience,
  MuscleGroup,
  Plan,
  PlanDay,
  PlanDayRow,
  PlanDraft,
  PlanDraftDay,
  PlanDraftExercise,
  PlanExercise,
  PlanExerciseRow,
  PlanSource,
  ProgressionRule,
  ScheduleMode,
  SetTypeDefaults,
  SubstitutionReason,
  TrainingGoal,
  WorkoutPlanRow,
} from '@/lib/workouts/types';

import { toEngineExercise, toExerciseRef } from './library-service';
import { badRequest } from './plans-http';
import { planWeekNumber } from './today-schedule';

// ============================================================================
// In-memory plan shape (before or after it is stored)
// ============================================================================

export interface PlanBuildExercise {
  /** Existing plan_exercises.id (PUT) — absent for new rows. */
  id?: string;
  exercise: ExerciseRow;
  superset_group: number | null;
  target_sets: number;
  rep_min: number | null;
  rep_max: number | null;
  target_seconds: number | null;
  target_rir: number;
  rest_seconds: number;
  progression_rule: ProgressionRule;
  is_main: boolean;
  set_type_defaults: SetTypeDefaults | null;
  notes: string | null;
  substituted_from: ExerciseRow | null;
  substitution_reason?: SubstitutionReason | null;
}

export interface PlanBuildDay {
  id?: string;
  name: string;
  weekday: number | null;
  notes: string | null;
  exercises: PlanBuildExercise[];
}

export interface PlanBuild {
  name: string;
  goal: TrainingGoal | null;
  source: PlanSource;
  template_key: string | null;
  template_version: number | null;
  schedule_mode: ScheduleMode;
  block_weeks: number;
  deload_every_weeks: number | null;
  days: PlanBuildDay[];
}

// ============================================================================
// Day metrics
// ============================================================================

type MetricsExercise = Pick<
  PlanBuildExercise,
  'target_sets' | 'rep_max' | 'target_seconds' | 'rest_seconds' | 'superset_group' | 'is_main'
> & { exercise: Pick<ExerciseRow, 'primary_muscle_groups'> };

export function toShortenExercises(list: readonly MetricsExercise[]): ShortenExercise[] {
  return list.map((e, i) => ({
    key: String(i),
    position: i,
    is_main: e.is_main,
    target_sets: e.target_sets,
    rep_max: e.rep_max,
    target_seconds: e.target_seconds,
    rest_seconds: e.rest_seconds,
    superset_group: e.superset_group,
  }));
}

/** §5.6 estimate (no warm-ups: plan level). */
export function dayEstimatedMinutes(list: readonly MetricsExercise[]): number {
  return estimateDayMinutes(toShortenExercises(list));
}

/** Up to 3 primary muscles of the day, main lifts first, in exercise order. */
export function focusMuscles(list: readonly MetricsExercise[], max = 3): MuscleGroup[] {
  const ordered = [...list.filter((e) => e.is_main), ...list.filter((e) => !e.is_main)];
  const out: MuscleGroup[] = [];
  for (const e of ordered) {
    for (const m of e.exercise.primary_muscle_groups ?? []) {
      if (!out.includes(m)) out.push(m);
      if (out.length >= max) return out;
    }
  }
  return out;
}

/** Fixed plans: the days' weekdays (sorted); rotation: []. */
export function planWeekdays(mode: ScheduleMode, days: readonly { weekday: number | null }[]): number[] {
  if (mode !== 'fixed') return [];
  return days
    .map((d) => d.weekday)
    .filter((w): w is number => w != null)
    .sort((a, b) => a - b);
}

/** Drop superset groups left with a single member (after adaptation drops). */
export function normalizeSupersets<T extends { superset_group: number | null }>(list: T[]): T[] {
  const counts = new Map<number, number>();
  for (const e of list) if (e.superset_group != null) counts.set(e.superset_group, (counts.get(e.superset_group) ?? 0) + 1);
  return list.map((e) => (e.superset_group != null && (counts.get(e.superset_group) ?? 0) < 2 ? { ...e, superset_group: null } : e));
}

/** True when this exercise is in a superset and a later exercise of the day shares the group. */
export function inSupersetNotLast(list: readonly { superset_group: number | null | undefined }[], index: number): boolean {
  const g = list[index].superset_group;
  if (g == null) return false;
  return list.slice(index + 1).some((e) => e.superset_group === g);
}

// ============================================================================
// PlanDraft (§3.0)
// ============================================================================

function draftExercise(e: PlanBuildExercise, position: number): PlanDraftExercise {
  return {
    position,
    exercise: toExerciseRef(e.exercise),
    superset_group: e.superset_group,
    target_sets: e.target_sets,
    rep_min: e.rep_min,
    rep_max: e.rep_max,
    target_seconds: e.target_seconds,
    target_rir: e.target_rir,
    rest_seconds: e.rest_seconds,
    progression_rule: e.progression_rule,
    is_main: e.is_main,
    substituted_from: e.substituted_from ? toExerciseRef(e.substituted_from) : null,
    ...(e.substituted_from ? { substitution_reason: e.substitution_reason ?? null } : {}),
  };
}

export function buildToDraft(build: PlanBuild): PlanDraft {
  const days: PlanDraftDay[] = build.days.map((d, i) => ({
    position: i,
    name: d.name,
    weekday: build.schedule_mode === 'fixed' ? d.weekday : null,
    exercises: d.exercises.map(draftExercise),
    estimated_minutes: dayEstimatedMinutes(d.exercises),
    focus_muscles: focusMuscles(d.exercises),
  }));
  return {
    name: build.name,
    goal: build.goal,
    schedule_mode: build.schedule_mode,
    weekdays: planWeekdays(build.schedule_mode, build.days),
    block_weeks: build.block_weeks,
    deload_every_weeks: build.deload_every_weeks,
    days,
  };
}

// ============================================================================
// PlanWrite → PlanBuild (§3.5 validation + defaults)
// ============================================================================

export function writeExerciseToBuild(
  input: PlanWriteExerciseInput,
  row: ExerciseRow,
  ctx: { experience: Experience | null; inSupersetNotLast: boolean }
): PlanBuildExercise {
  const isMain = input.isMain === true;
  let rule = input.progressionRule;
  if (!rule) {
    rule = defaultProgressionRule(toEngineExercise(row));
    rule = beginnerLinearRule(rule, toEngineExercise(row), isMain, ctx.experience);
  }
  const repMin = input.repMin ?? null;
  const repMax = input.repMax ?? (repMin != null ? repMin : null);
  return {
    ...(input.id ? { id: input.id } : {}),
    exercise: row,
    superset_group: input.supersetGroup ?? null,
    target_sets: input.targetSets,
    rep_min: repMin,
    rep_max: repMax,
    target_seconds: input.targetSeconds ?? null,
    target_rir: input.targetRir,
    rest_seconds:
      input.restSeconds ??
      defaultRestSeconds({
        exercise: toEngineExercise(row),
        isMain,
        repMax,
        inSupersetNotLast: ctx.inSupersetNotLast,
      }),
    progression_rule: rule,
    is_main: isMain,
    set_type_defaults: input.setTypeDefaults?.lastSet ? { last_set: input.setTypeDefaults.lastSet } : null,
    notes: input.notes ?? null,
    substituted_from: null,
  };
}

/**
 * Convert PlanWrite days. `rows` = visible exercises by id; `allowed` = extra exercise ids
 * that may stay even if no longer visible (unchanged rows of an existing plan).
 */
export function writeDaysToBuild(
  days: readonly PlanWriteDayInput[],
  rows: ReadonlyMap<string, ExerciseRow>,
  experience: Experience | null
): PlanBuildDay[] {
  const errors: Record<string, string> = {};
  const out: PlanBuildDay[] = days.map((d, di) => {
    const exercises: PlanBuildExercise[] = [];
    d.exercises.forEach((e, ei) => {
      const row = rows.get(e.exerciseId);
      if (!row) {
        errors[`days.${di}.exercises.${ei}.exerciseId`] = 'Unknown exercise';
        return;
      }
      const ssNotLast =
        e.supersetGroup != null && d.exercises.slice(ei + 1).some((x) => x.supersetGroup === e.supersetGroup);
      exercises.push(writeExerciseToBuild(e, row, { experience, inSupersetNotLast: ssNotLast }));
    });
    return { ...(d.id ? { id: d.id } : {}), name: d.name.trim(), weekday: d.weekday ?? null, notes: d.notes ?? null, exercises };
  });
  if (Object.keys(errors).length) throw badRequest('Some exercises are not available', errors);
  return out;
}

// ============================================================================
// Stored rows → Plan DTO (§3.0)
// ============================================================================

/** §5.2 week number — one implementation (`today-schedule.ts`). */
export function weekNumber(startedOn: string | null, today: string): number | null {
  return planWeekNumber(startedOn, today);
}

export function rowsToPlan(
  plan: WorkoutPlanRow,
  days: readonly PlanDayRow[],
  exercises: readonly PlanExerciseRow[],
  exerciseRows: ReadonlyMap<string, ExerciseRow>,
  today: string
): Plan {
  const sortedDays = [...days].sort((a, b) => a.position - b.position);
  const planDays: PlanDay[] = sortedDays.map((d) => {
    const own = exercises
      .filter((e) => e.plan_day_id === d.id)
      .sort((a, b) => a.position - b.position)
      .map((e) => ({ row: e, ex: exerciseRows.get(e.exercise_id) }))
      .filter((x): x is { row: PlanExerciseRow; ex: ExerciseRow } => !!x.ex);
    const list: PlanExercise[] = own.map(({ row, ex }, i) => {
      const from = row.substituted_from_exercise_id ? exerciseRows.get(row.substituted_from_exercise_id) : undefined;
      return {
        id: row.id,
        position: i,
        exercise: toExerciseRef(ex),
        superset_group: row.superset_group ?? null,
        target_sets: Number(row.target_sets),
        rep_min: row.rep_min == null ? null : Number(row.rep_min),
        rep_max: row.rep_max == null ? null : Number(row.rep_max),
        target_seconds: row.target_seconds == null ? null : Number(row.target_seconds),
        target_rir: Number(row.target_rir),
        rest_seconds: Number(row.rest_seconds),
        progression_rule: row.progression_rule,
        is_main: row.is_main === true,
        substituted_from: from ? toExerciseRef(from) : null,
        substitution_reason: null,
        set_type_defaults: row.set_type_defaults ?? null,
        notes: row.notes ?? null,
      };
    });
    const metrics = own.map(({ row, ex }) => ({
      target_sets: Number(row.target_sets),
      rep_max: row.rep_max == null ? null : Number(row.rep_max),
      target_seconds: row.target_seconds == null ? null : Number(row.target_seconds),
      rest_seconds: Number(row.rest_seconds),
      superset_group: row.superset_group ?? null,
      is_main: row.is_main === true,
      exercise: ex,
    }));
    return {
      id: d.id,
      position: d.position,
      name: d.name,
      weekday: plan.schedule_mode === 'fixed' ? (d.weekday ?? null) : null,
      notes: d.notes ?? null,
      exercises: list,
      estimated_minutes: dayEstimatedMinutes(metrics),
      focus_muscles: focusMuscles(metrics),
    };
  });
  return {
    id: plan.id,
    name: plan.name,
    goal: plan.goal ?? null,
    schedule_mode: plan.schedule_mode,
    weekdays: planWeekdays(plan.schedule_mode, sortedDays),
    block_weeks: Number(plan.block_weeks),
    deload_every_weeks: plan.deload_every_weeks == null ? null : Number(plan.deload_every_weeks),
    source: plan.source,
    template_key: plan.template_key ?? null,
    template_version: plan.template_version == null ? null : Number(plan.template_version),
    status: plan.status,
    rotation_index: Number(plan.rotation_index ?? 0),
    started_on: plan.started_on ?? null,
    week_number: plan.status === 'archived' && !plan.started_on ? null : weekNumber(plan.started_on ?? null, today),
    version: Number(plan.version ?? 1),
    created_at: plan.created_at,
    updated_at: plan.updated_at,
    days: planDays,
  };
}
