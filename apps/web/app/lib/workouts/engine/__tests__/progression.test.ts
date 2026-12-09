import { describe, expect, it } from 'vitest';

import { calibrationReps, effectiveRir, epley, fromE1rm, workingSets } from '../e1rm';
import { deloadSetCount, evaluateExercise, resolveMode, type EvaluateInput } from '../progression';
import type { PerformedSet, ProgressState } from '../types';

import {
  assistedPullUp,
  bench,
  deadlift,
  dumbbellCurl,
  dumbbellPress,
  durationSets,
  plan,
  plank,
  pushUp,
  sets,
  squat,
  state,
} from './fixtures';

const TODAY = '2026-12-07';
const AT = '2026-12-07T18:30:00Z';

function run(over: Partial<EvaluateInput>) {
  return evaluateExercise({
    plan: plan(),
    exercise: bench,
    state: state(),
    sets: [],
    effort: null,
    ended_reason: null,
    unit: 'kg',
    log_id: 'log-1',
    performed_at: AT,
    today: TODAY,
    ...over,
  });
}

describe('e1RM helpers (§6.3)', () => {
  it('epley is capped at 10 reps', () => {
    expect(epley(100, 1)).toBe(100);
    expect(epley(100, 5)).toBeCloseTo(116.667, 3);
    expect(epley(70, 8)).toBeCloseTo(88.667, 3);
    expect(epley(100, 10)).toBeCloseTo(133.333, 3);
    expect(epley(100, 11)).toBeNull();
    expect(epley(100, 0)).toBeNull();
    expect(epley(0, 5)).toBeNull();
    expect(epley(null, 5)).toBeNull();
  });

  it('calibrationReps rounds the midpoint half up', () => {
    expect(calibrationReps(8, 12)).toBe(10);
    expect(calibrationReps(6, 8)).toBe(7);
    expect(calibrationReps(8, 10)).toBe(9);
    expect(calibrationReps(5, 8)).toBe(7); // 6.5 → 7
    expect(calibrationReps(5, 5)).toBe(5);
  });

  it('fromE1rm targets repMin + 2 reps in reserve', () => {
    expect(fromE1rm(88.6667, 8, 2.5, 20)).toBe(65); // E14
    expect(fromE1rm(116.6667, 6, 2.5, 20)).toBe(90); // E15
    expect(fromE1rm(10, 8, 2.5, 20)).toBe(20); // floor at base
  });

  it('working sets exclude warm-ups, drop sets and incomplete sets, ordered by set_number', () => {
    const s: PerformedSet[] = [
      { set_number: 3, set_type: 'failure', reps: 6, weight_kg: 60, is_completed: true },
      { set_number: 1, set_type: 'warmup', reps: 5, weight_kg: 20, is_completed: true },
      { set_number: 2, set_type: 'normal', reps: 8, weight_kg: 60, is_completed: true },
      { set_number: 4, set_type: 'drop', reps: 10, weight_kg: 40, is_completed: true },
      { set_number: 5, set_type: 'amrap', reps: 12, weight_kg: 60, is_completed: true },
      { set_number: 6, set_type: 'normal', reps: 8, weight_kg: 60, is_completed: false },
    ];
    expect(workingSets(s).map((x) => x.set_number)).toEqual([2, 3, 5]);
  });

  it('effective RIR: effort first, else 10 − max RPE clamped, else 1.5', () => {
    expect(effectiveRir('easy', [])).toBe(3);
    expect(effectiveRir('solid', [])).toBe(1.5);
    expect(effectiveRir('max', [])).toBe(0);
    expect(effectiveRir(null, sets(60, [8, 8], { rpe: 8 }))).toBe(2);
    expect(effectiveRir(null, [...sets(60, [8], { rpe: 7 }), ...sets(60, [8], { rpe: 9.5 })])).toBe(0.5);
    expect(effectiveRir(null, sets(60, [8], { rpe: 4 }))).toBe(5);
    expect(effectiveRir(null, sets(60, [8], { rpe: 10 }))).toBe(0);
    expect(effectiveRir(null, sets(60, [8]))).toBe(1.5);
  });

  it('deload set count = max(2, ceil(n / 2))', () => {
    expect(deloadSetCount(4)).toBe(2);
    expect(deloadSetCount(5)).toBe(3);
    expect(deloadSetCount(3)).toBe(2);
    expect(deloadSetCount(2)).toBe(2);
  });
});

describe('double progression — spec vectors (§6.14)', () => {
  it('E1: 12/12/12 solid at 60 → 62.5 increase, next reps 8, stall 0', () => {
    const r = run({ sets: sets(60, [12, 12, 12]), effort: 'solid', state: state({ stall_count: 1, next_target_reps: 12 }) });
    expect(r.reason).toBe('increase');
    expect(r.state!.working_weight_kg).toBe(62.5);
    expect(r.state!.next_target_reps).toBe(8);
    expect(r.state!.stall_count).toBe(0);
    expect(r.state!.best_total_reps_at_weight).toBeNull();
    expect(r.from_kg).toBe(60);
    expect(r.to_kg).toBe(62.5);
  });

  it('E2: same, effort easy → 65 increase_double', () => {
    const r = run({ sets: sets(60, [12, 12, 12]), effort: 'easy' });
    expect(r.reason).toBe('increase_double');
    expect(r.state!.working_weight_kg).toBe(65);
  });

  it('E3: dumbbell 20, 15/15/15 easy → 22 cap_applied', () => {
    const r = run({
      exercise: dumbbellPress,
      plan: plan({ rep_min: 10, rep_max: 15 }),
      state: state({ working_weight_kg: 20, rep_scheme: '10-15', rep_min: 10, rep_max: 15 }),
      sets: sets(20, [15, 15, 15]),
      effort: 'easy',
    });
    expect(r.reason).toBe('cap_applied');
    expect(r.state!.working_weight_kg).toBe(22);
  });

  it('E4: 9/7/6 effort max → 57.5 reduce_max_effort, stall 1', () => {
    const r = run({ sets: sets(60, [9, 7, 6]), effort: 'max' });
    expect(r.reason).toBe('reduce_max_effort');
    expect(r.state!.working_weight_kg).toBe(57.5);
    expect(r.state!.stall_count).toBe(1);
    expect(r.state!.best_total_reps_at_weight).toBeNull();
  });

  it('E5: 7/6/6 → 7/6/6 → 7/6/5 → 7/6/6 at 80 (6–8, solid) → stall_deload 72.5', () => {
    const p = plan({ rep_min: 6, rep_max: 8 });
    let st: ProgressState = state({ working_weight_kg: 80, rep_scheme: '6-8', rep_min: 6, rep_max: 8, next_target_reps: 6 });
    const step = (reps: number[], log: string) => {
      const r = run({ plan: p, exercise: squat, state: st, sets: sets(80, reps), effort: 'solid', log_id: log });
      st = r.state!;
      return r;
    };
    const r1 = step([7, 6, 6], 'l1');
    expect(r1.reason).toBe('hold');
    expect(st.stall_count).toBe(0);
    expect(st.best_total_reps_at_weight).toBe(19);
    expect(st.next_target_reps).toBe(7);

    const r2 = step([7, 6, 6], 'l2');
    expect(r2.reason).toBe('hold_no_progress');
    expect(st.stall_count).toBe(1);

    const r3 = step([7, 6, 5], 'l3');
    expect(r3.reason).toBe('hold_no_progress'); // belowMin
    expect(st.stall_count).toBe(2);
    expect(st.best_total_reps_at_weight).toBe(19);

    const r4 = step([7, 6, 6], 'l4');
    expect(r4.reason).toBe('stall_deload');
    expect(st.working_weight_kg).toBe(72.5);
    expect(st.stall_count).toBe(0);
    expect(st.best_total_reps_at_weight).toBeNull();
    expect(st.next_target_reps).toBe(6);
    expect(st.last_deload_at).toBe(TODAY);
  });

  it('E9: dumbbell 10, 15/15/15 solid → 12', () => {
    const r = run({
      exercise: dumbbellCurl,
      plan: plan({ rep_min: 10, rep_max: 15 }),
      state: state({ working_weight_kg: 10, rep_min: 10, rep_max: 15 }),
      sets: sets(10, [15, 15, 15]),
      effort: 'solid',
    });
    expect(r.reason).toBe('increase');
    expect(r.state!.working_weight_kg).toBe(12);
  });

  it('E13: lb user, stored 61.23 kg, 12/12/12 solid → 140 lb, stored 63.50 kg', () => {
    const r = run({ unit: 'lb', state: state({ working_weight_kg: 61.23 }), sets: sets(61.23, [12, 12, 12]), effort: 'solid' });
    expect(r.reason).toBe('increase');
    expect(r.state!.working_weight_kg).toBe(63.5);
  });

  it('E14: calibration 70×8, 70×8, 70×7 → e1rm 88.67, W 65', () => {
    const r = run({ state: null, sets: sets(70, [8, 8, 7]), effort: 'solid' });
    expect(r.evaluated).toBe(true);
    expect(r.reason).toBe('seed_history');
    expect(r.state!.calibrated).toBe(true);
    expect(r.state!.e1rm_kg).toBe(88.67);
    expect(r.state!.working_weight_kg).toBe(65);
    expect(r.state!.next_target_reps).toBe(8);
    expect(r.state!.stall_count).toBe(0);
    expect(r.state!.rep_scheme).toBe('8-12');
    expect(r.state!.mode).toBe('double');
    expect(r.from_kg).toBeNull();
    expect(r.state!.last_decision!.before).toBeNull();
  });

  it('E19: pain flag on any set → hold 60, pain_hold, stall unchanged', () => {
    const s = sets(60, [12, 12, 12]);
    s[1].pain_flag = true;
    const r = run({ sets: s, effort: 'easy', state: state({ stall_count: 2 }) });
    expect(r.reason).toBe('pain_hold');
    expect(r.state!.working_weight_kg).toBe(60);
    expect(r.state!.stall_count).toBe(2);
  });

  it('E19b: ended_reason pain → hold even without a set flag', () => {
    const r = run({ sets: sets(60, [12, 12, 12]), effort: 'easy', ended_reason: 'pain' });
    expect(r.reason).toBe('pain_hold');
    expect(r.state!.working_weight_kg).toBe(60);
  });

  it('E20: performed 65 although prescribed 62.5, 10/9/9 solid → anchors 65, hold, best 28, next 10', () => {
    const r = run({
      state: state({ working_weight_kg: 62.5, best_total_reps_at_weight: 33, stall_count: 1 }),
      sets: sets(65, [10, 9, 9]),
      effort: 'solid',
    });
    expect(r.reason).toBe('hold');
    expect(r.state!.working_weight_kg).toBe(65);
    expect(r.state!.best_total_reps_at_weight).toBe(28);
    expect(r.state!.next_target_reps).toBe(10);
    expect(r.state!.stall_count).toBe(0);
  });
});

describe('double progression — more rules', () => {
  it('D3: top of range but max effort → hold_max_effort, best kept', () => {
    const r = run({ sets: sets(60, [12, 12, 12]), effort: 'max', state: state({ best_total_reps_at_weight: 30, stall_count: 1 }) });
    expect(r.reason).toBe('hold_max_effort');
    expect(r.state!.working_weight_kg).toBe(60);
    expect(r.state!.best_total_reps_at_weight).toBe(36);
    expect(r.state!.stall_count).toBe(1);
    expect(r.state!.next_target_reps).toBe(12);
  });

  it('RPE autoregulation: RPE 10 everywhere acts like effort max', () => {
    const r = run({ sets: sets(60, [12, 12, 12], { rpe: 10 }) });
    expect(r.reason).toBe('hold_max_effort');
    const r2 = run({ sets: sets(60, [12, 12, 12], { rpe: 7 }) }); // RIR 3 → k = 2
    expect(r2.reason).toBe('increase_double');
    expect(r2.state!.working_weight_kg).toBe(65);
  });

  it('D1 then D5: a third stall from a max-effort miss deloads from Wp', () => {
    const r = run({ sets: sets(60, [9, 7, 6]), effort: 'max', state: state({ stall_count: 2 }) });
    expect(r.reason).toBe('stall_deload');
    expect(r.state!.working_weight_kg).toBe(55);
    expect(r.state!.stall_count).toBe(0);
    expect(r.state!.last_deload_at).toBe(TODAY);
  });

  it('hitTop needs |top| ≥ n sets at the heaviest load', () => {
    const s = [...sets(60, [12, 12]), { ...sets(57.5, [12])[0], set_number: 3, id: 'x' }];
    const r = run({ sets: s, effort: 'solid' });
    expect(r.reason).toBe('hold'); // only 2 sets at Wp
    expect(r.state!.next_target_reps).toBe(12);
  });

  it('warm-ups and drop sets are ignored', () => {
    const s: PerformedSet[] = [
      { set_number: 1, set_type: 'warmup', reps: 5, weight_kg: 20, is_completed: true },
      { set_number: 2, set_type: 'warmup', reps: 3, weight_kg: 40, is_completed: true },
      ...sets(60, [12, 12, 12]).map((x, i) => ({ ...x, set_number: i + 3 })),
      { set_number: 6, set_type: 'drop', reps: 4, weight_kg: 40, is_completed: true },
    ];
    const r = run({ sets: s, effort: 'solid' });
    expect(r.reason).toBe('increase');
    expect(r.state!.working_weight_kg).toBe(62.5);
  });

  it('deload-week session: n = deload set count', () => {
    const r = run({ plan: plan({ target_sets: 4 }), sets: sets(54, [12, 12]), effort: 'solid', is_deload_week: true, state: state({ working_weight_kg: 54 }) });
    expect(r.reason).toBe('increase');
    expect(r.state!.working_weight_kg).toBe(56.5);
  });

  it('stores e1rm from qualifying working sets only', () => {
    const r = run({ sets: sets(60, [12, 12, 12]), effort: 'solid', state: state({ e1rm_kg: 70 }) });
    expect(r.state!.e1rm_kg).toBe(70); // all sets > 10 reps → unchanged
    const r2 = run({ sets: sets(60, [10, 9, 9]), effort: 'solid' });
    expect(r2.state!.e1rm_kg).toBe(80);
  });

  it('records last_decision with the pre-evaluation snapshot', () => {
    const before = state({ last_decision: { reason: 'hold', from_kg: 60, to_kg: 60, log_id: 'old', before: null } });
    const r = run({ state: before, sets: sets(60, [12, 12, 12]), effort: 'solid' });
    const d = r.state!.last_decision!;
    expect(d).toMatchObject({ reason: 'increase', from_kg: 60, to_kg: 62.5, log_id: 'log-1' });
    expect(d.before).toMatchObject({ working_weight_kg: 60, last_decision: null });
    expect(r.state!.last_evaluated_log_id).toBe('log-1');
    expect(r.state!.last_performed_at).toBe(AT);
  });

  it('idempotency: re-finishing the same log restores `before` then re-evaluates', () => {
    const s0 = state();
    const first = run({ state: s0, sets: sets(60, [12, 12, 12]), effort: 'solid' });
    const replay = run({ state: first.state, sets: sets(60, [12, 12, 12]), effort: 'solid' });
    expect(replay.state).toEqual(first.state);
    // late finish with a different snapshot re-evaluates from the original state
    const late = run({ state: first.state, sets: sets(60, [10, 9, 9]), effort: 'solid' });
    expect(late.reason).toBe('hold');
    expect(late.state!.working_weight_kg).toBe(60);
    expect(late.state!.last_decision!.before).toMatchObject({ working_weight_kg: 60, last_evaluated_log_id: null });
  });

  it('idempotency for a calibration log: replay recalibrates from no state', () => {
    const first = run({ state: null, sets: sets(70, [8, 8, 7]) });
    const replay = run({ state: first.state, sets: sets(70, [8, 8, 7]) });
    expect(replay.state).toEqual(first.state);
  });

  it("D0': skipped or no working sets → state untouched", () => {
    const s0 = state();
    const skipped = run({ state: s0, sets: sets(60, [12, 12, 12]), ended_reason: 'skipped' });
    expect(skipped).toMatchObject({ evaluated: false, changed: false, reason: null });
    expect(skipped.state).toBe(s0);
    const empty = run({ state: s0, sets: [{ set_number: 1, set_type: 'warmup', reps: 5, weight_kg: 20, is_completed: true }] });
    expect(empty.evaluated).toBe(false);
    expect(empty.state).toBe(s0);
  });

  it("D0' on a replayed log reverts the earlier evaluation", () => {
    const s0 = state();
    const first = run({ state: s0, sets: sets(60, [12, 12, 12]), effort: 'solid' });
    const revert = run({ state: first.state, sets: [] });
    expect(revert.evaluated).toBe(false);
    expect(revert.changed).toBe(true);
    expect(revert.state).toMatchObject({ working_weight_kg: 60, last_evaluated_log_id: null });
  });

  it('rule none → no state', () => {
    const r = run({ plan: plan({ progression_rule: 'none' }), state: null, sets: sets(60, [10]) });
    expect(r).toMatchObject({ state: null, evaluated: false, changed: false });
  });

  it('calibration with only > 10-rep sets uses epley(max weight, 10)', () => {
    const r = run({ state: null, sets: sets(50, [15, 14, 12]) });
    // e = 50 × (1 + 10/30) = 66.67 → / (1 + 10/30) = 50 → rD 50
    expect(r.state!.e1rm_kg).toBe(66.67);
    expect(r.state!.working_weight_kg).toBe(50);
  });

  it('calibration in lb works on the lb grid', () => {
    const r = run({ unit: 'lb', state: null, sets: sets(toKgLb(155), [8, 8, 8]) });
    // e1rm(70.31 kg × 8) = 89.06 kg = 196.3 lb → /1.3333 = 147.2 → rD 145 lb → 65.77 kg
    expect(r.state!.working_weight_kg).toBe(65.77);
  });

  it('pain during calibration holds the performed load', () => {
    const r = run({ state: null, sets: sets(70, [8, 8, 7], { pain_flag: true }) });
    expect(r.reason).toBe('pain_hold');
    expect(r.state!.working_weight_kg).toBe(70);
    expect(r.state!.calibrated).toBe(true);
  });

  it('uses increment_kg_override for kg users', () => {
    const r = run({ state: state({ increment_kg_override: 1 }), sets: sets(60, [12, 12, 12]), effort: 'solid' });
    expect(r.state!.working_weight_kg).toBe(61);
  });
});

function toKgLb(lb: number): number {
  return Math.round(lb * 0.45359237 * 100) / 100;
}

describe('linear progression (§6.5)', () => {
  const linearPlan = plan({ target_sets: 5, rep_min: 5, rep_max: 5, progression_rule: 'linear' });
  const linState = (w: number, over: Partial<ProgressState> = {}) =>
    state({ mode: 'linear', rep_scheme: '5-5', rep_min: 5, rep_max: 5, working_weight_kg: w, next_target_reps: 5, ...over });

  it('E6: squat 5×5 at 60, all 5s → 65 linear_increase (k=2)', () => {
    const r = run({ exercise: squat, plan: linearPlan, state: linState(60), sets: sets(60, [5, 5, 5, 5, 5]) });
    expect(r.reason).toBe('linear_increase');
    expect(r.state!.working_weight_kg).toBe(65);
    expect(r.state!.linear_miss_count).toBe(0);
  });

  it('E6b: deadlift (hinge + barbell) also gets k=2', () => {
    const r = run({ exercise: deadlift, plan: { ...linearPlan, target_sets: 1 }, state: linState(100), sets: sets(100, [5]) });
    expect(r.state!.working_weight_kg).toBe(105);
  });

  it('E7: at 65: 5/5/5/5/4 → linear_hold (miss 1) → 5/5/5/4/4 → linear_to_double 5–8, hold 65', () => {
    const r1 = run({ exercise: squat, plan: linearPlan, state: linState(65), sets: sets(65, [5, 5, 5, 5, 4]), log_id: 'a' });
    expect(r1.reason).toBe('linear_hold');
    expect(r1.state!.linear_miss_count).toBe(1);
    expect(r1.state!.working_weight_kg).toBe(65);

    const r2 = run({ exercise: squat, plan: linearPlan, state: r1.state, sets: sets(65, [5, 5, 5, 4, 4]), log_id: 'b' });
    expect(r2.reason).toBe('linear_to_double');
    expect(r2.state!.mode).toBe('double');
    expect(r2.state!.rep_min).toBe(5);
    expect(r2.state!.rep_max).toBe(8);
    expect(r2.state!.next_target_reps).toBe(5);
    expect(r2.state!.working_weight_kg).toBe(65);
    expect(r2.state!.rep_scheme).toBe('5-5'); // key stays the plan's

    // the next session runs double progression on the widened range
    expect(resolveMode('linear', r2.state)).toBe('double');
    const r3 = run({ exercise: squat, plan: linearPlan, state: r2.state, sets: sets(65, [8, 8, 8, 8, 8]), effort: 'solid', log_id: 'c' });
    expect(r3.reason).toBe('increase');
    expect(r3.state!.working_weight_kg).toBe(67.5);
    expect(r3.state!.mode).toBe('double');
  });

  it('E8: bench 5×5 at 40 → 42.5 (k=1)', () => {
    const r = run({ exercise: bench, plan: linearPlan, state: linState(40), sets: sets(40, [5, 5, 5, 5, 5]) });
    expect(r.reason).toBe('linear_increase');
    expect(r.state!.working_weight_kg).toBe(42.5);
  });

  it('linear with a range uses rep_min as the target and widens to the plan max', () => {
    const p = plan({ target_sets: 3, rep_min: 6, rep_max: 8, progression_rule: 'linear' });
    const st = state({ mode: 'linear', rep_scheme: '6-8', rep_min: 6, rep_max: 8, working_weight_kg: 50, linear_miss_count: 1 });
    const r = run({ exercise: bench, plan: p, state: st, sets: sets(50, [6, 6, 5]) });
    expect(r.reason).toBe('linear_to_double');
    expect(r.state!.rep_max).toBe(8);
  });

  it('linear cap_applied for light lifts', () => {
    const r = run({ exercise: squat, plan: linearPlan, state: linState(20), sets: sets(20, [5, 5, 5, 5, 5]) });
    // k=2: 25 vs cap max(rD(22)=20, 22.5) → 22.5
    expect(r.reason).toBe('cap_applied');
    expect(r.state!.working_weight_kg).toBe(22.5);
  });

  it('linear calibration on first exposure', () => {
    const r = run({ exercise: squat, plan: linearPlan, state: null, sets: sets(60, [5, 5, 5, 5, 5]) });
    expect(r.reason).toBe('seed_history');
    expect(r.state!.mode).toBe('linear');
    // e = 70 → / (1 + 7/30) = 56.76 → 55
    expect(r.state!.working_weight_kg).toBe(55);
  });
});

describe('reps / duration / assisted (§6.6)', () => {
  const repsPlan = plan({ rep_min: 8, rep_max: 15, progression_rule: 'reps' });

  it('E10: push-up 15/15/15 with an ok harder variation → hold reps_top_variation, streak 1', () => {
    const variation = { id: 'ex-decline-push-up', slug: 'decline-push-up', name: 'Decline Push-up' };
    const r = run({ exercise: pushUp, plan: repsPlan, state: null, sets: sets(null, [15, 15, 15]), harder_variation: variation });
    expect(r.reason).toBe('reps_top_variation');
    expect(r.suggest_variation).toEqual(variation);
    expect(r.state!.top_of_range_streak).toBe(1);
    expect(r.state!.rep_max).toBe(15);
    expect(r.state!.mode).toBe('reps');
    expect(r.state!.rep_scheme).toBe('reps:8-15');
    expect(r.state!.working_weight_kg).toBeNull();
  });

  it('E10b: without a harder variation → rep_max 17, reps_range_up', () => {
    const r = run({ exercise: pushUp, plan: repsPlan, state: null, sets: sets(null, [15, 15, 15]) });
    expect(r.reason).toBe('reps_range_up');
    expect(r.state!.rep_max).toBe(17);
    expect(r.state!.next_target_reps).toBe(16);
    expect(r.state!.top_of_range_streak).toBe(1);
  });

  it('reps range grows to 20 at most, then holds', () => {
    const st = state({ mode: 'reps', rep_scheme: 'reps:8-15', rep_min: 8, rep_max: 19, working_weight_kg: null });
    const r = run({ exercise: pushUp, plan: repsPlan, state: st, sets: sets(null, [19, 19, 19]) });
    expect(r.state!.rep_max).toBe(20);
    const r2 = run({ exercise: pushUp, plan: repsPlan, state: { ...r.state!, top_of_range_streak: 1 }, sets: sets(null, [20, 20, 20]), log_id: 'l2' });
    expect(r2.reason).toBe('reps_top_hold');
    expect(r2.state!.rep_max).toBe(20);
    expect(r2.state!.top_of_range_streak).toBe(2);
  });

  it('reps below top → one more rep per set, streak reset', () => {
    const st = state({ mode: 'reps', rep_scheme: 'reps:8-15', rep_min: 8, rep_max: 15, top_of_range_streak: 2, working_weight_kg: null });
    const r = run({ exercise: pushUp, plan: repsPlan, state: st, sets: sets(null, [12, 11, 10]) });
    expect(r.reason).toBe('reps_increase');
    expect(r.state!.next_target_reps).toBe(11);
    expect(r.state!.top_of_range_streak).toBe(0);
    const low = run({ exercise: pushUp, plan: repsPlan, state: st, sets: sets(null, [5, 4, 4]) });
    expect(low.state!.next_target_reps).toBe(8); // clamped to rep_min
  });

  it('E11: plank 3×30 s, 32/30/31 → next 35 s', () => {
    const r = run({ exercise: plank, plan: plan({ rep_min: null, rep_max: null, target_seconds: 30, progression_rule: 'duration' }), state: null, sets: durationSets([32, 30, 31]) });
    expect(r.reason).toBe('duration_increase');
    expect(r.state!.next_target_seconds).toBe(35);
    expect(r.state!.rep_scheme).toBe('dur');
  });

  it('duration: a short hold keeps T; the cap is 120 s', () => {
    const p = plan({ rep_min: null, rep_max: null, target_seconds: 30, progression_rule: 'duration' });
    const miss = run({ exercise: plank, plan: p, state: null, sets: durationSets([32, 28, 31]) });
    expect(miss.reason).toBe('duration_hold');
    expect(miss.state!.next_target_seconds).toBe(30);
    const st = state({ mode: 'duration', rep_scheme: 'dur', working_weight_kg: null, next_target_seconds: 118 });
    expect(run({ exercise: plank, plan: p, state: st, sets: durationSets([120, 120, 120]) }).state!.next_target_seconds).toBe(120);
    const atCap = state({ mode: 'duration', rep_scheme: 'dur', working_weight_kg: null, next_target_seconds: 120 });
    const v = { id: 'v', slug: 'long-lever-plank' };
    const r = run({ exercise: plank, plan: p, state: atCap, sets: durationSets([120, 121, 125]), harder_variation: v });
    expect(r.reason).toBe('reps_top_variation');
    expect(r.suggest_variation).toEqual(v);
    expect(r.state!.top_of_range_streak).toBe(1);
    const noVar = run({ exercise: plank, plan: p, state: atCap, sets: durationSets([120, 121, 125]) });
    expect(noVar.reason).toBe('duration_hold');
    expect(noVar.state!.next_target_seconds).toBe(120);
  });

  const assistedPlan = plan({ rep_min: 6, rep_max: 10, progression_rule: 'assisted' });

  it('E17: assisted pull-up, assistance 30, 10/10/10 → 27.5 assist_decrease', () => {
    const r = run({ exercise: assistedPullUp, plan: assistedPlan, state: null, sets: sets(30, [10, 10, 10]) });
    expect(r.reason).toBe('assist_decrease');
    expect(r.state!.working_weight_kg).toBe(27.5);
    expect(r.state!.mode).toBe('assisted');
    expect(r.state!.rep_scheme).toBe('6-10');
  });

  it('assisted: max-effort miss → more assistance; otherwise hold', () => {
    const st = state({ mode: 'assisted', rep_scheme: '6-10', rep_min: 6, rep_max: 10, working_weight_kg: 30 });
    const more = run({ exercise: assistedPullUp, plan: assistedPlan, state: st, sets: sets(30, [6, 5, 4]), effort: 'max' });
    expect(more.reason).toBe('assist_increase');
    expect(more.state!.working_weight_kg).toBe(32.5);
    const hold = run({ exercise: assistedPullUp, plan: assistedPlan, state: st, sets: sets(30, [8, 7, 7]), effort: 'solid' });
    expect(hold.reason).toBe('hold');
    expect(hold.state!.working_weight_kg).toBe(30);
  });

  it('assisted at zero assistance suggests the harder variation', () => {
    const st = state({ mode: 'assisted', rep_scheme: '6-10', rep_min: 6, rep_max: 10, working_weight_kg: 2.5 });
    const toZero = run({ exercise: assistedPullUp, plan: assistedPlan, state: st, sets: sets(2.5, [10, 10, 10]) });
    expect(toZero.state!.working_weight_kg).toBe(0);
    const v = { id: 'ex-pull-up', slug: 'pull-up' };
    const r = run({ exercise: assistedPullUp, plan: assistedPlan, state: toZero.state, sets: sets(0, [10, 10, 10]), harder_variation: v, log_id: 'l2' });
    expect(r.reason).toBe('reps_top_variation');
    expect(r.suggest_variation).toEqual(v);
    expect(r.state!.working_weight_kg).toBe(0);
  });

  it('pain holds reps / duration modes too', () => {
    const r = run({ exercise: pushUp, plan: repsPlan, state: null, sets: sets(null, [15, 15, 15], { pain_flag: true }) });
    expect(r.reason).toBe('pain_hold');
    expect(r.state!.rep_max).toBe(15);
  });
});
