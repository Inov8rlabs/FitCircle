/**
 * `workouts_trial_ended` push (docs/WORKOUTS_SPEC.md §10.6): eligibility (day after a trial / pass
 * ends, saved plan only, gate live, once per end), env kill switch, copy, orchestrator wiring, and
 * the trial-ending reminder naming the plan.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let db: FakeSupabase;
vi.mock('@/lib/supabase-admin', () => ({ createAdminSupabase: () => db }));
vi.mock('@/lib/services/entitlement-service', () => ({ EntitlementService: { isFeatureAllowed: async () => false } }));

import { CAP_EXEMPT_TYPES, NOTIFICATION_TEMPLATES, NotificationOrchestrator, REQUIRED_CLIENT_FEATURE, TYPE_SCREEN_MAP } from '@/lib/services/notification-orchestrator';

import { FakeSupabase } from '../../../../../__tests__/helpers/fake-supabase';
import { TRIAL_ENDED_DEEP_LINK, WorkoutTrialEndedPushService, trialEndedPushDecision, trialEndedPushEnabled, type TrialEndedFacts } from '../trial-ended-push-service';

const USER = '11111111-1111-4111-8111-111111111111';
const PASS_USER = '22222222-2222-4222-8222-222222222222';
const PLAN = '33333333-3333-4333-8333-000000000001';
const DAY_A = '33333333-3333-4333-8333-000000000002';
// Trial ended Wed 2026-12-09 18:00 UTC (10:00 Los Angeles). Day after = Thu 12-10 local.
const ENDED = '2026-12-09T18:00:00.000Z';
const LA = 'America/Los_Angeles';
const at = (iso: string) => new Date(iso);

describe('trialEndedPushDecision (pure)', () => {
  const facts = (over: Partial<TrialEndedFacts> = {}): TrialEndedFacts => ({ state: 'trial_ended', endedAt: ENDED, hasPlan: true, timezone: LA, gateLive: true, alreadySent: false, ...over });
  it('sends the local day after the end, from 10:00', () => {
    expect(trialEndedPushDecision(facts(), at('2026-12-10T18:30:00Z'))).toEqual({ send: true }); // Thu 10:30 LA
    expect(trialEndedPushDecision(facts({ state: 'pass_ended' }), at('2026-12-11T05:00:00Z'))).toEqual({ send: true }); // Thu 21:00 LA
  });
  it('too early (same day, or before 10:00 the day after) / too late (two days after)', () => {
    expect(trialEndedPushDecision(facts(), at('2026-12-09T23:00:00Z'))).toEqual({ send: false, reason: 'too_early' });
    expect(trialEndedPushDecision(facts(), at('2026-12-10T16:59:00Z'))).toEqual({ send: false, reason: 'too_early' }); // 08:59 LA
    expect(trialEndedPushDecision(facts(), at('2026-12-11T18:00:00Z'))).toEqual({ send: false, reason: 'too_late' });
  });
  it('only an ended trial / pass with a saved plan, gate live, not yet announced', () => {
    const now = at('2026-12-10T18:30:00Z');
    expect(trialEndedPushDecision(facts({ gateLive: false }), now)).toEqual({ send: false, reason: 'gate_open' });
    for (const state of ['free', 'pro', 'trial', 'pass', 'lapsed'] as const) expect(trialEndedPushDecision(facts({ state }), now)).toEqual({ send: false, reason: 'not_ended' });
    expect(trialEndedPushDecision(facts({ endedAt: null }), now)).toEqual({ send: false, reason: 'no_end' });
    expect(trialEndedPushDecision(facts({ hasPlan: false }), now)).toEqual({ send: false, reason: 'no_plan' });
    expect(trialEndedPushDecision(facts({ alreadySent: true }), now)).toEqual({ send: false, reason: 'already_sent' });
  });
  it('kill switch: off unless WORKOUTS_TRIAL_ENDED_PUSH_ENABLED is set', () => {
    expect(trialEndedPushEnabled({})).toBe(false);
    expect(trialEndedPushEnabled({ WORKOUTS_TRIAL_ENDED_PUSH_ENABLED: 'false' })).toBe(false);
    expect(trialEndedPushEnabled({ WORKOUTS_TRIAL_ENDED_PUSH_ENABLED: 'true' })).toBe(true);
  });
});

describe('copy + orchestrator wiring', () => {
  it('title / body from the contract; no emoji, no numbers beyond the day name', () => {
    expect(NOTIFICATION_TEMPLATES.workouts_trial_ended({ nextDayName: 'Full Body A' } as never)).toEqual({
      title: 'Your plan is saved',
      body: 'Pick up Full Body A where you left off.',
      category: 'journey',
    });
    expect(NOTIFICATION_TEMPLATES.workouts_trial_ended({ nextDayName: '' } as never).body).toBe('Pick up where you left off.');
  });
  it('Workouts screen, journey toggle, only devices with workouts@1, counts toward the daily cap', () => {
    expect(TYPE_SCREEN_MAP.workouts_trial_ended).toBe('exercise_log');
    expect(REQUIRED_CLIENT_FEATURE.workouts_trial_ended).toBe('workouts@1');
    expect(CAP_EXEMPT_TYPES.has('workouts_trial_ended')).toBe(false);
  });
  it('trial_ending_reminder names the saved plan when there is one', () => {
    expect(NOTIFICATION_TEMPLATES.trial_ending_reminder({ endsPhrase: 'tomorrow', planName: 'Full Body 3x' } as never).body).toBe(
      'Your FitCircle Pro trial ends tomorrow. Keep it to keep training with your Full Body 3x plan, or cancel anytime in Settings → Subscriptions.'
    );
    expect(NOTIFICATION_TEMPLATES.trial_ending_reminder({ endsPhrase: 'tomorrow' } as never).body).toBe(
      'Your FitCircle Pro trial ends tomorrow. Keep it, or cancel anytime in Settings → Subscriptions.'
    );
  });
});

describe('WorkoutTrialEndedPushService.run', () => {
  const NOW = at('2026-12-10T18:30:00Z');
  const send = vi.fn();
  beforeEach(() => {
    db = new FakeSupabase({
      feature_gates: { rows: [{ feature_key: 'workouts_training', required_tier: 'premium' }] },
      profiles: {
        uniqueKey: ['id'],
        rows: [
          { id: USER, timezone: LA, subscription_tier: 'free', subscription_status: 'cancelled', subscription_platform: 'app_store', subscription_product_id: null, subscription_expires_at: ENDED, trial_started_at: '2026-12-02T18:00:00.000Z', trial_ends_at: ENDED, trial_converted_at: null },
          { id: PASS_USER, timezone: LA, subscription_tier: 'free', subscription_status: null, subscription_platform: null, subscription_product_id: null, subscription_expires_at: null, trial_started_at: null, trial_ends_at: null, trial_converted_at: null },
        ],
      },
      reward_claims: { rows: [{ user_id: PASS_USER, offer: 'pro_pass', status: 'granted', granted_at: '2026-12-08T20:00:00.000Z', reward: { expiresAt: '2026-12-09T20:00:00.000Z' } }] },
      complimentary_grants: { rows: [] },
      workout_plans: { rows: [{ id: PLAN, user_id: USER, name: 'Full Body 3x', status: 'active', schedule_mode: 'rotation', rotation_index: 0, started_on: '2026-12-03', updated_at: '2026-12-08T00:00:00Z' }] },
      plan_days: { rows: [{ id: DAY_A, plan_id: PLAN, name: 'Full Body A', position: 0, weekday: null }] },
      notification_log: { rows: [] },
    });
    vi.stubEnv('WORKOUTS_TRIAL_ENDED_PUSH_ENABLED', 'true');
    send.mockReset().mockResolvedValue({ sent: true });
    vi.spyOn(NotificationOrchestrator, 'send').mockImplementation(send as never);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('kill switch off → nothing read or sent', async () => {
    vi.stubEnv('WORKOUTS_TRIAL_ENDED_PUSH_ENABLED', '');
    expect(await WorkoutTrialEndedPushService.run({ now: NOW })).toEqual({ enabled: false, candidates: 0, sent: 0, outcomes: {} });
    expect(send).not.toHaveBeenCalled();
  });

  it('trial ended yesterday with a plan → one push through the orchestrator; the pass user without a plan is skipped', async () => {
    const r = await WorkoutTrialEndedPushService.run({ now: NOW });
    expect(r).toMatchObject({ enabled: true, candidates: 2, sent: 1, outcomes: { sent: 1, no_plan: 1 } });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(USER, 'workouts_trial_ended', {
      dedupeKey: `workouts_trial_ended:${ENDED}`,
      deepLink: TRIAL_ENDED_DEEP_LINK,
      endedAt: ENDED,
      accessState: 'trial_ended',
      planName: 'Full Body 3x',
      nextDayName: 'Full Body A',
    });
  });

  it('a pass that ended with a saved plan is announced too', async () => {
    db.seed('workout_plans', [{ id: 'p2', user_id: PASS_USER, name: 'Upper Lower', status: 'inactive', schedule_mode: 'rotation', rotation_index: 0, started_on: '2026-12-08', updated_at: '2026-12-08T00:00:00Z' }]);
    const r = await WorkoutTrialEndedPushService.run({ now: NOW, userId: PASS_USER });
    expect(r.sent).toBe(1);
    expect(send).toHaveBeenCalledWith(PASS_USER, 'workouts_trial_ended', expect.objectContaining({ accessState: 'pass_ended', planName: 'Upper Lower', nextDayName: '' }));
  });

  it('once per end (notification_log backstop); dry run sends nothing; gate open → nothing', async () => {
    db.seed('notification_log', [{ id: 'n1', user_id: USER, notification_type: 'workouts_trial_ended', suppressed: false, data: { endedAt: ENDED } }]);
    expect((await WorkoutTrialEndedPushService.run({ now: NOW, userId: USER })).outcomes).toEqual({ already_sent: 1 });
    db.getRows('notification_log').length = 0;
    expect((await WorkoutTrialEndedPushService.run({ now: NOW, userId: USER, dryRun: true })).outcomes).toEqual({ dry_run: 1 });
    db.getRows('feature_gates')[0].required_tier = 'free';
    expect((await WorkoutTrialEndedPushService.run({ now: NOW })).outcomes).toEqual({ gate_open: 1 });
    expect(send).not.toHaveBeenCalled();
  });

  it('orchestrator refusals (opt-out, quiet hours, cap) are reported, not retried here', async () => {
    send.mockResolvedValue({ sent: false, reason: 'quiet_hours' });
    expect((await WorkoutTrialEndedPushService.run({ now: NOW, userId: USER })).outcomes).toEqual({ quiet_hours: 1 });
  });
});
