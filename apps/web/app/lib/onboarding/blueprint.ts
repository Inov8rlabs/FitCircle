/**
 * Wave 0 Pillar 1: Deterministic 21-day Starter Blueprint (docs/WAVE0_Q5_SPRINT_SPEC.md §3).
 *
 * Pure: maps goal + activity + optional equipment/daysPerWeek to an existing Workouts v1.2.0
 * template_key and concrete 21-day behavior targets (never invents weight-loss promises).
 */
import { z } from 'zod';

import { addDays } from '../streaks/streak-calculator';
import type { TemplateKey } from '../workouts/types';

import type { PlanTargets } from './plan';

/** Local YYYY-MM-DD in `timezone` at `now` (deterministic for tests). */
export function localDateIn(timezone: string, now: Date = new Date()): string {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(now);
    const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
    return `${get('year')}-${get('month')}-${get('day')}`;
  } catch {
    return now.toISOString().slice(0, 10);
  }
}

export const DEFAULT_COMMITMENT_KEY = 'beat_quitters_2027';
export const DEFAULT_COMMITMENT_DURATION_DAYS = 21;

export const BLUEPRINT_EQUIPMENT = ['full_gym', 'home_dumbbells', 'bodyweight'] as const;
export type BlueprintEquipment = (typeof BLUEPRINT_EQUIPMENT)[number];

export interface BlueprintWorkoutSummary {
  templateKey: TemplateKey;
  name: string;
  daysPerWeek: number;
  sessionMinutes: number;
  equipment: BlueprintEquipment;
  focusLabel: string;
}

export interface OnboardingBlueprint {
  commitmentKey: string;
  headline: string;
  subheadline: string;
  startDate: string;
  endDate: string;
  durationDays: number;
  workout: BlueprintWorkoutSummary;
  targets: {
    workoutsIn21Days: number;
    dailyProteinG: number;
    dailySteps: number;
    dailyCalories: number;
  };
}

export interface UserCommitmentView {
  id: string;
  commitmentKey: string;
  goal: string;
  templateKey: TemplateKey | null;
  templateName: string | null;
  equipment: BlueprintEquipment | null;
  daysPerWeek: number;
  durationDays: number;
  startDate: string;
  endDate: string;
  status: 'active' | 'completed' | 'abandoned';
  dayNumber: number;
  daysRemaining: number;
  completedDaysCount: number;
  workoutsCompletedCount: number;
  workoutsTarget: number;
  committedAt: string;
}

export const blueprintInputFields = {
  equipment: z.enum(BLUEPRINT_EQUIPMENT).nullish(),
  daysPerWeek: z.number().int().min(2).max(6).nullish(),
};

export const commitmentSaveSchema = z
  .object({
    commitmentKey: z.string().trim().min(3).max(64).regex(/^[a-z0-9_]+$/).optional(),
    goal: z.string().trim().min(1).max(40),
    templateKey: z.string().trim().min(1).max(64).nullish(),
    equipment: z.enum(BLUEPRINT_EQUIPMENT).nullish(),
    daysPerWeek: z.number().int().min(1).max(7).optional(),
    durationDays: z.number().int().min(7).max(90).optional(),
  })
  .strip();
export type CommitmentSaveInput = z.infer<typeof commitmentSaveSchema>;

interface TemplateMeta {
  key: TemplateKey;
  name: string;
  defaultDays: number;
  sessionMinutes: number;
  focusLabel: string;
}

export const BLUEPRINT_TEMPLATES: Readonly<Record<string, TemplateMeta>> = Object.freeze({
  full_body_3x: {
    key: 'full_body_3x',
    name: 'Full Body 3x',
    defaultDays: 3,
    sessionMinutes: 45,
    focusLabel: 'Balanced strength across all major muscles',
  },
  upper_lower_4x: {
    key: 'upper_lower_4x',
    name: 'Upper / Lower 4x',
    defaultDays: 4,
    sessionMinutes: 45,
    focusLabel: 'Structured 4-day strength split',
  },
  ppl_3x: {
    key: 'ppl_3x',
    name: 'Push / Pull / Legs 3x',
    defaultDays: 3,
    sessionMinutes: 45,
    focusLabel: 'Targeted muscle-building split',
  },
  home_dumbbell_3x: {
    key: 'home_dumbbell_3x',
    name: 'Home Dumbbell 3x',
    defaultDays: 3,
    sessionMinutes: 35,
    focusLabel: 'Full-body strength with dumbbells at home',
  },
  bodyweight_beginner_3x: {
    key: 'bodyweight_beginner_3x',
    name: 'Bodyweight Beginner 3x',
    defaultDays: 3,
    sessionMinutes: 25,
    focusLabel: 'Zero-equipment strength and mobility',
  },
  express_30: {
    key: 'express_30',
    name: '30-Min Express',
    defaultDays: 3,
    sessionMinutes: 30,
    focusLabel: 'High-efficiency 30-minute sessions',
  },
});

export function templateNameFor(key: string | null | undefined): string | null {
  if (!key) return null;
  return BLUEPRINT_TEMPLATES[key]?.name ?? null;
}

/** Deterministic workout match from goal + activity + optional equipment/days. */
export function matchBlueprintWorkout(input: {
  goal: string;
  activityLevel?: string | null;
  equipment?: BlueprintEquipment | null;
  daysPerWeek?: number | null;
}): BlueprintWorkoutSummary {
  const goal = input.goal.toLowerCase();
  const days =
    input.daysPerWeek != null && input.daysPerWeek >= 2 && input.daysPerWeek <= 6
      ? input.daysPerWeek
      : input.activityLevel === 'very_active' || input.activityLevel === 'active'
        ? 4
        : 3;

  const equipment: BlueprintEquipment =
    input.equipment ??
    (goal === 'build_muscle' || goal === 'muscle_gain'
      ? 'full_gym'
      : goal === 'lose_weight' || goal === 'weight_loss'
        ? 'home_dumbbells'
        : 'bodyweight');

  let meta: TemplateMeta;
  if (equipment === 'bodyweight') {
    meta = BLUEPRINT_TEMPLATES.bodyweight_beginner_3x;
  } else if (equipment === 'home_dumbbells') {
    meta = BLUEPRINT_TEMPLATES.home_dumbbell_3x;
  } else if (days >= 4) {
    meta = BLUEPRINT_TEMPLATES.upper_lower_4x;
  } else if (goal === 'build_muscle' || goal === 'muscle_gain') {
    meta = BLUEPRINT_TEMPLATES.ppl_3x;
  } else if (goal === 'lose_weight' || goal === 'weight_loss') {
    meta = BLUEPRINT_TEMPLATES.express_30;
  } else {
    meta = BLUEPRINT_TEMPLATES.full_body_3x;
  }

  return {
    templateKey: meta.key,
    name: meta.name,
    daysPerWeek: days,
    sessionMinutes: meta.sessionMinutes,
    equipment,
    focusLabel: meta.focusLabel,
  };
}

export function computeBlueprint(
  input: {
    goal: string;
    activityLevel?: string | null;
    equipment?: BlueprintEquipment | null;
    daysPerWeek?: number | null;
  },
  targets: PlanTargets,
  timezone = 'America/New_York',
  now: Date = new Date()
): OnboardingBlueprint {
  const startDate = localDateIn(timezone, now);
  const durationDays = DEFAULT_COMMITMENT_DURATION_DAYS;
  const endDate = addDays(startDate, durationDays - 1);
  const workout = matchBlueprintWorkout(input);
  const workoutsIn21Days = Math.min(durationDays, Math.max(3, workout.daysPerWeek * 3));

  return {
    commitmentKey: DEFAULT_COMMITMENT_KEY,
    headline: 'Your 21-day starter plan',
    subheadline: 'Build the habit past day 21 — one meal and one session at a time.',
    startDate,
    endDate,
    durationDays,
    workout,
    targets: {
      workoutsIn21Days,
      dailyProteinG: targets.proteinG,
      dailySteps: targets.steps,
      dailyCalories: targets.calories,
    },
  };
}

/** Compute inclusive 1-based dayNumber and daysRemaining for a local calendar window. */
export function commitmentDayBounds(
  startDate: string,
  endDate: string,
  durationDays: number,
  localDate: string
): { dayNumber: number; daysRemaining: number } {
  const dayMs = 86_400_000;
  const startMs = Date.parse(`${startDate}T00:00:00Z`);
  const endMs = Date.parse(`${endDate}T00:00:00Z`);
  const todayMs = Date.parse(`${localDate}T00:00:00Z`);
  if (Number.isNaN(startMs) || Number.isNaN(endMs) || Number.isNaN(todayMs)) {
    return { dayNumber: 1, daysRemaining: durationDays };
  }
  const elapsed = Math.floor((todayMs - startMs) / dayMs) + 1;
  const dayNumber = Math.max(1, Math.min(durationDays, elapsed));
  const daysRemaining = todayMs > endMs ? 0 : Math.max(0, Math.floor((endMs - todayMs) / dayMs) + 1);
  return { dayNumber, daysRemaining };
}
