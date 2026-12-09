import { describe, expect, it } from 'vitest';

import { gapDays, prescribeDay, prescribeExercise, type PrescribeInput } from '../prescription';
import { evaluateExercise } from '../progression';

import { bench, dumbbellCurl, plan, plank, pushUp, assistedPullUp, sets, squat, state, durationSets } from './fixtures';

const TODAY = '2026-12-07';

function rx(over: Partial<PrescribeInput>) {
  return prescribeExercise({
    plan: plan(),
    exercise: squat,
    state: state({ working_weight_kg: 70, last_performed_at: '2026-12-04T18:00:00Z' }),
    unit: 'kg',
    today: TODAY,
    time_zone: 'America/New_York',
    progression_allowed: true,
    is_deload_week: false,
    ...over,
  });
}

describe('engine prescriptions (Pro, §6.7)', () => {
  it('uses the state weight and next target reps', () => {
    const p = rx({ state: state({ working_weight_kg: 62.5, next_target_reps: 10, last_decision: { reason: 'increase', from_kg: 60, to_kg: 62.5, log_id: 'l', before: null } }) });
    expect(p.load).toEqual({
      mode: 'engine',
      weight_kg: 62.5,
      display_unit: 'kg',
      display_weight: 62.5,
      reason: 'increase',
      reason_text: 'You hit your targets last time, so the weight goes up.',
      locked: false,
    });
    expect(p.sets).toHaveLength(3);
    expect(p.sets[0]).toEqual({
      set_number: 1,
      set_type: 'normal',
      target_reps: 10,
      target_weight_kg: 62.5,
      display_weight: 62.5,
      target_rir: 2,
      target_seconds: null,
    });
    expect(p.working_weight).toBe(62.5);
    expect(p.mode).toBe('double');
  });

  it('E12: W=70 → 21 days 62.5 gap_resume_10; 35 days 55 gap_resume_20; 100 days calibrate hint 50', () => {
    const at = (lastPerformed: string) => rx({ state: state({ working_weight_kg: 70, last_performed_at: lastPerformed }) });
    const g10 = at('2026-11-16T18:00:00Z');
    expect(g10.load).toMatchObject({ mode: 'engine', weight_kg: 62.5, reason: 'gap_resume_10' });
    expect(g10.load.reason_text).toBe('Welcome back. Starting a little lighter after the break.');
    const g20 = at('2026-11-02T18:00:00Z');
    expect(g20.load).toMatchObject({ mode: 'engine', weight_kg: 55, reason: 'gap_resume_20' });
    const recal = at('2026-08-29T18:00:00Z');
    expect(recal.load).toMatchObject({ mode: 'calibrate', weight_kg: 50, display_weight: 50, reason: 'recalibrate_gap' });
    expect(recal.sets.every((s) => s.target_weight_kg === null && s.target_reps === 10 && s.target_rir === 2)).toBe(true);
    expect(recal.working_weight).toBeNull();
  });

  it('gap boundaries: 13 days none, 14 → 10%, 28 → 20%, 90 → recalibrate', () => {
    expect(rx({ state: state({ working_weight_kg: 70, last_performed_at: '2026-11-24' }) }).load.reason).toBe('hold');
    expect(rx({ state: state({ working_weight_kg: 70, last_performed_at: '2026-11-23' }) }).load.reason).toBe('gap_resume_10');
    expect(rx({ state: state({ working_weight_kg: 70, last_performed_at: '2026-11-09' }) }).load.reason).toBe('gap_resume_20');
    expect(rx({ state: state({ working_weight_kg: 70, last_performed_at: '2026-09-08' }) }).load.reason).toBe('recalibrate_gap');
  });

  it('gap uses the local date of last_performed_at', () => {
    // 2026-11-24T02:00Z is still 2026-11-23 in New York → 14 days
    expect(gapDays({ last_performed_at: '2026-11-24T02:00:00Z' }, TODAY, 'America/New_York')).toBe(14);
    expect(gapDays({ last_performed_at: '2026-11-24T02:00:00Z' }, TODAY, 'UTC')).toBe(13);
    expect(gapDays({ last_performed_at: null }, TODAY, 'UTC')).toBeNull();
  });

  it('E18: Pro deload week, plan 4×5–8, W=100 → 90 × 2 sets, RIR 3, planned_deload', () => {
    const p = rx({
      plan: plan({ target_sets: 4, rep_min: 5, rep_max: 8 }),
      state: state({ working_weight_kg: 100, rep_min: 5, rep_max: 8, next_target_reps: 6, rep_scheme: '5-8' }),
      is_deload_week: true,
    });
    expect(p.load).toMatchObject({ mode: 'engine', weight_kg: 90, reason: 'planned_deload' });
    expect(p.load.reason_text).toBe('Deload week: lighter and fewer sets to recover.');
    expect(p.target_sets).toBe(2);
    expect(p.target_rir).toBe(3);
    expect(p.sets).toHaveLength(2);
    expect(p.sets.every((s) => s.target_rir === 3 && s.target_weight_kg === 90)).toBe(true);
  });

  it('gap and deload do not stack: the lower load wins, sets/RIR still change', () => {
    const p = rx({
      plan: plan({ target_sets: 4 }),
      state: state({ working_weight_kg: 100, last_performed_at: '2026-11-02' }),
      is_deload_week: true,
    });
    expect(p.load).toMatchObject({ weight_kg: 80, reason: 'gap_resume_20' });
    expect(p.target_sets).toBe(2);
    expect(p.target_rir).toBe(3);
  });

  it('calibration display when no state and no seed (§5.4)', () => {
    const p = rx({ state: null });
    expect(p.load).toEqual({
      mode: 'calibrate',
      weight_kg: null,
      display_unit: 'kg',
      display_weight: null,
      reason: 'calibrate',
      reason_text: 'Find a weight you can lift 10 times with about 2 reps left.',
      locked: false,
    });
    expect(p.sets.map((s) => [s.target_reps, s.target_weight_kg, s.target_rir])).toEqual([
      [10, null, 2],
      [10, null, 2],
      [10, null, 2],
    ]);
  });

  it('E15: seed from history best 100×5, scheme 6–8 → 90 seed_history', () => {
    const p = rx({
      plan: plan({ rep_min: 6, rep_max: 8 }),
      state: null,
      seed: { recent_session: { date: '2026-11-20', sets: sets(100, [5, 4]) } },
    });
    expect(p.load).toMatchObject({ mode: 'engine', weight_kg: 90, reason: 'seed_history', reason_text: 'Based on your recent sessions.' });
    expect(p.sets[0].target_reps).toBe(6);
  });

  it('seed from another scheme state (preferred over sessions) and ignores stale seeds', () => {
    const p = rx({
      plan: plan({ rep_min: 6, rep_max: 8 }),
      state: null,
      seed: {
        other_states: [
          { e1rm_kg: 200, last_performed_at: '2026-06-01T10:00:00Z' }, // > 90 days
          { e1rm_kg: 116.67, last_performed_at: '2026-11-30T10:00:00Z' },
        ],
        recent_session: { date: '2026-12-01', sets: sets(50, [5]) },
      },
    });
    expect(p.load).toMatchObject({ weight_kg: 90, reason: 'seed_history' });
    const stale = rx({ state: null, seed: { recent_session: { date: '2026-08-01', sets: sets(100, [5]) } } });
    expect(stale.load.mode).toBe('calibrate');
    const onlyHighReps = rx({ state: null, seed: { recent_session: { date: '2026-12-01', sets: sets(50, [15]) } } });
    expect(onlyHighReps.load.mode).toBe('calibrate');
  });

  it('linear targets rep_min; amrap last set targets rep_min', () => {
    const p = rx({
      plan: plan({ target_sets: 5, rep_min: 5, rep_max: 5, progression_rule: 'linear', set_type_defaults: { last_set: 'amrap' } }),
      state: state({ mode: 'linear', rep_scheme: '5-5', rep_min: 5, rep_max: 5, working_weight_kg: 60, next_target_reps: 5 }),
    });
    expect(p.mode).toBe('linear');
    expect(p.sets.map((s) => s.set_type)).toEqual(['normal', 'normal', 'normal', 'normal', 'amrap']);
    expect(p.sets.every((s) => s.target_reps === 5)).toBe(true);
  });

  it('double after linear fallback uses the widened state range', () => {
    const p = rx({
      plan: plan({ target_sets: 5, rep_min: 5, rep_max: 5, progression_rule: 'linear' }),
      state: state({ mode: 'double', rep_scheme: '5-5', rep_min: 5, rep_max: 8, working_weight_kg: 65, next_target_reps: 6 }),
    });
    expect(p.mode).toBe('double');
    expect(p.rep_min).toBe(5);
    expect(p.rep_max).toBe(8);
    expect(p.sets[0].target_reps).toBe(6);
  });

  it('lb users get display values on the lb grid', () => {
    const p = rx({ unit: 'lb', state: state({ working_weight_kg: 61.23 }) });
    expect(p.load).toMatchObject({ display_unit: 'lb', display_weight: 135, weight_kg: 61.23 });
  });

  it('E13 end-to-end: evaluate then prescribe in lb', () => {
    const ev = evaluateExercise({
      plan: plan(),
      exercise: bench,
      state: state({ working_weight_kg: 61.23 }),
      sets: sets(61.23, [12, 12, 12]),
      effort: 'solid',
      unit: 'lb',
      log_id: 'l',
      performed_at: '2026-12-06T18:00:00Z',
      today: '2026-12-06',
    });
    const p = rx({ exercise: bench, unit: 'lb', state: ev.state });
    expect(p.load).toMatchObject({ display_weight: 140, weight_kg: 63.5, reason: 'increase' });
    expect(p.sets[0].target_reps).toBe(8);
  });

  it('reps mode: no load, next target reps, suggest variation passthrough', () => {
    const variation = { id: 'v', slug: 'decline-push-up' };
    const p = rx({
      exercise: pushUp,
      plan: plan({ rep_min: 8, rep_max: 15, progression_rule: 'reps' }),
      state: state({
        mode: 'reps',
        rep_scheme: 'reps:8-15',
        working_weight_kg: null,
        rep_max: 15,
        next_target_reps: 15,
        last_decision: { reason: 'reps_top_variation', from_kg: null, to_kg: null, log_id: 'l', before: null },
      }),
      harder_variation: variation,
    });
    expect(p.load).toMatchObject({ mode: 'none', weight_kg: null, reason: 'reps_top_variation', locked: false });
    expect(p.suggest_variation).toEqual(variation);
    expect(p.sets.every((s) => s.target_reps === 15 && s.target_weight_kg === null)).toBe(true);
  });

  it('duration mode: next target seconds', () => {
    const p = rx({
      exercise: plank,
      plan: plan({ rep_min: null, rep_max: null, target_seconds: 30, progression_rule: 'duration' }),
      state: state({ mode: 'duration', rep_scheme: 'dur', working_weight_kg: null, next_target_seconds: 35 }),
    });
    expect(p.target_seconds).toBe(35);
    expect(p.sets.every((s) => s.target_seconds === 35 && s.target_reps === null)).toBe(true);
    const first = rx({ exercise: plank, plan: plan({ rep_min: null, rep_max: null, target_seconds: 30, progression_rule: 'duration' }), state: null });
    expect(first.sets[0].target_seconds).toBe(30);
    expect(first.load.reason).toBeNull();
  });

  it('assisted: first time calibrates (no epley seed); gaps keep the assistance', () => {
    const p = plan({ rep_min: 6, rep_max: 10, progression_rule: 'assisted' });
    const first = rx({ exercise: assistedPullUp, plan: p, state: null, seed: { recent_session: { date: '2026-12-01', sets: sets(30, [8]) } } });
    expect(first.load.mode).toBe('calibrate');
    const gap = rx({ exercise: assistedPullUp, plan: p, state: state({ mode: 'assisted', working_weight_kg: 30, last_performed_at: '2026-11-02' }) });
    expect(gap.load).toMatchObject({ mode: 'engine', weight_kg: 30 });
  });

  it('pain last time → caution', () => {
    const p = rx({ last_time: { sets: sets(70, [8, 8], { pain_flag: true }) } });
    expect(p.caution).toEqual({ kind: 'pain_recent', text: 'You flagged discomfort here last time. Go lighter or swap.' });
    expect(rx({ last_time: { sets: sets(70, [8]), ended_reason: 'pain' } }).caution?.kind).toBe('pain_recent');
    expect(rx({ last_time: { sets: sets(70, [8]) } }).caution).toBeNull();
  });
});

describe('free prescriptions (§6.7 step 6)', () => {
  it('last_time weight, locked when an engine state exists, reps as a range, no deload/gap', () => {
    const p = rx({
      progression_allowed: false,
      is_deload_week: true,
      state: state({ working_weight_kg: 70, last_performed_at: '2026-08-01' }),
      last_time: {
        sets: [
          ...sets(60, [10]),
          { ...sets(65, [8])[0], set_number: 2 },
          { set_number: 3, set_type: 'drop', reps: 12, weight_kg: 80, is_completed: true },
        ],
      },
    });
    expect(p.load).toEqual({
      mode: 'last_time',
      weight_kg: 65,
      display_unit: 'kg',
      display_weight: 65,
      reason: null,
      reason_text: null,
      locked: true,
    });
    expect(p.target_sets).toBe(3);
    expect(p.rep_min).toBe(8);
    expect(p.rep_max).toBe(12);
    expect(p.sets.every((s) => s.target_reps === null && s.target_weight_kg === 65)).toBe(true);
    expect(p.working_weight).toBe(65);
  });

  it('no last time → calibrate; not locked without state', () => {
    const p = rx({ progression_allowed: false, state: null, last_time: null });
    expect(p.load).toMatchObject({ mode: 'calibrate', weight_kg: null, locked: false });
    expect(p.sets[0].target_reps).toBe(10);
  });

  it('fixed rep target (5×5) is shown as a number', () => {
    const p = rx({
      progression_allowed: false,
      state: null,
      plan: plan({ target_sets: 5, rep_min: 5, rep_max: 5, progression_rule: 'linear' }),
      last_time: { sets: sets(60, [5, 5]) },
    });
    expect(p.sets.every((s) => s.target_reps === 5)).toBe(true);
  });

  it('reps / duration for free users: no numbers beyond the plan, locked when state exists', () => {
    const reps = rx({
      progression_allowed: false,
      exercise: pushUp,
      plan: plan({ rep_min: 8, rep_max: 15, progression_rule: 'reps' }),
      state: state({ mode: 'reps', working_weight_kg: null, next_target_reps: 13 }),
    });
    expect(reps.load).toMatchObject({ mode: 'none', locked: true });
    expect(reps.sets.every((s) => s.target_reps === null)).toBe(true);
    const dur = rx({
      progression_allowed: false,
      exercise: plank,
      plan: plan({ rep_min: null, rep_max: null, target_seconds: 30, progression_rule: 'duration' }),
      state: null,
      last_time: { sets: durationSets([40]) },
    });
    expect(dur.load).toMatchObject({ mode: 'none', locked: false });
    expect(dur.sets[0].target_seconds).toBe(30);
  });
});

describe('prescribeDay warm-ups (§6.8)', () => {
  const base = {
    plan: plan(),
    unit: 'kg' as const,
    today: TODAY,
    time_zone: 'UTC',
    progression_allowed: true,
    is_deload_week: false,
  };

  it('adds the ramp to the first compound weighted exercise and numbers sets', () => {
    const day = prescribeDay([
      { ...base, exercise: squat, state: state({ working_weight_kg: 100, last_performed_at: '2026-12-04' }) },
      { ...base, exercise: bench, state: state({ working_weight_kg: 80, last_performed_at: '2026-12-04' }) },
    ]);
    expect(day[0].sets.map((s) => [s.set_number, s.set_type, s.target_weight_kg, s.target_reps])).toEqual([
      [1, 'warmup', 40, 5],
      [2, 'warmup', 60, 3],
      [3, 'warmup', 80, 2],
      [4, 'normal', 100, 8],
      [5, 'normal', 100, 8],
      [6, 'normal', 100, 8],
    ]);
    expect(day[0].sets[0].target_rir).toBeNull();
    expect(day[1].sets.every((s) => s.set_type === 'normal')).toBe(true);
  });

  it('skips exercises without a known weight (calibrate) and isolation lifts', () => {
    const day = prescribeDay([
      { ...base, exercise: dumbbellCurl, state: state({ working_weight_kg: 12, last_performed_at: '2026-12-04' }) },
      { ...base, exercise: squat, state: null },
      { ...base, exercise: bench, state: state({ working_weight_kg: 50, last_performed_at: '2026-12-04' }) },
    ]);
    expect(day[0].sets.some((s) => s.set_type === 'warmup')).toBe(false);
    expect(day[1].sets.some((s) => s.set_type === 'warmup')).toBe(false);
    expect(day[2].sets.filter((s) => s.set_type === 'warmup').map((s) => [s.target_weight_kg, s.target_reps])).toEqual([
      [20, 5],
      [30, 3],
      [40, 2],
    ]);
  });

  it('free users get warm-ups from last time; lb grid', () => {
    const day = prescribeDay([
      {
        ...base,
        unit: 'lb',
        progression_allowed: false,
        exercise: squat,
        state: null,
        last_time: { sets: sets(102.06, [5]) }, // 225 lb
      },
    ]);
    const warm = day[0].sets.filter((s) => s.set_type === 'warmup');
    expect(warm.map((s) => s.display_weight)).toEqual([90, 135, 180]);
    expect(warm.map((s) => s.target_weight_kg)).toEqual([40.82, 61.23, 81.65]);
  });

  it('allow_warmup=false moves the ramp to the next eligible exercise', () => {
    const day = prescribeDay([
      { ...base, exercise: squat, allow_warmup: false, state: state({ working_weight_kg: 100, last_performed_at: '2026-12-04' }) },
      { ...base, exercise: bench, state: state({ working_weight_kg: 22.5, last_performed_at: '2026-12-04' }) },
    ]);
    expect(day[0].sets.some((s) => s.set_type === 'warmup')).toBe(false);
    expect(day[1].sets[0]).toMatchObject({ set_type: 'warmup', target_weight_kg: 20, target_reps: 8 });
  });
});
