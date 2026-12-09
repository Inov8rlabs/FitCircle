/**
 * §8.4 validator + §8.3 mapping + auto-repair (docs/WORKOUTS_SPEC.md). Table-driven per V-code,
 * against the real library seed.
 */
import { describe, expect, it } from 'vitest';

import { proposePlanOutputSchema } from '../../schemas';
import { bySlug, seedCatalog } from '../../services/__tests__/planning-fixtures';
import { dayEstimatedMinutes, type PlanBuild, type PlanBuildExercise } from '../../services/plans-build';
import { fallbackBuild, fallbackTemplateKey, llmExerciseToBuild, outputToBuild, repRangeFor, repairVolumeCap, rirFor, setsFor } from '../plan-draft';
import { NUMBER_WITH_UNIT, dayCountBounds, textErrors, validatePlan } from '../validator';

import { VALID_PLAN, planCtx } from './fitzy-fixtures';

const catalog = seedCatalog();
const parse = (o: unknown) => proposePlanOutputSchema.parse(o);
const codes = (b: PlanBuild, ctx = planCtx()) => validatePlan(b, ctx, { structural: true }).errors.map((e) => e.code);

function pe(slug: string, main = false, sets = 3): PlanBuildExercise {
  return llmExerciseToBuild(bySlug(slug), { main, rep_range: 'hypertrophy', volume: sets === 2 ? 'low' : sets === 4 ? 'high' : 'normal' }, planCtx(), { supersetGroup: null, inSupersetNotLast: false });
}
const valid = () => outputToBuild(parse(VALID_PLAN), catalog, planCtx()).build;

describe('§8.3 enum → number mapping', () => {
  it('rep ranges come from the exercise, with the spec fallbacks', () => {
    expect(repRangeFor(bySlug('dumbbell-lateral-raise'), 'hypertrophy')).toEqual([10, 15]);
    expect(repRangeFor({ default_rep_ranges: null, mechanic: 'compound' }, 'hypertrophy')).toEqual([6, 12]);
    expect(repRangeFor({ default_rep_ranges: null, mechanic: 'isolation' }, 'hypertrophy')).toEqual([10, 15]);
    expect(repRangeFor({ default_rep_ranges: null, mechanic: 'compound' }, 'strength')).toEqual([3, 6]);
    expect(repRangeFor({ default_rep_ranges: null, mechanic: 'compound' }, 'endurance')).toEqual([12, 20]);
  });
  it('volume → sets: main 2/3/4, accessory 2/3/3', () => {
    expect([setsFor(true, 'low'), setsFor(true, 'normal'), setsFor(true, 'high')]).toEqual([2, 3, 4]);
    expect([setsFor(false, 'low'), setsFor(false, 'normal'), setsFor(false, 'high')]).toEqual([2, 3, 3]);
  });
  it('RIR: 2, isolation hypertrophy/endurance 1, beginners / clearance ≥ 2', () => {
    expect(rirFor(bySlug('leg-extension'), 'hypertrophy', planCtx())).toBe(1);
    expect(rirFor(bySlug('leg-extension'), 'strength', planCtx())).toBe(2);
    expect(rirFor(bySlug('leg-extension'), 'hypertrophy', planCtx({ experience: 'beginner' }))).toBe(2);
    expect(rirFor(bySlug('leg-extension'), 'hypertrophy', planCtx({ needs_clearance: true }))).toBe(2);
  });
  it('rest (§6.12), rule (§6.1), duration exercises get a hold time', () => {
    const squat = llmExerciseToBuild(bySlug('barbell-back-squat'), { main: true, rep_range: 'strength', volume: 'normal' }, planCtx(), { supersetGroup: null, inSupersetNotLast: false });
    expect(squat).toMatchObject({ target_sets: 3, rep_min: 3, rep_max: 6, rest_seconds: 180, progression_rule: 'double' });
    const beginner = llmExerciseToBuild(bySlug('barbell-back-squat'), { main: true, rep_range: 'hypertrophy', volume: 'normal' }, planCtx({ experience: 'beginner' }), { supersetGroup: null, inSupersetNotLast: false });
    expect(beginner.progression_rule).toBe('linear');
    const cleared = llmExerciseToBuild(bySlug('barbell-back-squat'), { main: true, rep_range: 'strength', volume: 'normal' }, planCtx({ needs_clearance: true, experience: 'beginner' }), { supersetGroup: null, inSupersetNotLast: false });
    expect([cleared.rep_min, cleared.rep_max]).toEqual([6, 12]); // conservative profiles never get the heavy range
    const plank = llmExerciseToBuild(bySlug('plank'), { main: false, rep_range: 'endurance', volume: 'low' }, planCtx(), { supersetGroup: null, inSupersetNotLast: false });
    expect(plank).toMatchObject({ rep_min: null, rep_max: null, target_seconds: 30, progression_rule: 'duration', rest_seconds: 45 });
  });
});

describe('§8.4 validator', () => {
  it('the fixture plan is valid', () => {
    expect(validatePlan(valid(), planCtx(), { structural: true, texts: [VALID_PLAN.rationale] }).errors).toEqual([]);
  });

  it('V02 custom / deleted / missing from the global set', () => {
    const b = valid();
    b.days[0].exercises[3] = { ...b.days[0].exercises[3], exercise: { ...b.days[0].exercises[3].exercise, is_custom: true } };
    expect(codes(b)).toContain('V02_UNKNOWN_EXERCISE');
  });
  it('V03 equipment', () => {
    expect(codes(valid(), planCtx({ equipment: ['dumbbell', 'bench', 'bodyweight'] }))).toContain('V03_EQUIPMENT');
  });
  it('V04 contraindications', () => {
    expect(codes(valid(), planCtx({ limitations: ['knee'] }))).toContain('V04_CONTRAINDICATED');
  });
  it('V05 level (needs_clearance counts as beginner)', () => {
    const b = valid();
    b.days[0].exercises.push(pe('decline-push-up'));
    expect(codes(b, planCtx({ experience: 'beginner' }))).toContain('V05_LEVEL');
    expect(codes(b, planCtx({ experience: 'intermediate' }))).not.toContain('V05_LEVEL');
  });
  it('V06 day count: rotation 2..max(2, dpw) ≤ 6, fixed = dpw', () => {
    expect(dayCountBounds({ schedule_mode: 'rotation', days_per_week: 1 })).toEqual([2, 2]);
    expect(dayCountBounds({ schedule_mode: 'rotation', days_per_week: 7 })).toEqual([2, 6]);
    expect(dayCountBounds({ schedule_mode: 'fixed', days_per_week: 4 })).toEqual([4, 4]);
    const b = valid();
    expect(codes({ ...b, days: b.days.slice(0, 1) })).toContain('V06_DAY_COUNT');
  });
  it('V07 3..8 exercises per day', () => {
    const b = valid();
    b.days[0].exercises = b.days[0].exercises.slice(0, 2);
    expect(codes(b)).toContain('V07_EXERCISES_PER_DAY');
  });
  it('V08 1..3 compound mains', () => {
    const b = valid();
    b.days[0].exercises = b.days[0].exercises.map((e) => ({ ...e, is_main: false }));
    expect(codes(b)).toContain('V08_MAINS');
    const c = valid();
    c.days[0].exercises[3] = { ...c.days[0].exercises[3], is_main: true };
    expect(validatePlan(c, planCtx(), { structural: true }).errors.some((e) => e.code === 'V08_MAINS' && /compound/.test(e.message))).toBe(true);
  });
  it('V09 duplicates', () => {
    const b = valid();
    b.days[0].exercises.push(b.days[0].exercises[2]);
    expect(codes(b)).toContain('V09_DUPLICATE');
  });
  it('V10 duration vs session length × 1.10', () => {
    const b = valid();
    expect(dayEstimatedMinutes(b.days[0].exercises)).toBeLessThanOrEqual(45 * 1.1);
    expect(codes(b, planCtx({ session_minutes: 20 }))).toContain('V10_DURATION');
  });
  it('V11 volume band (skipped for build_habit)', () => {
    const b = valid();
    b.days = b.days.map((d) => ({ ...d, exercises: d.exercises.filter((e) => !(e.exercise.primary_muscle_groups ?? []).includes('chest')) }));
    expect(codes(b)).toContain('V11_VOLUME');
    expect(codes(b, planCtx({ goal: 'build_habit' }))).not.toContain('V11_VOLUME');
  });
  it('V12 conditioning (distance) exercises', () => {
    const b = valid();
    b.days[0].exercises.push(pe('cycling'));
    expect(codes(b)).toContain('V12_TRACKING');
  });
  it('V13 texts: guard, emoji, number + unit', () => {
    expect(NUMBER_WITH_UNIT.test('do 3 sets of 10 reps')).toBe(true);
    expect(NUMBER_WITH_UNIT.test('Upper/Lower 4x')).toBe(false);
    expect(textErrors('Lift 60 kg')).toHaveLength(1);
    expect(textErrors('Great plan 💪')[0].code).toBe('V13_TEXT');
    expect(textErrors('This helps you lose weight fast')[0].code).toBe('V13_TEXT');
    expect(textErrors('Three balanced days.')).toEqual([]);
  });
  it('edits check only introduced exercises', () => {
    const b = valid();
    const ids = new Set<string>([bySlug('leg-press').id]);
    const res = validatePlan(b, planCtx({ limitations: ['shoulder'] }), { structural: false, checkExerciseIds: ids });
    expect(res.errors).toEqual([]);
  });
});

describe('auto-repair (§8.4) and fallback (§8.5)', () => {
  it('drops unknown / unavailable / duplicate exercises, trims to 8, mains first, records repairs', () => {
    const out = parse({
      ...VALID_PLAN,
      days: [
        {
          name: 'Too much',
          exercises: [
            { exercise: 'made-up-move', main: false, rep_range: 'hypertrophy', volume: 'normal' },
            { exercise: 'dumbbell-lateral-raise', main: false, rep_range: 'hypertrophy', volume: 'normal' },
            { exercise: 'barbell-back-squat', main: true, rep_range: 'strength', volume: 'normal' },
            { exercise: 'barbell-back-squat', main: true, rep_range: 'strength', volume: 'normal' },
            ...['leg-press', 'lat-pulldown', 'seated-cable-row', 'triceps-pushdown', 'leg-extension', 'dumbbell-row', 'dumbbell-bench-press', 'romanian-deadlift'].map((s) => ({ exercise: s, main: false, rep_range: 'hypertrophy', volume: 'low' })),
          ],
        },
        ...VALID_PLAN.days,
        ...VALID_PLAN.days,
      ],
    });
    const { build, repairs } = outputToBuild(out, catalog, planCtx({ limitations: ['shoulder'] }));
    expect(build.days).toHaveLength(3); // rotation, 3/week
    expect(build.days[0].exercises.length).toBeLessThanOrEqual(8);
    expect(build.days[0].exercises[0].is_main).toBe(true);
    const rc = repairs.map((r) => r.code);
    expect(rc).toEqual(expect.arrayContaining(['V02_UNKNOWN_EXERCISE', 'V07_EXERCISES_PER_DAY', 'V06_DAY_COUNT']));
    // A contraindicated row is not among the candidates Fitzy was shown → unknown (V02, §17 2026-12-08).
    expect(repairs.filter((r) => r.code === 'V02_UNKNOWN_EXERCISE').map((r) => r.ref)).toEqual(expect.arrayContaining(['made-up-move', 'barbell-bench-press']));
    expect(build.days.flatMap((d) => d.exercises).some((e) => (e.exercise.contraindications ?? []).includes('shoulder'))).toBe(false);
  });

  it('fixed mode cycles the model days onto the weekdays', () => {
    const { build } = outputToBuild(parse({ ...VALID_PLAN, days: VALID_PLAN.days.slice(0, 2) }), catalog, planCtx({ schedule_mode: 'fixed', days_per_week: 3, weekdays: [1, 3, 5] }));
    expect(build.days.map((d) => [d.name, d.weekday])).toEqual([
      ['Day A', 1],
      ['Day B', 3],
      ['Day A', 5],
    ]);
  });

  it('superset pairs only between consecutive accessories', () => {
    const out = parse({
      ...VALID_PLAN,
      days: [{ name: 'Arms', exercises: [
        { exercise: 'barbell-bench-press', main: true, rep_range: 'hypertrophy', volume: 'normal', superset_with_next: true },
        { exercise: 'triceps-pushdown', main: false, rep_range: 'hypertrophy', volume: 'normal', superset_with_next: true },
        { exercise: 'dumbbell-lateral-raise', main: false, rep_range: 'hypertrophy', volume: 'normal' },
      ] }, ...VALID_PLAN.days.slice(1)],
    });
    const d = outputToBuild(out, catalog, planCtx()).build.days[0];
    expect(d.exercises.map((e) => e.superset_group)).toEqual([null, 1, 1]);
    expect(d.exercises[1].rest_seconds).toBe(15);
  });

  it('V11 cap repair trims accessory sets on the over-cap muscle', () => {
    const b = outputToBuild(parse(VALID_PLAN), catalog, planCtx()).build;
    for (const d of b.days) d.exercises.push({ ...pe('hip-thrust'), target_sets: 3 });
    const ctx = planCtx({ experience: 'beginner' }); // cap 16
    expect(validatePlan(b, ctx, { structural: true }).errors.some((e) => e.code === 'V11_VOLUME' && e.message.startsWith('glutes'))).toBe(true);
    const repairs = repairVolumeCap(b, ctx);
    expect(repairs.length).toBeGreaterThan(0);
    expect(validatePlan(b, ctx, { structural: true }).errors.some((e) => e.code === 'V11_VOLUME' && e.message.startsWith('glutes'))).toBe(false);
  });

  it('fallback template table', () => {
    const gym = planCtx();
    expect(fallbackTemplateKey({ ...gym, days_per_week: 2 })).toBe('express_30');
    expect(fallbackTemplateKey({ ...gym, goal: 'get_stronger', experience: 'beginner' })).toBe('strength_5x5');
    expect(fallbackTemplateKey({ ...gym, goal: 'get_stronger', experience: 'advanced' })).toBe('full_body_3x');
    expect(fallbackTemplateKey({ ...gym, days_per_week: 4 })).toBe('upper_lower_4x');
    expect(fallbackTemplateKey({ ...gym, days_per_week: 4, experience: 'beginner' })).toBe('full_body_3x');
    expect(fallbackTemplateKey({ ...gym, days_per_week: 6 })).toBe('ppl_6x');
    expect(fallbackTemplateKey({ ...gym, session_minutes: 30 })).toBe('express_30');
    expect(fallbackTemplateKey({ ...gym, equipment: ['dumbbell', 'bench', 'bodyweight'] })).toBe('home_dumbbell_3x');
    expect(fallbackTemplateKey({ ...gym, equipment: ['band', 'bodyweight'] })).toBe('bodyweight_beginner_3x');
  });

  it('fallback plans never carry V02–V05 / V12 exercises and fit fixed schedules', () => {
    for (const ctx of [
      planCtx({ limitations: ['knee', 'lower_back'] }),
      planCtx({ experience: 'beginner', needs_clearance: true }),
      planCtx({ schedule_mode: 'fixed', days_per_week: 5, experience: 'advanced' }),
      planCtx({ equipment: ['bodyweight'], session_minutes: 20, goal: 'build_habit' }),
    ]) {
      const { build } = fallbackBuild(catalog, ctx);
      const errs = validatePlan(build, ctx, { structural: false }).errors;
      expect(errs).toEqual([]);
      if (ctx.schedule_mode === 'fixed') expect(build.days).toHaveLength(ctx.days_per_week!);
      expect(build.source).toBe('fitzy');
    }
  });
});
