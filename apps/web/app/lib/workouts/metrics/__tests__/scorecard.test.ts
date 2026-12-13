/**
 * Workouts product-fit scorecard (docs/WORKOUTS_SPEC.md §10.8; WORKOUTS_PRO_GATE_CONTRACT §2b):
 * fixtures in, sections out. Test accounts excluded, n beside every rate, low-sample under 20,
 * owner-set targets ride as targets, missing sources are "not measured" (never zero).
 */
import { describe, expect, it } from 'vitest';

import { resubscribedAfterTrial, trialConverted } from '../../services/metrics-service';
import { LOW_SAMPLE_N, WORKOUTS_TARGETS, buildWorkoutsScorecard, median, scheduledDays, type ProPeriodFact, type ScorecardFacts, type WorkoutsMetric, type WorkoutsScorecard } from '../scorecard';

const NOW = new Date('2026-12-11T12:00:00Z');
const DAY = 86_400_000;
const ago = (d: number, h = 0) => new Date(NOW.getTime() - d * DAY - h * 3_600_000).toISOString();

function facts(over: Partial<ScorecardFacts> = {}): ScorecardFacts {
  return {
    now: NOW,
    period: 28,
    today: '2026-12-11',
    timeZone: 'America/Los_Angeles',
    populationMethod: 'PMF rules',
    testReasons: new Map(),
    teaserEvents: [],
    trainingProfiles: [],
    gateEvents: [],
    proPeriods: [],
    sessions: [],
    activePlans: [],
    endedWithPlan: [],
    ...over,
  };
}
const metric = (s: WorkoutsScorecard, id: string): WorkoutsMetric => {
  for (const sec of s.sections) for (const m of sec.metrics) if (m.id === id) return m;
  throw new Error(`no metric ${id}`);
};
let seq = 0;
const session = (user: string, at: string, over: Record<string, unknown> = {}) => ({ id: `s${++seq}`, user_id: user, started_at: at, plan_id: null, ...over });

describe('helpers', () => {
  it('median', () => {
    expect(median([])).toBeNull();
    expect(median([3, 1, 2])).toBe(2);
    expect(median([1, 2, 3, 4])).toBe(2.5);
  });
  it('scheduledDays: fixed = the plan weekdays in range; rotation = days per week pro rata; from started_on', () => {
    expect(scheduledDays({ schedule_mode: 'fixed', started_on: null, weekdays: [1, 3, 5], days_per_week: null }, '2026-11-30', '2026-12-13')).toBe(6);
    expect(scheduledDays({ schedule_mode: 'rotation', started_on: null, weekdays: [], days_per_week: 3 }, '2026-11-14', '2026-12-11')).toBe(12);
    expect(scheduledDays({ schedule_mode: 'rotation', started_on: '2026-12-05', weekdays: [], days_per_week: 3 }, '2026-11-14', '2026-12-11')).toBe(3);
    expect(scheduledDays({ schedule_mode: 'fixed', started_on: '2026-12-20', weekdays: [1], days_per_week: null }, '2026-11-14', '2026-12-11')).toBe(0);
  });
  it('trial conversion vs a later re-subscribe', () => {
    const end = '2026-12-01T00:00:00Z';
    expect(trialConverted({ trial_ends_at: end, trial_converted_at: '2026-12-01T00:00:05Z', subscription_platform: 'app_store', subscription_expires_at: null })).toBe(true);
    expect(trialConverted({ trial_ends_at: end, trial_converted_at: '2026-12-09T00:00:00Z', subscription_platform: 'app_store', subscription_expires_at: null })).toBe(false);
    expect(trialConverted({ trial_ends_at: end, trial_converted_at: null, subscription_platform: 'play_store', subscription_expires_at: '2027-01-01T00:00:00Z' })).toBe(true);
    expect(trialConverted({ trial_ends_at: end, trial_converted_at: null, subscription_platform: 'app_store', subscription_expires_at: end })).toBe(false);
    expect(resubscribedAfterTrial({ trial_ends_at: end, trial_converted_at: '2026-12-09T00:00:00Z' })).toBe(true);
    expect(resubscribedAfterTrial({ trial_ends_at: end, trial_converted_at: '2026-12-01T01:00:00Z' })).toBe(false);
  });
});

describe('buildWorkoutsScorecard', () => {
  it('empty: every section present, rates null with n = 0 and flagged low-sample; targets shown as targets', () => {
    const s = buildWorkoutsScorecard(facts());
    expect(s.sections.map((x) => x.id)).toEqual(['reach', 'gate', 'trial_activation', 'habit', 'adherence', 'conversion', 'content']);
    expect(s.lowSampleN).toBe(LOW_SAMPLE_N);
    expect(s.window).toEqual({ start: '2026-11-13', end: '2026-12-11' });
    const act = metric(s, 'trial_activation_rate');
    expect(act).toMatchObject({ value: null, n: 0, lowSample: true, target: WORKOUTS_TARGETS.trial_activation_rate });
    expect(metric(s, 'habit_week2_active').target).toEqual({ value: 30, direction: 'higher', label: 'Target ≥ 30%' });
    expect(metric(s, 'plan_adherence_28d').target?.value).toBe(60);
    for (const sec of s.sections) for (const m of sec.metrics) if (m.unit === 'percent' && !m.notMeasured) expect(m.nLabel).not.toBe('');
    expect(metric(s, 'workouts_tab_visitors').notMeasured?.reason).toMatch(/never estimated/);
  });

  it('test accounts are removed everywhere and counted by reason', () => {
    const testReasons = new Map<string, string | null>([
      ['robot', 'play_robot'],
      ['review', 'review_account'],
      ['real', null],
    ]);
    const s = buildWorkoutsScorecard(
      facts({
        testReasons,
        teaserEvents: ['robot', 'review', 'real'].map((u) => ({ user_id: u, event: 'impression', created_at: ago(1), variant: 'intro' })),
        proPeriods: ['robot', 'real'].map((u) => ({ user_id: u, kind: 'trial' as const, started_at: ago(5), ends_at: ago(-2), converted: false })),
        sessions: [session('robot', ago(4)), session('real', ago(4))],
      })
    );
    expect(metric(s, 'teaser_viewers').value).toBe(1);
    expect(metric(s, 'trial_activation_rate')).toMatchObject({ numerator: 1, n: 1, value: 100 });
    expect(s.population.excluded).toEqual({ total: 2, byReason: { play_robot: 1, review_account: 1 } });
  });

  it('reach: viewers per variant, tap and dismiss rates among viewers; out-of-window events ignored', () => {
    const ev = (u: string, event: string, variant: string | null, d = 1) => ({ user_id: u, event, created_at: ago(d), variant });
    const s = buildWorkoutsScorecard(
      facts({
        teaserEvents: [
          ev('a', 'impression', 'intro'),
          ev('a', 'cta', 'intro'),
          ev('b', 'impression', 'intro'),
          ev('b', 'dismiss', 'intro'),
          ev('c', 'impression', 'plan_saved'),
          ev('c', 'tap', 'plan_saved'),
          ev('d', 'tap', 'intro'), // tapped without a recorded impression: not a viewer
          ev('e', 'impression', 'intro', 40), // outside the 28-day window
        ],
        trainingProfiles: [
          { user_id: 'a', completed_at: ago(2) },
          { user_id: 'b', completed_at: ago(60) },
          { user_id: 'c', completed_at: null },
        ],
      })
    );
    expect(metric(s, 'teaser_viewers')).toMatchObject({ value: 3 });
    expect(metric(s, 'teaser_viewers').breakdown?.map((r) => [r.key, r.value])).toEqual([
      ['intro', 2],
      ['plan_saved', 1],
    ]);
    const tap = metric(s, 'teaser_tap_rate');
    expect(tap).toMatchObject({ numerator: 2, n: 3, value: 66.7, lowSample: true });
    expect(tap.breakdown).toEqual([
      { key: 'intro', label: 'Intro', value: 50, numerator: 1, n: 2, lowSample: true },
      { key: 'plan_saved', label: 'Plan saved', value: 100, numerator: 1, n: 1, lowSample: true },
    ]);
    expect(metric(s, 'teaser_dismiss_rate')).toMatchObject({ numerator: 1, n: 3 });
    expect(metric(s, 'training_profiles_completed').value).toBe(1);
  });

  it('gate: counts by trigger and users by access state; table missing → not measured (never zero)', () => {
    const g = (u: string, trigger: string, state: string, d = 1) => ({ user_id: u, paywall_trigger: trigger, access_state: state, created_at: ago(d) });
    const s = buildWorkoutsScorecard(facts({ gateEvents: [g('a', 'workout_start', 'free'), g('a', 'workout_start', 'free'), g('b', 'workout_plan_save', 'trial_ended'), g('c', 'workout_start', 'free', 50)] }));
    expect(metric(s, 'gate_blocked_sessions').value).toBe(2);
    expect(metric(s, 'gate_blocked_plan_saves').value).toBe(1);
    expect(metric(s, 'gate_blocked_users').value).toBe(2);
    expect(metric(s, 'gate_blocked_users').breakdown?.find((r) => r.key === 'trial_ended')?.value).toBe(1);
    const missing = buildWorkoutsScorecard(facts({ gateEvents: null }));
    expect(metric(missing, 'gate_blocked_sessions')).toMatchObject({ value: null, notMeasured: { reason: expect.stringContaining('144') } });
  });

  it('trial activation: sessions during the trial / pass only; per kind; median includes zeros; low-sample flag clears at 20', () => {
    const periods: ProPeriodFact[] = Array.from({ length: 20 }, (_, i) => ({ user_id: `u${i}`, kind: i < 15 ? 'trial' : 'pass', started_at: ago(10), ends_at: ago(3), converted: false }));
    const sessions = [
      session('u0', ago(8)),
      session('u0', ago(6)),
      session('u1', ago(5)),
      session('u2', ago(2)), // after the trial ended: does not activate
      session('u15', ago(9)),
    ];
    const s = buildWorkoutsScorecard(facts({ proPeriods: periods, sessions }));
    const act = metric(s, 'trial_activation_rate');
    expect(act).toMatchObject({ numerator: 3, n: 20, value: 15, lowSample: false });
    expect(act.breakdown).toEqual([
      { key: 'trial', label: 'Store trial', value: 13.3, numerator: 2, n: 15, lowSample: true },
      { key: 'pass', label: 'Video pass', value: 20, numerator: 1, n: 5, lowSample: true },
    ]);
    expect(metric(s, 'trial_median_sessions')).toMatchObject({ value: 0, n: 20 });
  });

  it('habit: first-week 2+ and week-2 activity, each on its own matured cohort', () => {
    const s = buildWorkoutsScorecard(
      facts({
        sessions: [
          // a: first 20 days ago, 2 in week 1, one in week 2
          session('a', ago(20)),
          session('a', ago(17)),
          session('a', ago(11)),
          // b: first 16 days ago, 1 in week 1, none in week 2
          session('b', ago(16)),
          // c: first 9 days ago (matured for week 1 only), 2 in week 1
          session('c', ago(9)),
          session('c', ago(8)),
          // d: first 3 days ago (not matured)
          session('d', ago(3)),
        ],
      })
    );
    expect(metric(s, 'habit_two_in_first_week')).toMatchObject({ numerator: 2, n: 3 });
    expect(metric(s, 'habit_week2_active')).toMatchObject({ numerator: 1, n: 2, value: 50 });
    expect(metric(s, 'habit_week2_active').window).toEqual({ start: '2026-10-30', end: '2026-11-27' });
  });

  it('adherence: completed plan sessions ÷ scheduled days over 28 days, capped per plan', () => {
    const s = buildWorkoutsScorecard(
      facts({
        activePlans: [
          { id: 'p1', user_id: 'a', schedule_mode: 'rotation', started_on: null, weekdays: [], days_per_week: 3 },
          { id: 'p2', user_id: 'b', schedule_mode: 'rotation', started_on: ago(6).slice(0, 10), weekdays: [], days_per_week: 2 },
        ],
        sessions: [
          ...Array.from({ length: 9 }, (_, i) => session('a', ago(i * 3 + 1), { plan_id: 'p1' })),
          ...Array.from({ length: 5 }, (_, i) => session('b', ago(i + 1), { plan_id: 'p2' })),
        ],
      })
    );
    // p1: 12 scheduled, 9 done; p2: 2 scheduled (7 days × 2/7), 5 done → capped at 2.
    expect(metric(s, 'plan_adherence_28d')).toMatchObject({ numerator: 11, n: 14, value: 78.6 });
  });

  it('conversion: trained vs untrained trials, and re-subscribe after an ended trial / pass with a plan', () => {
    const trial = (u: string, converted: boolean) => ({ user_id: u, kind: 'trial' as const, started_at: ago(12), ends_at: ago(5), converted });
    const s = buildWorkoutsScorecard(
      facts({
        proPeriods: [trial('a', true), trial('b', false), trial('c', true), trial('d', false), trial('e', false)],
        sessions: [session('a', ago(10)), session('b', ago(9))],
        endedWithPlan: [
          { user_id: 'b', kind: 'trial', ended_at: ago(5), resubscribed: true },
          { user_id: 'x', kind: 'pass', ended_at: ago(2), resubscribed: false },
          { user_id: 'y', kind: 'pass', ended_at: ago(45), resubscribed: true }, // outside the window
        ],
      })
    );
    expect(metric(s, 'trial_to_paid_with_session')).toMatchObject({ numerator: 1, n: 2, value: 50 });
    expect(metric(s, 'trial_to_paid_without_session')).toMatchObject({ numerator: 1, n: 3, value: 33.3 });
    const resub = metric(s, 'resubscribe_with_plan');
    expect(resub).toMatchObject({ numerator: 1, n: 2 });
    expect(resub.breakdown?.map((r) => [r.key, r.numerator, r.n])).toEqual([
      ['trial', 1, 1],
      ['pass', 0, 1],
    ]);
  });

  it('content: sessions where every exercise had licensed media', () => {
    const s = buildWorkoutsScorecard(
      facts({
        sessions: [
          session('a', ago(1), { exercises: 4, exercisesWithMedia: 4 }),
          session('a', ago(2), { exercises: 4, exercisesWithMedia: 3 }),
          session('b', ago(2), { exercises: 0, exercisesWithMedia: 0 }), // no exercises: not counted
        ],
      })
    );
    expect(metric(s, 'sessions_full_media')).toMatchObject({ numerator: 1, n: 2, value: 50 });
  });
});
