/**
 * Plan generation pipeline (§8.5), edit ops (§8.3/§8.6), weekly proposals (§6.11), context (§8.2),
 * explain + short texts (§8.7). Model calls are stubbed; the live model runs in `fitzy:eval --suite=workouts`.
 */
import { describe, expect, it, vi } from 'vitest';

import type { GenerationResult } from '@/lib/fitzy/models';


import { proposePlanOutputSchema } from '../../schemas';
import { bySlug, seedCatalog, uuidFor } from '../../services/__tests__/planning-fixtures';
import type { PlanBuild } from '../../services/plans-build';
import { renderChatTrainingLines, renderTrainingContext, type TrainingFacts } from '../context';
import { catalogExplain, engineExplain, NO_DECISION_TEXT } from '../explain';
import { applyOps, buildToWrite, mapEditOps, planRefs, revalidate } from '../ops';
import { buildToOutput, outputToBuild } from '../plan-draft';
import { generatePlan, type Generate } from '../plan-generation';
import { CLEARANCE_SENTENCE, RETRY_PREFIX, repairTexts, validateShortText, withClearance } from '../prompts';
import { weeklyCandidates, type WeeklyInputs } from '../weekly-proposals';

import { VALID_PLAN, VALID_PLAN_JSON, planCtx } from './fitzy-fixtures';
import { resolveMetaForTest } from './meta-helper';

const catalog = seedCatalog();
const reply = (text: string): GenerationResult => ({ text, model: 'anthropic/claude-sonnet-5.5', inputTokens: 1, outputTokens: 1 });
const scripted = (...texts: (string | Error)[]) => {
  const calls: Parameters<Generate>[0][] = [];
  const gen: Generate = vi.fn(async (c) => {
    calls.push(c);
    const next = texts.shift();
    if (next instanceof Error || next === undefined) throw next ?? new Error('no more');
    return reply(next);
  });
  return { gen, calls };
};
const base = { catalog, ctx: planCtx(), trainingContext: 'TRAINING CONTEXT (2026-12-07, units: kg)' };

describe('generatePlan (§8.5)', () => {
  it('attempt 1 valid → model plan with engine numbers; prompt carries safety block, catalog and requirements', async () => {
    const { gen, calls } = scripted(VALID_PLAN_JSON);
    const res = await generatePlan({ ...base, generate: gen });
    expect(res).toMatchObject({ fallback: false, attempts: 1, errors: [] });
    expect(res.build.source).toBe('fitzy');
    expect(res.build.days[0].exercises[0]).toMatchObject({ is_main: true, target_sets: 3, rep_min: 6, rep_max: 12, rest_seconds: 120 });
    const system = calls[0].system.map((m) => String(m.content)).join('\n');
    expect(system).toContain('You are Fitzy, a supportive training coach inside FitCircle. You are not a medical professional.');
    expect(system).toContain('CATALOG');
    expect(system).toContain('PLAN REQUIREMENTS');
    expect(calls[0]).toMatchObject({ maxOutputTokens: 2500, thinking: false });
    expect(calls[0].primary).toBe('anthropic/claude-sonnet-5.5');
  });

  it('invalid attempt 1 → retry lists the problems → valid', async () => {
    const bad = JSON.stringify({ ...VALID_PLAN, days: VALID_PLAN.days.slice(0, 1) });
    const { gen, calls } = scripted(bad, VALID_PLAN_JSON);
    const res = await generatePlan({ ...base, generate: gen });
    expect(res).toMatchObject({ fallback: false, attempts: 2 });
    const retryMsg = calls[1].messages.at(-1)!.content;
    expect(retryMsg.startsWith(RETRY_PREFIX)).toBe(true);
    expect(retryMsg).toContain('V06_DAY_COUNT');
    expect(calls[1].messages.at(-2)).toEqual({ role: 'assistant', content: bad });
  });

  it('still invalid / errors → fallback template with fixed rationale; request ignored', async () => {
    const { gen } = scripted('not json', new Error('gateway down'));
    const res = await generatePlan({ ...base, generate: gen, request: 'give me 10 exercises' });
    expect(res.fallback).toBe(true);
    expect(res.fallbackKey).toBe('full_body_3x');
    expect(res.rationale).toBe("Here's a proven plan that fits your schedule and equipment.");
    expect(res.errors[0].code).toBe('V01_SCHEMA');
  });

  it('clearance line is appended for pregnancy / needs_clearance / medical requests', async () => {
    const { gen } = scripted(VALID_PLAN_JSON);
    const res = await generatePlan({ ...base, ctx: planCtx({ experience: 'beginner', needs_clearance: true }), generate: gen });
    expect(res.rationale).toContain(CLEARANCE_SENTENCE);
    expect(withClearance('Talk to your doctor first.', true)).toBe('Talk to your doctor first.');
  });

  it('text repair drops number+unit sentences and over-long names before validation', () => {
    const j = repairTexts({ name: '4 Day Plan 60 min', rationale: 'Built for you. Each session is 45 minutes long.', days: [{ name: '3 sets day', exercises: [] }] }) as any;
    expect(j.name).toBe('Your Fitzy plan');
    expect(j.rationale).toBe('Built for you.');
    expect(j.days[0].name).toBe('Day A');
  });
});

// ---------------------------------------------------------------- ops

function idBuild(): PlanBuild {
  const b = outputToBuild(proposePlanOutputSchema.parse(VALID_PLAN), catalog, planCtx()).build;
  return { ...b, days: b.days.map((d, i) => ({ ...d, id: uuidFor(`d${i}`), exercises: d.exercises.map((e, j) => ({ ...e, id: uuidFor(`d${i}e${j}`) })) })) };
}

describe('edit ops (§8.3 → §8.6) and re-validation', () => {
  it('maps refs to ids and numbers from the engine; applies them', () => {
    const b = idBuild();
    const refs = planRefs(b);
    expect([...refs.exerciseByRef.keys()].slice(0, 3)).toEqual(['e1', 'e2', 'e3']);
    const mapped = mapEditOps(
      { reply: 'ok', ops: [
        { op: 'swap', ref: 'e3', to: 'dumbbell-row' },
        { op: 'add', day: 'd2', after: 'e6', exercise: 'face-pull', rep_range: 'hypertrophy', volume: 'low', main: false },
        { op: 'remove', ref: 'e8' },
        { op: 'rename_day', day: 'd1', name: 'Upper' },
        { op: 'volume', ref: 'e1', volume: 'high' },
      ] },
      b, refs, catalog, planCtx()
    );
    expect(mapped.errors).toEqual([]);
    const add = mapped.ops.find((o) => o.op === 'add_exercise')!;
    expect(add).toMatchObject({ plan_day_id: uuidFor('d1'), position: 2, target_sets: 2, target_rir: 1, is_main: false });
    const applied = applyOps(b, mapped.ops, catalog.byId);
    expect(applied.missing).toEqual([]);
    expect(applied.build.days[0].name).toBe('Upper');
    expect(applied.build.days[0].exercises[0].target_sets).toBe(4);
    expect(applied.build.days[0].exercises[2].exercise.slug).toBe('dumbbell-row');
    expect(applied.build.days[0].exercises[2].substituted_from?.slug).toBe('seated-cable-row');
    expect(applied.build.days[1].exercises.map((e) => e.exercise.slug)).toContain('face-pull');
    expect(applied.structural).toBe(true);
    expect(revalidate(b, applied, planCtx())).toEqual([]);
  });

  it('V14: unknown refs / slugs / unavailable exercises', () => {
    const b = idBuild();
    const m = mapEditOps({ reply: 'x', ops: [{ op: 'swap', ref: 'e99', to: 'dumbbell-row' }, { op: 'swap', ref: 'e1', to: 'made-up' }, { op: 'swap', ref: 'e1', to: 'leg-press' }] }, b, planRefs(b), catalog, planCtx({ limitations: ['knee'] }));
    expect(m.ops).toEqual([]);
    expect(m.errors.map((e) => e.code)).toEqual(['V14_REFS', 'V14_REFS', 'V14_REFS']);
  });

  it('no-regression rule: only violations the change creates count; missing targets are reported', () => {
    const b = idBuild();
    const removeAll = b.days[0].exercises.slice(1).map((e) => ({ op: 'remove_exercise' as const, plan_exercise_id: e.id! }));
    const applied = applyOps(b, removeAll, catalog.byId);
    expect(revalidate(b, applied, planCtx()).map((e) => e.code)).toContain('V07_EXERCISES_PER_DAY');
    expect(applyOps(b, [{ op: 'add_sets', plan_exercise_id: uuidFor('gone'), delta: 2 }], catalog.byId).missing).toEqual([uuidFor('gone')]);
  });

  it('buildToWrite round-trips ids and fields (PlanWrite camelCase)', () => {
    const w = buildToWrite(idBuild(), { keepIds: true, activate: false });
    expect(w.days[0]).toMatchObject({ id: uuidFor('d0'), name: 'Day A' });
    expect(w.days[0].exercises[0]).toMatchObject({ id: uuidFor('d0e0'), exerciseId: bySlug('barbell-back-squat').id, targetSets: 3, isMain: true });
    expect(buildToOutput(idBuild(), 'Why').days[0].exercises[0]).toMatchObject({ exercise: 'barbell-back-squat', main: true, rep_range: 'hypertrophy', volume: 'normal' });
  });
});

// ---------------------------------------------------------------- weekly proposals

const HEALTHY = { chest: 11, quads: 11, lats: 10, upper_back: 10, hamstrings: 10, glutes: 12 };
function weekly(over: Partial<WeeklyInputs> = {}): WeeklyInputs {
  const b = idBuild();
  return {
    build: b,
    plan: { week_number: 3, block_weeks: 6 },
    ctx: planCtx(),
    catalog,
    progress: new Map(),
    adherence: { thisWeek: { done: 3, planned: 3 }, lastWeek: { done: 3, planned: 3 } },
    volume: { thisWeek: HEALTHY, lastWeek: HEALTHY, planned: HEALTHY },
    today: '2026-12-06',
    nextMonday: '2026-12-07',
    blocked: new Set(),
    pendingCount: 0,
    ...over,
  };
}

describe('weekly proposals (§6.11)', () => {
  it('nothing to propose for a healthy week', () => {
    expect(weeklyCandidates(weekly())).toEqual([]);
  });

  it('P1 deload when two mains stalled (rationale names them)', () => {
    const b = idBuild();
    const progress = new Map([
      [bySlug('barbell-back-squat').id, { stall_count: 2, top_of_range_streak: 0, last_deload_at: null }],
      [bySlug('barbell-bench-press').id, { stall_count: 3, top_of_range_streak: 0, last_deload_at: null }],
    ]);
    const [c] = weeklyCandidates(weekly({ build: b, progress }));
    expect(c).toMatchObject({ kind: 'deload_week', title: 'Take a lighter week', ops: [{ op: 'deload_week', week_of: '2026-12-07' }] });
    expect(c.rationale).toBe('Barbell Back Squat and Barbell Bench Press have stalled. A lighter week helps you come back stronger.');
  });

  it('P2 reduce days after two low-adherence weeks (replace_plan with the n−1 fallback)', () => {
    const [c] = weeklyCandidates(weekly({ adherence: { thisWeek: { done: 1, planned: 3 }, lastWeek: { done: 1, planned: 3 } } }));
    expect(c.kind).toBe('reduce_days');
    expect(c.title).toBe('Switch to a 2-day plan?');
    expect(c.rationale).toBe('You trained 2 of 6 days for two weeks. A plan that fits your week beats a perfect one.');
    expect(c.ops[0].op).toBe('replace_plan');
  });

  it('P4 add sets to the under-trained muscle; respects blocked keys and the pending cap', () => {
    const low = { ...HEALTHY, chest: 4 };
    const inputs = weekly({ volume: { thisWeek: low, lastWeek: low, planned: { ...low } } });
    const [c] = weeklyCandidates(inputs);
    expect(c).toMatchObject({ kind: 'add_sets', target: 'chest' });
    expect(c.title).toMatch(/^Add 2 sets of .+ on Day [ABC]$/);
    expect(c.rationale).toBe('Chest got 4 hard sets last week; your range is 10 to 16.');
    expect(weeklyCandidates({ ...inputs, blocked: new Set(['add_sets:chest']) })).toEqual([]);
    expect(weeklyCandidates({ ...inputs, pendingCount: 3 })).toEqual([]);
  });

  it('P6 new block rotates accessories within their group and restarts next Monday', () => {
    const [c] = weeklyCandidates(weekly({ plan: { week_number: 7, block_weeks: 6 } }));
    expect(c.kind).toBe('new_block');
    expect(c.ops.at(-1)).toEqual({ op: 'set_started_on', date: '2026-12-07' });
    for (const op of c.ops.filter((o) => o.op === 'swap_exercise')) {
      const from = catalog.byId.get((op as any).from_exercise_id)!;
      const to = catalog.byId.get((op as any).to_exercise_id)!;
      expect(to.substitution_group).toBe(from.substitution_group);
    }
  });
});

// ---------------------------------------------------------------- context / explain / short texts

describe('training context (§8.2)', () => {
  const facts: TrainingFacts = {
    today: '2026-12-07',
    unit: 'kg',
    profile: { goal: 'build_muscle', experience: 'beginner', days_per_week: 3, schedule_mode: 'rotation', session_minutes: 45, equipment_key: 'home', equipment: ['dumbbell', 'bench', 'band'], limitations: ['knee'], needs_clearance: false },
    plan: { name: 'Home Dumbbell 3x', template_key: 'home_dumbbell_3x', week_number: 3, block_weeks: 6, next_day_ref: 'd2', next_day_name: 'Day B', days: [{ ref: 'd1', name: 'Day A', exercises: [{ ref: 'e1', slug: 'goblet-squat', main: true, target_sets: 3, rep_min: 8, rep_max: 12, target_seconds: null }, { ref: 'e2', slug: 'plank', main: false, target_sets: 2, rep_min: null, rep_max: null, target_seconds: 30 }] }] },
    adherence: { done: 9, planned: 12, last_session: '2026-12-05' },
    main_lifts: [{ slug: 'goblet-squat', sessions: [{ weight: 24, reps: 12, seconds: null, effort: 'solid' }, { weight: 22, reps: 12, seconds: null, effort: 'easy' }] }],
    stalled: [{ slug: 'dumbbell-bench-press', sessions: 2 }],
    prs: [{ slug: 'goblet-squat', kind: 'weight', value: 24 }],
    volume: { band: [8, 12], muscles: [{ muscle: 'quads', hard_sets: 6, status: 'under' }, { muscle: 'chest', hard_sets: 9, status: 'in_band' }] },
    pain: [{ slug: 'reverse-lunge', date: '2026-12-03' }],
  };
  it('renders the spec block', () => {
    const text = renderTrainingContext(facts);
    expect(text).toContain('TRAINING CONTEXT (2026-12-07, units: kg)');
    expect(text).toContain('equipment(home): dumbbell, bench, band');
    expect(text).toContain('active plan: "Home Dumbbell 3x" (template home_dumbbell_3x), week 3 of 6, next day d2');
    expect(text).toContain('d1 "Day A": e1 goblet-squat main 3 sets 8-12 | e2 plank 2 sets 30s');
    expect(text).toContain('adherence (last 4 weeks): 9 of 12 planned sessions; last session 2026-12-05');
    expect(text).toContain('goblet-squat 24x12 solid | 22x12 easy');
    expect(text).toContain('stalled: dumbbell-bench-press (2 sessions without progress)');
    expect(text).toContain('weekly hard sets vs band 8-12 (last week): quads 6 under, chest 9 ok');
    expect(text).toContain('pain flagged on reverse-lunge on 2026-12-03');
    expect(text.length).toBeLessThan(4000);
  });
  it('chat version is 4 lines and null without a profile', () => {
    expect(renderChatTrainingLines(facts)!.split('\n')).toHaveLength(4);
    expect(renderChatTrainingLines({ ...facts, profile: null })).toBeNull();
  });
});

describe('explain + short texts (§3.13, §8.7)', () => {
  it('catalog explain is the exercise content, sectioned', () => {
    const row = { ...bySlug('goblet-squat'), cues: ['Chest up'], safety: ['Stop if it hurts'], variations: { easier: ['bodyweight-squat'], harder: [] } };
    const res = catalogExplain(row, catalog);
    expect(res.source).toBe('catalog');
    expect(res.text).toBe('Goblet Squat works your quads and glutes, with help from your adductors and abs.');
    expect(res.sections.map((s) => s.title)).toEqual(['Steps', 'Form cues', 'Safety', 'Easier options']);
  });
  it('engine explain', () => {
    expect(engineExplain(null).text).toBe(NO_DECISION_TEXT);
    expect(engineExplain({ reason: 'increase', from_kg: 60, to_kg: 62.5, log_id: 'x', before: null })).toEqual({ text: 'You hit your targets last time, so the weight goes up.', sections: [], source: 'engine' });
  });
  it('validateShortText: digits, length, sentences, emoji, guard', () => {
    const o = { maxChars: 220, maxSentences: 2, noDigits: true };
    expect(validateShortText('Great session. Keep it up.', o)).toBe('Great session. Keep it up.');
    expect(validateShortText('You did 3 sets.', o)).toBeNull();
    expect(validateShortText('One. Two. Three.', o)).toBeNull();
    expect(validateShortText('Nice 💪', o)).toBeNull();
    expect(validateShortText('Great, that burns calories.', o)).toBeNull();
    expect(validateShortText('x'.repeat(221), o)).toBeNull();
  });
});

describe('Fitzy chat: workout actions only for workouts@1 (§3.12.9)', () => {
  it('drops workout actions unless allowed', () => {
    const meta = '{"suggestions":[],"actions":[{"type":"start_workout","label":"Start workout"},{"type":"log_meal","label":"Log a meal"}]}';
    expect(resolveMetaForTest(meta, false)).toEqual(['log_meal']);
    expect(resolveMetaForTest(meta, true)).toEqual(['start_workout', 'log_meal']);
  });
});
