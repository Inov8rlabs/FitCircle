import { describe, expect, it } from 'vitest';

import { addDays, daysBetween, localDateOf, mondayOf } from '../dates';
import { cardioLoad, decay, muscleFatigue, recoveryReport, recoveryScore, recoveryState, suggestRecoveryDay } from '../recovery';
import type { EngineExercise, PerformedSet } from '../types';
import { countHardSets, plannedWeeklyVolume, volumeBand, volumeReport, volumeStatus } from '../volume';
import { isWarmupEligible, warmupRamp, warmupTargetIndex } from '../warmups';

import { bench, dumbbellCurl, plank, sets, squat } from './fixtures';


const ramp = (W: number, unit: 'kg' | 'lb' = 'kg', isBarbell = true) =>
  warmupRamp({ workingWeight: W, s: unit === 'kg' ? 2.5 : 5, base: unit === 'kg' ? 20 : 45, isBarbell, unit }).map((w) => [w.weight, w.reps]);

describe('warm-up ramp vectors (§6.8)', () => {
  it('kg barbell s=2.5 base 20', () => {
    expect(ramp(100)).toEqual([[40, 5], [60, 3], [80, 2]]);
    expect(ramp(50)).toEqual([[20, 5], [30, 3], [40, 2]]);
    expect(ramp(30)).toEqual([[20, 5], [25, 2]]);
    expect(ramp(22.5)).toEqual([[20, 8]]);
  });

  it('lb barbell s=5 base 45', () => {
    expect(ramp(225, 'lb')).toEqual([[90, 5], [135, 3], [180, 2]]);
  });

  it('light non-barbell lifts get no warm-up; kg values are attached', () => {
    expect(warmupRamp({ workingWeight: 4, s: 2, base: 2, isBarbell: false, unit: 'kg' })).toEqual([]);
    expect(warmupRamp({ workingWeight: 0, s: 2.5, base: 20, isBarbell: true, unit: 'kg' })).toEqual([]);
    expect(warmupRamp({ workingWeight: 225, s: 5, base: 45, isBarbell: true, unit: 'lb' })[0]).toEqual({ weight: 90, weight_kg: 40.82, reps: 5 });
  });

  it('dumbbell ramp uses the dumbbell grid', () => {
    expect(warmupRamp({ workingWeight: 30, s: 2, base: 2, isBarbell: false, unit: 'kg' }).map((w) => w.weight)).toEqual([12, 18, 24]);
  });

  it('eligibility: compound + weight_reps + known weight', () => {
    expect(isWarmupEligible(squat)).toBe(true);
    expect(isWarmupEligible(dumbbellCurl)).toBe(false);
    expect(isWarmupEligible(plank)).toBe(false);
    expect(
      warmupTargetIndex([
        { exercise: dumbbellCurl, workingWeight: 10 },
        { exercise: squat, workingWeight: null },
        { exercise: bench, workingWeight: 60 },
      ]),
    ).toBe(2);
    expect(warmupTargetIndex([{ exercise: dumbbellCurl, workingWeight: 10 }])).toBe(-1);
  });
});

const inclineDb: EngineExercise = { ...bench, id: 'inc', equipment_needed: ['dumbbell', 'bench'] };
const pushdown: EngineExercise = {
  ...dumbbellCurl,
  id: 'pd',
  primary_muscle_groups: ['triceps'],
  secondary_muscle_groups: [],
  equipment_needed: ['cable'],
};

describe('weekly hard sets (§6.9)', () => {
  it('vector: bench 3 + incline 3 + pushdown 3 → chest 6, front_delts 3, triceps 6', () => {
    const t = countHardSets([
      { exercise: bench, sets: sets(60, [8, 8, 8]) },
      { exercise: inclineDb, sets: sets(20, [10, 10, 10]) },
      { exercise: pushdown, sets: sets(25, [12, 12, 12]) },
    ]);
    expect(t).toEqual({ chest: 6, front_delts: 3, triceps: 6 });
  });

  it('warm-ups, drop sets and incomplete sets are not hard sets', () => {
    const s: PerformedSet[] = [
      { set_number: 1, set_type: 'warmup', reps: 5, weight_kg: 20, is_completed: true },
      { set_number: 2, set_type: 'normal', reps: 8, weight_kg: 60, is_completed: true },
      { set_number: 3, set_type: 'drop', reps: 8, weight_kg: 40, is_completed: true },
      { set_number: 4, set_type: 'normal', reps: 8, weight_kg: 60, is_completed: false },
    ];
    expect(countHardSets([{ exercise: squat, sets: s }])).toEqual({ quads: 1, glutes: 0.5, adductors: 0.5 });
  });

  it('bands by experience and status', () => {
    expect(volumeBand('beginner')).toEqual({ experience: 'beginner', min: 8, max: 12 });
    expect(volumeBand('intermediate')).toMatchObject({ min: 10, max: 16 });
    expect(volumeBand('advanced')).toMatchObject({ min: 12, max: 20 });
    expect(volumeBand(null).experience).toBe('beginner');
    const band = volumeBand('intermediate');
    expect(volumeStatus(9.5, band)).toBe('under');
    expect(volumeStatus(10, band)).toBe('in_band');
    expect(volumeStatus(16, band)).toBe('in_band');
    expect(volumeStatus(16.5, band)).toBe('over');
  });

  it('planned weekly volume: rotation scales by days_per_week / day_count; fixed sums', () => {
    const days = [
      { exercises: [{ exercise: bench, target_sets: 3 }, { exercise: squat, target_sets: 3 }] },
      { exercises: [{ exercise: inclineDb, target_sets: 3 }, { exercise: pushdown, target_sets: 2, dropped: true }] },
    ];
    expect(plannedWeeklyVolume({ schedule_mode: 'fixed', days_per_week: 2, days })).toEqual({
      chest: 6, front_delts: 3, triceps: 3, quads: 3, glutes: 1.5, adductors: 1.5,
    });
    // rotation 3 days/week over 2 days → × 1.5
    expect(plannedWeeklyVolume({ schedule_mode: 'rotation', days_per_week: 3, days })).toEqual({
      chest: 9, front_delts: 4.5, triceps: 4.5, quads: 4.5, glutes: 2.25, adductors: 2.25,
    });
  });

  it('volume report lists all 19 muscles', () => {
    const rows = volumeReport({ chest: 9.5 }, { min: 10, max: 16 }, { chest: 9 });
    expect(rows).toHaveLength(19);
    expect(rows[0]).toEqual({ muscle: 'chest', hard_sets: 9.5, planned_sets: 9, status: 'under' });
    expect(rows.find((r) => r.muscle === 'calves')).toEqual({ muscle: 'calves', hard_sets: 0, planned_sets: 0, status: 'under' });
  });
});

describe('recovery v1-lite (§6.10)', () => {
  const NOW = '2026-12-07T18:00:00Z';

  it('vector: 4 hard squat sets 24 h ago → quads 44 recovering, glutes 22 fresh', () => {
    const report = recoveryReport({
      now: NOW,
      strength: [{ ended_at: '2026-12-06T18:00:00Z', exercises: [{ exercise: squat, sets: sets(100, [5, 5, 5, 5]) }] }],
    });
    expect(report.find((m) => m.muscle === 'quads')).toEqual({ muscle: 'quads', score: 44, state: 'recovering' });
    expect(report.find((m) => m.muscle === 'glutes')).toEqual({ muscle: 'glutes', score: 22, state: 'fresh' });
    expect(report.find((m) => m.muscle === 'chest')).toEqual({ muscle: 'chest', score: 0, state: 'fresh' });
    expect(report).toHaveLength(19);
  });

  it('uses each set completed_at before the log ended_at; ignores sets ≥ 72 h old', () => {
    const s = sets(100, [5, 5]);
    s[0].completed_at = '2026-12-04T17:00:00Z'; // 73 h → ignored
    const F = muscleFatigue({ now: NOW, strength: [{ ended_at: '2026-12-07T18:00:00Z', exercises: [{ exercise: squat, sets: s }] }] });
    expect(F.quads).toBeCloseTo(1, 6);
  });

  it('decay, score and state thresholds', () => {
    expect(decay(0)).toBe(1);
    expect(decay(36)).toBe(0.5);
    expect(decay(72)).toBe(0);
    expect(decay(-2)).toBe(1);
    expect(recoveryScore(6)).toBe(100);
    expect(recoveryScore(12)).toBe(100);
    expect(recoveryScore(1.8)).toBe(30);
    expect(recoveryState(29)).toBe('fresh');
    expect(recoveryState(30)).toBe('recovering');
    expect(recoveryState(69)).toBe('recovering');
    expect(recoveryState(70)).toBe('fatigued');
  });

  it('synced cardio loads legs (rowing also lats + upper back); short walks do not count', () => {
    expect(cardioLoad({ exercise_type: 'running', duration_minutes: 30 })).toEqual({ load: 2, muscles: ['quads', 'hamstrings', 'glutes', 'calves'] });
    expect(cardioLoad({ exercise_type: 'cycling', duration_minutes: 120 }).load).toBe(4);
    expect(cardioLoad({ exercise_type: 'walking', duration_minutes: 30 }).load).toBe(0);
    expect(cardioLoad({ exercise_type: 'walking', duration_minutes: 45 }).load).toBe(3);
    expect(cardioLoad({ exercise_type: 'rowing', duration_minutes: 15 }).muscles).toEqual(['quads', 'hamstrings', 'glutes', 'calves', 'lats', 'upper_back']);
    expect(cardioLoad({ exercise_type: 'yoga', duration_minutes: 60 }).load).toBe(0);
    const F = muscleFatigue({
      now: NOW,
      strength: [],
      cardio: [
        { exercise_type: 'running', duration_minutes: 60, ended_at: '2026-12-07T06:00:00Z' }, // 12 h → 4 × 5/6
        { exercise_type: 'hiit', duration_minutes: 30, ended_at: '2026-12-03T18:00:00Z' }, // 96 h → ignored
      ],
    });
    expect(F.quads).toBeCloseTo(4 * (1 - 12 / 72), 6);
    expect(F.lats).toBe(0);
  });

  it('suggested_day: rotation only, first other day without fatigued primaries', () => {
    const muscles = recoveryReport({
      now: NOW,
      strength: [
        { ended_at: '2026-12-07T12:00:00Z', exercises: [{ exercise: squat, sets: sets(100, [5, 5, 5, 5, 5, 5]) }] },
      ],
    });
    expect(muscles.find((m) => m.muscle === 'quads')!.state).toBe('fatigued');
    const days = [
      { id: 'push', name: 'Push', position: 0, primary_muscles: ['chest'] as const },
      { id: 'pull', name: 'Pull', position: 1, primary_muscles: ['lats'] as const },
      { id: 'legs', name: 'Legs', position: 2, primary_muscles: ['quads', 'hamstrings'] as const },
    ];
    expect(suggestRecoveryDay({ schedule_mode: 'rotation', today_day_id: 'legs', days, muscles })).toEqual({ day_id: 'push', day_name: 'Push' });
    expect(suggestRecoveryDay({ schedule_mode: 'fixed', today_day_id: 'legs', days, muscles })).toBeNull();
    expect(suggestRecoveryDay({ schedule_mode: 'rotation', today_day_id: 'pull', days, muscles })).toBeNull();
    const allLegs = days.map((d) => ({ ...d, primary_muscles: ['quads'] as const }));
    expect(suggestRecoveryDay({ schedule_mode: 'rotation', today_day_id: 'legs', days: allLegs, muscles })).toBeNull();
  });
});

describe('date helpers', () => {
  it('daysBetween / addDays / mondayOf / localDateOf', () => {
    expect(daysBetween('2026-11-16', '2026-12-07')).toBe(21);
    expect(addDays('2026-12-07', -100)).toBe('2026-08-29');
    expect(mondayOf('2026-12-07')).toBe('2026-12-07'); // Monday
    expect(mondayOf('2026-12-13')).toBe('2026-12-07'); // Sunday
    expect(mondayOf('2026-12-06')).toBe('2026-11-30');
    expect(localDateOf('2026-12-07T03:00:00Z', 'America/Los_Angeles')).toBe('2026-12-06');
    expect(localDateOf('2026-12-07T03:00:00Z', 'Not/AZone')).toBe('2026-12-07');
    expect(localDateOf('2026-12-07')).toBe('2026-12-07');
  });
});
