/**
 * Proposal ops (docs/WORKOUTS_SPEC.md §8.6): map the model's ref-based edit ops (§8.3
 * propose_plan_change) to stored ops (server UUIDs, engine numbers), and apply stored ops to an
 * in-memory plan. Pure (no I/O): the proposals service loads, applies, validates, then writes.
 */
import { adaptPlanFields, defaultRestSeconds } from '@/lib/workouts/engine';
import type { PlanWriteInput, ProposePlanChangeOutput } from '@/lib/workouts/schemas';
import { toEngineExercise, type GlobalCatalog } from '@/lib/workouts/services/library-service';
import type { PlanBuild, PlanBuildExercise } from '@/lib/workouts/services/plans-build';
import { normalizeSupersets } from '@/lib/workouts/services/plans-build';
import type { ExerciseRow, ProposalOp, ValidationError } from '@/lib/workouts/types';

import { llmExerciseToBuild, repRangeFor, setsFor, type FitzyPlanCtx } from './plan-draft';
import { candidateIds } from './prompts';
import type { PlanRefs } from './plan-refs';
import { exerciseErrors, validatePlan, type ValidatorProfile } from './validator';

export { loadedToBuild, planRefs, type PlanRefs } from './plan-refs';

// ============================================================================
// Apply stored ops (§8.6)
// ============================================================================

export const STRUCTURAL_OPS = new Set<ProposalOp['op']>(['add_exercise', 'remove_exercise', 'move_exercise', 'add_sets', 'set_sets']);

export interface ApplyResult {
  build: PlanBuild;
  /** Op targets that no longer exist (→ 409 PLAN_CHANGED when the plan version moved). */
  missing: string[];
  /** Exercise ids the ops introduced (V02–V05 / V12 run on these). */
  introduced: Set<string>;
  structural: boolean;
  patch: { deload_week_of?: string; started_on?: string };
}

const findExercise = (build: PlanBuild, id: string) => {
  for (const d of build.days) {
    const i = d.exercises.findIndex((e) => e.id === id);
    if (i >= 0) return { day: d, index: i };
  }
  return null;
};

/**
 * A main lift swapped to an isolation exercise keeps no main-lift prescription (§8.4 V08): it
 * becomes an accessory with the exercise's hypertrophy range, double progression and accessory rest.
 */
export function demoteToAccessory(e: PlanBuildExercise, row: ExerciseRow): PlanBuildExercise {
  const out: PlanBuildExercise = { ...e, is_main: false };
  if (out.progression_rule === 'double' || out.progression_rule === 'linear') {
    const [min, max] = repRangeFor(row, 'hypertrophy');
    out.rep_min = min;
    out.rep_max = max;
    out.progression_rule = 'double';
  }
  out.rest_seconds = restFor(row, false, out.rep_max);
  return out;
}

export function applyOps(base: PlanBuild, ops: readonly ProposalOp[], rows: ReadonlyMap<string, ExerciseRow>): ApplyResult {
  const build: PlanBuild = { ...base, days: base.days.map((d) => ({ ...d, exercises: d.exercises.map((e) => ({ ...e })) })) };
  const missing: string[] = [];
  const introduced = new Set<string>();
  const patch: ApplyResult['patch'] = {};
  let structural = false;

  for (const op of ops) {
    if (STRUCTURAL_OPS.has(op.op)) structural = true;
    switch (op.op) {
      case 'swap_exercise': {
        const hit = findExercise(build, op.plan_exercise_id);
        const to = rows.get(op.to_exercise_id);
        if (!hit || !to) {
          missing.push(op.plan_exercise_id);
          break;
        }
        const cur = hit.day.exercises[hit.index];
        const fields = adaptPlanFields(cur, toEngineExercise(cur.exercise), toEngineExercise(to));
        let next: PlanBuildExercise = { ...cur, ...fields, exercise: to, substituted_from: cur.exercise };
        // V08: a main swapped to a non-compound exercise becomes an accessory with accessory numbers.
        if (next.is_main && to.mechanic !== 'compound') next = demoteToAccessory(next, to);
        hit.day.exercises[hit.index] = next;
        introduced.add(to.id);
        break;
      }
      case 'add_exercise': {
        const day = build.days.find((d) => d.id === op.plan_day_id);
        const row = rows.get(op.exercise_id);
        if (!day || !row) {
          missing.push(op.plan_day_id);
          break;
        }
        const pos = Math.max(0, Math.min(op.position, day.exercises.length));
        day.exercises.splice(pos, 0, {
          exercise: row,
          superset_group: op.superset_group,
          target_sets: op.target_sets,
          rep_min: op.rep_min,
          rep_max: op.rep_max,
          target_seconds: op.target_seconds,
          target_rir: op.target_rir,
          rest_seconds: op.rest_seconds,
          progression_rule: op.progression_rule,
          is_main: op.is_main,
          set_type_defaults: null,
          notes: null,
          substituted_from: null,
        });
        introduced.add(row.id);
        break;
      }
      case 'remove_exercise': {
        const hit = findExercise(build, op.plan_exercise_id);
        if (!hit) missing.push(op.plan_exercise_id);
        else hit.day.exercises.splice(hit.index, 1);
        break;
      }
      case 'move_exercise': {
        const hit = findExercise(build, op.plan_exercise_id);
        const to = build.days.find((d) => d.id === op.to_plan_day_id);
        if (!hit || !to) {
          missing.push(op.plan_exercise_id);
          break;
        }
        const [moved] = hit.day.exercises.splice(hit.index, 1);
        to.exercises.splice(Math.max(0, Math.min(op.position, to.exercises.length)), 0, { ...moved, superset_group: null });
        break;
      }
      case 'add_sets':
      case 'set_sets': {
        const hit = findExercise(build, op.plan_exercise_id);
        if (!hit) {
          missing.push(op.plan_exercise_id);
          break;
        }
        const cur = hit.day.exercises[hit.index];
        const next = op.op === 'add_sets' ? cur.target_sets + op.delta : op.target_sets;
        hit.day.exercises[hit.index] = { ...cur, target_sets: Math.max(1, Math.min(10, next)) };
        break;
      }
      case 'rename_day': {
        const day = build.days.find((d) => d.id === op.plan_day_id);
        if (!day) missing.push(op.plan_day_id);
        else day.name = op.name.slice(0, 30);
        break;
      }
      case 'deload_week':
        patch.deload_week_of = op.week_of;
        break;
      case 'set_started_on':
        patch.started_on = op.date;
        break;
      case 'replace_plan':
        // Handled by the service (creates a new plan).
        structural = true;
        break;
    }
  }
  build.days = build.days.map((d) => ({ ...d, exercises: normalizeSupersets(d.exercises) }));
  return { build, missing, introduced, structural, patch };
}

/**
 * §8.6 re-validation: V02–V05/V12 on introduced exercises; V06–V11 (structural ops) as a
 * no-regression check — only violations the change creates count, so an older plan that already
 * breaks a rule (e.g. a template longer than today's session length) can still be edited.
 */
export function revalidate(
  before: PlanBuild,
  after: ApplyResult,
  profile: ValidatorProfile,
  texts: string[] = [],
  /** Fitzy edits: exercises it may introduce (its shown candidates, V02); undefined = any global row. */
  globalIds?: ReadonlySet<string>
): ValidationError[] {
  const key = (e: ValidationError) => `${e.code}|${e.ref ?? e.message.split(' ')[0]}`;
  const opts = { structural: after.structural, checkExerciseIds: after.introduced, texts, globalIds };
  const prior = new Set(validatePlan(before, profile, { ...opts, checkExerciseIds: new Set<string>(), texts: [] }).errors.map(key));
  return validatePlan(after.build, profile, opts).errors.filter((e) => !prior.has(key(e)));
}

// ============================================================================
// Model edit ops (§8.3) → stored ops
// ============================================================================

export interface MappedEdit {
  ops: ProposalOp[];
  errors: ValidationError[];
}

export function mapEditOps(
  out: ProposePlanChangeOutput,
  build: PlanBuild,
  refs: PlanRefs,
  catalog: GlobalCatalog,
  ctx: FitzyPlanCtx,
  /** Exercises Fitzy may introduce (the candidates it was shown); defaults to `candidateIds`. */
  allowed: ReadonlySet<string> = candidateIds(catalog, ctx)
): MappedEdit {
  const ops: ProposalOp[] = [];
  const errors: ValidationError[] = [];
  const refErr = (ref: string) => errors.push({ code: 'V14_REFS', message: `${ref} is not in the current plan`, ref });
  const exById = new Map(build.days.flatMap((d) => d.exercises.filter((e) => e.id).map((e) => [e.id!, e] as const)));
  const slugRow = (slug: string): ExerciseRow | null => {
    const row = catalog.bySlug.get(slug);
    if (!row || !allowed.has(row.id)) {
      errors.push({ code: 'V14_REFS', message: `${slug} is not in the catalog`, ref: slug });
      return null;
    }
    const errs = exerciseErrors({ exercise: row }, ctx);
    if (errs.length) {
      errors.push(...errs.map((e) => ({ ...e, code: 'V14_REFS' as const, message: `${e.code}: ${e.message}` })));
      return null;
    }
    return row;
  };

  for (const op of out.ops) {
    switch (op.op) {
      case 'swap': {
        const id = refs.exerciseByRef.get(op.ref);
        if (!id) {
          refErr(op.ref);
          break;
        }
        const to = slugRow(op.to);
        if (!to) break;
        ops.push({ op: 'swap_exercise', plan_exercise_id: id, from_exercise_id: exById.get(id)!.exercise.id, to_exercise_id: to.id });
        break;
      }
      case 'add': {
        const dayId = refs.dayByRef.get(op.day);
        if (!dayId) {
          refErr(op.day);
          break;
        }
        const row = slugRow(op.exercise);
        if (!row) break;
        const day = build.days.find((d) => d.id === dayId)!;
        let position = day.exercises.length;
        if (op.after) {
          const afterId = refs.exerciseByRef.get(op.after);
          const idx = afterId ? day.exercises.findIndex((e) => e.id === afterId) : -1;
          if (idx >= 0) position = idx + 1;
        }
        const main = op.main === true && row.mechanic === 'compound';
        const built = llmExerciseToBuild(row, { main, rep_range: op.rep_range, volume: op.volume }, ctx, { supersetGroup: null, inSupersetNotLast: false });
        ops.push({
          op: 'add_exercise',
          plan_day_id: dayId,
          position,
          exercise_id: row.id,
          target_sets: built.target_sets,
          rep_min: built.rep_min,
          rep_max: built.rep_max,
          target_seconds: built.target_seconds,
          target_rir: built.target_rir,
          rest_seconds: built.rest_seconds,
          progression_rule: built.progression_rule,
          is_main: built.is_main,
          superset_group: null,
        });
        break;
      }
      case 'remove': {
        const id = refs.exerciseByRef.get(op.ref);
        if (!id) refErr(op.ref);
        else ops.push({ op: 'remove_exercise', plan_exercise_id: id });
        break;
      }
      case 'move': {
        const id = refs.exerciseByRef.get(op.ref);
        const dayId = refs.dayByRef.get(op.to_day);
        if (!id) refErr(op.ref);
        else if (!dayId) refErr(op.to_day);
        else ops.push({ op: 'move_exercise', plan_exercise_id: id, to_plan_day_id: dayId, position: build.days.find((d) => d.id === dayId)!.exercises.length });
        break;
      }
      case 'rename_day': {
        const dayId = refs.dayByRef.get(op.day);
        if (!dayId) refErr(op.day);
        else ops.push({ op: 'rename_day', plan_day_id: dayId, name: op.name.trim().slice(0, 24) });
        break;
      }
      case 'volume': {
        const id = refs.exerciseByRef.get(op.ref);
        if (!id) {
          refErr(op.ref);
          break;
        }
        ops.push({ op: 'set_sets', plan_exercise_id: id, target_sets: setsFor(exById.get(id)!.is_main, op.volume) });
        break;
      }
    }
  }
  return { ops, errors };
}

/** Rest default for an exercise added by a weekly proposal (§6.12). */
export function restFor(row: ExerciseRow, isMain: boolean, repMax: number | null): number {
  return defaultRestSeconds({ exercise: toEngineExercise(row), isMain, repMax });
}

export type { PlanBuildExercise };

// ============================================================================
// PlanBuild → PlanWrite (stored in new_plan / replace_plan proposals, §8.6)
// ============================================================================


export function buildToWrite(build: PlanBuild, opts: { activate?: boolean; keepIds?: boolean } = {}): PlanWriteInput {
  return {
    name: build.name.slice(0, 60),
    goal: build.goal,
    scheduleMode: build.schedule_mode,
    weekdays: build.schedule_mode === 'fixed' ? build.days.map((d) => d.weekday).filter((w): w is number => w != null) : [],
    blockWeeks: Math.max(4, Math.min(8, build.block_weeks)),
    deloadEveryWeeks: build.deload_every_weeks,
    activate: opts.activate ?? true,
    days: build.days.map((d) => ({
      ...(opts.keepIds && d.id ? { id: d.id } : {}),
      name: d.name.slice(0, 30),
      weekday: build.schedule_mode === 'fixed' ? d.weekday : null,
      notes: d.notes,
      exercises: d.exercises.map((e) => ({
        ...(opts.keepIds && e.id ? { id: e.id } : {}),
        exerciseId: e.exercise.id,
        supersetGroup: e.superset_group,
        targetSets: e.target_sets,
        repMin: e.rep_min,
        repMax: e.rep_max,
        targetSeconds: e.target_seconds,
        targetRir: e.target_rir,
        restSeconds: e.rest_seconds,
        progressionRule: e.progression_rule,
        isMain: e.is_main,
        setTypeDefaults: e.set_type_defaults?.last_set ? { lastSet: e.set_type_defaults.last_set } : null,
        notes: e.notes,
      })),
    })),
  };
}
