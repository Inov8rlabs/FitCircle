/**
 * `workouts_trial_ended` push (docs/WORKOUTS_SPEC.md §10.6): eligibility (day after a trial / pass
 * ends, saved plan only, gate live, once per end), env kill switch, copy, orchestrator wiring, and
 * the trial-ending reminder naming the plan.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let db: FakeSupabase;
vi.mock('@/lib/supabase-admin', () => ({ createAdminSupabase: () => db }));
vi.mock('@/lib/services/entitlement-service', () => ({ EntitlementService: { isFeatureAllowed: async () => false } }));

import { ComebackPushService } from '@/lib/conversion/comeback-push-service';
import { resetOffersLog } from '@/lib/conversion/offers/service';
import { resetRemoteConfigCache } from '@/lib/remote-config';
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

// ---------------------------------------------------------------------------------------------
// One post-trial push per person (docs/CONVERSION_SPRINT_SPEC.md §7.2). Both crons are real here
// (this service and the comeback cron) over one database; only the orchestrator is a spy.
// ---------------------------------------------------------------------------------------------
describe('one post-trial push per person: workouts_trial_ended and trial_comeback', () => {
  const NOW = at('2026-12-10T18:30:00Z'); // Thu 10:30 in Los Angeles, the day after the trial ended
  const STARTED = '2026-12-02T18:00:00.000Z';
  const OFFER = '0ffe0000-0000-4000-a000-000000000001';
  const send = vi.fn();
  const rc = (key: string, value: unknown) => ({ config_key: key, value, updated_by: 'test', updated_at: '2026-12-01T00:00:00Z' });
  const profile = (over: Record<string, unknown> = {}) => ({
    id: USER,
    email: 'person@example.test',
    is_admin: false,
    timezone: LA,
    country_code: 'US',
    subscription_tier: 'free',
    subscription_status: 'cancelled',
    subscription_platform: 'app_store',
    subscription_product_id: null,
    subscription_expires_at: ENDED,
    trial_started_at: STARTED,
    trial_ends_at: ENDED,
    trial_converted_at: null,
    ...over,
  });
  /** A conversion_offers row with every column of migration 153 (the fake adds no defaults). */
  const offer = (over: Record<string, unknown> = {}) => ({
    id: OFFER,
    user_id: USER,
    kind: 'trial_comeback',
    anchor_at: ENDED,
    variant: 'saved_plan',
    status: 'ready',
    created_via: 'fetch',
    open_by: '2026-12-23T18:00:00.000Z',
    window_hours: 48,
    opened_at: null,
    opened_surface: null,
    deadline_shown_at: null,
    expires_at: null,
    claimed_at: null,
    claimed_platform: null,
    redeemed_at: null,
    redeemed_event_id: null,
    redeemed_match: null,
    lockout_until: null,
    void_reason: null,
    push_sent_at: null,
    facts: { planName: 'Full Body 3x', weekNumber: 2, nextDayName: 'Full Body A' },
    created_at: '2026-12-09T19:00:00.000Z',
    updated_at: '2026-12-09T19:00:00.000Z',
    ...over,
  });
  const device = (id: string, features: string[], over: Record<string, unknown> = {}) => ({ id, user_id: USER, token: `device-${id}`, platform: 'ios', is_active: true, client_features: features, ...over });
  const NEW_APP = ['workouts@1', 'paywall_exit_save@1', 'conversion@1'];
  const OLD_APP = ['workouts@1'];
  const trialEvent = (userId = USER, started = STARTED) => ({ id: `evt-${userId}`, user_id: userId, type: 'INITIAL_PURCHASE', store: 'APP_STORE', environment: 'PRODUCTION', event_timestamp: started, raw: { period_type: 'TRIAL', presented_offering_id: 'q5_annual_3999_7d' } });
  const config = (rows: Array<ReturnType<typeof rc>>) => {
    db.getRows('remote_config_defaults').length = 0;
    db.seed('remote_config_defaults', rows);
    resetRemoteConfigCache();
  };
  const PRICING = [rc('paywall_offering_id', 'q5_annual_3999_7d'), rc('paywall_exit_save_enabled', 'on'), rc('paywall_exit_save_offering_id', 'q5_exit_save_2999')];
  const sentTypes = () => send.mock.calls.map((c) => c[1]);
  const legacy = (opts: { dryRun?: boolean } = {}) => WorkoutTrialEndedPushService.run({ now: NOW, ...opts });
  const comeback = () => ComebackPushService.run({ now: NOW });

  beforeEach(() => {
    db = new FakeSupabase({
      feature_gates: { rows: [{ feature_key: 'workouts_training', required_tier: 'premium' }] },
      profiles: { uniqueKey: ['id'], rows: [profile()] },
      reward_claims: { rows: [] },
      complimentary_grants: { rows: [] },
      workout_plans: { rows: [{ id: PLAN, user_id: USER, name: 'Full Body 3x', status: 'active', schedule_mode: 'rotation', rotation_index: 0, started_on: '2026-12-03', updated_at: '2026-12-08T00:00:00Z' }] },
      plan_days: { rows: [{ id: DAY_A, plan_id: PLAN, name: 'Full Body A', position: 0, weekday: null }] },
      notification_log: { rows: [] },
      subscription_events: { uniqueKey: ['id'], rows: [trialEvent()] },
      conversion_offers: { uniqueKey: ['user_id', 'kind', 'anchor_at'], rows: [offer()] },
      conversion_offer_events: { rows: [] },
      push_tokens: { rows: [] },
      remote_config_defaults: { uniqueKey: ['config_key'], rows: [] },
      remote_config_rules: { rows: [] },
    });
    config([...PRICING, rc('trial_comeback', 'on')]);
    resetOffersLog();
    vi.stubEnv('WORKOUTS_TRIAL_ENDED_PUSH_ENABLED', 'true');
    // The orchestrator's part, as far as these two crons can see it: a delivered push is logged.
    send.mockReset().mockImplementation(async (userId: string, type: string, data: Record<string, unknown>) => {
      db.seed('notification_log', [{ id: `n-${send.mock.calls.length}`, user_id: userId, notification_type: type, data, suppressed: false, sent_at: NOW.toISOString() }]);
      return { sent: true };
    });
    vi.spyOn(NotificationOrchestrator, 'send').mockImplementation(send as never);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    resetRemoteConfigCache();
  });

  it('one conversion@1 device and one older device: exactly one post-trial push, the comeback push', async () => {
    db.seed('push_tokens', [device('new', NEW_APP), device('old', OLD_APP)]);
    // The legacy cron runs at :22, the comeback cron at :27, every hour of the slot.
    expect((await legacy()).outcomes).toEqual({ comeback_push: 1 });
    expect(send).not.toHaveBeenCalled();
    expect(await comeback()).toMatchObject({ sent: 1, created: 0 });
    expect((await legacy()).outcomes).toEqual({ comeback_push: 1 });
    expect((await comeback()).outcomes).toEqual({ already_sent: 1 });
    expect((await legacy()).outcomes).toEqual({ comeback_push: 1 });
    expect(sentTypes()).toEqual(['trial_comeback']);
    expect(send).toHaveBeenCalledWith(USER, 'trial_comeback', { dedupeKey: `trial_comeback:${ENDED}`, offerId: OFFER, variant: 'saved_plan', nextDayName: 'Full Body A' });
  });

  it('the same person when the comeback cron runs first, and when it creates the row itself', async () => {
    db.getRows('conversion_offers').length = 0;
    db.seed('push_tokens', [device('new', NEW_APP), device('old', OLD_APP)]);
    expect(await comeback()).toMatchObject({ sent: 1, created: 1 });
    expect((await legacy()).outcomes).toEqual({ comeback_push: 1 });
    expect(sentTypes()).toEqual(['trial_comeback']);
  });

  it('a dry run of the legacy cron reports the hand-over too', async () => {
    db.seed('push_tokens', [device('new', NEW_APP)]);
    expect((await legacy({ dryRun: true })).outcomes).toEqual({ comeback_push: 1 });
  });

  it('only older devices: the legacy push, unchanged, even with an offer row; the comeback cron does nothing', async () => {
    db.seed('push_tokens', [device('old', OLD_APP), device('older', []), device('gone', NEW_APP, { is_active: false })]);
    const r = await legacy();
    expect(r).toMatchObject({ enabled: true, candidates: 1, sent: 1, outcomes: { sent: 1 } });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(USER, 'workouts_trial_ended', {
      dedupeKey: `workouts_trial_ended:${ENDED}`,
      deepLink: TRIAL_ENDED_DEEP_LINK,
      endedAt: ENDED,
      accessState: 'trial_ended',
      planName: 'Full Body 3x',
      nextDayName: 'Full Body A',
    });
    expect(await comeback()).toMatchObject({ sent: 0, skipped_no_capable_device: 1 });
    expect(sentTypes()).toEqual(['workouts_trial_ended']);
  });

  it('trial_comeback_push off: the legacy push is unchanged, and no comeback push follows', async () => {
    db.seed('push_tokens', [device('new', NEW_APP), device('old', OLD_APP)]);
    config([...PRICING, rc('trial_comeback', 'on'), rc('trial_comeback_push', 'off')]);
    expect((await legacy()).outcomes).toEqual({ sent: 1 });
    expect(send).toHaveBeenCalledWith(USER, 'workouts_trial_ended', expect.objectContaining({ dedupeKey: `workouts_trial_ended:${ENDED}`, accessState: 'trial_ended' }));
    expect((await comeback()).outcomes).toEqual({ push_off: 1 });
    expect(sentTypes()).toEqual(['workouts_trial_ended']);
  });

  it.each([
    ['trial_comeback off', [rc('trial_comeback', 'off')]],
    ['the code defaults (nothing switched on)', []],
    ['the master switch off', [rc('trial_comeback', 'on'), rc('conversion_sprint_enabled', 'off')]],
  ])('%s: the legacy push is unchanged', async (_name, rows) => {
    db.seed('push_tokens', [device('new', NEW_APP)]);
    config([...PRICING, ...rows]);
    expect((await legacy()).outcomes).toEqual({ sent: 1 });
    expect((await comeback()).sent).toBe(0);
    expect(sentTypes()).toEqual(['workouts_trial_ended']);
  });

  it('no offer row, a row of another variant, or a row of an earlier trial: the legacy push', async () => {
    db.seed('push_tokens', [device('new', NEW_APP)]);
    config([...PRICING, rc('trial_comeback', 'on'), rc('trial_comeback_push', 'off')]); // keeps the comeback cron out of these three
    for (const rows of [[], [offer({ variant: 'trial_activity', facts: { mealsLogged: 3 } })], [offer({ anchor_at: '2026-10-01T18:00:00.000Z', status: 'expired' })]]) {
      db.getRows('conversion_offers').length = 0;
      db.seed('conversion_offers', rows);
      db.getRows('notification_log').length = 0;
      send.mockClear();
      expect((await legacy()).outcomes).toEqual({ sent: 1 });
      expect(sentTypes()).toEqual(['workouts_trial_ended']);
    }
  });

  it('a second ended trial: the pushed offer row of the first trial does not silence this one', async () => {
    db.getRows('conversion_offers').length = 0;
    db.seed('conversion_offers', [offer({ anchor_at: '2026-10-01T18:00:00.000Z', status: 'expired', push_sent_at: '2026-10-02T18:30:00.000Z' })]);
    db.seed('push_tokens', [device('new', NEW_APP)]);
    expect((await legacy()).outcomes).toEqual({ sent: 1 });
    expect(send).toHaveBeenCalledWith(USER, 'workouts_trial_ended', expect.objectContaining({ endedAt: ENDED, accessState: 'trial_ended' }));
  });

  it('a row of another variant with the comeback push on: still exactly one push, the legacy one', async () => {
    db.getRows('conversion_offers').length = 0;
    db.seed('conversion_offers', [offer({ variant: 'generic', facts: {} })]);
    db.seed('push_tokens', [device('new', NEW_APP)]);
    expect((await legacy()).outcomes).toEqual({ sent: 1 });
    expect((await comeback()).outcomes).toEqual({ variant_not_saved_plan: 1 });
    expect(sentTypes()).toEqual(['workouts_trial_ended']);
  });

  it('the offer cannot be served (the pricing discount is off): the legacy push goes out, the comeback push does not', async () => {
    db.seed('push_tokens', [device('new', NEW_APP)]);
    config([rc('paywall_offering_id', 'q5_annual_3999_7d'), rc('paywall_exit_save_enabled', 'off'), rc('trial_comeback', 'on')]);
    expect((await legacy()).outcomes).toEqual({ sent: 1 });
    expect((await comeback()).sent).toBe(0);
    expect(sentTypes()).toEqual(['workouts_trial_ended']);
  });

  it('the legacy push went out first (it could not see the offer yet): the comeback cron stands down', async () => {
    db.getRows('conversion_offers').length = 0;
    db.seed('push_tokens', [device('new', NEW_APP), device('old', OLD_APP)]);
    expect((await legacy()).outcomes).toEqual({ sent: 1 });
    expect((await comeback()).outcomes).toEqual({ legacy_push_sent: 1 });
    expect(sentTypes()).toEqual(['workouts_trial_ended']);
  });

  it('a later pass-ended episode still gets the legacy push for a person who has an offer row', async () => {
    // The trial ended in November and has its offer row (pushed back then); a Pro pass ended yesterday.
    const TRIAL_END = '2026-11-20T18:00:00.000Z';
    db.getRows('profiles').length = 0;
    db.seed('profiles', [profile({ trial_started_at: '2026-11-13T18:00:00.000Z', trial_ends_at: TRIAL_END, subscription_expires_at: TRIAL_END })]);
    db.getRows('conversion_offers').length = 0;
    db.seed('conversion_offers', [offer({ anchor_at: TRIAL_END, status: 'expired', push_sent_at: '2026-11-21T18:30:00.000Z' })]);
    db.seed('reward_claims', [{ user_id: USER, offer: 'pro_pass', status: 'granted', granted_at: '2026-12-08T20:00:00.000Z', reward: { expiresAt: '2026-12-09T20:00:00.000Z' } }]);
    db.seed('push_tokens', [device('new', NEW_APP)]);
    const r = await legacy();
    expect(r.outcomes).toEqual({ sent: 1 });
    expect(send).toHaveBeenCalledWith(USER, 'workouts_trial_ended', expect.objectContaining({ accessState: 'pass_ended', endedAt: '2026-12-09T20:00:00.000Z', planName: 'Full Body 3x' }));
    expect(sentTypes()).toEqual(['workouts_trial_ended']);
  });

  it('a pass-ended episode is never handed over, even when the comeback push would cover that instant', async () => {
    const check = vi.spyOn(ComebackPushService, 'coversTrialEnd').mockResolvedValue(true);
    db.getRows('profiles').length = 0;
    db.seed('profiles', [profile({ trial_started_at: null, trial_ends_at: null, subscription_status: null, subscription_platform: null, subscription_expires_at: null })]);
    db.seed('reward_claims', [{ user_id: USER, offer: 'pro_pass', status: 'granted', granted_at: '2026-12-08T20:00:00.000Z', reward: { expiresAt: '2026-12-09T20:00:00.000Z' } }]);
    db.seed('push_tokens', [device('new', NEW_APP)]);
    expect((await legacy()).outcomes).toEqual({ sent: 1 });
    expect(check).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith(USER, 'workouts_trial_ended', expect.objectContaining({ accessState: 'pass_ended' }));
  });

  it('the hand-over check failing leaves the legacy push as it was', async () => {
    vi.spyOn(ComebackPushService, 'coversTrialEnd').mockRejectedValue(new Error('offers down'));
    db.seed('push_tokens', [device('new', NEW_APP)]);
    expect((await legacy()).outcomes).toEqual({ sent: 1 });
    expect(sentTypes()).toEqual(['workouts_trial_ended']);
  });

  it('the check runs only when a trial-ended push is about to go out', async () => {
    const check = vi.spyOn(ComebackPushService, 'coversTrialEnd');
    db.seed('push_tokens', [device('new', NEW_APP)]);
    // Too early, no plan, already announced, kill switch off: the comeback service is not asked.
    await WorkoutTrialEndedPushService.run({ now: at('2026-12-10T16:59:00Z') });
    db.getRows('workout_plans').length = 0;
    await legacy();
    vi.stubEnv('WORKOUTS_TRIAL_ENDED_PUSH_ENABLED', '');
    await legacy();
    expect(check).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
});
