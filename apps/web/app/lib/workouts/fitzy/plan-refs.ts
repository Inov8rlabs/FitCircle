/**
 * Stored plan → in-memory PlanBuild (ids kept) and the d1…/e1… refs of §8.2. Pure, and free of
 * guard / validator imports so the Fitzy chat grounding can use it without an import cycle.
 */
import type { PlanBuild, PlanBuildDay } from '@/lib/workouts/services/plans-build';
import type { ExerciseRow, PlanDayRow, PlanExerciseRow, WorkoutPlanRow } from '@/lib/workouts/types';

// ============================================================================
// Stored plan → in-memory build (ids kept)
// ============================================================================

export function loadedToBuild(
  loaded: { plan: WorkoutPlanRow; days: PlanDayRow[]; exercises: PlanExerciseRow[] },
  rows: ReadonlyMap<string, ExerciseRow>
): PlanBuild {
  const days: PlanBuildDay[] = [...loaded.days]
    .sort((a, b) => a.position - b.position)
    .map((d) => ({
      id: d.id,
      name: d.name,
      weekday: d.weekday ?? null,
      notes: d.notes ?? null,
      exercises: loaded.exercises
        .filter((e) => e.plan_day_id === d.id)
        .sort((a, b) => a.position - b.position)
        .filter((e) => rows.has(e.exercise_id))
        .map((e) => ({
          id: e.id,
          exercise: rows.get(e.exercise_id)!,
          superset_group: e.superset_group ?? null,
          target_sets: Number(e.target_sets),
          rep_min: e.rep_min == null ? null : Number(e.rep_min),
          rep_max: e.rep_max == null ? null : Number(e.rep_max),
          target_seconds: e.target_seconds == null ? null : Number(e.target_seconds),
          target_rir: Number(e.target_rir),
          rest_seconds: Number(e.rest_seconds),
          progression_rule: e.progression_rule,
          is_main: e.is_main === true,
          set_type_defaults: e.set_type_defaults ?? null,
          notes: e.notes ?? null,
          substituted_from: e.substituted_from_exercise_id ? rows.get(e.substituted_from_exercise_id) ?? null : null,
        })),
    }));
  return {
    name: loaded.plan.name,
    goal: loaded.plan.goal ?? null,
    source: loaded.plan.source,
    template_key: loaded.plan.template_key ?? null,
    template_version: loaded.plan.template_version ?? null,
    schedule_mode: loaded.plan.schedule_mode,
    block_weeks: Number(loaded.plan.block_weeks),
    deload_every_weeks: loaded.plan.deload_every_weeks == null ? null : Number(loaded.plan.deload_every_weeks),
    days,
  };
}

/** d1… / e1… refs in plan order (§8.2). */
export interface PlanRefs {
  dayByRef: Map<string, string>;
  exerciseByRef: Map<string, string>;
  refByDay: Map<string, string>;
  refByExercise: Map<string, string>;
}

export function planRefs(build: PlanBuild): PlanRefs {
  const refs: PlanRefs = { dayByRef: new Map(), exerciseByRef: new Map(), refByDay: new Map(), refByExercise: new Map() };
  let e = 0;
  build.days.forEach((d, i) => {
    const dref = `d${i + 1}`;
    if (d.id) {
      refs.dayByRef.set(dref, d.id);
      refs.refByDay.set(d.id, dref);
    }
    for (const x of d.exercises) {
      e += 1;
      if (x.id) {
        refs.exerciseByRef.set(`e${e}`, x.id);
        refs.refByExercise.set(x.id, `e${e}`);
      }
    }
  });
  return refs;
}

