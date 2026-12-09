/**
 * Progression evaluation at finish (docs/WORKOUTS_SPEC.md §6.1, §6.3–§6.6).
 * Pure: no I/O, no clock reads (pass `today` / `performed_at`), no randomness.
 *
 * `evaluateExercise` takes the stored state for (exercise, rep scheme) plus
 * the performed sets of one session-exercise and returns the next state.
 * All load arithmetic happens in the user's display unit on that unit's grid
 * (§6.2) and is stored back in kg (2 decimals).
 */
import { effectiveRir, epley, fromE1rm, maxEpley, workingSets } from './e1rm';
import { repSchemeKey } from './rules';
import type {
  Effort,
  EndedReason,
  EngineExercise,
  EnginePlanExercise,
  PerformedSet,
  ProgressState,
  ProgressStateSnapshot,
  ProgressionMode,
  ReasonCode,
  VariationRef,
  WeightUnit,
} from './types';
import {
  type LoadGrid,
  clean,
  decrease,
  gridFor,
  increase,
  kgToUnitExact,
  round2,
  toDisplay,
  toKg,
} from './units';

export interface EvaluateInput {
  plan: EnginePlanExercise;
  exercise: EngineExercise;
  /** Stored state for (exercise, repSchemeKey(plan)), or null. */
  state: ProgressState | null;
  /** All sets of the session-exercise (warm-ups / drop sets are filtered out here). */
  sets: readonly PerformedSet[];
  effort?: Effort | null;
  ended_reason?: EndedReason | null;
  unit: WeightUnit;
  /** exercise_logs.id being evaluated (idempotency key). */
  log_id: string;
  /** ISO timestamp stored as `last_performed_at`. */
  performed_at: string;
  /** Local date YYYY-MM-DD (used for `last_deload_at`). */
  today: string;
  /** Pro deload week (§5.2): `n` becomes the deload set count. */
  is_deload_week?: boolean;
  /**
   * `variations.harder[0]` of the exercise, ONLY when it is `ok` for the user
   * (§4.3 — use `isOk` from substitution.ts). null/undefined = none.
   */
  harder_variation?: VariationRef | null;
}

export interface EvaluateResult {
  /** State to persist (null = nothing stored, e.g. rule `none` without prior state). */
  state: ProgressState | null;
  /** true when `state` differs from the input state and must be written. */
  changed: boolean;
  /** false for D0' (skipped / no working sets) and rule `none`. */
  evaluated: boolean;
  reason: ReasonCode | null;
  from_kg: number | null;
  to_kg: number | null;
  /** Set with `reps_top_variation`: the harder variation to suggest. */
  suggest_variation: VariationRef | null;
}

/** Deload-week set count: `max(2, ceil(target_sets / 2))` (§6.7). */
export function deloadSetCount(targetSets: number): number {
  return Math.max(2, Math.ceil(targetSets / 2));
}

/** State mode for a plan rule; a linear lift that fell back to double stays double (§6.5). */
export function resolveMode(rule: ProgressionMode, state: Pick<ProgressState, 'mode'> | null | undefined): ProgressionMode {
  if (rule === 'linear' && state?.mode === 'double') return 'double';
  return rule;
}

/** Snapshot of a state for `last_decision.before` (drops the nested decision). */
export function snapshotState(state: ProgressState | null): ProgressStateSnapshot | null {
  if (!state) return null;
  return { ...state, last_decision: null };
}

/** Restore the pre-evaluation state recorded in `last_decision.before` (§6.4 idempotency). */
export function restoreBefore(state: ProgressState): ProgressState | null {
  const before = state.last_decision?.before;
  if (!before) return null;
  return { ...before, last_decision: null } as ProgressState;
}

export function freshState(plan: EnginePlanExercise, mode: ProgressionMode): ProgressState {
  return {
    rep_scheme: repSchemeKey(plan.progression_rule, plan.rep_min, plan.rep_max) ?? '',
    mode,
    calibrated: false,
    working_weight_kg: null,
    e1rm_kg: null,
    rep_min: plan.rep_min,
    rep_max: plan.rep_max,
    next_target_reps: null,
    next_target_seconds: mode === 'duration' ? plan.target_seconds : null,
    best_total_reps_at_weight: null,
    stall_count: 0,
    linear_miss_count: 0,
    top_of_range_streak: 0,
    increment_kg_override: null,
    last_evaluated_log_id: null,
    last_performed_at: null,
    last_deload_at: null,
    last_decision: null,
  };
}

interface Outcome {
  state: ProgressState;
  reason: ReasonCode;
  /** New working weight in display unit (weighted modes), else null. */
  wNext: number | null;
  suggest?: VariationRef | null;
  /** false = do not evaluate (state untouched). */
  skip?: boolean;
}

export function evaluateExercise(input: EvaluateInput): EvaluateResult {
  const { plan } = input;
  const rule = plan.progression_rule;

  let prior = input.state;
  let restored = false;
  if (prior && prior.last_evaluated_log_id === input.log_id) {
    prior = restoreBefore(prior);
    restored = true;
  }

  const noop = (state: ProgressState | null): EvaluateResult => ({
    state,
    changed: restored,
    evaluated: false,
    reason: null,
    from_kg: null,
    to_kg: null,
    suggest_variation: null,
  });

  if (rule === 'none') return noop(prior);

  const S = workingSets(input.sets);
  // D0' skip: skipped exercise or no working sets → no evaluation.
  if (input.ended_reason === 'skipped' || S.length === 0) return noop(prior);

  const mode = resolveMode(rule, prior);
  const scheme = repSchemeKey(rule, plan.rep_min, plan.rep_max) ?? '';
  const base: ProgressState = { ...(prior ?? freshState(plan, mode)), rep_scheme: scheme, mode };
  const grid = gridFor(input.exercise, input.unit, base);
  const n = input.is_deload_week ? deloadSetCount(plan.target_sets) : plan.target_sets;
  const pain = input.ended_reason === 'pain' || (input.sets ?? []).some((s) => s.pain_flag === true);
  const rir = effectiveRir(input.effort, S);

  let outcome: Outcome;
  switch (mode) {
    case 'double':
    case 'linear':
      outcome = evaluateWeighted(mode, input, base, prior, S, grid, n, pain, rir);
      break;
    case 'assisted':
      outcome = evaluateAssisted(input, base, S, grid, n, pain, rir);
      break;
    case 'reps':
      outcome = evaluateReps(input, base, S, n, pain);
      break;
    case 'duration':
      outcome = evaluateDuration(input, base, S, n, pain);
      break;
    default:
      return noop(prior);
  }
  if (outcome.skip) return noop(prior);

  const next: ProgressState = { ...outcome.state };
  if (outcome.wNext !== null) next.working_weight_kg = toKg(outcome.wNext, input.unit);
  if (mode === 'double' || mode === 'linear') {
    const e = maxEpley(S);
    if (e !== null) next.e1rm_kg = round2(e);
  }
  next.last_performed_at = input.performed_at;
  next.last_evaluated_log_id = input.log_id;
  const fromKg = prior?.working_weight_kg ?? null;
  const toKgValue = outcome.wNext !== null ? next.working_weight_kg : null;
  next.last_decision = {
    reason: outcome.reason,
    from_kg: fromKg,
    to_kg: toKgValue,
    log_id: input.log_id,
    before: snapshotState(prior),
  };

  return {
    state: next,
    changed: true,
    evaluated: true,
    reason: outcome.reason,
    from_kg: fromKg,
    to_kg: toKgValue,
    suggest_variation: outcome.suggest ?? null,
  };
}

// ---------------------------------------------------------------------------
// helpers

function displayWeights(S: readonly PerformedSet[], unit: WeightUnit): number[] {
  return S.map((s) => toDisplay(Number(s.weight_kg ?? 0), unit));
}

function sameLoad(a: number, b: number): boolean {
  return Math.abs(a - b) < 1e-6;
}

function reps(s: PerformedSet): number {
  return Number(s.reps ?? 0);
}

function clamp(x: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, x));
}

interface TopInfo {
  wp: number;
  top: PerformedSet[];
  total: number;
}

function topAtMax(S: readonly PerformedSet[], unit: WeightUnit): TopInfo {
  const ws = displayWeights(S, unit);
  const wp = ws.reduce((m, w) => Math.max(m, w), 0);
  const top = S.filter((_, i) => sameLoad(ws[i], wp));
  return { wp, top, total: top.reduce((sum, s) => sum + reps(s), 0) };
}

/** double + linear (incl. calibration). */
function evaluateWeighted(
  mode: 'double' | 'linear',
  input: EvaluateInput,
  base: ProgressState,
  prior: ProgressState | null,
  S: PerformedSet[],
  grid: LoadGrid,
  n: number,
  pain: boolean,
  rir: number,
): Outcome {
  const { plan, unit } = input;
  const st: ProgressState = { ...base };
  const { wp, top, total } = topAtMax(S, unit);
  if (!(wp > 0)) return { state: st, reason: 'hold', wNext: null, skip: true };

  const planMin = plan.rep_min ?? plan.rep_max ?? 1;
  const planMax = plan.rep_max ?? planMin;

  // ---- Calibration (§6.3): state missing or not calibrated.
  const needsCalibration = !prior || !prior.calibrated || prior.working_weight_kg == null;
  if (needsCalibration) {
    st.rep_min = st.rep_min ?? planMin;
    st.rep_max = st.rep_max ?? planMax;
    st.calibrated = true;
    st.stall_count = 0;
    st.linear_miss_count = 0;
    st.best_total_reps_at_weight = null;
    st.next_target_reps = st.rep_min;
    if (pain) return { state: st, reason: 'pain_hold', wNext: wp };
    const maxW = S.reduce((m, s) => Math.max(m, Number(s.weight_kg ?? 0)), 0);
    const e = maxEpley(S) ?? epley(maxW, 10);
    if (e === null) return { state: st, reason: 'hold', wNext: null, skip: true };
    st.e1rm_kg = round2(e);
    const w = fromE1rm(kgToUnitExact(e, unit), st.rep_min ?? planMin, grid.s, grid.base);
    return { state: st, reason: 'seed_history', wNext: w };
  }

  const stateW = st.working_weight_kg != null ? toDisplay(Number(st.working_weight_kg), unit) : null;
  // Anchor on what was performed: a different load resets the best total.
  if (stateW === null || !sameLoad(stateW, wp)) st.best_total_reps_at_weight = null;

  // D0 pain: hold the performed load, stall unchanged.
  if (pain) return { state: st, reason: 'pain_hold', wNext: wp };

  if (mode === 'linear') return evaluateLinear(input, st, top, wp, grid, n);

  const repMin = st.rep_min ?? planMin;
  const repMax = st.rep_max ?? planMax;
  const hitTop = top.length >= n && top.every((s) => reps(s) >= repMax);
  const belowMin = S.slice(0, n).some((s) => reps(s) < repMin);
  const best = st.best_total_reps_at_weight;

  let reason: ReasonCode;
  let wNext = wp;
  let checkStall = false;

  if (rir === 0 && belowMin) {
    // D1 max-effort miss.
    wNext = decrease(wp, 0.95, grid.s, grid.base);
    st.stall_count += 1;
    st.best_total_reps_at_weight = null;
    reason = 'reduce_max_effort';
    checkStall = true;
  } else if (hitTop && rir >= 1) {
    // D2 top of range.
    const k = rir >= 3 ? 2 : 1;
    const inc = increase(wp, k, grid.s);
    wNext = inc.value;
    st.stall_count = 0;
    st.best_total_reps_at_weight = null;
    st.next_target_reps = repMin;
    reason = inc.capped ? 'cap_applied' : k === 2 ? 'increase_double' : 'increase';
  } else if (hitTop) {
    // D3 top but grinding.
    st.best_total_reps_at_weight = best === null ? total : Math.max(best, total);
    st.next_target_reps = clamp(Math.min(...top.map(reps)) + 1, repMin, repMax);
    reason = 'hold_max_effort';
  } else {
    // D4 inside the range.
    const progressed = best === null || total > best;
    if (progressed && !belowMin) {
      st.stall_count = 0;
      reason = 'hold';
    } else {
      st.stall_count += 1;
      reason = 'hold_no_progress';
    }
    st.best_total_reps_at_weight = best === null ? total : Math.max(best, total);
    st.next_target_reps = clamp(Math.min(...top.map(reps)) + 1, repMin, repMax);
    checkStall = true;
  }

  // D5 stall deload (after D1 / D4).
  if (checkStall && st.stall_count >= 3) {
    wNext = decrease(wp, 0.9, grid.s, grid.base);
    st.stall_count = 0;
    st.best_total_reps_at_weight = null;
    st.next_target_reps = repMin;
    st.last_deload_at = input.today;
    reason = 'stall_deload';
  }

  return { state: st, reason, wNext };
}

/** Linear (§6.5). Called after calibration / pain checks. */
function evaluateLinear(
  input: EvaluateInput,
  st: ProgressState,
  top: PerformedSet[],
  wp: number,
  grid: LoadGrid,
  n: number,
): Outcome {
  const { plan, exercise } = input;
  const repMin = plan.rep_min ?? plan.rep_max ?? 1;
  const repMax = plan.rep_max ?? repMin;
  const hit = top.length >= n && top.every((s) => reps(s) >= repMin);

  if (hit) {
    const heavyLower =
      (exercise.movement_pattern === 'squat' || exercise.movement_pattern === 'hinge') &&
      (exercise.equipment_needed ?? []).includes('barbell');
    const k = heavyLower ? 2 : 1;
    const inc = increase(wp, k, grid.s);
    st.linear_miss_count = 0;
    st.next_target_reps = repMin;
    return { state: st, reason: inc.capped ? 'cap_applied' : 'linear_increase', wNext: inc.value };
  }

  st.linear_miss_count += 1;
  if (st.linear_miss_count >= 2) {
    st.mode = 'double';
    st.rep_min = repMin;
    st.rep_max = repMax > repMin ? repMax : repMin + 3;
    st.next_target_reps = repMin;
    st.linear_miss_count = 0;
    st.stall_count = 0;
    st.best_total_reps_at_weight = null;
    return { state: st, reason: 'linear_to_double', wNext: wp };
  }
  st.next_target_reps = repMin;
  return { state: st, reason: 'linear_hold', wNext: wp };
}

/** Assisted (§6.6): weight = assistance; lower is harder. */
function evaluateAssisted(
  input: EvaluateInput,
  base: ProgressState,
  S: PerformedSet[],
  grid: LoadGrid,
  n: number,
  pain: boolean,
  rir: number,
): Outcome {
  const { plan, unit } = input;
  const st: ProgressState = { ...base, calibrated: true };
  const { wp, top } = topAtMax(S, unit);
  const repMin = st.rep_min ?? plan.rep_min ?? 1;
  const repMax = st.rep_max ?? plan.rep_max ?? repMin;
  st.rep_min = repMin;
  st.rep_max = repMax;

  if (pain) return { state: st, reason: 'pain_hold', wNext: wp };

  const hitTop = top.length >= n && top.every((s) => reps(s) >= repMax);
  const belowMin = S.slice(0, n).some((s) => reps(s) < repMin);

  if (hitTop) {
    if (wp <= 0) {
      st.top_of_range_streak += 1;
      if (input.harder_variation) {
        return { state: st, reason: 'reps_top_variation', wNext: 0, suggest: input.harder_variation };
      }
      return { state: st, reason: 'hold', wNext: 0 };
    }
    st.top_of_range_streak = 0;
    return { state: st, reason: 'assist_decrease', wNext: clean(Math.max(0, wp - grid.s)) };
  }
  st.top_of_range_streak = 0;
  if (rir === 0 && belowMin) {
    return { state: st, reason: 'assist_increase', wNext: clean(wp + grid.s) };
  }
  return { state: st, reason: 'hold', wNext: wp };
}

/** Reps (§6.6): rep target climbs; rep_max may grow to 20. */
function evaluateReps(input: EvaluateInput, base: ProgressState, S: PerformedSet[], n: number, pain: boolean): Outcome {
  const { plan } = input;
  const st: ProgressState = { ...base, calibrated: true };
  const repMin = st.rep_min ?? plan.rep_min ?? 1;
  const repMax = st.rep_max ?? plan.rep_max ?? repMin;
  st.rep_min = repMin;
  st.rep_max = repMax;

  if (pain) return { state: st, reason: 'pain_hold', wNext: null };

  const first = S.slice(0, n);
  const minReps = Math.min(...first.map(reps));
  const hitTop = S.length >= n && first.every((s) => reps(s) >= repMax);

  if (hitTop) {
    st.top_of_range_streak += 1;
    if (input.harder_variation) {
      st.next_target_reps = clamp(minReps + 1, repMin, repMax);
      return { state: st, reason: 'reps_top_variation', wNext: null, suggest: input.harder_variation };
    }
    if (repMax < 20) {
      st.rep_max = Math.min(20, repMax + 2);
      st.next_target_reps = clamp(minReps + 1, repMin, st.rep_max);
      return { state: st, reason: 'reps_range_up', wNext: null };
    }
    st.next_target_reps = repMax;
    return { state: st, reason: 'reps_top_hold', wNext: null };
  }

  st.top_of_range_streak = 0;
  st.next_target_reps = clamp(minReps + 1, repMin, repMax);
  return { state: st, reason: 'reps_increase', wNext: null };
}

/** Hold-time cap for duration progression (§6.6). */
export const DURATION_CAP_SECONDS = 120;

/** Duration (§6.6): +5 s per success, capped at 120 s. */
function evaluateDuration(input: EvaluateInput, base: ProgressState, S: PerformedSet[], n: number, pain: boolean): Outcome {
  const { plan } = input;
  const st: ProgressState = { ...base, calibrated: true };
  const T = st.next_target_seconds ?? plan.target_seconds ?? 30;
  st.next_target_seconds = T;

  if (pain) return { state: st, reason: 'pain_hold', wNext: null };

  const first = S.slice(0, n);
  const hit = S.length >= n && first.every((s) => Number(s.duration_seconds ?? 0) >= T);
  if (!hit) {
    st.top_of_range_streak = 0;
    return { state: st, reason: 'duration_hold', wNext: null };
  }
  if (T >= DURATION_CAP_SECONDS) {
    st.top_of_range_streak += 1;
    if (input.harder_variation) {
      return { state: st, reason: 'reps_top_variation', wNext: null, suggest: input.harder_variation };
    }
    return { state: st, reason: 'duration_hold', wNext: null };
  }
  st.top_of_range_streak = 0;
  st.next_target_seconds = Math.min(T + 5, DURATION_CAP_SECONDS);
  return { state: st, reason: 'duration_increase', wNext: null };
}

