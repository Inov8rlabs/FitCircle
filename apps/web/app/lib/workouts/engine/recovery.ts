/**
 * Recovery v1-lite fatigue model (docs/WORKOUTS_SPEC.md §6.10). Pure.
 *
 * `F_m = Σ weight × max(0, 1 − h / 72)` over hard sets in the last 72 h
 * (weight 1.0 primary / 0.5 secondary; h = hours since the set's
 * `completed_at`, else the log's `ended_at`), plus synced cardio.
 * `score = min(100, round(100 × F / 6))`; fresh < 30, recovering 30–69,
 * fatigued ≥ 70. Copy is never medical.
 */
import { hoursBetween } from './dates';
import { workingSets } from './e1rm';
import { MUSCLE_GROUPS, type EngineExercise, type MuscleGroup, type PerformedSet } from './types';
import { PRIMARY_WEIGHT, SECONDARY_WEIGHT } from './volume';

export const RECOVERY_WINDOW_HOURS = 72;
export const RECOVERY_SCORE_DIVISOR = 6;

export type RecoveryState = 'fresh' | 'recovering' | 'fatigued';

export interface StrengthLogInput {
  /** The log's `ended_at` (fallback when a set has no `completed_at`). */
  ended_at: string | null;
  exercises: ReadonlyArray<{
    exercise: Pick<EngineExercise, 'primary_muscle_groups' | 'secondary_muscle_groups'>;
    sets: readonly PerformedSet[];
  }>;
}

export interface CardioLogInput {
  /** `exercise_logs.exercise_type` (HealthKit-style camelCase). */
  exercise_type: string;
  duration_minutes: number;
  /** End time (or start time + duration) of the activity. */
  ended_at: string;
}

const LEG_MUSCLES: readonly MuscleGroup[] = ['quads', 'hamstrings', 'glutes', 'calves'];
const CARDIO_LEG_TYPES = new Set(['running', 'walking', 'hiking', 'cycling', 'stairClimbing', 'elliptical', 'hiit', 'mixedCardio']);

export function decay(hours: number): number {
  if (hours < 0) return 1; // clock skew: treat as just now
  return Math.max(0, 1 - hours / RECOVERY_WINDOW_HOURS);
}

export function recoveryScore(fatigue: number): number {
  return Math.min(100, Math.round((100 * fatigue) / RECOVERY_SCORE_DIVISOR));
}

export function recoveryState(score: number): RecoveryState {
  if (score >= 70) return 'fatigued';
  if (score >= 30) return 'recovering';
  return 'fresh';
}

/** Cardio load units before decay: `min(4, duration_minutes / 15)`; walking counts only ≥ 45 min. */
export function cardioLoad(log: Pick<CardioLogInput, 'exercise_type' | 'duration_minutes'>): { load: number; muscles: MuscleGroup[] } {
  const type = log.exercise_type;
  const minutes = Number(log.duration_minutes ?? 0);
  const load = Math.min(4, Math.max(0, minutes) / 15);
  if (type === 'rowing') return { load, muscles: [...LEG_MUSCLES, 'lats', 'upper_back'] };
  if (!CARDIO_LEG_TYPES.has(type)) return { load: 0, muscles: [] };
  if (type === 'walking' && minutes < 45) return { load: 0, muscles: [] };
  return { load, muscles: [...LEG_MUSCLES] };
}

/** Raw fatigue per muscle at `now`. */
export function muscleFatigue(input: {
  now: string;
  strength: readonly StrengthLogInput[];
  cardio?: readonly CardioLogInput[];
}): Record<MuscleGroup, number> {
  const F = Object.fromEntries(MUSCLE_GROUPS.map((m) => [m, 0])) as Record<MuscleGroup, number>;
  for (const log of input.strength) {
    for (const item of log.exercises) {
      const primary = new Set(item.exercise.primary_muscle_groups ?? []);
      const secondary = [...new Set(item.exercise.secondary_muscle_groups ?? [])].filter((m) => !primary.has(m));
      for (const set of workingSets(item.sets)) {
        const at = set.completed_at ?? log.ended_at;
        if (!at) continue;
        const h = hoursBetween(at, input.now);
        if (h >= RECOVERY_WINDOW_HOURS) continue;
        const d = decay(h);
        for (const m of primary) F[m] += PRIMARY_WEIGHT * d;
        for (const m of secondary) F[m] += SECONDARY_WEIGHT * d;
      }
    }
  }
  for (const c of input.cardio ?? []) {
    const h = hoursBetween(c.ended_at, input.now);
    if (h >= RECOVERY_WINDOW_HOURS) continue;
    const { load, muscles } = cardioLoad(c);
    if (load <= 0) continue;
    const d = decay(h);
    for (const m of muscles) F[m] += load * d;
  }
  return F;
}

export interface MuscleRecovery {
  muscle: MuscleGroup;
  score: number;
  state: RecoveryState;
}

/** All 19 muscles with score + state (§6.10 response `muscles`). */
export function recoveryReport(input: {
  now: string;
  strength: readonly StrengthLogInput[];
  cardio?: readonly CardioLogInput[];
}): MuscleRecovery[] {
  const F = muscleFatigue(input);
  return MUSCLE_GROUPS.map((m) => {
    const score = recoveryScore(F[m]);
    return { muscle: m, score, state: recoveryState(score) };
  });
}

export interface RecoveryPlanDay {
  id: string;
  name: string;
  position: number;
  /** Primary muscle groups of the day's main exercises. */
  primary_muscles: readonly MuscleGroup[];
}

/**
 * `suggested_day` (rotation plans only): when any primary muscle of today's
 * day is fatigued, the first other plan day (by position) with no fatigued
 * primary muscle; else null.
 */
export function suggestRecoveryDay(input: {
  schedule_mode: 'rotation' | 'fixed';
  today_day_id: string | null;
  days: readonly RecoveryPlanDay[];
  muscles: readonly MuscleRecovery[];
}): { day_id: string; day_name: string } | null {
  if (input.schedule_mode !== 'rotation' || !input.today_day_id) return null;
  const fatigued = new Set(input.muscles.filter((m) => m.state === 'fatigued').map((m) => m.muscle));
  const today = input.days.find((d) => d.id === input.today_day_id);
  if (!today || !today.primary_muscles.some((m) => fatigued.has(m))) return null;
  const other = [...input.days]
    .sort((a, b) => a.position - b.position)
    .find((d) => d.id !== today.id && !d.primary_muscles.some((m) => fatigued.has(m)));
  return other ? { day_id: other.id, day_name: other.name } : null;
}
