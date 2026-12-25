import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { trackServerEventInBackground } from '@/lib/analytics/amplitude-server';
import type * as AmplitudeServer from '@/lib/analytics/amplitude-server';
import { resetCheckoutLedgerLog } from '@/lib/billing/checkout-ledger';
import { sendEmail } from '@/lib/email/email-service';
import { cancelSteps, formatTrialEnd, trialReminderEmail } from '@/lib/email/trial-reminder-email';
import { RemoteConfigService, resetRemoteConfigCache } from '@/lib/remote-config';
import { createAdminSupabase } from '@/lib/supabase-admin';

import { FakeSupabase } from '../../../../__tests__/helpers/fake-supabase';
import { ledgerRow } from '../../../api/billing/checkout/__tests__/ledger-db';
import { GET as CRON } from '../../../api/cron/trial-reminders/route';
import { NotificationOrchestrator, isCapExempt, TYPE_SCREEN_MAP, NOTIFICATION_TEMPLATES, TRIAL_REMINDER_STRIPE_MANAGE_LINE } from '../notification-orchestrator';
import { NotificationPreferencesService } from '../notification-preferences-service';
import { TrialReminderService, needsEmailFallback, trialDays, trialReminderDedupeKey, trialReminderEmailEnabled } from '../trial-reminder-service';
import { UserAudienceService } from '../user-audience-service';

vi.mock('@/lib/supabase-admin', () => ({ createAdminSupabase: vi.fn() }));
vi.mock('@/lib/email/email-service', () => ({ sendEmail: vi.fn() }));
vi.mock('@/lib/analytics/amplitude-server', async (orig) => ({ ...(await orig<typeof AmplitudeServer>()), trackServerEventInBackground: vi.fn() }));

const NOW = new Date('2026-10-30T14:05:00Z'); // 10:05 Toronto
const U1 = '11111111-1111-4111-8111-111111111111';
let db: FakeSupabase;
let prefs: Record<string, any>;

const trialing = (id: string, over: Record<string, any> = {}) => ({
  id,
  timezone: 'America/Toronto',
  subscription_status: 'trialing',
  subscription_will_renew: true,
  trial_reminder_sent_at: null,
  trial_ends_at: '2026-10-31T18:05:00.000Z', // ends tomorrow 14:05 local → send today 10:00
  ...over,
});

beforeEach(() => {
  db = new FakeSupabase({ profiles: { uniqueKey: ['id'], rows: [trialing(U1)] } });
  vi.mocked(createAdminSupabase).mockReturnValue(db as any);
  prefs = { quiet_hours_start: '22:00', quiet_hours_end: '07:00', quiet_hours_timezone: 'America/Toronto' };
  vi.spyOn(NotificationPreferencesService, 'getPreferences').mockImplementation(async () => prefs as any);
  vi.spyOn(NotificationOrchestrator, 'send').mockResolvedValue({ sent: true });
  vi.mocked(sendEmail).mockReset().mockResolvedValue({ success: true, id: 'em_1' });
  vi.mocked(trackServerEventInBackground).mockReset();
  UserAudienceService.resetCache();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('TrialReminderService.run', () => {
  it('sends trial_ending_reminder at ≈10:00 local the day before, with a dedupe key, and stamps the profile', async () => {
    const s = await TrialReminderService.run({ now: NOW });
    expect(s).toMatchObject({ enabled: true, candidates: 1, sent: 1 });
    expect(NotificationOrchestrator.send).toHaveBeenCalledWith(U1, 'trial_ending_reminder', {
      dedupeKey: trialReminderDedupeKey(U1, '2026-10-31T18:05:00.000Z'),
      trialEndsAt: '2026-10-31T18:05:00.000Z',
      endsPhrase: 'tomorrow',
    });
    expect(db.getRows('profiles')[0].trial_reminder_sent_at).toBe(NOW.toISOString());
    // Next hourly run: already reminded → not a candidate.
    expect((await TrialReminderService.run({ now: new Date(NOW.getTime() + 3_600_000) })).candidates).toBe(0);
  });

  it('Workouts 1.2.0: names the saved plan while the workouts_training gate is live (§10.6)', async () => {
    db.seed('feature_gates', [{ feature_key: 'workouts_training', required_tier: 'premium' }]);
    db.seed('workout_plans', [{ id: 'p1', user_id: U1, name: 'Full Body 3x', status: 'active', schedule_mode: 'rotation', rotation_index: 0, started_on: '2026-10-26', updated_at: '2026-10-29T00:00:00Z' }]);
    db.seed('plan_days', [{ id: 'd1', plan_id: 'p1', name: 'Full Body A', position: 0, weekday: null }]);
    await TrialReminderService.run({ now: NOW });
    expect(NotificationOrchestrator.send).toHaveBeenCalledWith(U1, 'trial_ending_reminder', expect.objectContaining({ planName: 'Full Body 3x' }));
    // Gate open (row free / missing): the plan is not at stake, so the reminder does not mention it.
    db.getRows('feature_gates')[0].required_tier = 'free';
    db.getRows('profiles')[0].trial_reminder_sent_at = null;
    vi.mocked(NotificationOrchestrator.send).mockClear();
    await TrialReminderService.run({ now: NOW });
    expect(vi.mocked(NotificationOrchestrator.send).mock.calls[0][2]).not.toHaveProperty('planName');
  });

  it('a trial ending early in the morning is reminded two local days before (≥ 24 h), naming the day', async () => {
    db.getRows('profiles')[0].trial_ends_at = '2026-11-01T11:00:00.000Z'; // Sun Nov 1 07:00 local (EST from 02:00)
    // Sat Oct 31 10:00 local would be 21 h before → too late for a 24 h lead → Fri Oct 30 10:00 (45 h).
    const s = await TrialReminderService.run({ now: NOW });
    expect(s).toMatchObject({ candidates: 1, sent: 1 });
    expect(NotificationOrchestrator.send).toHaveBeenCalledWith(U1, 'trial_ending_reminder', expect.objectContaining({ endsPhrase: 'on Sunday' }));
  });

  it('a 7-day trial is only a candidate inside the 50 h lookahead (no early reminder)', async () => {
    db.getRows('profiles')[0].trial_ends_at = '2026-11-05T18:05:00.000Z'; // 7-day trial started Oct 29
    expect((await TrialReminderService.run({ now: NOW })).candidates).toBe(0);
    expect((await TrialReminderService.run({ now: new Date('2026-11-04T14:05:00Z') })).skipped).toEqual({ not_yet: 1 }); // 09:05 EST
    expect((await TrialReminderService.run({ now: new Date('2026-11-04T15:05:00Z') })).sent).toBe(1); // 10:05 EST, 27 h before the end
  });

  it('too early → waits (no send, no stamp)', async () => {
    const s = await TrialReminderService.run({ now: new Date('2026-10-30T12:05:00Z') });
    expect(s).toMatchObject({ sent: 0, skipped: { not_yet: 1 } });
    expect(NotificationOrchestrator.send).not.toHaveBeenCalled();
  });

  it('quiet hours defer to a later run (late trial start inside quiet hours)', async () => {
    db.getRows('profiles')[0].trial_ends_at = '2026-10-31T16:00:00.000Z'; // ends 12:00 local; the 10:00 slot (Oct 30) was missed
    const night = new Date('2026-10-31T03:30:00Z'); // 23:30 local
    expect(await TrialReminderService.run({ now: night })).toMatchObject({ sent: 0, skipped: { quiet_hours: 1 } });
    expect(db.getRows('profiles')[0].trial_reminder_sent_at).toBeNull();
    expect((await TrialReminderService.run({ now: new Date('2026-10-31T11:05:00Z') })).sent).toBe(1); // 07:05 local
  });

  it('skips cancelled trials (will_renew false), non-trialing users and trials ending outside the window', async () => {
    db.seed('profiles', [
      trialing('22222222-2222-4222-8222-222222222222', { subscription_will_renew: false }),
      trialing('33333333-3333-4333-8333-333333333333', { subscription_status: 'active' }),
      trialing('44444444-4444-4444-8444-444444444444', { trial_ends_at: '2026-11-05T00:00:00.000Z' }),
      trialing('55555555-5555-4555-8555-555555555555', { trial_ends_at: '2026-10-30T14:30:00.000Z' }),
    ]);
    expect((await TrialReminderService.run({ now: NOW })).candidates).toBe(1);
  });

  it('final non-delivery (no device) stamps; a retryable one does not', async () => {
    vi.mocked(NotificationOrchestrator.send).mockResolvedValueOnce({ sent: false, reason: 'no_delivery' });
    await TrialReminderService.run({ now: NOW });
    expect(db.getRows('profiles')[0].trial_reminder_sent_at).toBe(NOW.toISOString());
    db.getRows('profiles')[0].trial_reminder_sent_at = null;
    vi.mocked(NotificationOrchestrator.send).mockResolvedValueOnce({ sent: false, reason: 'quiet_hours' });
    await TrialReminderService.run({ now: NOW });
    expect(db.getRows('profiles')[0].trial_reminder_sent_at).toBeNull();
  });

  it('kill switch', async () => {
    vi.stubEnv('TRIAL_REMINDERS_ENABLED', 'false');
    expect(await TrialReminderService.run({ now: NOW })).toMatchObject({ enabled: false, candidates: 0 });
  });
});

describe('push policy for trial_ending_reminder', () => {
  it('cap-exempt, dashboard deep link, approved copy', () => {
    expect(isCapExempt('trial_ending_reminder')).toBe(true);
    expect(TYPE_SCREEN_MAP.trial_ending_reminder).toBe('dashboard');
    expect(NOTIFICATION_TEMPLATES.trial_ending_reminder({}).body).toBe(
      'Your FitCircle Pro trial ends tomorrow. Keep it, or cancel anytime in Settings → Subscriptions.'
    );
    expect(NOTIFICATION_TEMPLATES.trial_ending_reminder({ endsPhrase: 'on Friday' })).toMatchObject({
      title: 'Your trial ends on Friday',
      body: 'Your FitCircle Pro trial ends on Friday. Keep it, or cancel anytime in Settings → Subscriptions.',
    });
    // Anything unexpected falls back to the approved default.
    expect(NOTIFICATION_TEMPLATES.trial_ending_reminder({ endsPhrase: 'in <b>2</b> days' }).title).toBe('Your trial ends tomorrow');
  });

  it('category toggles never block it; the push master switch does', async () => {
    vi.spyOn(NotificationPreferencesService, 'getPreferences').mockResolvedValue({ journey_enabled: false } as any);
    vi.spyOn(NotificationPreferencesService, 'isPushMasterEnabled').mockResolvedValueOnce(true);
    expect(await NotificationPreferencesService.isTypeEnabled(U1, 'trial_ending_reminder')).toBe(true);
    expect(await NotificationPreferencesService.isTypeEnabled(U1, 'day1_nothing_logged')).toBe(false);
    vi.spyOn(NotificationPreferencesService, 'isPushMasterEnabled').mockResolvedValueOnce(false);
    expect(await NotificationPreferencesService.isTypeEnabled(U1, 'trial_ending_reminder')).toBe(false);
  });
});

describe('cron route', () => {
  it('requires CRON_SECRET', async () => {
    vi.stubEnv('CRON_SECRET', 'cs');
    expect((await CRON(new NextRequest('https://api.test/api/cron/trial-reminders'))).status).toBe(401);
    const ok = await CRON(new NextRequest('https://api.test/api/cron/trial-reminders', { headers: { authorization: 'Bearer cs' } }));
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ success: true, enabled: true });
  });
});

describe('email fallback (ENGAGEMENT_115_SPEC §14.1)', () => {
  const U2 = '22222222-2222-4222-8222-222222222222';
  const withEmail = (over: Record<string, any> = {}) => {
    const row = db.getRows('profiles')[0];
    Object.assign(row, {
      email: 'maya@gmail.com',
      is_admin: false,
      metadata: {},
      subscription_platform: 'app_store',
      subscription_product_id: 'fitcircle_pro_annual',
      trial_started_at: '2026-10-24T18:05:00.000Z', // 7-day trial
      ...over,
    });
  };

  it('push delivered → no email; stamped; Trial Reminder Sent {push, trial_days}', async () => {
    withEmail();
    const s = await TrialReminderService.run({ now: NOW });
    expect(s).toMatchObject({ sent: 1, emailed: 0 });
    expect(sendEmail).not.toHaveBeenCalled();
    expect(db.getRows('profiles')[0].trial_reminder_sent_at).toBe(NOW.toISOString());
    expect(trackServerEventInBackground).toHaveBeenCalledWith(
      expect.objectContaining({ event_type: 'Trial Reminder Sent', user_id: U1, event_properties: { channel: 'push', trial_days: 7 } }),
      expect.any(String)
    );
  });

  it.each([
    ['no_delivery (no token / every send failed)', 'no_delivery'],
    ['push master switch off', 'category_disabled'],
    ['suppressed for a non-quiet reason', 'suppressed_by_streak_lost'],
    ['frequency cap', 'frequency_cap'],
  ])('%s → email, stamped, channel email', async (_label, reason) => {
    withEmail();
    vi.mocked(NotificationOrchestrator.send).mockResolvedValueOnce({ sent: false, reason });
    const s = await TrialReminderService.run({ now: NOW });
    expect(s).toMatchObject({ sent: 1, emailed: 1, skipped: {} });
    expect(sendEmail).toHaveBeenCalledTimes(1);
    const arg = vi.mocked(sendEmail).mock.calls[0][0];
    expect(arg).toMatchObject({
      to: 'maya@gmail.com',
      subject: 'Your FitCircle trial ends tomorrow',
      category: 'trial_reminder',
      idempotencyKey: trialReminderDedupeKey(U1, '2026-10-31T18:05:00.000Z'),
    });
    // End date in the user's zone (Toronto), the plan, App Store cancel steps, no invented price.
    expect(arg.text).toContain('Saturday, October 31 at 2:05 PM EDT');
    expect(arg.text).toContain('your annual plan starts and renews automatically');
    expect(arg.text).toContain('Settings → tap your name (Apple ID) → Subscriptions');
    expect(arg.text).not.toContain('Play Store');
    expect(arg.text).not.toMatch(/\$\d/);
    expect(db.getRows('profiles')[0].trial_reminder_sent_at).toBe(NOW.toISOString());
    expect(trackServerEventInBackground).toHaveBeenCalledWith(expect.objectContaining({ event_properties: { channel: 'email', trial_days: 7 } }), expect.any(String));
  });

  it('quiet hours / deferred / duplicate never email', async () => {
    withEmail();
    for (const reason of ['quiet_hours', 'deferred', 'duplicate']) {
      db.getRows('profiles')[0].trial_reminder_sent_at = null;
      vi.mocked(NotificationOrchestrator.send).mockResolvedValueOnce({ sent: false, reason });
      await TrialReminderService.run({ now: NOW });
    }
    expect(sendEmail).not.toHaveBeenCalled();
    expect(trackServerEventInBackground).not.toHaveBeenCalled();
  });

  it('kill switch TRIAL_REMINDER_EMAIL_ENABLED=false → no email; a final push outcome still stamps', async () => {
    vi.stubEnv('TRIAL_REMINDER_EMAIL_ENABLED', 'false');
    withEmail();
    vi.mocked(NotificationOrchestrator.send).mockResolvedValueOnce({ sent: false, reason: 'no_delivery' });
    expect(await TrialReminderService.run({ now: NOW })).toMatchObject({ sent: 0, skipped: { 'no_delivery+email_disabled': 1 } });
    expect(sendEmail).not.toHaveBeenCalled();
    expect(db.getRows('profiles')[0].trial_reminder_sent_at).toBe(NOW.toISOString());
  });

  it('transient email failure → not stamped (next run retries); permanent failure on a final push → stamped', async () => {
    withEmail();
    vi.mocked(NotificationOrchestrator.send).mockResolvedValue({ sent: false, reason: 'no_delivery' });
    vi.mocked(sendEmail).mockResolvedValueOnce({ success: false, errorName: 'rate_limit_exceeded' });
    expect((await TrialReminderService.run({ now: NOW })).skipped).toEqual({ 'no_delivery+email_rate_limit_exceeded': 1 });
    expect(db.getRows('profiles')[0].trial_reminder_sent_at).toBeNull();
    vi.mocked(sendEmail).mockResolvedValueOnce({ success: false, errorName: 'suppressed' });
    await TrialReminderService.run({ now: NOW });
    expect(db.getRows('profiles')[0].trial_reminder_sent_at).toBe(NOW.toISOString());
    expect(trackServerEventInBackground).not.toHaveBeenCalled();
  });

  it('non-final push reason + permanent email failure → not stamped (push retried next run, as before)', async () => {
    withEmail({ email: null });
    vi.mocked(NotificationOrchestrator.send).mockResolvedValueOnce({ sent: false, reason: 'frequency_cap' });
    expect((await TrialReminderService.run({ now: NOW })).skipped).toEqual({ 'frequency_cap+email_no_address': 1 });
    expect(db.getRows('profiles')[0].trial_reminder_sent_at).toBeNull();
  });

  it('robot / QA test accounts get no email; internal accounts do, but no Amplitude event', async () => {
    withEmail({ email: 'robot@example.com' }); // qa
    vi.mocked(NotificationOrchestrator.send).mockResolvedValue({ sent: false, reason: 'no_delivery' });
    expect((await TrialReminderService.run({ now: NOW })).skipped).toEqual({ 'no_delivery+email_test_account': 1 });
    expect(sendEmail).not.toHaveBeenCalled();

    db.getRows('profiles')[0].trial_reminder_sent_at = null;
    withEmail({ email: 'team@fitcircle.ai' }); // internal
    expect(await TrialReminderService.run({ now: NOW })).toMatchObject({ sent: 1, emailed: 1 });
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(trackServerEventInBackground).not.toHaveBeenCalled();
  });

  it('Play / unknown store → matching cancel steps; monthly plan; unknown plan', async () => {
    db.seed('profiles', [trialing(U2, { email: 'b@gmail.com', subscription_platform: null, subscription_product_id: null })]);
    withEmail({ subscription_platform: 'play_store', subscription_product_id: 'pro_monthly:monthly' });
    vi.mocked(NotificationOrchestrator.send).mockResolvedValue({ sent: false, reason: 'no_delivery' });
    expect(await TrialReminderService.run({ now: NOW })).toMatchObject({ sent: 2, emailed: 2 });
    const [play, unknown] = vi.mocked(sendEmail).mock.calls.map((c) => c[0]);
    expect(play.text).toContain('Payments & subscriptions → Subscriptions');
    expect(play.text).not.toContain('Apple ID');
    expect(play.text).toContain('your monthly plan starts');
    expect(unknown.text).toContain('Apple ID');
    expect(unknown.text).toContain('Payments & subscriptions');
    expect(unknown.text).toContain('your FitCircle Pro subscription starts');
  });
});

describe('trial reminder helpers', () => {
  it('needsEmailFallback', () => {
    expect(needsEmailFallback({ sent: true })).toBe(false);
    for (const r of ['quiet_hours', 'deferred', 'duplicate']) expect(needsEmailFallback({ sent: false, reason: r })).toBe(false);
    for (const r of ['no_delivery', 'category_disabled', 'suppressed_by_x', 'unknown_type', undefined]) expect(needsEmailFallback({ sent: false, reason: r })).toBe(true);
  });
  it('trialReminderEmailEnabled defaults on', () => {
    expect(trialReminderEmailEnabled({} as any)).toBe(true);
    expect(trialReminderEmailEnabled({ TRIAL_REMINDER_EMAIL_ENABLED: 'off' } as any)).toBe(false);
    expect(trialReminderEmailEnabled({ TRIAL_REMINDER_EMAIL_ENABLED: 'true' } as any)).toBe(true);
  });
  it('trialDays', () => {
    expect(trialDays('2026-10-24T18:05:00Z', '2026-10-31T18:05:00Z')).toBe(7);
    expect(trialDays('2026-10-28T18:05:00Z', '2026-10-31T17:00:00Z')).toBe(3);
    expect(trialDays(null, '2026-10-31T18:05:00Z')).toBeUndefined();
    expect(trialDays('2026-11-01T00:00:00Z', '2026-10-31T18:05:00Z')).toBeUndefined();
  });
  it('template: price only when given; escaped; stripe → web billing', () => {
    const base = { trialEndsAt: new Date('2026-10-31T18:05:00Z'), timezone: 'Europe/London', endsPhrase: 'on Saturday', store: 'app_store' as const, plan: 'annual' as const, postalAddress: null };
    expect(trialReminderEmail({ ...base, price: '£29.99' }).text).toContain('your annual plan starts at £29.99/year');
    expect(trialReminderEmail(base).text).not.toContain('£');
    expect(trialReminderEmail({ ...base, price: '<b>1</b>' }).html).not.toContain('<b>1</b>');
    expect(formatTrialEnd(base.trialEndsAt, 'Europe/London')).toBe('Saturday, October 31 at 6:05 PM GMT');
    expect(cancelSteps('stripe')[0].url).toBe('https://www.fitcircle.ai/settings/billing');
    expect(trialReminderEmail(base).subject).toBe('Your FitCircle trial ends on Saturday');
  });
});

/**
 * docs/CONVERSION_SPRINT_SPEC.md §5.8: a person billed through Stripe is ALWAYS emailed, with the
 * first charge and its date from the checkout ledger and the billing settings link, and their push
 * says where to manage the plan. All of it is behind remote-config key web_billing_emails (default
 * on); off restores the reminder above for everyone. Amounts are ledger test inputs (minor units).
 */
describe('Stripe-billed trials (web_billing_emails)', () => {
  const LEDGER = 'web_checkout_sessions';
  const TRIAL_END = '2026-10-31T18:05:00.000Z';
  const DEDUPE = trialReminderDedupeKey(U1, TRIAL_END);
  const BILLING_URL = 'https://www.fitcircle.ai/settings/billing';
  const CHARGE_LINE = 'Your card will be charged $39.99 on October 31, 2026. Your annual plan then renews at $39.99 every year until you cancel.';
  const TODAY_LINE = 'After that, your FitCircle Pro subscription starts and renews automatically.';
  const HOUR = 3_600_000;

  const stripeBilled = (over: Record<string, any> = {}) =>
    Object.assign(db.getRows('profiles')[0], {
      email: 'person@example.test',
      is_admin: false,
      metadata: {},
      subscription_platform: 'stripe',
      subscription_product_id: 'prod_test_pro',
      trial_started_at: '2026-10-24T18:05:00.000Z', // 7-day trial
      ...over,
    });
  /** The checkout ledger row of this trial, completed, with the first charge the webhook stored. */
  const seedLedger = (over: Record<string, any> = {}) =>
    db.seed(LEDGER, [
      ledgerRow({
        user_id: U1,
        status: 'completed',
        completed_at: '2026-10-24T18:05:02.000Z',
        stripe_subscription_id: 'sub_test_reminder',
        trial_ends_at: '2026-10-31T18:05:02.000Z',
        first_amount: 3999,
        first_charge_at: '2026-10-31T18:05:02.000Z',
        ...over,
      }),
    ]);
  const switchOff = () => {
    db.seed('remote_config_defaults', [{ config_key: 'web_billing_emails', value: 'off', updated_by: 'test', updated_at: '2026-10-01T00:00:00Z' }]);
    resetRemoteConfigCache();
  };
  const pushData = (call = 0) => vi.mocked(NotificationOrchestrator.send).mock.calls[call][2];
  const emailArg = (call = 0) => vi.mocked(sendEmail).mock.calls[call][0];
  const stamped = () => db.getRows('profiles')[0].trial_reminder_sent_at;
  const tracked = () => vi.mocked(trackServerEventInBackground).mock.calls.map((c) => (c[0].event_properties as Record<string, unknown>).channel);

  beforeEach(() => {
    resetRemoteConfigCache();
    resetCheckoutLedgerLog();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => resetRemoteConfigCache());

  describe('the key on (its default)', () => {
    it('a delivered push does not stop the email: both go out, with the amount and date from the ledger', async () => {
      stripeBilled();
      seedLedger();
      const s = await TrialReminderService.run({ now: NOW });
      expect(s).toMatchObject({ candidates: 1, sent: 1, emailed: 1, skipped: {} });

      // The push says where a Stripe-billed plan is managed (the orchestrator flag).
      expect(NotificationOrchestrator.send).toHaveBeenCalledTimes(1);
      expect(NotificationOrchestrator.send).toHaveBeenCalledWith(U1, 'trial_ending_reminder', { dedupeKey: DEDUPE, trialEndsAt: TRIAL_END, endsPhrase: 'tomorrow', stripeBilled: true });
      expect(NOTIFICATION_TEMPLATES.trial_ending_reminder(pushData() as any).body).toBe(`Your FitCircle Pro trial ends tomorrow. ${TRIAL_REMINDER_STRIPE_MANAGE_LINE}`);
      expect(TRIAL_REMINDER_STRIPE_MANAGE_LINE).toBe('Manage it in Settings, Billing on fitcircle.ai.');

      expect(sendEmail).toHaveBeenCalledTimes(1);
      expect(emailArg()).toMatchObject({ to: 'person@example.test', subject: 'Your FitCircle trial ends tomorrow', category: 'trial_reminder', idempotencyKey: DEDUPE });
      const text = String(emailArg().text);
      expect(text).toContain(CHARGE_LINE);
      expect(text).toContain(`Manage billing: ${BILLING_URL}`);
      expect(text).toContain('On the web: Sign in at fitcircle.ai → Settings → Billing → Manage subscription → Cancel.');
      expect(text).not.toContain('Apple ID');
      expect(String(emailArg().html)).toContain(`href="${BILLING_URL}"`);

      expect(stamped()).toBe(NOW.toISOString());
      // One reminder, one event.
      expect(tracked()).toEqual(['push']);
      // The next hourly run has nothing to do.
      expect((await TrialReminderService.run({ now: new Date(NOW.getTime() + HOUR) })).candidates).toBe(0);
      expect(sendEmail).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['no device', 'no_delivery'],
      ['push master switch off', 'category_disabled'],
      ['frequency cap', 'frequency_cap'],
    ])('the push cannot be delivered (%s): the email still goes out, and is the channel', async (_label, reason) => {
      stripeBilled();
      seedLedger();
      vi.mocked(NotificationOrchestrator.send).mockResolvedValueOnce({ sent: false, reason });
      expect(await TrialReminderService.run({ now: NOW })).toMatchObject({ sent: 1, emailed: 1, skipped: {} });
      expect(String(emailArg().text)).toContain(CHARGE_LINE);
      expect(stamped()).toBe(NOW.toISOString());
      expect(tracked()).toEqual(['email']);
    });

    it('the amount and date are in the person’s zone and the row’s currency, and only the ledger’s', async () => {
      stripeBilled({ timezone: 'Pacific/Auckland' });
      prefs = {};
      seedLedger({ currency: 'eur', unit_amount: 3599, quoted_first_amount: 3599, first_amount: 3599 });
      // The trial ends at 07:05 on November 1 in Auckland, so the reminder goes out at 10:05 on
      // October 30 there (the last 10:00 that is a full day ahead).
      expect(await TrialReminderService.run({ now: new Date('2026-10-29T21:05:00Z') })).toMatchObject({ sent: 1, emailed: 1 });
      const text = String(emailArg().text);
      expect(text).toContain('Your card will be charged €35.99 on November 1, 2026. Your annual plan then renews at €35.99 every year until you cancel.');
      expect(text).not.toContain('$');
    });

    it('a discounted first charge: that amount is stated, and no renewal figure is guessed', async () => {
      stripeBilled();
      seedLedger({ first_amount: 1999, promotion_codes_allowed: true, disclosure_version: 'web-checkout-1:amount_free' });
      await TrialReminderService.run({ now: NOW });
      const text = String(emailArg().text);
      expect(text).toContain('Your card will be charged $19.99 on October 31, 2026. Your annual plan then renews every year until you cancel.');
      expect(text).not.toContain('$39.99');
    });

    it('a monthly plan', async () => {
      stripeBilled();
      seedLedger({ plan: 'monthly', unit_amount: 999, quoted_first_amount: 999, first_amount: 999 });
      await TrialReminderService.run({ now: NOW });
      expect(String(emailArg().text)).toContain('Your card will be charged $9.99 on October 31, 2026. Your monthly plan then renews at $9.99 every month until you cancel.');
    });

    it('the first charge was never stored, but the session could not change the amount: the quoted amount at the trial end', async () => {
      stripeBilled();
      seedLedger({ first_amount: null, first_charge_at: null });
      await TrialReminderService.run({ now: NOW });
      expect(String(emailArg().text)).toContain(CHARGE_LINE);
    });

    it.each([
      ['no ledger row (a session from before the ledger)', () => {}],
      ['a row whose first charge is not known (promotion codes were allowed)', () => seedLedger({ first_amount: null, first_charge_at: null, promotion_codes_allowed: true, disclosure_version: 'web-checkout-1:amount_free' })],
      ['only the row of an earlier trial', () => seedLedger({ trial_ends_at: '2026-09-01T18:05:02.000Z', first_charge_at: '2026-09-01T18:05:02.000Z' })],
      ['only another person’s row', () => seedLedger({ user_id: '22222222-2222-4222-8222-222222222222' })],
      ['only a row that was never completed', () => seedLedger({ status: 'created', completed_at: null })],
    ])('%s: still emailed, and the email states no amount', async (_label, seed) => {
      stripeBilled();
      seed();
      expect(await TrialReminderService.run({ now: NOW })).toMatchObject({ sent: 1, emailed: 1 });
      const text = String(emailArg().text);
      expect(text).not.toMatch(/[$€£]\s?\d/);
      expect(text).not.toContain('Your card will be charged');
      expect(text).toContain(`Manage billing: ${BILLING_URL}`);
      expect(stamped()).toBe(NOW.toISOString());
    });

    it('a row with a known plan but no known charge still names the plan', async () => {
      stripeBilled();
      seedLedger({ first_amount: null, first_charge_at: null, promotion_codes_allowed: true, disclosure_version: 'web-checkout-1:amount_free' });
      await TrialReminderService.run({ now: NOW });
      expect(String(emailArg().text)).toContain('After that, your annual plan starts and renews automatically.');
    });

    it('the ledger cannot be read: the reminder is not held up, and states no amount', async () => {
      stripeBilled();
      seedLedger();
      const from = db.from.bind(db);
      vi.spyOn(db, 'from').mockImplementation((table: string) => {
        if (table === LEDGER) throw new Error('ledger unavailable');
        return from(table);
      });
      expect(await TrialReminderService.run({ now: NOW })).toMatchObject({ sent: 1, emailed: 1 });
      expect(String(emailArg().text)).toContain(TODAY_LINE);
      expect(String(emailArg().text)).not.toMatch(/\$\d/);
    });

    it('quiet hours and a deferral still wait: no email, no stamp, nothing counted', async () => {
      stripeBilled();
      seedLedger();
      for (const reason of ['quiet_hours', 'deferred']) {
        vi.mocked(NotificationOrchestrator.send).mockResolvedValueOnce({ sent: false, reason });
        expect(await TrialReminderService.run({ now: NOW })).toMatchObject({ sent: 0, emailed: 0, skipped: { [reason]: 1 } });
      }
      expect(sendEmail).not.toHaveBeenCalled();
      expect(stamped()).toBeNull();
      expect(tracked()).toEqual([]);
    });

    it('the email fails for a passing reason after the push went out: not stamped; the next run sends the email, not a second push event', async () => {
      stripeBilled();
      seedLedger();
      vi.mocked(sendEmail).mockResolvedValueOnce({ success: false, errorName: 'rate_limit_exceeded' });
      // The push was delivered, so the reminder counts as sent; the email is still owed.
      expect(await TrialReminderService.run({ now: NOW })).toMatchObject({ sent: 1, emailed: 0, skipped: {} });
      expect(stamped()).toBeNull();
      expect(tracked()).toEqual(['push']);

      // Next hour: the orchestrator dedupes the push; the email goes out and the reminder is done.
      const later = new Date(NOW.getTime() + HOUR);
      vi.mocked(NotificationOrchestrator.send).mockResolvedValueOnce({ sent: false, reason: 'duplicate' });
      expect(await TrialReminderService.run({ now: later })).toMatchObject({ sent: 1, emailed: 1, skipped: {} });
      expect(sendEmail).toHaveBeenCalledTimes(2);
      expect(emailArg(1).idempotencyKey).toBe(DEDUPE);
      expect(stamped()).toBe(later.toISOString());
      expect(tracked()).toEqual(['push']);
    });

    it('an email that can never be sent does not keep the reminder open once the push is final', async () => {
      stripeBilled({ email: null });
      expect(await TrialReminderService.run({ now: NOW })).toMatchObject({ sent: 1, emailed: 0, skipped: {} });
      expect(sendEmail).not.toHaveBeenCalled();
      expect(stamped()).toBe(NOW.toISOString());
      expect(tracked()).toEqual(['push']);
    });

    it('neither channel worked for a passing reason: not stamped, and the reason names both', async () => {
      stripeBilled();
      vi.mocked(NotificationOrchestrator.send).mockResolvedValueOnce({ sent: false, reason: 'frequency_cap' });
      vi.mocked(sendEmail).mockResolvedValueOnce({ success: false, errorName: 'network_error' });
      expect(await TrialReminderService.run({ now: NOW })).toMatchObject({ sent: 0, emailed: 0, skipped: { 'frequency_cap+email_network_error': 1 } });
      expect(stamped()).toBeNull();
      expect(tracked()).toEqual([]);
    });

    it('TRIAL_REMINDER_EMAIL_ENABLED=false still switches every reminder email off', async () => {
      vi.stubEnv('TRIAL_REMINDER_EMAIL_ENABLED', 'false');
      stripeBilled();
      seedLedger();
      expect(await TrialReminderService.run({ now: NOW })).toMatchObject({ sent: 1, emailed: 0 });
      expect(sendEmail).not.toHaveBeenCalled();
      expect(pushData()).toMatchObject({ stripeBilled: true });
      expect(stamped()).toBe(NOW.toISOString());
    });

    it('robot and QA accounts get no email; a team account does, and no Amplitude event', async () => {
      stripeBilled({ email: 'robot@example.com' }); // qa
      seedLedger();
      expect(await TrialReminderService.run({ now: NOW })).toMatchObject({ sent: 1, emailed: 0 });
      expect(sendEmail).not.toHaveBeenCalled();

      stripeBilled({ email: 'team@fitcircle.ai', trial_reminder_sent_at: null }); // internal
      expect(await TrialReminderService.run({ now: NOW })).toMatchObject({ sent: 1, emailed: 1 });
      expect(sendEmail).toHaveBeenCalledTimes(1);
      expect(tracked()).toEqual([]);
    });

    it('remote config cannot be read: the code default (on) applies', async () => {
      stripeBilled();
      seedLedger();
      vi.spyOn(RemoteConfigService, 'enumValue').mockRejectedValue(new Error('remote config unavailable'));
      expect(await TrialReminderService.run({ now: NOW })).toMatchObject({ sent: 1, emailed: 1 });
      expect(pushData()).toMatchObject({ stripeBilled: true });
    });
  });

  describe('the key off: the reminder is exactly today’s, for a Stripe-billed person too', () => {
    it('push delivered: today’s push data, no email, stamped, channel push', async () => {
      stripeBilled();
      seedLedger();
      switchOff();
      expect(await TrialReminderService.run({ now: NOW })).toMatchObject({ sent: 1, emailed: 0, skipped: {} });
      expect(NotificationOrchestrator.send).toHaveBeenCalledWith(U1, 'trial_ending_reminder', { dedupeKey: DEDUPE, trialEndsAt: TRIAL_END, endsPhrase: 'tomorrow' });
      expect(pushData()).not.toHaveProperty('stripeBilled');
      expect(NOTIFICATION_TEMPLATES.trial_ending_reminder(pushData() as any).body).toBe('Your FitCircle Pro trial ends tomorrow. Keep it, or cancel anytime in Settings → Subscriptions.');
      expect(sendEmail).not.toHaveBeenCalled();
      expect(stamped()).toBe(NOW.toISOString());
      expect(tracked()).toEqual(['push']);
    });

    it('push not delivered: the fallback email, in today’s words, with no ledger amount even though the ledger has one', async () => {
      stripeBilled();
      seedLedger();
      switchOff();
      vi.mocked(NotificationOrchestrator.send).mockResolvedValueOnce({ sent: false, reason: 'no_delivery' });
      expect(await TrialReminderService.run({ now: NOW })).toMatchObject({ sent: 1, emailed: 1 });
      const off = emailArg();

      // The same email as before this build: rendered from the same inputs, without a charge.
      const expected = trialReminderEmail({ trialEndsAt: new Date(TRIAL_END), timezone: 'America/Toronto', endsPhrase: 'tomorrow', store: 'stripe', plan: 'other', price: null });
      expect(off.text).toBe(expected.text);
      expect(off.html).toBe(expected.html);
      expect(off.subject).toBe(expected.subject);
      expect(String(off.text)).toContain(TODAY_LINE);
      expect(String(off.text)).not.toMatch(/\$\d/);
      expect(tracked()).toEqual(['email']);
    });

    it('quiet hours, a duplicate and a deferral never email, as today', async () => {
      stripeBilled();
      switchOff();
      for (const reason of ['quiet_hours', 'deferred', 'duplicate']) {
        db.getRows('profiles')[0].trial_reminder_sent_at = null;
        vi.mocked(NotificationOrchestrator.send).mockResolvedValueOnce({ sent: false, reason });
        await TrialReminderService.run({ now: NOW });
      }
      expect(sendEmail).not.toHaveBeenCalled();
    });

    it('the ledger is not read', async () => {
      stripeBilled();
      seedLedger();
      switchOff();
      const read = vi.spyOn(db, 'from');
      vi.mocked(NotificationOrchestrator.send).mockResolvedValueOnce({ sent: false, reason: 'no_delivery' });
      await TrialReminderService.run({ now: NOW });
      expect(read.mock.calls.map((c) => c[0])).not.toContain(LEDGER);
    });
  });

  describe('people billed by the App Store or Google Play: unchanged in both states', () => {
    const storeBilled = (platform: string) =>
      Object.assign(db.getRows('profiles')[0], {
        email: 'person@example.test',
        is_admin: false,
        metadata: {},
        subscription_platform: platform,
        subscription_product_id: 'fitcircle_pro_annual',
        trial_started_at: '2026-10-24T18:05:00.000Z',
        trial_reminder_sent_at: null,
      });

    it.each([['app_store'], ['play_store']])('%s: the same push data and no email after a delivered push, key on or off; the key and the ledger are never read', async (platform) => {
      const config = vi.spyOn(RemoteConfigService, 'enumValue');
      const read = vi.spyOn(db, 'from');
      // A ledger row that would match, to show it is not used for a store-billed trial.
      seedLedger();
      for (const off of [false, true]) {
        storeBilled(platform);
        if (off) switchOff();
        vi.mocked(NotificationOrchestrator.send).mockClear();
        expect(await TrialReminderService.run({ now: NOW })).toMatchObject({ sent: 1, emailed: 0 });
        expect(NotificationOrchestrator.send).toHaveBeenCalledWith(U1, 'trial_ending_reminder', { dedupeKey: DEDUPE, trialEndsAt: TRIAL_END, endsPhrase: 'tomorrow' });
      }
      expect(sendEmail).not.toHaveBeenCalled();
      expect(config).not.toHaveBeenCalled();
      expect(read.mock.calls.map((c) => c[0])).not.toContain(LEDGER);
      expect(read.mock.calls.map((c) => c[0])).not.toContain('remote_config_defaults');
    });

    it.each([['app_store'], ['play_store']])('%s: the fallback email is the same text, key on or off', async (platform) => {
      seedLedger();
      const texts: string[] = [];
      for (const off of [false, true]) {
        storeBilled(platform);
        if (off) switchOff();
        vi.mocked(NotificationOrchestrator.send).mockResolvedValueOnce({ sent: false, reason: 'no_delivery' });
        expect(await TrialReminderService.run({ now: NOW })).toMatchObject({ sent: 1, emailed: 1 });
        texts.push(String(vi.mocked(sendEmail).mock.calls.at(-1)?.[0].text));
      }
      expect(texts[0]).toBe(texts[1]);
      const expected = trialReminderEmail({ trialEndsAt: new Date(TRIAL_END), timezone: 'America/Toronto', endsPhrase: 'tomorrow', store: platform as 'app_store' | 'play_store', plan: 'annual', price: null });
      expect(texts[0]).toBe(expected.text);
      expect(texts[0]).not.toMatch(/\$\d/);
      expect(texts[0]).not.toContain('fitcircle.ai/settings/billing');
    });
  });
});
