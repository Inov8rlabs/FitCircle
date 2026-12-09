/**
 * Plan validator (docs/WORKOUTS_SPEC.md §8.4). Pure: no I/O, no clock.
 *
 * Applied to the server-built plan (PlanBuild = PlanDraft with full exercise rows), never to raw
 * model JSON (V01_SCHEMA comes from the parse step). Edits (§8.6) run the structural rules
 * (V06–V11) only when a structural op is present, and the exercise rules (V02–V05, V12) only on
 * exercises the edit introduced: the user's own earlier choices never block a change.
 */
import { hasEmoji } from '@/lib/text/strip-emoji';
import {
  contraindicationOk,
  equipmentOk,
  levelOk,
  plannedWeeklyVolume,
  volumeBand,
  type MuscleGroup,
} from '@/lib/workouts/engine';
import type { PlanBuild, PlanBuildExercise } from '@/lib/workouts/services/plans-build';
import { dayEstimatedMinutes } from '@/lib/workouts/services/plans-build';
import type {
  Equipment,
  Experience,
  Limitation,
  ScheduleMode,
  TrainingGoal,
  ValidationCode,
  ValidationError,
  ValidationResult,
} from '@/lib/workouts/types';

import { containsWorkoutForbidden } from './guard';

/**
 * V13: a number with a unit or a prescription. The spec's regex, widened (§17 deviation 2026-12-08):
 * kilo/kilograms, "%" (the spec's `%\b` never matched "50% of max"), NxM ("3x10", "5 x 5"),
 * RPE / RIR with a number, and seconds written "90s".
 */
export const NUMBER_WITH_UNIT =
  /\d+(?:\.\d+)?\s*(?:(?:kg|kgs|kilo\w*|lb|lbs|pounds?|reps?|sets?|secs?|seconds?|s|mins?|minutes?|rpe|rir)\b|%)|\d+\s*[x×]\s*\d+|\b(?:rpe|rir)\s*(?:of\s*)?\d/i;

export const MAX_EXERCISES_PER_DAY = 8;
export const MIN_EXERCISES_PER_DAY = 3;
export const MAX_MAINS_PER_DAY = 3;
export const ROTATION_MAX_DAYS = 6;
export const DURATION_TOLERANCE = 1.1;

/** What the validator needs to know about the user (TrainingContext + overrides). */
export interface ValidatorProfile {
  days_per_week: number | null;
  session_minutes: number | null;
  goal: TrainingGoal | null;
  /** Already collapsed to beginner when needs_clearance (§2.2). */
  experience: Experience | null;
  needs_clearance: boolean;
  equipment: readonly Equipment[];
  limitations: readonly Limitation[];
  schedule_mode: ScheduleMode;
}

export interface ValidateOptions {
  /** Run V06–V11 (plan generation: always; edits: only with structural ops). */
  structural: boolean;
  /** Exercise ids to run V02–V05 / V12 on; undefined = every exercise. */
  checkExerciseIds?: ReadonlySet<string>;
  /** Global, not-deleted exercise ids (V02). undefined = trust `is_custom` / `is_deleted` only. */
  globalIds?: ReadonlySet<string>;
  /** Free texts for V13 (name, day names, rationale, reply). Model-written: any digit fails. */
  texts?: readonly string[];
  /** Texts are our own copy (fallback template names like "Full Body 3x"): only number + unit fails. */
  textsAreOwnCopy?: boolean;
  /**
   * V11 minimums to enforce. Default all three; plan generation passes only the groups the user can
   * actually train (≥ 2 catalog options after equipment / limitations / level, see `trainableFloors`).
   */
  volumeFloors?: readonly VolumeFloor[];
}

export type VolumeFloor = 'chest' | 'quads' | 'back';
export const VOLUME_FLOORS: readonly VolumeFloor[] = ['chest', 'quads', 'back'];

/** Floor groups with at least two usable exercises (primary muscle) in `candidates`. */
export function trainableFloors(candidates: readonly Pick<PlanBuildExercise['exercise'], 'primary_muscle_groups'>[]): VolumeFloor[] {
  const count = (pred: (m: readonly string[]) => boolean) => candidates.filter((c) => pred(c.primary_muscle_groups ?? [])).length;
  return VOLUME_FLOORS.filter((f) =>
    f === 'back' ? count((m) => m.includes('lats') || m.includes('upper_back')) >= 2 : count((m) => m.includes(f)) >= 2
  );
}

export const effectiveExperience = (p: Pick<ValidatorProfile, 'experience' | 'needs_clearance'>): Experience =>
  p.needs_clearance ? 'beginner' : (p.experience ?? 'beginner');

/** V06 bounds for the user's schedule: [min, max] days. */
export function dayCountBounds(p: Pick<ValidatorProfile, 'schedule_mode' | 'days_per_week'>): [number, number] {
  const dpw = p.days_per_week ?? null;
  if (p.schedule_mode === 'fixed') return dpw ? [dpw, dpw] : [1, 7];
  return [2, Math.min(ROTATION_MAX_DAYS, Math.max(2, dpw ?? ROTATION_MAX_DAYS))];
}

const err = (code: ValidationCode, message: string, ref?: string): ValidationError => (ref ? { code, message, ref } : { code, message });

/** V02–V05 + V12 for one exercise row; [] when it may be used. */
export function exerciseErrors(
  e: Pick<PlanBuildExercise, 'exercise'>,
  p: ValidatorProfile,
  globalIds?: ReadonlySet<string>
): ValidationError[] {
  const x = e.exercise;
  const label = x.slug ?? x.name;
  const out: ValidationError[] = [];
  if (x.is_custom || x.is_deleted || !x.slug || (globalIds && !globalIds.has(x.id))) {
    out.push(err('V02_UNKNOWN_EXERCISE', `${label} is not in the catalog`, label));
    return out;
  }
  if (!equipmentOk(x, { equipment: p.equipment })) {
    const missing = (x.equipment_needed ?? []).filter((q) => q !== 'bodyweight' && !p.equipment.includes(q));
    out.push(err('V03_EQUIPMENT', `${label} needs ${missing.join(', ')}, which the user does not have`, label));
  }
  if (!contraindicationOk(x, { limitations: p.limitations })) {
    const hit = (x.contraindications ?? []).filter((c) => p.limitations.includes(c));
    out.push(err('V04_CONTRAINDICATED', `${label} is not suitable with the user's limitation (${hit.join(', ')})`, label));
  }
  if (!levelOk(x, { experience: effectiveExperience(p) })) {
    out.push(err('V05_LEVEL', `${label} is ${x.level} level, too advanced for a ${effectiveExperience(p)}`, label));
  }
  if (x.tracking_type === 'distance_duration') {
    out.push(err('V12_TRACKING', `${label} is conditioning (distance), not allowed in plans`, label));
  }
  return out;
}

/**
 * V13 for one text: guard, emoji, number + unit. `noDigits` (plan / day names, rationale, edit
 * reply — the prompts already ask for no digits): any digit fails (§17 deviation 2026-12-08).
 */
export function textErrors(text: string | null | undefined, ref?: string, opts: { noDigits?: boolean } = {}): ValidationError[] {
  if (!text) return [];
  const out: ValidationError[] = [];
  if (containsWorkoutForbidden(text)) out.push(err('V13_TEXT', 'text contains content Fitzy must not write', ref));
  if (hasEmoji(text)) out.push(err('V13_TEXT', 'text contains emoji', ref));
  if (NUMBER_WITH_UNIT.test(text)) out.push(err('V13_TEXT', 'text contains a number with a unit (the app sets numbers)', ref));
  else if (opts.noDigits && /\d/.test(text)) out.push(err('V13_TEXT', 'text contains digits (the app sets numbers)', ref));
  return out;
}

const dayRef = (i: number) => `d${i + 1}`;

export function validatePlan(build: Pick<PlanBuild, 'days' | 'schedule_mode'>, p: ValidatorProfile, opts: ValidateOptions): ValidationResult {
  const errors: ValidationError[] = [];

  // V02–V05, V12, V09 per exercise.
  build.days.forEach((d, di) => {
    const seen = new Set<string>();
    for (const e of d.exercises) {
      if (!opts.checkExerciseIds || opts.checkExerciseIds.has(e.exercise.id)) errors.push(...exerciseErrors(e, p, opts.globalIds));
      if (seen.has(e.exercise.id)) errors.push(err('V09_DUPLICATE', `${e.exercise.slug ?? e.exercise.name} appears twice on ${d.name}`, dayRef(di)));
      seen.add(e.exercise.id);
    }
  });

  if (opts.structural) {
    // V06 day count.
    const [lo, hi] = dayCountBounds({ schedule_mode: build.schedule_mode, days_per_week: p.days_per_week });
    if (build.days.length < lo || build.days.length > hi) {
      errors.push(err('V06_DAY_COUNT', `plan has ${build.days.length} days; it needs ${lo === hi ? lo : `${lo} to ${hi}`}`));
    }
    build.days.forEach((d, di) => {
      const ref = dayRef(di);
      // V07
      if (d.exercises.length < MIN_EXERCISES_PER_DAY || d.exercises.length > MAX_EXERCISES_PER_DAY) {
        errors.push(err('V07_EXERCISES_PER_DAY', `${d.name} has ${d.exercises.length} exercises; use ${MIN_EXERCISES_PER_DAY} to ${MAX_EXERCISES_PER_DAY}`, ref));
      }
      // V08
      const mains = d.exercises.filter((e) => e.is_main);
      if (mains.length < 1 || mains.length > MAX_MAINS_PER_DAY) {
        errors.push(err('V08_MAINS', `${d.name} has ${mains.length} main lifts; use 1 to ${MAX_MAINS_PER_DAY}`, ref));
      }
      for (const m of mains) {
        if (m.exercise.mechanic !== 'compound') {
          errors.push(err('V08_MAINS', `${m.exercise.slug ?? m.exercise.name} is not a compound lift, so it cannot be a main lift`, ref));
        }
      }
      // V10
      if (p.session_minutes) {
        const minutes = dayEstimatedMinutes(d.exercises);
        if (minutes > p.session_minutes * DURATION_TOLERANCE) {
          errors.push(err('V10_DURATION', `${d.name} takes about ${minutes} minutes; the user has ${p.session_minutes}. Use fewer exercises or lower volume`, ref));
        }
      }
    });
    // V11
    if (p.goal !== 'build_habit') errors.push(...volumeErrors(build, p, opts.volumeFloors ?? VOLUME_FLOORS));
  }

  for (const t of opts.texts ?? []) errors.push(...textErrors(t, undefined, { noDigits: opts.textsAreOwnCopy !== true }));
  return { ok: errors.length === 0, errors };
}

/** V11: planned weekly hard sets vs the experience band. */
export function volumeErrors(
  build: Pick<PlanBuild, 'days' | 'schedule_mode'>,
  p: ValidatorProfile,
  floors: readonly VolumeFloor[] = VOLUME_FLOORS
): ValidationError[] {
  const band = volumeBand(effectiveExperience(p));
  const totals = plannedWeeklyVolume({
    schedule_mode: build.schedule_mode,
    days_per_week: p.days_per_week ?? build.days.length,
    days: build.days.map((d) => ({ exercises: d.exercises.map((e) => ({ exercise: e.exercise, target_sets: e.target_sets })) })),
  });
  const out: ValidationError[] = [];
  const cap = band.max + 4;
  for (const [m, v] of Object.entries(totals) as [MuscleGroup, number][]) {
    if (v > cap) out.push(err('V11_VOLUME', `${m} gets about ${round1(v)} hard sets a week; keep it at or under ${cap}`));
  }
  const floor = Math.max(4, band.min - 4);
  const check = (label: string, v: number) => {
    if (v < floor) out.push(err('V11_VOLUME', `${label} gets about ${round1(v)} hard sets a week; it needs at least ${floor}`));
  };
  if (floors.includes('chest')) check('chest', totals.chest ?? 0);
  if (floors.includes('quads')) check('quads', totals.quads ?? 0);
  if (floors.includes('back')) check('back (lats + upper_back)', (totals.lats ?? 0) + (totals.upper_back ?? 0));
  return out;
}

const round1 = (x: number) => Math.round(x * 10) / 10;

/** Retry prompt lines: "- V03_EQUIPMENT: barbell-back-squat needs barbell …". */
export function errorLines(errors: readonly ValidationError[], max = 20): string {
  const uniq = [...new Map(errors.map((e) => [`${e.code}|${e.message}`, e])).values()];
  return uniq
    .slice(0, max)
    .map((e) => `- ${e.code}: ${e.message}`)
    .join('\n');
}
