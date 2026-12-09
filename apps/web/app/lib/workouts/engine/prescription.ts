/**
 * Prescription assembly for Today / session start (docs/WORKOUTS_SPEC.md
 * §5.4, §6.3, §6.7, §6.8). Pure.
 *
 * Input is one plan exercise (already re-adapted by §5.5 — pass the
 * substitute exercise) with its engine state; output is the `load` and the
 * prescribed sets. `prescribeDay` adds the warm-up ramp to the first eligible
 * exercise and numbers all sets.
 */
import { daysBetween, localDateOf } from './dates';
import { calibrationReps, fromE1rm, maxEpley, workingSets } from './e1rm';
import { deloadSetCount, resolveMode } from './progression';
import { reasonText } from './reasons';
import type {
  EndedReason,
  EngineExercise,
  EnginePlanExercise,
  PerformedSet,
  ProgressState,
  ProgressionMode,
  ReasonCode,
  SetType,
  VariationRef,
  WeightUnit,
} from './types';
import { type LoadGrid, decrease, gridFor, kgToUnitExact, toDisplay, toKg } from './units';
import { warmupRamp, warmupTargetIndex } from './warmups';

/** Seeds within this many days count as "recent" (§6.3). */
export const SEED_WINDOW_DAYS = 90;
/** Gap thresholds in local days since `last_performed_at` (§6.7 step 2). */
export const GAP_RECALIBRATE_DAYS = 90;
export const GAP_RESUME_20_DAYS = 28;
export const GAP_RESUME_10_DAYS = 14;

export type LoadMode = 'engine' | 'last_time' | 'calibrate' | 'none';

/** §3.0 Load. */
export interface Load {
  mode: LoadMode;
  weight_kg: number | null;
  display_unit: WeightUnit;
  display_weight: number | null;
  reason: ReasonCode | null;
  reason_text: string | null;
  locked: boolean;
}

/** §3.0 PrescribedSet. */
export interface PrescribedSet {
  set_number: number;
  set_type: Extract<SetType, 'warmup' | 'normal' | 'amrap'>;
  target_reps: number | null;
  target_weight_kg: number | null;
  display_weight: number | null;
  target_rir: number | null;
  target_seconds: number | null;
}

export interface Caution {
  kind: 'pain_recent';
  text: string;
}

export interface LastTimeInput {
  sets: readonly PerformedSet[];
  ended_reason?: EndedReason | null;
}

export interface PrescribeInput {
  plan: EnginePlanExercise;
  /** The exercise to prescribe (the substitute when §5.5 swapped it). */
  exercise: EngineExercise;
  /** Engine state for (exercise, repSchemeKey(plan)), or null. */
  state: ProgressState | null;
  unit: WeightUnit;
  /** Local date YYYY-MM-DD. */
  today: string;
  /** IANA zone used to turn `state.last_performed_at` into a local date. */
  time_zone?: string | null;
  /** Caller has `workouts_progression`. false → free behaviour (§6.7 step 6). */
  progression_allowed: boolean;
  /** §5.2 deload week (ignored for free users). */
  is_deload_week?: boolean;
  /** §6.3 seeding sources, used only when `state` is missing. */
  seed?: {
    /** Other rep-scheme states of the same exercise. */
    other_states?: ReadonlyArray<Pick<ProgressState, 'e1rm_kg' | 'last_performed_at'>>;
    /** Most recent completed session containing this exercise (local date + its sets). */
    recent_session?: { date: string; sets: readonly PerformedSet[] } | null;
  } | null;
  /** §5.3 last time (sets of the most recent completed session with this exercise). */
  last_time?: LastTimeInput | null;
  /** `variations.harder[0]` when it is ok for the user (§4.3). */
  harder_variation?: VariationRef | null;
}

export interface ExercisePrescription {
  mode: ProgressionMode;
  load: Load;
  target_sets: number;
  rep_min: number | null;
  rep_max: number | null;
  target_seconds: number | null;
  target_rir: number;
  /** Working sets only, numbered 1..target_sets. `prescribeDay` prepends warm-ups. */
  sets: PrescribedSet[];
  /** Known working weight in display unit (engine or last time), for the warm-up ramp. */
  working_weight: number | null;
  suggest_variation: VariationRef | null;
  caution: Caution | null;
}

export const PAIN_RECENT_TEXT = 'You flagged discomfort here last time. Go lighter or swap.';

export function prescribeExercise(input: PrescribeInput): ExercisePrescription {
  const { plan, state, unit } = input;
  const mode = resolveMode(plan.progression_rule, state);
  const caution = painCaution(input.last_time);

  if (!input.progression_allowed) return prescribeFree(input, mode, caution);

  const deload = input.is_deload_week === true;
  const planRir = plan.target_rir ?? 2;
  const targetSets = deload ? deloadSetCount(plan.target_sets) : plan.target_sets;
  const targetRir = deload ? Math.max(planRir, 3) : planRir;
  const repMin = state?.rep_min ?? plan.rep_min;
  const repMax = state?.rep_max ?? plan.rep_max;

  const base = {
    mode,
    target_sets: targetSets,
    rep_min: repMin,
    rep_max: repMax,
    target_seconds: plan.target_seconds,
    target_rir: targetRir,
    caution,
    suggest_variation: null as VariationRef | null,
  };

  // ---- No load: reps / duration / none.
  if (mode === 'reps' || mode === 'duration' || mode === 'none') {
    let reason: ReasonCode | null = state?.last_decision?.reason ?? null;
    if (deload) reason = 'planned_deload';
    const suggest =
      state?.last_decision?.reason === 'reps_top_variation' ? (input.harder_variation ?? null) : null;
    const reps = mode === 'reps' ? (state?.next_target_reps ?? repMin ?? null) : mode === 'none' ? plan.rep_min : null;
    const seconds =
      mode === 'duration' ? (state?.next_target_seconds ?? plan.target_seconds ?? null) : mode === 'none' ? plan.target_seconds : null;
    return {
      ...base,
      target_seconds: mode === 'duration' ? seconds : plan.target_seconds,
      load: noneLoad(unit, reason),
      sets: workingSetList(targetSets, { reps, weight: null, unit, rir: targetRir, seconds, amrapRepMin: amrapReps(plan, repMin) }),
      working_weight: null,
      suggest_variation: suggest,
    };
  }

  // ---- Weighted: double / linear / assisted.
  const grid = gridFor(input.exercise, unit, state);
  const hasState = !!state && state.calibrated && state.working_weight_kg != null;

  let w: number | null = null;
  /** Load before gap adjustments (state or seed), display unit. */
  let wBase: number | null = null;
  let reason: ReasonCode;
  let calibrate = false;
  let hint: number | null = null;

  if (!hasState) {
    const seeded = mode === 'assisted' ? null : seedLoad(input, grid, repMin ?? plan.rep_min ?? 1);
    if (seeded !== null) {
      w = wBase = seeded;
      reason = 'seed_history';
    } else {
      calibrate = true;
      reason = 'calibrate';
    }
  } else {
    w = wBase = toDisplay(Number(state.working_weight_kg), unit);
    reason = state.last_decision?.reason ?? 'hold';
    const gap = gapDays(state, input.today, input.time_zone);
    if (gap !== null && gap >= GAP_RECALIBRATE_DAYS) {
      calibrate = true;
      hint = mode === 'assisted' ? wBase : decrease(wBase, 0.7, grid.s, grid.base);
      w = null;
      reason = 'recalibrate_gap';
    } else if (mode !== 'assisted' && gap !== null && gap >= GAP_RESUME_20_DAYS) {
      w = decrease(wBase, 0.8, grid.s, grid.base);
      reason = 'gap_resume_20';
    } else if (mode !== 'assisted' && gap !== null && gap >= GAP_RESUME_10_DAYS) {
      w = decrease(wBase, 0.9, grid.s, grid.base);
      reason = 'gap_resume_10';
    }
  }

  // Deload week (§6.7 step 3): W' = decrease(W, 0.90). Gap and deload don't
  // stack: take the lower load. Assisted keeps its load (lower assistance
  // would be harder); its set / RIR change still applies.
  if (deload && !calibrate && w !== null && wBase !== null) {
    const deloadW = mode === 'assisted' ? w : decrease(wBase, 0.9, grid.s, grid.base);
    if (deloadW <= w + 1e-9) {
      w = deloadW;
      reason = 'planned_deload';
    }
  }

  const suggest = state?.last_decision?.reason === 'reps_top_variation' ? (input.harder_variation ?? null) : null;

  if (calibrate) {
    const calReps = calibrationReps(repMin ?? plan.rep_min ?? 1, repMax ?? plan.rep_max);
    const rir = Math.max(2, deload ? targetRir : 2);
    return {
      ...base,
      target_rir: rir,
      load: {
        mode: 'calibrate',
        weight_kg: hint !== null ? toKg(hint, unit) : null,
        display_unit: unit,
        display_weight: hint,
        reason,
        reason_text: reasonText(reason, { reps: calReps }),
        locked: false,
      },
      sets: workingSetList(targetSets, { reps: calReps, weight: null, unit, rir, seconds: null, amrapRepMin: null }),
      working_weight: null,
      suggest_variation: suggest,
    };
  }

  const reps = mode === 'linear' ? (plan.rep_min ?? repMin ?? null) : hasState ? (state.next_target_reps ?? repMin ?? null) : (repMin ?? null);
  return {
    ...base,
    load: {
      mode: 'engine',
      weight_kg: toKg(w!, unit),
      display_unit: unit,
      display_weight: w,
      reason,
      reason_text: reasonText(reason),
      locked: false,
    },
    sets: workingSetList(targetSets, { reps, weight: w, unit, rir: targetRir, seconds: null, amrapRepMin: amrapReps(plan, repMin) }),
    working_weight: w,
    suggest_variation: suggest,
  };
}

/** §6.7 step 6: free users see last time's weight, never an engine number. */
function prescribeFree(input: PrescribeInput, mode: ProgressionMode, caution: Caution | null): ExercisePrescription {
  const { plan, unit, state } = input;
  const locked = !!state;
  const rir = plan.target_rir ?? 2;
  const rangeReps = plan.rep_min != null && plan.rep_min === (plan.rep_max ?? plan.rep_min) ? plan.rep_min : null;
  const base = {
    mode,
    target_sets: plan.target_sets,
    rep_min: plan.rep_min,
    rep_max: plan.rep_max,
    target_seconds: plan.target_seconds,
    target_rir: rir,
    caution,
    suggest_variation: null,
  };

  if (mode === 'reps' || mode === 'duration' || mode === 'none') {
    return {
      ...base,
      load: { ...noneLoad(unit, null), locked },
      sets: workingSetList(plan.target_sets, {
        reps: mode === 'duration' ? null : rangeReps,
        weight: null,
        unit,
        rir,
        seconds: plan.target_seconds,
        amrapRepMin: amrapReps(plan, plan.rep_min),
      }),
      working_weight: null,
    };
  }

  const lastKg = heaviestKg(workingSets(input.last_time?.sets ?? []));
  if (lastKg === null) {
    const calReps = calibrationReps(plan.rep_min ?? 1, plan.rep_max);
    return {
      ...base,
      target_rir: 2,
      load: {
        mode: 'calibrate',
        weight_kg: null,
        display_unit: unit,
        display_weight: null,
        reason: 'calibrate',
        reason_text: reasonText('calibrate', { reps: calReps }),
        locked,
      },
      sets: workingSetList(plan.target_sets, { reps: calReps, weight: null, unit, rir: 2, seconds: null, amrapRepMin: null }),
      working_weight: null,
    };
  }

  const display = toDisplay(lastKg, unit);
  return {
    ...base,
    load: { mode: 'last_time', weight_kg: lastKg, display_unit: unit, display_weight: display, reason: null, reason_text: null, locked },
    sets: workingSetList(plan.target_sets, {
      reps: rangeReps,
      weight: display,
      weightKg: lastKg,
      unit,
      rir,
      seconds: null,
      amrapRepMin: amrapReps(plan, plan.rep_min),
    }),
    working_weight: display,
  };
}

export interface DayPrescriptionInput extends PrescribeInput {
  /** Set false to suppress the automatic warm-up for this exercise. */
  allow_warmup?: boolean;
}

/**
 * Prescribe a whole day: per-exercise prescriptions + the warm-up ramp on the
 * first eligible exercise (§6.8). Set numbers run warm-ups first, then the
 * working sets.
 */
export function prescribeDay(items: readonly DayPrescriptionInput[]): ExercisePrescription[] {
  const out = items.map((it) => prescribeExercise(it));
  const idx = warmupTargetIndex(
    items.map((it, i) => ({
      exercise: it.exercise,
      workingWeight: it.allow_warmup === false ? null : out[i].working_weight,
    })),
  );
  if (idx >= 0) {
    const it = items[idx];
    const p = out[idx];
    const grid = gridFor(it.exercise, it.unit, it.state);
    const ramp = warmupRamp({
      workingWeight: p.working_weight!,
      s: grid.s,
      base: grid.base,
      isBarbell: (it.exercise.equipment_needed ?? []).includes('barbell'),
      unit: it.unit,
    });
    const warmups: PrescribedSet[] = ramp.map((w) => ({
      set_number: 0,
      set_type: 'warmup',
      target_reps: w.reps,
      target_weight_kg: w.weight_kg,
      display_weight: w.weight,
      target_rir: null,
      target_seconds: null,
    }));
    out[idx] = { ...p, sets: [...warmups, ...p.sets].map((s, i) => ({ ...s, set_number: i + 1 })) };
  }
  return out;
}

// ---------------------------------------------------------------------------
// helpers

function noneLoad(unit: WeightUnit, reason: ReasonCode | null): Load {
  return {
    mode: 'none',
    weight_kg: null,
    display_unit: unit,
    display_weight: null,
    reason,
    reason_text: reason ? reasonText(reason) : null,
    locked: false,
  };
}

function amrapReps(plan: EnginePlanExercise, repMin: number | null | undefined): number | null {
  if (plan.set_type_defaults?.last_set !== 'amrap') return null;
  return repMin ?? plan.rep_min ?? null;
}

function workingSetList(
  count: number,
  o: {
    reps: number | null;
    weight: number | null;
    weightKg?: number;
    unit: WeightUnit;
    rir: number | null;
    seconds: number | null;
    /** Non-null → the last set is `amrap` with this target. */
    amrapRepMin: number | null;
  },
): PrescribedSet[] {
  const kg = o.weight === null ? null : (o.weightKg ?? toKg(o.weight, o.unit));
  const sets: PrescribedSet[] = [];
  for (let i = 0; i < count; i++) {
    const last = i === count - 1;
    const amrap = last && o.amrapRepMin !== null;
    sets.push({
      set_number: i + 1,
      set_type: amrap ? 'amrap' : 'normal',
      target_reps: amrap ? o.amrapRepMin : o.reps,
      target_weight_kg: kg,
      display_weight: o.weight,
      target_rir: o.rir,
      target_seconds: o.seconds,
    });
  }
  return sets;
}

/** Heaviest working weight (kg) > 0 of last time, or null. */
function heaviestKg(sets: readonly PerformedSet[]): number | null {
  let best: number | null = null;
  for (const s of sets) {
    const w = Number(s.weight_kg ?? 0);
    if (w > 0 && (best === null || w > best)) best = w;
  }
  return best;
}

function painCaution(lastTime: LastTimeInput | null | undefined): Caution | null {
  if (!lastTime) return null;
  const pain = lastTime.ended_reason === 'pain' || lastTime.sets.some((s) => s.pain_flag === true);
  return pain ? { kind: 'pain_recent', text: PAIN_RECENT_TEXT } : null;
}

/** Local days since `last_performed_at`, or null when unknown. */
export function gapDays(
  state: Pick<ProgressState, 'last_performed_at'>,
  today: string,
  timeZone?: string | null,
): number | null {
  if (!state.last_performed_at) return null;
  return daysBetween(localDateOf(state.last_performed_at, timeZone), today);
}

/**
 * §6.3 seeding (display unit): another scheme's state with e1RM performed
 * within 90 days → `fromE1rm`; else the most recent session within 90 days
 * with a qualifying set → `fromE1rm(max epley)`; else null (calibrate).
 */
function seedLoad(input: PrescribeInput, grid: LoadGrid, repMin: number): number | null {
  const seed = input.seed;
  if (!seed) return null;
  const recentStates = (seed.other_states ?? [])
    .filter((s) => s.e1rm_kg != null && Number(s.e1rm_kg) > 0 && s.last_performed_at)
    .map((s) => ({ e: Number(s.e1rm_kg), days: daysBetween(localDateOf(s.last_performed_at!, input.time_zone), input.today) }))
    .filter((s) => s.days >= 0 && s.days < SEED_WINDOW_DAYS)
    .sort((a, b) => a.days - b.days);
  if (recentStates.length > 0) {
    return fromE1rm(kgToUnitExact(recentStates[0].e, input.unit), repMin, grid.s, grid.base);
  }
  const session = seed.recent_session;
  if (session) {
    const days = daysBetween(session.date, input.today);
    if (days >= 0 && days < SEED_WINDOW_DAYS) {
      const e = maxEpley(workingSets(session.sets));
      if (e !== null) return fromE1rm(kgToUnitExact(e, input.unit), repMin, grid.s, grid.base);
    }
  }
  return null;
}
