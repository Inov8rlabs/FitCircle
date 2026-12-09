/**
 * exercise_progress state updates at finish (docs/WORKOUTS_SPEC.md §3.7 step 6, §6.3–§6.6).
 *
 * Runs for EVERY user (targets are ready the moment someone upgrades); prescriptions from it are
 * only shown to `workouts_progression`. Only performed session-exercises linked to a plan exercise
 * are evaluated. Idempotent: the engine restores `last_decision.before` when the same log is
 * evaluated again (late finish after auto-close, §6.4).
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  adaptPlanFields,
  evaluateExercise,
  isOk,
  repSchemeKey,
  type EngineExercise,
  type EnginePlanExercise,
  type ProgressState,
  type VariationRef,
  type WeightUnit,
} from '@/lib/workouts/engine';
import type { ExerciseProgressRow, PlanExerciseRow, ProgressionReason, TrainingProfileRow } from '@/lib/workouts/types';

import { check, loadExercises, type ExerciseRecord } from './sessions-common';
import {
  isDeloadWeek,
  lastDeloadOfMains,
  loadPlan,
  loadPlanExercisesById,
  loadPlanTree,
  userContextOf,
} from './sessions-plan';
import type { TreeExercise } from './sessions-store';

export interface ProgressEvaluation {
  exercise_id: string;
  plan_exercise_id: string;
  rep_scheme: string;
  reason: ProgressionReason | null;
  from_kg: number | null;
  to_kg: number | null;
}

const STATE_KEYS: (keyof ProgressState)[] = [
  'rep_scheme',
  'mode',
  'calibrated',
  'working_weight_kg',
  'e1rm_kg',
  'rep_min',
  'rep_max',
  'next_target_reps',
  'next_target_seconds',
  'best_total_reps_at_weight',
  'stall_count',
  'linear_miss_count',
  'top_of_range_streak',
  'increment_kg_override',
  'last_evaluated_log_id',
  'last_performed_at',
  'last_deload_at',
  'last_decision',
];

const n = (v: unknown) => (v === null || v === undefined ? null : Number(v));

/** DB row → engine state (NUMERIC columns may arrive as strings). */
export function rowToState(row: ExerciseProgressRow): ProgressState {
  return {
    rep_scheme: row.rep_scheme,
    mode: row.mode,
    calibrated: row.calibrated === true,
    working_weight_kg: n(row.working_weight_kg),
    e1rm_kg: n(row.e1rm_kg),
    rep_min: n(row.rep_min),
    rep_max: n(row.rep_max),
    next_target_reps: n(row.next_target_reps),
    next_target_seconds: n(row.next_target_seconds),
    best_total_reps_at_weight: n(row.best_total_reps_at_weight),
    stall_count: Number(row.stall_count ?? 0),
    linear_miss_count: Number(row.linear_miss_count ?? 0),
    top_of_range_streak: Number(row.top_of_range_streak ?? 0),
    increment_kg_override: n(row.increment_kg_override),
    last_evaluated_log_id: row.last_evaluated_log_id ?? null,
    last_performed_at: row.last_performed_at ?? null,
    last_deload_at: row.last_deload_at ?? null,
    last_decision: (row.last_decision as unknown as ProgressState['last_decision']) ?? null,
  };
}

export function stateToRow(userId: string, exerciseId: string, state: ProgressState): Record<string, unknown> {
  const row: Record<string, unknown> = { user_id: userId, exercise_id: exerciseId, updated_at: new Date().toISOString() };
  for (const k of STATE_KEYS) row[k] = state[k] ?? (k === 'stall_count' || k === 'linear_miss_count' || k === 'top_of_range_streak' ? 0 : null);
  row.calibrated = state.calibrated === true;
  return row;
}

export function toEngineExercise(row: ExerciseRecord): EngineExercise {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    tracking_type: row.tracking_type,
    movement_pattern: row.movement_pattern,
    primary_muscle_groups: row.primary_muscle_groups ?? [],
    secondary_muscle_groups: row.secondary_muscle_groups ?? [],
    equipment_needed: row.equipment_needed ?? [],
    level: row.level,
    mechanic: row.mechanic,
    laterality: row.laterality,
    load_increment_kg: n(row.load_increment_kg),
    load_increment_lb: n(row.load_increment_lb),
    base_weight_kg: n(row.base_weight_kg),
    substitution_group: row.substitution_group ?? null,
    contraindications: (row.contraindications ?? []) as EngineExercise['contraindications'],
    is_core: row.is_core,
    sort_rank: row.sort_rank ?? null,
    is_custom: row.is_custom,
    is_deleted: row.is_deleted ?? false,
  };
}

function toEnginePlan(pe: PlanExerciseRow): EnginePlanExercise {
  return {
    target_sets: pe.target_sets,
    rep_min: pe.rep_min,
    rep_max: pe.rep_max,
    target_seconds: pe.target_seconds,
    target_rir: pe.target_rir,
    rest_seconds: pe.rest_seconds,
    progression_rule: pe.progression_rule,
    is_main: pe.is_main,
    set_type_defaults: pe.set_type_defaults ?? null,
  };
}

/**
 * The plan fields the engine judges a performed exercise against. When the performed exercise is
 * not the plan row's (Today's §5.5 substitute, or a mid-session swap that kept `planExerciseId`),
 * the §4.3 step 6 adaptation applies — the same `adaptPlanFields` Today uses to look the state up,
 * so the state written here is the one Today reads (rule + rep-scheme key agree).
 */
export function effectivePlanFor(pe: PlanExerciseRow, performed: ExerciseRecord, original: ExerciseRecord | null | undefined): EnginePlanExercise {
  const plan = toEnginePlan(pe);
  if (performed.id === pe.exercise_id || !original) return plan;
  const fields = adaptPlanFields(
    {
      target_sets: Number(plan.target_sets),
      rep_min: plan.rep_min == null ? null : Number(plan.rep_min),
      rep_max: plan.rep_max == null ? null : Number(plan.rep_max),
      target_seconds: plan.target_seconds == null ? null : Number(plan.target_seconds),
      progression_rule: plan.progression_rule,
    },
    toEngineExercise(original),
    toEngineExercise(performed)
  );
  return { ...plan, ...fields };
}

export class ProgressStateService {
  /**
   * Evaluate every performed, plan-linked session-exercise of a finished log and persist the
   * engine state. Never throws for a single exercise: failures are logged and skipped.
   */
  static async evaluateLog(
    sb: SupabaseClient,
    input: {
      userId: string;
      logId: string;
      tree: TreeExercise[];
      unit: WeightUnit;
      /** Local date of the session. */
      today: string;
      performedAt: string;
      /** Pro (`workouts_progression`): deload weeks apply. */
      isPro: boolean;
      profile: TrainingProfileRow | null;
    }
  ): Promise<ProgressEvaluation[]> {
    const linked = input.tree.filter((t) => t.row.plan_exercise_id && t.exercise);
    if (linked.length === 0) return [];
    const planExercises = await loadPlanExercisesById(sb, linked.map((t) => t.row.plan_exercise_id!));
    if (planExercises.size === 0) return [];

    const exerciseIds = [...new Set(linked.map((t) => t.row.exercise_id))];
    const stateRes = await sb.from('exercise_progress').select('*').eq('user_id', input.userId).in('exercise_id', exerciseIds);
    const states = new Map<string, ExerciseProgressRow>();
    for (const r of (check(stateRes, 'progress.states') as ExerciseProgressRow[] | null) ?? []) states.set(`${r.exercise_id}|${r.rep_scheme}`, r);

    // Plan-row exercises that differ from the performed one (substitutes / swaps) → adapted fields.
    const originalIds = [...new Set(linked.map((t) => planExercises.get(t.row.plan_exercise_id!)).filter((pe): pe is PlanExerciseRow => !!pe).map((pe) => pe.exercise_id))]
      .filter((id) => linked.some((t) => t.row.exercise_id !== id && planExercises.get(t.row.plan_exercise_id!)?.exercise_id === id));
    const originals = originalIds.length ? await loadExercises(sb, originalIds) : new Map<string, ExerciseRecord>();

    const ctx = userContextOf(input.profile);
    const harder = await this.harderVariations(sb, linked.map((t) => t.exercise!), ctx);
    const deloadByPlan = new Map<string, boolean>();

    const out: ProgressEvaluation[] = [];
    for (const item of linked) {
      const pe = planExercises.get(item.row.plan_exercise_id!);
      if (!pe) continue;
      const plan = effectivePlanFor(pe, item.exercise!, originals.get(pe.exercise_id));
      const scheme = repSchemeKey(plan.progression_rule, plan.rep_min, plan.rep_max);
      if (!scheme) continue;
      try {
        const isDeload = input.isPro ? await this.deloadFor(sb, input.userId, pe, input.today, deloadByPlan) : false;
        const prior = states.get(`${item.row.exercise_id}|${scheme}`) ?? null;
        const result = evaluateExercise({
          plan,
          exercise: toEngineExercise(item.exercise!),
          state: prior ? rowToState(prior) : null,
          sets: item.sets,
          effort: item.row.effort ?? null,
          ended_reason: item.row.ended_reason ?? null,
          unit: input.unit,
          log_id: input.logId,
          performed_at: input.performedAt,
          today: input.today,
          is_deload_week: isDeload,
          harder_variation: harder.get(item.row.exercise_id) ?? null,
        });
        if (result.changed) {
          if (result.state) {
            check(
              await sb.from('exercise_progress').upsert(stateToRow(input.userId, item.row.exercise_id, result.state), {
                onConflict: 'user_id,exercise_id,rep_scheme',
              }),
              'progress.upsert'
            );
          } else if (prior) {
            // The state was created by this very log and the re-evaluation produced none.
            check(
              await sb.from('exercise_progress').delete().eq('user_id', input.userId).eq('exercise_id', item.row.exercise_id).eq('rep_scheme', scheme),
              'progress.delete'
            );
          }
        }
        if (result.evaluated) {
          out.push({
            exercise_id: item.row.exercise_id,
            plan_exercise_id: pe.id,
            rep_scheme: scheme,
            reason: result.reason as ProgressionReason | null,
            from_kg: result.from_kg,
            to_kg: result.to_kg,
          });
        }
      } catch (err) {
        console.error('[ProgressStateService.evaluateLog] exercise', item.row.exercise_id, (err as Error)?.message ?? err);
      }
    }
    return out;
  }

  /** `variations.harder[0]` per exercise, only when it is `ok` for the user (§6.6). */
  private static async harderVariations(
    sb: SupabaseClient,
    exercises: ExerciseRecord[],
    ctx: ReturnType<typeof userContextOf>
  ): Promise<Map<string, VariationRef>> {
    const out = new Map<string, VariationRef>();
    const slugs = [...new Set(exercises.map((e) => e.variations?.harder?.[0]).filter((s): s is string => !!s))];
    if (slugs.length === 0) return out;
    const res = await sb.from('exercises').select('id, slug, name, tracking_type, equipment_needed, contraindications, level, is_custom, is_deleted').in('slug', slugs).eq('is_custom', false).is('created_by', null);
    const bySlug = new Map(((check(res, 'progress.variations') as ExerciseRecord[] | null) ?? []).filter((r) => r.is_deleted !== true).map((r) => [r.slug!, r]));
    for (const e of exercises) {
      const v = bySlug.get(e.variations?.harder?.[0] ?? '');
      if (v && isOk(toEngineExercise(v), ctx)) out.set(e.id, { id: v.id, slug: v.slug, name: v.name });
    }
    return out;
  }

  private static async deloadFor(
    sb: SupabaseClient,
    userId: string,
    pe: PlanExerciseRow,
    today: string,
    cache: Map<string, boolean>
  ): Promise<boolean> {
    const dayRes = await sb.from('plan_days').select('plan_id').eq('id', pe.plan_day_id).maybeSingle();
    const planId = (dayRes.data as { plan_id?: string } | null)?.plan_id;
    if (!planId) return false;
    if (cache.has(planId)) return cache.get(planId)!;
    const plan = await loadPlan(sb, planId);
    let result = false;
    if (plan && plan.user_id === userId) {
      const tree = await loadPlanTree(sb, plan);
      result = isDeloadWeek(plan, today, await lastDeloadOfMains(sb, userId, tree));
    }
    cache.set(planId, result);
    return result;
  }
}
