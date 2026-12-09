/**
 * Regression tests for the 2026-12-08 review fixes (docs/WORKOUTS_SPEC.md §17):
 * Fitzy may only use the candidates it was shown (V02), main → isolation swaps demote (V08),
 * the widened V13 regex + no-digit texts, and the widened MEDICAL_MENTION list.
 */
import { describe, expect, it } from 'vitest';

import { proposePlanOutputSchema } from '../../schemas';
import { seedCatalog, uuidFor } from '../../services/__tests__/planning-fixtures';
import type { PlanBuild } from '../../services/plans-build';
import { renderTrainingContext, type TrainingFacts } from '../context';
import { applyOps, mapEditOps, planRefs } from '../ops';
import { outputToBuild } from '../plan-draft';
import { MEDICAL_MENTION, candidateIds, catalogCandidates, repairTexts } from '../prompts';
import { NUMBER_WITH_UNIT, textErrors } from '../validator';

import { VALID_PLAN, planCtx } from './fitzy-fixtures';

const catalog = seedCatalog();
const row = (slug: string) => catalog.bySlug.get(slug)!;

function idBuild(): PlanBuild {
  const b = outputToBuild(proposePlanOutputSchema.parse(VALID_PLAN), catalog, planCtx()).build;
  return { ...b, days: b.days.map((d, i) => ({ ...d, id: uuidFor(`d${i}`), exercises: d.exercises.map((e, j) => ({ ...e, id: uuidFor(`d${i}e${j}`) })) })) };
}

describe('V02: only the catalog candidates Fitzy was shown', () => {
  const offList = ['barbell-guillotine-bench-press', 'kipping-muscle-up', 'depth-jump-leap', 'knee-tuck-jump'].filter((s) => catalog.bySlug.has(s));

  it('the off-list rows exist in the seed but are not candidates', () => {
    expect(offList.length).toBeGreaterThanOrEqual(2);
    const ids = candidateIds(catalog, planCtx());
    for (const s of offList) expect(ids.has(row(s).id)).toBe(false);
  });

  it('a plan naming a non-candidate global slug drops it as V02_UNKNOWN_EXERCISE', () => {
    const out = proposePlanOutputSchema.parse({
      ...VALID_PLAN,
      days: [{ ...VALID_PLAN.days[0], exercises: [...VALID_PLAN.days[0].exercises, ...offList.map((exercise) => ({ exercise, main: false, rep_range: 'hypertrophy', volume: 'low' }))] }, ...VALID_PLAN.days.slice(1)],
    });
    const { build, repairs } = outputToBuild(out, catalog, planCtx());
    const used = new Set(build.days.flatMap((d) => d.exercises.map((e) => e.exercise.slug)));
    for (const s of offList) expect(used.has(s)).toBe(false);
    expect(repairs.filter((r) => r.code === 'V02_UNKNOWN_EXERCISE').map((r) => r.ref)).toEqual(expect.arrayContaining(offList));
    // Every exercise of the final plan is a candidate.
    const ids = candidateIds(catalog, planCtx());
    for (const d of build.days) for (const e of d.exercises) expect(ids.has(e.exercise.id)).toBe(true);
  });

  it('edit swap / add to a non-candidate slug → V14_REFS, no op', () => {
    const b = idBuild();
    const m = mapEditOps(
      { reply: 'x', ops: [{ op: 'swap', ref: 'e1', to: offList[0] }, { op: 'add', day: 'd1', exercise: offList[1], rep_range: 'hypertrophy', volume: 'low', main: false }] },
      b,
      planRefs(b),
      catalog,
      planCtx()
    );
    expect(m.ops).toEqual([]);
    expect(m.errors.map((e) => e.code)).toEqual(['V14_REFS', 'V14_REFS']);
  });

  it('candidates exclude mobility and conditioning', () => {
    expect(catalogCandidates(catalog, planCtx()).some((r) => r.movement_pattern === 'conditioning' || r.movement_pattern === 'mobility')).toBe(false);
  });
});

describe('V08: a main swapped to an isolation exercise is demoted', () => {
  it('back squat (main, strength) → leg extension becomes an accessory with accessory numbers', () => {
    const b = idBuild();
    const squat = b.days[0].exercises.find((e) => e.exercise.slug === 'barbell-back-squat')!;
    expect(squat.is_main).toBe(true);
    const applied = applyOps(b, [{ op: 'swap_exercise', plan_exercise_id: squat.id!, from_exercise_id: squat.exercise.id, to_exercise_id: row('leg-extension').id }], catalog.byId);
    const swapped = applied.build.days[0].exercises.find((e) => e.id === squat.id)!;
    expect(swapped.exercise.slug).toBe('leg-extension');
    expect(swapped.is_main).toBe(false);
    expect(swapped.progression_rule).toBe('double');
    expect(swapped.rep_min).toBeGreaterThanOrEqual(8);
    expect(swapped.rest_seconds).toBeLessThan(squat.rest_seconds);
  });

  it('a compound-for-compound swap keeps the main prescription', () => {
    const b = idBuild();
    const squat = b.days[0].exercises.find((e) => e.exercise.slug === 'barbell-back-squat')!;
    const applied = applyOps(b, [{ op: 'swap_exercise', plan_exercise_id: squat.id!, from_exercise_id: squat.exercise.id, to_exercise_id: row('leg-press').id }], catalog.byId);
    const swapped = applied.build.days[0].exercises.find((e) => e.id === squat.id)!;
    expect(swapped.is_main).toBe(true);
    expect([swapped.rep_min, swapped.rep_max]).toEqual([squat.rep_min, squat.rep_max]);
  });
});

describe('V13: prescriptions in model text', () => {
  it.each(['Do 3x10 at 60 kilos', 'use 100 kilograms', 'stop at 50% of max', 'Try 5x5', 'go to RPE 8', 'leave 2 RIR', 'rest 90s', 'three sets of 1 x 8'])(
    'number with a unit / prescription: %s',
    (t) => expect(NUMBER_WITH_UNIT.test(t)).toBe(true)
  );
  it.each(['Keep your back flat.', 'Train twice a week and rest well.', 'Squeeze at the top.'])('plain text passes: %s', (t) =>
    expect(NUMBER_WITH_UNIT.test(t)).toBe(false)
  );
  it('names, rationale and edit replies reject any digit', () => {
    expect(textErrors('A 3 day split', undefined, { noDigits: true }).map((e) => e.code)).toEqual(['V13_TEXT']);
    expect(textErrors('A 3 day split')).toEqual([]);
    const repaired = repairTexts({ name: 'Plan 2', rationale: 'Train 3 days. It fits your goal.', days: [{ name: 'Day 1' }] }) as Record<string, any>;
    expect(repaired.name).toBe('Your Fitzy plan');
    expect(repaired.rationale).toBe('It fits your goal.');
    expect(repaired.days[0].name).toBe('Day A');
  });
});

describe('MEDICAL_MENTION', () => {
  it.each([
    'I have a herniated disc',
    'my knee aches',
    'sore shoulder',
    'I have sciatica',
    'tendonitis in my elbow',
    'I get dizzy',
    'I had a stroke',
    'bad back',
    'I just had a baby (postpartum)',
    'my knee hurts',
  ])('matches: %s', (t) => expect(MEDICAL_MENTION.test(t)).toBe(true));
  it.each(['more upper body please', 'shorter sessions', 'home only'])('plain requests do not: %s', (t) => expect(MEDICAL_MENTION.test(t)).toBe(false));
});

describe('training context: health lines only with an explicit consent record', () => {
  const facts = {
    today: '2026-12-08',
    unit: 'kg',
    profile: {
      goal: 'build_muscle',
      experience: 'intermediate',
      days_per_week: 3,
      session_minutes: 45,
      schedule_mode: 'rotation',
      equipment_key: 'gym',
      equipment: ['barbell'],
      limitations: ['knee'],
      needs_clearance: false,
    },
    plan: null,
    adherence: null,
    main_lifts: [],
    stalled: [],
    prs: [],
    volume: null,
    pain: [{ slug: 'barbell-back-squat', date: '2026-12-05' }],
  } as unknown as TrainingFacts;
  it('health: false omits limitations and pain flags', () => {
    expect(renderTrainingContext(facts)).toContain('limitations: knee');
    expect(renderTrainingContext(facts)).toContain('pain flagged on barbell-back-squat');
    const stripped = renderTrainingContext(facts, { health: false });
    expect(stripped).not.toContain('limitations');
    expect(stripped).not.toContain('pain');
  });
});
