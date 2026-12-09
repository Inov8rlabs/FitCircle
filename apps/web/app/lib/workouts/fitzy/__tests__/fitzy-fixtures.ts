/** Shared fixtures for the Fitzy workouts tests: a profile context and a model answer that passes §8.4. */
import { normalizeEquipmentProfiles } from '../../services/profile-service';
import type { FitzyPlanCtx } from '../plan-draft';

export const GYM = normalizeEquipmentProfiles(null).find((p) => p.key === 'gym')!.equipment;

/** Matches planning-fixtures profileRow(): build_muscle, intermediate, 3 days rotation, 45 min, gym. */
export function planCtx(overrides: Partial<FitzyPlanCtx> = {}): FitzyPlanCtx {
  return {
    days_per_week: 3,
    session_minutes: 45,
    goal: 'build_muscle',
    experience: 'intermediate',
    needs_clearance: false,
    equipment: [...GYM],
    limitations: [],
    schedule_mode: 'rotation',
    weekdays: [],
    ...overrides,
  };
}

const ex = (exercise: string, main = false, rep_range = 'hypertrophy', volume = 'normal', superset_with_next = false) => ({
  exercise,
  main,
  rep_range,
  volume,
  superset_with_next,
});

export const VALID_PLAN = {
  name: 'Full Body Builder',
  rationale: 'Three full-body days hit every major muscle often, which suits your goal and schedule.',
  schedule_mode: 'rotation',
  days: [
    { name: 'Day A', exercises: [ex('barbell-back-squat', true), ex('barbell-bench-press', true), ex('seated-cable-row'), ex('dumbbell-lateral-raise', false, 'hypertrophy', 'low')] },
    { name: 'Day B', exercises: [ex('leg-press', true), ex('incline-dumbbell-press', true), ex('lat-pulldown'), ex('triceps-pushdown', false, 'hypertrophy', 'low')] },
    { name: 'Day C', exercises: [ex('romanian-deadlift', true), ex('dumbbell-bench-press', true), ex('dumbbell-row'), ex('leg-extension', false, 'hypertrophy', 'low')] },
  ],
};

export const VALID_PLAN_JSON = '```json\n' + JSON.stringify(VALID_PLAN) + '\n```';
