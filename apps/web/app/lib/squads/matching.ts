/**
 * Pure Starter Squad matching helpers (docs/WAVE0_Q5_SPRINT_SPEC.md §4.2).
 * No I/O — unit-tested directly.
 */
import { addDays } from '../streaks/streak-calculator';

import {
  SQUAD_DURATION_DAYS,
  SQUAD_MAX_MEMBERS,
  SQUAD_TRACKS,
  type SquadTrack,
  type SquadTrackDefinition,
} from './types';

export const SQUAD_TRACK_DEFS: Readonly<Record<SquadTrack, SquadTrackDefinition>> = Object.freeze({
  weight_loss_reset: {
    track: 'weight_loss_reset',
    title: '21-Day Reset Circle',
    subtitle: 'Daily meals and steps with 5 to 8 people on the same goal.',
    circleType: 'step_count',
    dailyGoalSteps: 8000,
  },
  strength_starter: {
    track: 'strength_starter',
    title: '21-Day Strength Circle',
    subtitle: 'Guided workouts and protein goals with a small training crew.',
    // Not a steps circle. 'workout_frequency' is a member goal type, not a fitcircles.type value.
    circleType: 'custom',
    dailyGoalSteps: null,
  },
  steps_and_protein: {
    track: 'steps_and_protein',
    title: '21-Day Daily Fuel Circle',
    subtitle: 'Snap meals and hit daily steps alongside a matched crew.',
    circleType: 'step_count',
    dailyGoalSteps: 7000,
  },
  consistency_habit: {
    track: 'consistency_habit',
    title: '21-Day Consistency Circle',
    subtitle: 'Show up daily with 5 to 8 people building a steady streak.',
    circleType: 'step_count',
    dailyGoalSteps: 7000,
  },
});

/** True for an official auto-matched starter pod (nobody owns these, whoever happened to join first). */
export function isStarterSquadCircle(
  circle: { is_official?: unknown; metadata?: unknown } | null | undefined
): boolean {
  const meta = circle?.metadata as { is_starter_squad?: unknown } | null | undefined;
  return circle?.is_official === true && meta?.is_starter_squad === true;
}

export function isSquadTrack(v: unknown): v is SquadTrack {
  return typeof v === 'string' && (SQUAD_TRACKS as readonly string[]).includes(v);
}

/** Map onboarding goal or persona to the default 21-day starter squad track. */
export function trackForGoal(goal: string | null | undefined): SquadTrack {
  const g = (goal ?? '').trim().toLowerCase();
  if (g === 'lose_weight' || g === 'weight_loss') return 'weight_loss_reset';
  if (g === 'build_muscle' || g === 'muscle_gain' || g === 'strength' || g === 'get_stronger') return 'strength_starter';
  if (g === 'eat_healthier' || g === 'nutrition') return 'steps_and_protein';
  return 'consistency_habit';
}

/** ISO week cohort key, e.g. `fresh_start_2027_w01` (stable within a Monday–Sunday week). */
export function cohortKeyForDate(localDate: string): string {
  const d = new Date(`${localDate}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return 'fresh_start_2027_w01';
  // ISO week calculation (Thursday determines the ISO week-year)
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((d.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
  return `fresh_start_${d.getUTCFullYear()}_w${String(weekNo).padStart(2, '0')}`;
}

export interface CandidatePod {
  id: string;
  name: string;
  memberCount: number;
  maxMembers: number;
  startDate: string;
  endDate: string;
}

/**
 * Pick the best open pod to join:
 * 1. Must have capacity (`memberCount < maxMembers`, capped at SQUAD_MAX_MEMBERS).
 * 2. Must have started within the last 3 days (`startDate >= localDate - 3`).
 * 3. Prefer pods already between 3 and max-1 members (fill to critical mass first),
 *    then largest non-empty pod, then earliest startDate.
 */
export function pickBestPod(pods: readonly CandidatePod[], localDate: string): CandidatePod | null {
  const earliestStart = addDays(localDate, -3);
  const eligible = pods.filter((p) => {
    const cap = Math.min(SQUAD_MAX_MEMBERS, p.maxMembers || SQUAD_MAX_MEMBERS);
    return p.memberCount < cap && p.startDate >= earliestStart;
  });
  if (eligible.length === 0) return null;

  eligible.sort((a, b) => {
    const aNearFull = a.memberCount >= 3 ? 1 : 0;
    const bNearFull = b.memberCount >= 3 ? 1 : 0;
    if (aNearFull !== bNearFull) return bNearFull - aNearFull;
    if (a.memberCount !== b.memberCount) return b.memberCount - a.memberCount;
    return a.startDate.localeCompare(b.startDate);
  });
  return eligible[0];
}

export function spotsFilledBand(spotsFilled: number): '0' | '1_3' | '4_6' | '7_plus' {
  if (spotsFilled <= 0) return '0';
  if (spotsFilled <= 3) return '1_3';
  if (spotsFilled <= 6) return '4_6';
  return '7_plus';
}

export function squadDateRange(localDate: string): { firstDay: string; lastDay: string } {
  return {
    firstDay: localDate,
    lastDay: addDays(localDate, SQUAD_DURATION_DAYS - 1),
  };
}
