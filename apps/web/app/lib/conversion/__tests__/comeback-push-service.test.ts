/**
 * The comeback cron (docs/CONVERSION_SPRINT_SPEC.md §7.2, §4.4): who gets the `trial_comeback`
 * push and when, the capable-device pre-filter, once per ended trial, the suppression pair with
 * the win-back ladder, the dry run, the expiry sweep after the purchase reconcile, and the answer
 * the legacy trial-ended push asks for (`coversTrialEnd`).
 *
 * Real: ComebackPushService, ConversionOfferService and its rules, ConversionFlags, remote config,
 * the pricing resolver, the plan snapshot. Fake: the database (the offers suite's OffersDb) and
 * NotificationOrchestrator.send (its wire payload is built for real in one test). No network.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetComebackStateLog } from '@/lib/conversion/comeback-state';
import {
  EXIT_OFFERING,
  NOW,
  OFFERS_ON,
  type OffersDb,
  OTHER_USER,
  USER,
  at,
  offerEventRow,
  offerRow,
  offersDb,
  offersOf,
  openOfferRow,
  profileRow,
  setKey,
  storeEvent,
  trialStartEvent,
} from '@/lib/conversion/offers/__tests__/fake-db';
import { ConversionOfferService, resetOffersLog } from '@/lib/conversion/offers/service';
import { resetRemoteConfigCache } from '@/lib/remote-config';
import { NOTIFICATION_TEMPLATES, NotificationOrchestrator, REQUIRED_CLIENT_FEATURE, type NotificationData, type NotificationType } from '@/lib/services/notification-orchestrator';
import { forDevice, type PushNotification } from '@/lib/services/push-service';
import { createAdminSupabase } from '@/lib/supabase-admin';
import { TRIAL_ENDED_LOOKBACK_MS, TRIAL_ENDED_SEND_FROM_HOUR, trialEndedPushDecision } from '@/lib/workouts/services/trial-ended-push-service';

import {
  COMEBACK_PUSH_LOOKBACK_MS,
  COMEBACK_PUSH_SEND_FROM_HOUR,
  ComebackPushService,
  comebackPushSlot,
  usersWithConversionDevice,
} from '../comeback-push-service';

vi.mock('@/lib/supabase-admin', () => ({ createAdminSupabase: vi.fn() }));

type Row = Record<string, unknown>;

/** The default person: time zone UTC, trial ended yesterday 15:00, so NOW (15:00 today) is inside the slot. */
const STARTED = at(-8);
const ENDED = at(-1);
const now = (iso: string = NOW) => new Date(iso);

let db: OffersDb;
const send = vi.fn();

function withDb(next: OffersDb): OffersDb {
  db = next;
  vi.mocked(createAdminSupabase).mockReturnValue(db as never);
  resetRemoteConfigCache();
  return db;
}
function config(key: string, value: unknown): void {
  setKey(db, key, value);
  resetRemoteConfigCache();
}
const lapsed = (over: Row = {}) => profileRow({ trial_started_at: STARTED, trial_ends_at: ENDED, ...over });

let tokenSeq = 0;
const token = (features: string[] | null, over: Row = {}): Row => {
  tokenSeq += 1;
  return { id: `tok-${tokenSeq}`, user_id: USER, token: `device-${tokenSeq}`, platform: 'ios', is_active: true, client_features: features, ...over };
};
const CAPABLE = ['workouts@1', 'paywall_exit_save@1', 'conversion@1'];
const SHIPPED = ['workouts@1', 'promo_style@1'];

function plan(userId: string = USER): void {
  db.seed('workout_plans', [{ id: `plan-${userId}`, user_id: userId, name: 'Full Body 3x', status: 'active', schedule_mode: 'rotation', rotation_index: 1, started_on: '2026-12-28', updated_at: at(-2) }]);
  db.seed('plan_days', [
    { id: `day-a-${userId}`, plan_id: `plan-${userId}`, name: 'Day A', position: 0, weekday: null },
    { id: `day-b-${userId}`, plan_id: `plan-${userId}`, name: 'Day B', position: 1, weekday: null },
  ]);
}
/** A lapsed trialist with a saved plan, an App Store trial and one 1.2.2 device. */
function ready(): void {
  plan();
  db.seed('subscription_events', [trialStartEvent({ event_timestamp: STARTED })]);
  db.seed('push_tokens', [token(CAPABLE)]);
}
const savedRow = (over: Row = {}) => offerRow({ anchor_at: ENDED, variant: 'saved_plan', facts: { planName: 'Full Body 3x', weekNumber: 2, nextDayName: 'Day B' }, open_by: at(13), ...over });
const stored = (userId: string = USER) => offersOf(db, userId)[0];
const run = (opts: Parameters<typeof ComebackPushService.run>[0] = {}) => ComebackPushService.run({ now: now(), ...opts });
const logRow = (type: string, hoursAgo: number, over: Row = {}): Row => ({ id: db.uuid(), user_id: USER, notification_type: type, data: {}, sent_at: at(0, -hoursAgo), suppressed: false, ...over });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(NOW));
  vi.stubEnv('MEAL_DRAFTS_ENABLED', 'true');
  resetComebackStateLog();
  resetOffersLog();
  vi.mocked(createAdminSupabase).mockReset();
  withDb(offersDb(OFFERS_ON, { trial_started_at: STARTED, trial_ends_at: ENDED }));
  send.mockReset().mockResolvedValue({ sent: true });
  vi.spyOn(NotificationOrchestrator, 'send').mockImplementation(send as never);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('the slot (pure)', () => {
  it('from 10:00 local on the day after the trial ended, that day only', () => {
    const LA = 'America/Los_Angeles';
    const ended = '2026-12-09T18:00:00.000Z'; // Wed 10:00 in Los Angeles
    expect(comebackPushSlot(ended, LA, now('2026-12-09T23:00:00Z'))).toBe('too_early');
    expect(comebackPushSlot(ended, LA, now('2026-12-10T17:59:00Z'))).toBe('too_early'); // Thu 09:59
    expect(comebackPushSlot(ended, LA, now('2026-12-10T18:00:00Z'))).toBe('now'); // Thu 10:00
    expect(comebackPushSlot(ended, LA, now('2026-12-11T07:59:00Z'))).toBe('now'); // Thu 23:59
    expect(comebackPushSlot(ended, LA, now('2026-12-11T08:00:00Z'))).toBe('too_late'); // Fri 00:00
    // An unknown time zone is read as the workouts default, never an error.
    expect(['too_early', 'now', 'too_late']).toContain(comebackPushSlot(ended, 'Not/AZone', now('2026-12-10T18:00:00Z')));
    expect(comebackPushSlot(ended, null, now('2026-12-12T18:00:00Z'))).toBe('too_late');
  });

  it('is the slot of the legacy workouts_trial_ended push, hour by hour', () => {
    expect(COMEBACK_PUSH_SEND_FROM_HOUR).toBe(TRIAL_ENDED_SEND_FROM_HOUR);
    expect(COMEBACK_PUSH_LOOKBACK_MS).toBe(TRIAL_ENDED_LOOKBACK_MS);
    const ended = '2026-12-09T18:00:00.000Z';
    for (const tz of ['America/Los_Angeles', 'UTC', 'Asia/Kolkata', 'Pacific/Auckland']) {
      for (let hour = 0; hour < 72; hour++) {
        const t = new Date(Date.parse(ended) + hour * 3_600_000 + 60_000);
        const legacy = trialEndedPushDecision({ state: 'trial_ended', endedAt: ended, hasPlan: true, timezone: tz, gateLive: true, alreadySent: false }, t);
        const expected = legacy.send ? 'now' : legacy.reason;
        expect(comebackPushSlot(ended, tz, t), `${tz} +${hour}h`).toBe(expected);
      }
    }
  });
});

describe('capable devices', () => {
  it('an ACTIVE token whose client_features holds exactly conversion@1', async () => {
    db.seed('push_tokens', [
      token(CAPABLE),
      token(SHIPPED, { user_id: OTHER_USER }),
      token(CAPABLE, { user_id: 'inactive-user', is_active: false }),
      token(['conversion@2', 'conversion'], { user_id: 'other-version' }),
      token(null, { user_id: 'no-features' }),
      token(SHIPPED, { user_id: 'two-devices' }),
      token(CAPABLE, { user_id: 'two-devices' }),
    ]);
    const capable = await usersWithConversionDevice([USER, OTHER_USER, 'inactive-user', 'other-version', 'no-features', 'two-devices', 'nobody']);
    expect([...capable].sort()).toEqual([USER, 'two-devices'].sort());
    expect(REQUIRED_CLIENT_FEATURE.trial_comeback).toBe('conversion@1');
  });

  it('a failed read throws (the cron then sends to nobody)', async () => {
    db.failOn('push_tokens', 'select');
    await expect(usersWithConversionDevice([USER])).rejects.toThrow(/push_tokens read failed/);
    await expect(run()).rejects.toThrow(/push_tokens read failed/);
    expect(send).not.toHaveBeenCalled();
  });
});

describe('the push', () => {
  it('a lapsed trialist with a saved plan and a 1.2.2 device: the row is created and the push goes out', async () => {
    ready();
    const result = await run();
    expect(result).toMatchObject({ dryRun: false, candidates: 1, created: 1, sent: 1, skipped_no_capable_device: 0, outcomes: { sent: 1 } });
    const row = stored();
    expect(row).toMatchObject({ status: 'ready', created_via: 'cron', variant: 'saved_plan', anchor_at: ENDED, push_sent_at: NOW });
    expect(result.decisions).toEqual([{ userId: USER, slot: 'now', outcome: 'sent', offerId: row.id, created: true }]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(USER, 'trial_comeback', { dedupeKey: `trial_comeback:${ENDED}`, offerId: row.id, variant: 'saved_plan', nextDayName: 'Day B' });
  });

  it('copy and wire payload: the spec copy, the offer deep link with offerId and variant, no route, no price', async () => {
    ready();
    await run();
    const [, type, data] = send.mock.calls[0] as [string, NotificationType, NotificationData];
    expect(data).not.toHaveProperty('route');
    expect(data).not.toHaveProperty('title');
    expect(data).not.toHaveProperty('body');
    const content = NOTIFICATION_TEMPLATES[type](data);
    expect(content).toEqual({ title: 'Your plan is saved', body: 'Pick up Day B where you left off.', category: 'journey' });
    const wire = await (
      NotificationOrchestrator as unknown as {
        buildPushNotification(u: string, t: NotificationType, d: NotificationData, c: unknown, k: string | undefined, id?: string): Promise<PushNotification>;
      }
    ).buildPushNotification(USER, type, data, content, String(data.dedupeKey), 'nid-1');
    expect(wire.data).toMatchObject({ type: 'trial_comeback', screen: 'dashboard', deepLink: 'fitcircle://offer/trial_comeback', offerId: stored().id, variant: 'saved_plan' });
    expect(wire.data).not.toHaveProperty('route');
    expect(wire.data).not.toHaveProperty('nextDayName');
    expect(`${wire.title} ${wire.body}`).not.toMatch(/[%$€£]|\boffer\b|until|expires|\d[.,]\d{2}/i);
    // Delivered only to devices that declared conversion@1.
    const gated = { ...wire, requiredClientFeature: REQUIRED_CLIENT_FEATURE[type] };
    expect(forDevice({ client_features: SHIPPED }, gated)).toBeNull();
    expect(forDevice({ client_features: null }, gated)).toBeNull();
    expect(forDevice({ client_features: CAPABLE }, gated)).not.toBeNull();
  });

  it('once per ended trial: the next hourly runs send nothing more', async () => {
    ready();
    await run();
    const second = await run({ now: now(at(0, 1)) });
    expect(second).toMatchObject({ created: 0, sent: 0, outcomes: { already_sent: 1 } });
    await run({ now: now(at(0, 2)) });
    expect(send).toHaveBeenCalledTimes(1);
    expect(offersOf(db)).toHaveLength(1);
    expect(stored().push_sent_at).toBe(NOW);
  });

  it('only the run that stamps the row sends', async () => {
    ready();
    vi.spyOn(ConversionOfferService, 'markPushSent').mockResolvedValue(false);
    expect((await run()).outcomes).toEqual({ already_sent: 1 });
    expect(send).not.toHaveBeenCalled();
  });

  it('a row the fetch created is pushed as it is, not created again', async () => {
    ready();
    db.seed('conversion_offers', [savedRow()]);
    const result = await run();
    expect(result).toMatchObject({ created: 0, sent: 1 });
    expect(offersOf(db)).toHaveLength(1);
    expect(stored()).toMatchObject({ created_via: 'fetch', push_sent_at: NOW });
    expect(send).toHaveBeenCalledWith(USER, 'trial_comeback', expect.objectContaining({ offerId: stored().id, dedupeKey: `trial_comeback:${ENDED}` }));
  });

  it('the day named is the next day as of today, read when the push is sent', async () => {
    ready();
    db.seed('conversion_offers', [savedRow({ facts: { planName: 'Full Body 3x', weekNumber: 2, nextDayName: 'An older day' } })]);
    await run();
    expect(send).toHaveBeenCalledWith(USER, 'trial_comeback', expect.objectContaining({ nextDayName: 'Day B' }));
  });
});

describe('who is not pushed', () => {
  it('no conversion@1 device: counted, and nothing else happens for them', async () => {
    plan();
    db.seed('subscription_events', [trialStartEvent({ event_timestamp: STARTED })]);
    db.seed('push_tokens', [token(SHIPPED), token(CAPABLE, { is_active: false })]);
    db.clearLog();
    const result = await run();
    expect(result).toMatchObject({ candidates: 1, created: 0, sent: 0, skipped_no_capable_device: 1, outcomes: { skipped_no_capable_device: 1 } });
    expect(result.decisions).toEqual([{ userId: USER, slot: 'now', outcome: 'skipped_no_capable_device' }]);
    // No orchestrator call, so no notification_log row and no Push Sent event; no offer row either.
    expect(send).not.toHaveBeenCalled();
    expect(db.writes).toEqual([]);
    expect(db.getRows('notification_log')).toHaveLength(0);
    expect(offersOf(db)).toHaveLength(0);
    // And no per-person read beyond the device check.
    expect(db.reads).not.toContain('subscription_events');
    expect(db.reads).not.toContain('workout_plans');
  });

  it('no device at all is the same skip', async () => {
    plan();
    expect((await run()).skipped_no_capable_device).toBe(1);
    expect(send).not.toHaveBeenCalled();
  });

  it('one 1.2.2 device and one older device: one orchestrator call (it delivers to the capable device only)', async () => {
    ready();
    db.seed('push_tokens', [token(SHIPPED)]);
    expect(await run()).toMatchObject({ sent: 1, skipped_no_capable_device: 0 });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['trial_comeback_push', 'off'],
    ['trial_comeback', 'off'],
    ['conversion_sprint_enabled', 'off'],
  ])('%s = %s: no row is created and nothing is sent', async (key, value) => {
    ready();
    config(key, value);
    const result = await run();
    expect(result).toMatchObject({ created: 0, sent: 0, outcomes: { push_off: 1 } });
    expect(send).not.toHaveBeenCalled();
    expect(offersOf(db)).toHaveLength(0);
  });

  it('no saved plan: no push and no row from the cron (they get their row at the first fetch)', async () => {
    db.seed('subscription_events', [trialStartEvent({ event_timestamp: STARTED })]);
    db.seed('push_tokens', [token(CAPABLE)]);
    db.seed('food_log_entries', [{ id: db.uuid(), user_id: USER, entry_type: 'food', logged_at: at(-3), deleted_at: null, entry_status: 'confirmed' }]);
    expect(await run()).toMatchObject({ created: 0, sent: 0, outcomes: { variant_not_saved_plan: 1 } });
    expect(offersOf(db)).toHaveLength(0);
    // A row of another variant that the fetch created is not pushed either.
    db.seed('conversion_offers', [offerRow({ anchor_at: ENDED, variant: 'trial_activity', facts: { mealsLogged: 1 } })]);
    expect((await run()).outcomes).toEqual({ variant_not_saved_plan: 1 });
    expect(send).not.toHaveBeenCalled();
  });

  it('people who do not meet §4.1: Pro now, bought since, the pricing discount off', async () => {
    ready();
    db.getRows('profiles')[0].subscription_tier = 'premium';
    db.getRows('profiles')[0].subscription_status = 'active';
    db.getRows('profiles')[0].subscription_expires_at = at(30);
    expect((await run()).outcomes).toEqual({ pro_now: 1 });

    withDb(offersDb(OFFERS_ON, { trial_started_at: STARTED, trial_ends_at: ENDED }));
    ready();
    db.seed('subscription_events', [storeEvent({ event_timestamp: at(0, -2) })]);
    expect((await run()).outcomes).toEqual({ purchased_since: 1 });

    withDb(offersDb(OFFERS_ON, { trial_started_at: STARTED, trial_ends_at: ENDED }));
    ready();
    config('paywall_exit_save_enabled', 'off');
    const off = await run();
    expect(off.sent).toBe(0);
    expect(Object.keys(off.outcomes)).toHaveLength(1);
    expect(send).not.toHaveBeenCalled();
    expect(offersOf(db)).toHaveLength(0);
  });

  it('an existing offer that is not served now is not pushed: discount switched off since, a platform hold, a closed window', async () => {
    ready();
    db.seed('conversion_offers', [savedRow()]);
    config('paywall_exit_save_enabled', 'off');
    expect((await run()).outcomes).toEqual({ offer_not_served: 1 });

    withDb(offersDb(OFFERS_ON, { trial_started_at: STARTED, trial_ends_at: ENDED }));
    ready();
    const held = savedRow();
    db.seed('conversion_offers', [held]);
    db.seed('conversion_offer_events', [offerEventRow({ offer_id: held.id, event: 'unavailable', reason: 'offering_missing', platform: 'ios', created_at: at(0, -2) })]);
    expect((await run()).outcomes).toEqual({ offer_not_served: 1 });

    withDb(offersDb(OFFERS_ON, { trial_started_at: STARTED, trial_ends_at: ENDED }));
    ready();
    db.seed('conversion_offers', [savedRow({ status: 'expired', opened_at: at(-1, 1), expires_at: at(0, -1) })]);
    expect((await run({ userId: USER })).outcomes).toEqual({ offer_closed: 1 });
    expect(send).not.toHaveBeenCalled();
    expect(stored().push_sent_at).toBeNull();
  });

  it('the plan was deleted after the row was created: "Your plan is saved" is not sent', async () => {
    db.seed('subscription_events', [trialStartEvent({ event_timestamp: STARTED })]);
    db.seed('push_tokens', [token(CAPABLE)]);
    db.seed('conversion_offers', [savedRow()]);
    expect((await run()).outcomes).toEqual({ no_plan: 1 });
    expect(send).not.toHaveBeenCalled();
    expect(stored().push_sent_at).toBeNull();
  });

  it('one person failing does not stop the others', async () => {
    ready();
    db.seed('profiles', [lapsed({ id: OTHER_USER })]);
    plan(OTHER_USER);
    db.seed('subscription_events', [trialStartEvent({ user_id: OTHER_USER, event_timestamp: STARTED })]);
    db.seed('push_tokens', [token(CAPABLE, { user_id: OTHER_USER })]);
    send.mockImplementation(async (userId: string) => {
      if (userId === USER) throw new Error('push provider down');
      return { sent: true };
    });
    const result = await run();
    expect(result).toMatchObject({ candidates: 2, sent: 1, outcomes: { error: 1, sent: 1 } });
    // The failed person's stamp is given back for the next run.
    expect(stored(USER).push_sent_at).toBeNull();
    expect(stored(OTHER_USER).push_sent_at).toBe(NOW);
  });
});

describe('when', () => {
  it('before 10:00 local the row is created (so the legacy cron can see it) and the push waits', async () => {
    ready();
    const early = await run({ now: now(at(0, -6)) }); // 09:00 UTC on the day after
    expect(early).toMatchObject({ created: 1, sent: 0, outcomes: { too_early: 1 } });
    expect(stored()).toMatchObject({ created_via: 'cron', push_sent_at: null });
    expect(send).not.toHaveBeenCalled();
    const onTime = await run({ now: now(at(0, -5)) }); // 10:00
    expect(onTime).toMatchObject({ created: 0, sent: 1 });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('the evening the trial ended: too early', async () => {
    ready();
    expect((await run({ now: now(at(-1, 3)) })).outcomes).toEqual({ too_early: 1 });
    expect(send).not.toHaveBeenCalled();
  });

  it('two days after: too late, and the cron creates nothing', async () => {
    ready();
    const late = await run({ now: now(at(1)) });
    expect(late).toMatchObject({ candidates: 1, created: 0, sent: 0, outcomes: { too_late: 1 } });
    expect(offersOf(db)).toHaveLength(0);
    expect(send).not.toHaveBeenCalled();
  });

  it('a trial that is still running, or ended before the lookback, is not a candidate', async () => {
    withDb(offersDb(OFFERS_ON, { trial_started_at: at(-3), trial_ends_at: at(4) }));
    ready();
    expect((await run()).candidates).toBe(0);
    withDb(offersDb(OFFERS_ON, { trial_started_at: at(-12), trial_ends_at: at(-4) }));
    ready();
    expect((await run()).candidates).toBe(0);
    expect(send).not.toHaveBeenCalled();
  });

  it("the person's time zone decides the slot", async () => {
    // Trial ended 2027-01-07 15:00 UTC = Jan 8 04:00 in Auckland, so the day after is Jan 9 there.
    withDb(offersDb(OFFERS_ON, { trial_started_at: STARTED, trial_ends_at: ENDED, timezone: 'Pacific/Auckland' }));
    ready();
    expect((await run()).outcomes).toEqual({ too_early: 1 }); // Jan 9 04:00 in Auckland
    expect((await run({ now: now(at(0, 6)) })).outcomes).toEqual({ sent: 1 }); // Jan 9 10:00
  });
});

describe('suppression pair with the win-back ladder, and the legacy push', () => {
  it('no comeback push within 24 h of a delivered winback_* push', async () => {
    ready();
    db.seed('notification_log', [logRow('winback_day3', 23)]);
    const result = await run();
    expect(result).toMatchObject({ sent: 0, outcomes: { recent_winback: 1 } });
    expect(send).not.toHaveBeenCalled();
    expect(stored().push_sent_at).toBeNull();
    // Later the same day the 24 h have passed.
    expect((await run({ now: now(at(0, 2)) })).outcomes).toEqual({ sent: 1 });
  });

  it.each(['winback_day3', 'winback_day7', 'winback_day14', 'winback_day30'])('%s counts', async (type) => {
    ready();
    db.seed('notification_log', [logRow(type, 1)]);
    expect((await run()).outcomes).toEqual({ recent_winback: 1 });
  });

  it('a suppressed win-back row, an older one, one of another person, or another push type does not silence it', async () => {
    ready();
    db.seed('notification_log', [
      logRow('winback_day3', 2, { suppressed: true }),
      logRow('winback_day7', 25),
      logRow('winback_day3', 1, { user_id: OTHER_USER }),
      logRow('meal_reminder_lunch', 1),
    ]);
    expect((await run()).outcomes).toEqual({ sent: 1 });
  });

  it('the legacy trial-ended push already went out for this ended trial: no second post-trial push', async () => {
    ready();
    db.seed('notification_log', [logRow('workouts_trial_ended', 2, { data: { endedAt: ENDED } })]);
    expect((await run()).outcomes).toEqual({ legacy_push_sent: 1 });
    expect(send).not.toHaveBeenCalled();
    expect(stored().push_sent_at).toBeNull();
  });

  it('a legacy push for another episode (an ended pass) does not count', async () => {
    ready();
    db.seed('notification_log', [logRow('workouts_trial_ended', 2, { data: { endedAt: at(-2) } })]);
    expect((await run()).outcomes).toEqual({ sent: 1 });
  });
});

describe('a send that reached nobody', () => {
  it.each(['quiet_hours', 'frequency_cap', 'no_delivery', 'category_disabled'])('%s: the stamp is given back and a later run tries again', async (reason) => {
    ready();
    send.mockResolvedValueOnce({ sent: false, reason });
    const first = await run();
    expect(first).toMatchObject({ sent: 0, outcomes: { [reason]: 1 } });
    expect(stored().push_sent_at).toBeNull();
    const second = await run({ now: now(at(0, 1)) });
    expect(second).toMatchObject({ sent: 1 });
    expect(send).toHaveBeenCalledTimes(2);
    expect(stored().push_sent_at).toBe(at(0, 1));
  });

  it('a refusal no later hour can change ends it: one suppressed row, not one an hour', async () => {
    ready();
    send.mockImplementation(async (userId: string, type: string, data: Row) => {
      db.seed('notification_log', [{ id: db.uuid(), user_id: userId, notification_type: type, data, sent_at: new Date().toISOString(), suppressed: true, suppression_reason: 'category_disabled' }]);
      return { sent: false, reason: 'category_disabled' };
    });
    await run();
    for (const hour of [1, 2, 3]) expect((await run({ now: now(at(0, hour)) })).outcomes).toEqual({ gave_up: 1 });
    expect(send).toHaveBeenCalledTimes(1);
    expect(stored().push_sent_at).toBeNull();
  });

  it('duplicate: a delivered push with this key exists, so the stamp stays', async () => {
    ready();
    send.mockResolvedValueOnce({ sent: false, reason: 'duplicate' });
    expect((await run()).outcomes).toEqual({ duplicate: 1 });
    expect(stored().push_sent_at).toBe(NOW);
    await run({ now: now(at(0, 1)) });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('a stamp that cannot be given back is logged, and the push is not repeated', async () => {
    ready();
    db.seed('conversion_offers', [savedRow()]);
    send.mockResolvedValueOnce({ sent: false, reason: 'quiet_hours' });
    const update = vi.spyOn(ConversionOfferService, 'markPushSent').mockImplementation(async (id: string) => {
      db.getRows('conversion_offers').find((r) => r.id === id)!.push_sent_at = NOW;
      db.failOn('conversion_offers', 'update');
      return true;
    });
    expect((await run()).outcomes).toEqual({ quiet_hours: 1 });
    expect(vi.mocked(console.error)).toHaveBeenCalled();
    update.mockRestore();
    db.heal();
    expect((await run({ now: now(at(0, 1)) })).outcomes).toEqual({ already_sent: 1 });
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe('dry run', () => {
  it('returns the decisions and writes nothing', async () => {
    ready();
    db.seed('profiles', [lapsed({ id: OTHER_USER })]);
    db.seed('push_tokens', [token(SHIPPED, { user_id: OTHER_USER })]);
    // A window that has passed, for the sweep.
    const third = 'aaaaaaaa-2222-4333-8444-555555555555';
    db.seed('profiles', [profileRow({ id: third, trial_started_at: at(-17), trial_ends_at: at(-10) })]);
    db.seed('conversion_offers', [openOfferRow({ id: db.uuid(), user_id: third, anchor_at: at(-10) }, 50)]);
    db.clearLog();

    const result = await run({ dryRun: true });
    expect(result).toMatchObject({ dryRun: true, candidates: 2, created: 1, sent: 0, skipped_no_capable_device: 1, outcomes: { would_send: 1, skipped_no_capable_device: 1 } });
    expect(result.sweep).toMatchObject({ dryRun: true, due: 1, expired: 1 });
    expect(result.decisions).toEqual(
      expect.arrayContaining([
        { userId: USER, slot: 'now', outcome: 'would_send', created: true },
        { userId: OTHER_USER, slot: 'now', outcome: 'skipped_no_capable_device' },
      ])
    );
    expect(db.writes).toEqual([]);
    expect(send).not.toHaveBeenCalled();
    expect(offersOf(db)).toHaveLength(0);
    expect(offersOf(db, third)[0].status).toBe('open');
  });

  it('an existing row: would_send, and the row is not stamped', async () => {
    ready();
    db.seed('conversion_offers', [savedRow()]);
    db.clearLog();
    const result = await run({ dryRun: true });
    expect(result.decisions).toEqual([{ userId: USER, slot: 'now', outcome: 'would_send', offerId: stored().id }]);
    expect(db.writes).toEqual([]);
    expect(stored().push_sent_at).toBeNull();
    // The same decision, for real.
    expect((await run()).outcomes).toEqual({ sent: 1 });
  });

  it('the real run and the dry run agree on who is skipped', async () => {
    ready();
    db.seed('notification_log', [logRow('winback_day7', 3)]);
    expect((await run({ dryRun: true })).outcomes).toEqual({ recent_winback: 1 });
    expect(db.writesTo('conversion_offers')).toEqual([]);
  });
});

describe('expiries (§4.4): the purchase reconcile runs before any expiry is written', () => {
  const buyer = 'cccccccc-2222-4333-8444-555555555555';
  const plain = 'aaaaaaaa-2222-4333-8444-555555555555';

  it('never writes expired for an offer that has a store purchase event after its claim', async () => {
    db.seed('profiles', [profileRow({ id: buyer }), profileRow({ id: plain })]);
    db.seed('conversion_offers', [
      openOfferRow({ id: db.uuid(), user_id: buyer, claimed_at: at(-1) }, 50), // window passed, bought after the claim
      openOfferRow({ id: db.uuid(), user_id: plain }, 50), // window passed, no purchase
    ]);
    db.seed('subscription_events', [storeEvent({ user_id: buyer, offering: EXIT_OFFERING, event_timestamp: at(-1, 1) })]);
    db.clearLog();

    const result = await run();
    expect(result.sweepFailed).toBe(false);
    expect(result.sweep).toMatchObject({ due: 2, expired: 1, redeemed: 1, failed: 0, dryRun: false });
    expect(offersOf(db, buyer)[0]).toMatchObject({ status: 'redeemed', redeemed_match: 'offering' });
    expect(offersOf(db, plain)[0]).toMatchObject({ status: 'expired' });
    // No write ever set the buyer's row to expired.
    const buyerId = offersOf(db, buyer)[0].id;
    const expiredWrites = db.writesTo('conversion_offers', 'update').filter((w) => w.rows.some((r) => r.status === 'expired'));
    expect(expiredWrites).toHaveLength(1);
    expect(offersOf(db).some((r) => r.id === buyerId && r.status === 'expired')).toBe(false);
  });

  it('a buyer whose purchase event is not stored yet is left as it is (held), not expired', async () => {
    db.seed('profiles', [profileRow({ id: buyer, subscription_tier: 'premium', subscription_status: 'active', subscription_platform: 'app_store', subscription_expires_at: at(300) })]);
    db.seed('conversion_offers', [openOfferRow({ id: db.uuid(), user_id: buyer, claimed_at: at(-1) }, 50)]);
    expect((await run()).sweep).toMatchObject({ due: 1, expired: 0, held: 1 });
    expect(offersOf(db, buyer)[0].status).toBe('open');
  });

  it('a failed sweep is reported and the pushes still go out', async () => {
    ready();
    vi.spyOn(ConversionOfferService, 'sweepExpired').mockRejectedValue(new Error('offers read failed'));
    const result = await run();
    expect(result).toMatchObject({ sweep: null, sweepFailed: true, sent: 1 });
  });

  it('a one-person run looks at that person only and leaves the sweep to the scheduled run', async () => {
    ready();
    db.seed('profiles', [lapsed({ id: OTHER_USER })]);
    plan(OTHER_USER);
    db.seed('subscription_events', [trialStartEvent({ user_id: OTHER_USER, event_timestamp: STARTED })]);
    db.seed('push_tokens', [token(CAPABLE, { user_id: OTHER_USER })]);
    const sweep = vi.spyOn(ConversionOfferService, 'sweepExpired');
    const result = await run({ userId: OTHER_USER });
    expect(result).toMatchObject({ candidates: 1, sent: 1, sweep: null, sweepFailed: false });
    expect(sweep).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toBe(OTHER_USER);
    expect(offersOf(db, USER)).toHaveLength(0);
  });
});

describe('coversTrialEnd: the answer for the legacy trial-ended push', () => {
  const covers = (endedAt: string = ENDED) => ComebackPushService.coversTrialEnd(USER, endedAt, { now: now() });

  it('true when an offer row exists for exactly that ended trial and the comeback push can go out for it', async () => {
    ready();
    db.seed('conversion_offers', [savedRow()]);
    db.clearLog();
    expect(await covers()).toBe(true);
    // The same instant written another way is the same ended trial.
    expect(await covers(ENDED.replace('.000Z', 'Z'))).toBe(true);
    expect(db.writes).toEqual([]);
  });

  it('false without a row, and for a row of another ended trial (rows are permanent)', async () => {
    ready();
    expect(await covers()).toBe(false);
    db.seed('conversion_offers', [savedRow({ anchor_at: at(-40), status: 'expired' })]);
    expect(await covers()).toBe(false);
    expect(await covers(at(-1, 5))).toBe(false);
  });

  it('the pushed row of an earlier trial never answers for a later ended trial', async () => {
    ready();
    db.seed('conversion_offers', [savedRow({ anchor_at: at(-40), status: 'expired', push_sent_at: at(-39) })]);
    expect(await covers()).toBe(false);
    expect(await covers(at(-40))).toBe(true);
  });

  it('false when the comeback push cannot go out: no conversion@1 device, the push off, another variant, not served', async () => {
    plan();
    db.seed('subscription_events', [trialStartEvent({ event_timestamp: STARTED })]);
    db.seed('conversion_offers', [savedRow()]);
    db.seed('push_tokens', [token(SHIPPED)]);
    expect(await covers()).toBe(false);

    db.seed('push_tokens', [token(CAPABLE)]);
    expect(await covers()).toBe(true);
    config('trial_comeback_push', 'off');
    expect(await covers()).toBe(false);
    config('trial_comeback_push', 'saved_plan');
    config('trial_comeback', 'off');
    expect(await covers()).toBe(false);
    config('trial_comeback', 'on');
    config('paywall_exit_save_enabled', 'off');
    expect(await covers()).toBe(false);
    config('paywall_exit_save_enabled', 'on');
    expect(await covers()).toBe(true);

    stored().variant = 'generic';
    expect(await covers()).toBe(false);
  });

  it('true once the comeback push went out, whatever the switches say since', async () => {
    db.seed('conversion_offers', [savedRow({ push_sent_at: at(0, -1) })]);
    config('trial_comeback_push', 'off');
    expect(await covers()).toBe(true);
  });

  it('false when it cannot be read (the legacy push then goes out as before), and when migration 153 is not applied', async () => {
    ready();
    db.seed('conversion_offers', [savedRow()]);
    db.failOn('conversion_offers', 'select');
    expect(await covers()).toBe(false);
    db.heal();
    db.failOn('push_tokens', 'select');
    expect(await covers()).toBe(false);
    db.heal();
    db.dropTable('conversion_offers');
    expect(await covers()).toBe(false);
  });
});
