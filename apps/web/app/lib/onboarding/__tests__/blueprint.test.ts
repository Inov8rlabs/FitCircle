import { describe, expect, it } from 'vitest';

import {
  commitmentDayBounds,
  computeBlueprint,
  matchBlueprintWorkout,
  templateNameFor,
} from '../blueprint';
import { computePlan } from '../plan';

describe('Wave 0 Onboarding Blueprint', () => {
  it('matches Workouts v1.2.0 template keys deterministically by equipment and days', () => {
    expect(matchBlueprintWorkout({ goal: 'build_muscle', equipment: 'full_gym', daysPerWeek: 4 }).templateKey).toBe('upper_lower_4x');
    expect(matchBlueprintWorkout({ goal: 'build_muscle', equipment: 'full_gym', daysPerWeek: 3 }).templateKey).toBe('ppl_3x');
    expect(matchBlueprintWorkout({ goal: 'lose_weight', equipment: 'full_gym', daysPerWeek: 3 }).templateKey).toBe('express_30');
    expect(matchBlueprintWorkout({ goal: 'lose_weight', equipment: 'home_dumbbells', daysPerWeek: 3 }).templateKey).toBe('home_dumbbell_3x');
    expect(matchBlueprintWorkout({ goal: 'stay_active', equipment: 'bodyweight', daysPerWeek: 3 }).templateKey).toBe('bodyweight_beginner_3x');
    expect(matchBlueprintWorkout({ goal: 'eat_healthier', equipment: 'full_gym', daysPerWeek: 3 }).templateKey).toBe('full_body_3x');
  });

  it('computes an inclusive 21-day window and behavior targets with zero invented weight promises', () => {
    const targets = computePlan({ goal: 'lose_weight', heightCm: 175, weightKg: 82, targetWeightKg: 75, sex: 'male', age: 32, activityLevel: 'light' });
    const now = new Date('2026-12-26T15:00:00Z');
    const bp = computeBlueprint({ goal: 'lose_weight', equipment: 'home_dumbbells', daysPerWeek: 3 }, targets, 'America/New_York', now);

    expect(bp.commitmentKey).toBe('beat_quitters_2027');
    expect(bp.durationDays).toBe(21);
    expect(bp.startDate).toBe('2026-12-26');
    expect(bp.endDate).toBe('2027-01-15');
    expect(bp.workout.templateKey).toBe('home_dumbbell_3x');
    expect(bp.targets.workoutsIn21Days).toBe(9);
    expect(bp.targets.dailyProteinG).toBe(targets.proteinG);
    expect(bp.targets.dailySteps).toBe(targets.steps);
    expect(bp.headline).not.toMatch(/lose \d+/i);
  });

  it('computes inclusive day bounds cleanly across start, mid, and post-end dates', () => {
    expect(commitmentDayBounds('2026-12-26', '2027-01-15', 21, '2026-12-26')).toEqual({ dayNumber: 1, daysRemaining: 21 });
    expect(commitmentDayBounds('2026-12-26', '2027-01-15', 21, '2027-01-05')).toEqual({ dayNumber: 11, daysRemaining: 11 });
    expect(commitmentDayBounds('2026-12-26', '2027-01-15', 21, '2027-01-15')).toEqual({ dayNumber: 21, daysRemaining: 1 });
    expect(commitmentDayBounds('2026-12-26', '2027-01-15', 21, '2027-01-16')).toEqual({ dayNumber: 21, daysRemaining: 0 });
  });

  it('resolves template names for known keys and null for unknown', () => {
    expect(templateNameFor('home_dumbbell_3x')).toBe('Home Dumbbell 3x');
    expect(templateNameFor('nonexistent')).toBeNull();
  });
});
