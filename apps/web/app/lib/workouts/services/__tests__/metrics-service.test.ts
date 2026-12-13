/**
 * The scorecard's DB side (docs/WORKOUTS_SPEC.md §10.8): which rows become which facts, against an
 * in-memory Supabase. The PMF population rules are stubbed (PmfService.loadPeople).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

let db: FakeSupabase;
const testReasonOf: Record<string, string | null> = {};
vi.mock('@/lib/supabase-admin', () => ({ createAdminSupabase: () => db }));
vi.mock('@/lib/pmf/services/pmf-service', () => ({
  POPULATION_METHOD: 'PMF rules (test)',
  PmfService: { loadPeople: async (ids: string[]) => new Map(ids.map((id) => [id, { testReason: testReasonOf[id] ?? null }])) },
}));

import { FakeSupabase } from '../../../../../__tests__/helpers/fake-supabase';
import type { WorkoutsMetric, WorkoutsScorecard } from '../../metrics/scorecard';
import { WorkoutMetricsService } from '../metrics-service';

const NOW = new Date('2026-12-11T12:00:00Z');
const DAY = 86_400_000;
const ago = (d: number) => new Date(NOW.getTime() - d * DAY).toISOString();
const u = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const metric = (s: WorkoutsScorecard, id: string): WorkoutsMetric => s.sections.flatMap((x) => x.metrics).find((m) => m.id === id)!;

const [A, B, C, ROBOT] = [u(1), u(2), u(3), u(99)];

function seed() {
  db = new FakeSupabase({
    home_feed_events: {
      rows: [
        { id: 'e1', user_id: A, card_type: 'workouts_teaser', event: 'impression', created_at: ago(3), decision_id: 'd1' },
        { id: 'e2', user_id: A, card_type: 'workouts_teaser', event: 'cta', created_at: ago(3), decision_id: 'd1' },
        { id: 'e3', user_id: B, card_type: 'workouts_teaser', event: 'impression', created_at: ago(2), decision_id: 'd2' },
        { id: 'e4', user_id: ROBOT, card_type: 'workouts_teaser', event: 'impression', created_at: ago(2), decision_id: 'd3' },
        { id: 'e5', user_id: A, card_type: 'progress', event: 'impression', created_at: ago(3), decision_id: 'd1' },
      ],
    },
    home_feed_decisions: {
      rows: [
        { id: 'd1', cards: [{ type: 'progress' }, { type: 'workouts_teaser', variant: 'intro' }] },
        { id: 'd2', cards: [{ type: 'workouts_teaser', variant: 'plan_saved' }] },
        { id: 'd3', cards: [{ type: 'workouts_teaser', variant: 'intro' }] },
      ],
    },
    training_profiles: { rows: [{ user_id: A, completed_at: ago(9), days_per_week: 3 }] },
    workout_gate_events: { rows: [{ id: 1, user_id: B, paywall_trigger: 'workout_start', access_state: 'trial_ended', created_at: ago(1) }] },
    profiles: {
      rows: [
        // A: trial 12 → 5 days ago, converted at the end.
        { id: A, trial_started_at: ago(12), trial_ends_at: ago(5), trial_converted_at: ago(5), subscription_tier: 'premium', subscription_status: 'active', subscription_platform: 'app_store', subscription_product_id: 'annual', subscription_expires_at: ago(-360) },
        // B: trial 10 → 3 days ago, unpaid; had a plan before the end.
        { id: B, trial_started_at: ago(10), trial_ends_at: ago(3), trial_converted_at: null, subscription_tier: 'free', subscription_status: 'cancelled', subscription_platform: 'app_store', subscription_product_id: null, subscription_expires_at: ago(3) },
        // C: video pass only.
        { id: C, trial_started_at: null, trial_ends_at: null, trial_converted_at: null, subscription_tier: 'free', subscription_status: null, subscription_platform: null, subscription_product_id: null, subscription_expires_at: null },
      ],
    },
    reward_claims: { rows: [{ id: 'r1', user_id: C, offer: 'pro_pass', status: 'granted', granted_at: ago(4), reward: { expiresAt: ago(3) } }] },
    exercise_logs: {
      rows: [
        { id: 'l1', user_id: A, client_session_id: 'cs1', status: 'completed', is_deleted: false, started_at: ago(8), created_at: ago(8), plan_id: 'pA' },
        { id: 'l2', user_id: A, client_session_id: 'cs2', status: 'completed', is_deleted: false, started_at: ago(6), created_at: ago(6), plan_id: 'pA' },
        { id: 'l3', user_id: C, client_session_id: 'cs3', status: 'completed', is_deleted: false, started_at: ago(3.5), created_at: ago(3.5), plan_id: null },
        { id: 'l4', user_id: A, client_session_id: null, status: 'completed', is_deleted: false, started_at: ago(2), created_at: ago(2), plan_id: null }, // synced: not guided
        { id: 'l5', user_id: B, client_session_id: 'cs5', status: 'in_progress', is_deleted: false, started_at: ago(4), created_at: ago(4), plan_id: null },
      ],
    },
    workout_exercises: {
      rows: [
        { id: 'w1', exercise_log_id: 'l1', exercise_id: 'x1' },
        { id: 'w2', exercise_log_id: 'l1', exercise_id: 'x2' },
        { id: 'w3', exercise_log_id: 'l2', exercise_id: 'x1' },
        { id: 'w4', exercise_log_id: 'l3', exercise_id: 'x1' },
      ],
    },
    exercises: { rows: [{ id: 'x1', media: { still: { path: 'a.webp' } } }, { id: 'x2', media: null }] },
    workout_plans: {
      rows: [
        { id: 'pA', user_id: A, schedule_mode: 'rotation', started_on: ago(20).slice(0, 10), created_at: ago(20), status: 'active' },
        { id: 'pB', user_id: B, schedule_mode: 'fixed', started_on: ago(9).slice(0, 10), created_at: ago(9), status: 'inactive' },
      ],
    },
    plan_days: { rows: [{ id: 'dA1', plan_id: 'pA', weekday: null }, { id: 'dA2', plan_id: 'pA', weekday: null }] },
    user_attribution: { rows: [] },
  });
}

describe('WorkoutMetricsService.scorecard', () => {
  beforeEach(() => {
    seed();
    for (const k of Object.keys(testReasonOf)) delete testReasonOf[k];
    testReasonOf[ROBOT] = 'play_robot';
  });

  it('teaser variants come from the served decision; robots excluded', async () => {
    const s = await WorkoutMetricsService.scorecard(28, { now: NOW });
    expect(metric(s, 'teaser_viewers')).toMatchObject({ value: 2 });
    expect(metric(s, 'teaser_viewers').breakdown?.map((r) => [r.key, r.value])).toEqual([
      ['intro', 1],
      ['plan_saved', 1],
    ]);
    expect(metric(s, 'teaser_tap_rate')).toMatchObject({ numerator: 1, n: 2 });
    expect(s.population).toEqual({ method: 'PMF rules (test)', excluded: { total: 1, byReason: { play_robot: 1 } } });
    expect(metric(s, 'training_profiles_completed').value).toBe(1);
  });

  it('gate events, trial + pass periods, guided sessions only (synced / in-progress ignored)', async () => {
    const s = await WorkoutMetricsService.scorecard(28, { now: NOW });
    expect(metric(s, 'gate_blocked_sessions').value).toBe(1);
    // A trained in their trial, B did not, C trained during the pass.
    expect(metric(s, 'trial_activation_rate')).toMatchObject({ numerator: 2, n: 3 });
    expect(metric(s, 'trial_activation_rate').breakdown?.map((r) => [r.key, r.numerator, r.n])).toEqual([
      ['trial', 1, 2],
      ['pass', 1, 1],
    ]);
    expect(metric(s, 'trial_to_paid_with_session')).toMatchObject({ numerator: 1, n: 1 });
    expect(metric(s, 'trial_to_paid_without_session')).toMatchObject({ numerator: 0, n: 1 });
  });

  it('re-subscribe base = ended unpaid trials / passes with a plan created before the end', async () => {
    const s = await WorkoutMetricsService.scorecard(28, { now: NOW });
    // B (trial, plan before end) counts; C (pass) had no plan; A converted (not an ended trial).
    expect(metric(s, 'resubscribe_with_plan')).toMatchObject({ numerator: 0, n: 1 });
  });

  it('content coverage and adherence from the real rows', async () => {
    const s = await WorkoutMetricsService.scorecard(28, { now: NOW });
    // l1 has x2 without media; l2 + l3 fully covered.
    expect(metric(s, 'sessions_full_media')).toMatchObject({ numerator: 2, n: 3 });
    // pA: rotation, 3 days/week (training profile) over 20 days of the last 28 → 9 scheduled; 2 done.
    expect(metric(s, 'plan_adherence_28d')).toMatchObject({ numerator: 2, n: 9 });
  });

  it('a missing gate table (migration 144 not applied) → not measured, the rest still loads', async () => {
    const realFrom = db.from.bind(db);
    vi.spyOn(db, 'from').mockImplementation(((table: string) => {
      if (table !== 'workout_gate_events') return realFrom(table);
      const q: any = { select: () => q, gte: () => q, order: () => q, range: async () => ({ data: null, error: { message: 'relation "public.workout_gate_events" does not exist' } }) };
      return q;
    }) as never);
    const s = await WorkoutMetricsService.scorecard(28, { now: NOW });
    expect(metric(s, 'gate_blocked_sessions').notMeasured).not.toBeNull();
    expect(metric(s, 'teaser_viewers').value).toBe(2);
  });
});
