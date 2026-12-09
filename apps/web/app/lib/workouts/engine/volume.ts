/**
 * Weekly hard sets per muscle (docs/WORKOUTS_SPEC.md §6.9). Pure.
 *
 * Hard set = working set (§6.1). Each hard set adds 1.0 to every primary
 * muscle and 0.5 to every secondary muscle of its exercise. Weeks are
 * Monday–Sunday local (callers filter sessions with `mondayOf`).
 */
import { workingSets } from './e1rm';
import { VOLUME_BANDS } from './rules';
import { MUSCLE_GROUPS, type EngineExercise, type Experience, type MuscleGroup, type PerformedSet } from './types';

export const PRIMARY_WEIGHT = 1;
export const SECONDARY_WEIGHT = 0.5;

export type MuscleTotals = Partial<Record<MuscleGroup, number>>;
export type VolumeStatus = 'under' | 'in_band' | 'over';

type MuscleSource = Pick<EngineExercise, 'primary_muscle_groups' | 'secondary_muscle_groups'>;

/** Add `sets` hard sets of an exercise to `totals` (mutates and returns it). */
export function addHardSets(totals: MuscleTotals, exercise: MuscleSource, sets: number): MuscleTotals {
  if (!(sets > 0)) return totals;
  const primary = new Set(exercise.primary_muscle_groups ?? []);
  for (const m of primary) totals[m] = (totals[m] ?? 0) + sets * PRIMARY_WEIGHT;
  for (const m of new Set(exercise.secondary_muscle_groups ?? [])) {
    if (primary.has(m)) continue; // never double-count a muscle listed in both
    totals[m] = (totals[m] ?? 0) + sets * SECONDARY_WEIGHT;
  }
  return totals;
}

/** Hard sets per muscle for performed session-exercises (warm-ups / drop sets / incomplete excluded). */
export function countHardSets(
  items: ReadonlyArray<{ exercise: MuscleSource; sets: readonly PerformedSet[] }>,
): MuscleTotals {
  const totals: MuscleTotals = {};
  for (const it of items) addHardSets(totals, it.exercise, workingSets(it.sets).length);
  return roundTotals(totals);
}

export interface VolumeBand {
  experience: Experience;
  min: number;
  max: number;
}

export function volumeBand(experience: Experience | null | undefined): VolumeBand {
  const exp: Experience = experience ?? 'beginner';
  const [min, max] = VOLUME_BANDS[exp];
  return { experience: exp, min, max };
}

/** `under` < min, `over` > max, else `in_band`. */
export function volumeStatus(hardSets: number, band: Pick<VolumeBand, 'min' | 'max'>): VolumeStatus {
  if (hardSets < band.min) return 'under';
  if (hardSets > band.max) return 'over';
  return 'in_band';
}

export interface PlannedDay {
  exercises: ReadonlyArray<{ exercise: MuscleSource; target_sets: number; dropped?: boolean }>;
}

/**
 * Planned weekly volume of a plan: per day Σ target_sets × weights; rotation
 * plans scale by `days_per_week / day_count`; fixed plans sum their days.
 */
export function plannedWeeklyVolume(plan: {
  schedule_mode: 'rotation' | 'fixed';
  days_per_week: number | null | undefined;
  days: readonly PlannedDay[];
}): MuscleTotals {
  const totals: MuscleTotals = {};
  for (const day of plan.days) {
    for (const ex of day.exercises) {
      if (ex.dropped) continue;
      addHardSets(totals, ex.exercise, ex.target_sets);
    }
  }
  if (plan.schedule_mode === 'rotation' && plan.days.length > 0) {
    const factor = (plan.days_per_week ?? plan.days.length) / plan.days.length;
    for (const k of Object.keys(totals) as MuscleGroup[]) totals[k] = totals[k]! * factor;
  }
  return roundTotals(totals);
}

export interface MuscleVolumeRow {
  muscle: MuscleGroup;
  hard_sets: number;
  planned_sets: number | null;
  status: VolumeStatus;
}

/** All 19 muscles with actual / planned hard sets and band status (§3.9 volume). */
export function volumeReport(
  actual: MuscleTotals,
  band: Pick<VolumeBand, 'min' | 'max'>,
  planned?: MuscleTotals | null,
): MuscleVolumeRow[] {
  return MUSCLE_GROUPS.map((m) => {
    const hard = actual[m] ?? 0;
    return {
      muscle: m,
      hard_sets: hard,
      planned_sets: planned ? (planned[m] ?? 0) : null,
      status: volumeStatus(hard, band),
    };
  });
}

function roundTotals(t: MuscleTotals): MuscleTotals {
  const out: MuscleTotals = {};
  for (const [k, v] of Object.entries(t) as Array<[MuscleGroup, number]>) out[k] = Math.round(v * 100) / 100;
  return out;
}
