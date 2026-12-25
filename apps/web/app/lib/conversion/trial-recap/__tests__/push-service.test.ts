/**
 * TrialRecapPushService, the hourly run behind GET /api/cron/trial-recap
 * (docs/CONVERSION_SPRINT_SPEC.md §7.1): who is selected, the capable-device filter that comes
 * before anything else, the window from recapAt to 6 h before the reminder, quiet hours, once per
 * trial, no push for a trial that will not renew, the switch, the dry run, and what is sent.
 *
 * Two layers:
 *  - "decisions": the real run with NotificationOrchestrator.send replaced, to see exactly when
 *    it is called and with what;
 *  - "end to end": the real orchestrator and the real PushService on the same in-memory
 *    database, with only the call to the push vendor replaced, to see which device gets what and
 *    which notification_log rows exist afterwards.
 * No network: the vendor call is a spy and fetch throws.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setKey } from '@/lib/conversion/offers/__tests__/fake-db';
import { resetRemoteConfigCache } from '@/lib/remote-config';
import { NotificationOrchestrator } from '@/lib/services/notification-orchestrator';
import { PushService, type PushNotification } from '@/lib/services/push-service';
import { UserAudienceService } from '@/lib/services/user-audience-service';
import { createAdminSupabase } from '@/lib/supabase-admin';
import { resetWorkoutSessionColumnsProbe } from '@/lib/workouts/session-columns';

import { TRIAL_RECAP_PUSH_MAX_ATTEMPTS, TRIAL_RECAP_PUSH_TYPE, TrialRecapPushService, recapInQuietHours, recapPersonTimezone } from '../push-service';

import {
  CAPABLE,
  DEDUPE_KEY,
  ENDS,
  LA,
  NOW,
  OTHER_USER,
  PUSH_CLOSES_AT,
  RECAP_AT,
  REMINDER_AT,
  SHIPPED,
  USER,
  device,
  hoursFromNow,
  meal,
  preferences,
  recapDb,
  recapLog,
  seedRows,
  trialist,
  workout,
  type OffersDb,
} from './fixtures';

vi.mock('@/lib/supabase-admin', () => ({ createAdminSupabase: vi.fn() }));

type Row = Record<string, unknown>;

const THIRD = 'aaaaaaaa-2222-4333-8444-555555555555';
const FOURTH = 'bbbbbbbb-2222-4333-8444-555555555555';

let db: OffersDb;

/** One person in the default trial with their preferences row and one 1.2.2 device. */
function person(id: string = USER, over: { profile?: Row; prefs?: Row | null; devices?: Row[] } = {}): void {
  seedRows(db, 'profiles', [trialist({ id, email: `person-${id.slice(0, 4)}@example.test`, ...over.profile })]);
  if (over.prefs !== null) seedRows(db, 'notification_preferences', [preferences({ user_id: id, ...over.prefs })]);
  seedRows(db, 'push_tokens', (over.devices ?? [device(CAPABLE)]).map((d) => ({ ...d, user_id: id })));
}
function config(key: string, value: unknown): void {
  setKey(db, key, value);
  resetRemoteConfigCache();
}
/** The database default of notification_log.sent_at (`now()`), which the in-memory table lacks. */
function stampLog(): void {
  for (const row of db.getRows('notification_log')) row.sent_at ??= new Date().toISOString();
}
/** Run the cron's service as the route does, at the given instant. */
async function runAt(iso: string = NOW, opts: { userId?: string; dryRun?: boolean } = {}) {
  vi.setSystemTime(new Date(iso));
  const result = await TrialRecapPushService.run(opts);
  stampLog();
  return result;
}
const logRows = (userId: string = USER) => db.getRows('notification_log').filter((r) => r.user_id === userId);
const outcomeOf = (result: Awaited<ReturnType<typeof runAt>>, userId: string = USER) => result.decisions.find((d) => d.userId === userId)?.outcome;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(NOW));
  vi.stubEnv('MEAL_DRAFTS_ENABLED', 'true');
  vi.stubEnv('AMPLITUDE_SERVER_API_KEY', 'off');
  vi.stubGlobal('fetch', vi.fn(async () => {
    throw new Error('the network is off in tests');
  }));
  resetWorkoutSessionColumnsProbe();
  NotificationOrchestrator.resetInProcessGuards();
  UserAudienceService.resetCache();
  db = recapDb();
  vi.mocked(createAdminSupabase).mockReset().mockReturnValue(db as never);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('decisions', () => {
  let send: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    send = vi.fn(async () => ({ sent: true }));
    vi.spyOn(NotificationOrchestrator, 'send').mockImplementation(send as never);
  });

  describe('who is selected', () => {
    it('only people in a trial whose end is near enough for a recap push', async () => {
      person();
      person(OTHER_USER, { profile: { subscription_status: 'active' } }); // paying
      person(THIRD, { profile: { trial_started_at: '2027-01-07T17:00:00.000Z', trial_ends_at: '2027-01-14T17:00:00.000Z' } }); // day 2 of a trial
      person(FOURTH, { profile: { trial_started_at: '2027-01-01T17:00:00.000Z', trial_ends_at: '2027-01-08T20:00:00.000Z' } }); // ends in an hour
      const result = await runAt();
      expect(result).toMatchObject({ dryRun: false, candidates: 1, sent: 1, skipped_no_capable_device: 0, outcomes: { sent: 1 } });
      expect(result.decisions).toEqual([{ userId: USER, outcome: 'sent', variant: 'kickstart', dayNumber: 5, recapAt: RECAP_AT, pushClosesAt: PUSH_CLOSES_AT }]);
      expect(send).toHaveBeenCalledTimes(1);
    });

    it('nobody in a trial: an empty summary and no device read', async () => {
      person(USER, { profile: { subscription_status: null, trial_started_at: null, trial_ends_at: null } });
      db.clearLog();
      expect(await runAt()).toEqual({ dryRun: false, candidates: 0, sent: 0, skipped_no_capable_device: 0, outcomes: {}, decisions: [] });
      expect(db.reads).toEqual(['profiles']);
    });

    it('?userId limits the run to one person', async () => {
      person();
      person(OTHER_USER);
      const result = await runAt(NOW, { userId: OTHER_USER });
      expect(result.candidates).toBe(1);
      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0][0]).toBe(OTHER_USER);
    });

    it('a trial too short for a recap is named and gets nothing', async () => {
      // A 3-day trial (the exit-save trial) ending in two days.
      person(USER, { profile: { trial_started_at: '2027-01-07T19:00:00.000Z', trial_ends_at: '2027-01-10T19:00:00.000Z' } });
      // A 5-day trial whose recap would open 47 h after it started (New York, across the clock change).
      const result = await runAt();
      expect(outcomeOf(result)).toBe('short_trial');
      expect(send).not.toHaveBeenCalled();

      db.getRows('profiles')[0].trial_started_at = '2027-11-03T14:59:00.000Z';
      db.getRows('profiles')[0].trial_ends_at = '2027-11-08T14:59:00.000Z';
      db.getRows('profiles')[0].timezone = 'America/New_York';
      db.getRows('notification_preferences')[0].quiet_hours_timezone = 'America/New_York';
      expect(outcomeOf(await runAt('2027-11-05T15:00:00.000Z'))).toBe('too_close_to_start');
      expect(send).not.toHaveBeenCalled();
    });
  });

  describe('the capable-device filter', () => {
    it('a person with no active conversion@1 device is counted and left alone: no orchestrator call, no log row, no read of their data', async () => {
      person(USER, { devices: [device(SHIPPED)] }); // a shipped 1.2.1 app
      person(OTHER_USER, { devices: [device(CAPABLE, { is_active: false })] }); // a 1.2.2 app that was signed out
      person(THIRD, { devices: [] }); // no device
      person(FOURTH, { devices: [device(null)] }); // a device that never declared anything
      db.clearLog();
      const result = await runAt();
      expect(result).toEqual({ dryRun: false, candidates: 4, sent: 0, skipped_no_capable_device: 4, outcomes: { skipped_no_capable_device: 4 }, decisions: [] });
      expect(send).not.toHaveBeenCalled();
      expect(db.getRows('notification_log')).toEqual([]);
      expect(db.writes).toEqual([]);
      // Only the candidate list and the device list were read.
      expect(db.reads).toEqual(['profiles', 'push_tokens']);
    });

    it('one capable device among several is enough', async () => {
      person(USER, { devices: [device(SHIPPED), device(CAPABLE), device(SHIPPED, { platform: 'android' })] });
      person(OTHER_USER, { devices: [device(SHIPPED)] });
      const result = await runAt();
      expect(result).toMatchObject({ candidates: 2, sent: 1, skipped_no_capable_device: 1, outcomes: { sent: 1, skipped_no_capable_device: 1 } });
      expect(result.decisions.map((d) => d.userId)).toEqual([USER]);
      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0][0]).toBe(USER);
    });

    it('a device list that cannot be read fails the run instead of sending blind', async () => {
      person();
      db.failOnce('push_tokens', 'select');
      await expect(runAt()).rejects.toThrow(/push_tokens read failed/);
      expect(send).not.toHaveBeenCalled();
    });
  });

  describe('the window', () => {
    // Quiet hours off, so only the window decides.
    beforeEach(() => person(USER, { prefs: { quiet_hours_start: null, quiet_hours_end: null } }));

    it('opens at recapAt, 24 h before the reminder', async () => {
      expect(Date.parse(REMINDER_AT) - Date.parse(RECAP_AT)).toBe(24 * 3_600_000);
      expect(outcomeOf(await runAt('2027-01-08T17:35:00.000Z'))).toBe('not_yet');
      expect(send).not.toHaveBeenCalled();
      expect(outcomeOf(await runAt(RECAP_AT))).toBe('sent');
      expect(send).toHaveBeenCalledTimes(1);
    });

    it('stays open until 6 h before the reminder', async () => {
      expect(Date.parse(REMINDER_AT) - Date.parse(PUSH_CLOSES_AT)).toBe(6 * 3_600_000);
      expect(outcomeOf(await runAt('2027-01-09T11:35:00.000Z'))).toBe('sent'); // Sat 03:35, the last hourly run inside
      expect(send).toHaveBeenCalledTimes(1);
    });

    it('a recap that was missed is not sent late', async () => {
      for (const late of [PUSH_CLOSES_AT, '2027-01-09T12:35:00.000Z', REMINDER_AT, '2027-01-10T10:35:00.000Z']) {
        expect(outcomeOf(await runAt(late)), late).toBe('missed');
      }
      expect(send).not.toHaveBeenCalled();
      expect(db.getRows('notification_log')).toEqual([]);
    });

    it('a trial that started after 10:00 local gets its recap a day later than one that started before', async () => {
      // Started Mon 11:00 in Los Angeles: the reminder is Sun 10:00, the recap Sat 10:00.
      Object.assign(db.getRows('profiles')[0], { trial_started_at: '2027-01-04T19:00:00.000Z', trial_ends_at: '2027-01-11T19:00:00.000Z' });
      expect(outcomeOf(await runAt('2027-01-08T18:35:00.000Z'))).toBe('not_yet'); // Fri 10:35
      const result = await runAt('2027-01-09T18:35:00.000Z'); // Sat 10:35
      expect(result.decisions[0]).toMatchObject({ outcome: 'sent', dayNumber: 6, recapAt: '2027-01-09T18:00:00.000Z', pushClosesAt: '2027-01-10T12:00:00.000Z' });
    });

    it('the window is placed in the zone the reminder uses, not the profile zone alone', async () => {
      // Preferences say Kolkata, the profile says Los Angeles: the reminder is Sat 10:00 IST + 1 day.
      db.getRows('notification_preferences')[0].quiet_hours_timezone = 'Asia/Kolkata';
      expect(outcomeOf(await runAt('2027-01-08T18:35:00.000Z'))).toBe('not_yet');
      const result = await runAt('2027-01-09T04:35:00.000Z'); // Sat 10:05 in Kolkata
      expect(result.decisions[0]).toMatchObject({ outcome: 'sent', recapAt: '2027-01-09T04:30:00.000Z' });
    });
  });

  describe('quiet hours', () => {
    it('nothing happens during quiet hours and the next hourly run of the window sends', async () => {
      // Preferences are the defaults (New York), the device is in Honolulu. The recap opens
      // Sat 10:00 in New York = 05:00 in Honolulu, inside the 22:00 to 07:00 quiet hours there.
      person(USER, { profile: { timezone: 'Pacific/Honolulu' }, prefs: { quiet_hours_timezone: 'America/New_York' } });
      expect(outcomeOf(await runAt('2027-01-09T14:35:00.000Z'))).toBe('not_yet'); // 04:35
      expect(outcomeOf(await runAt('2027-01-09T15:35:00.000Z'))).toBe('quiet_hours'); // 05:35
      expect(outcomeOf(await runAt('2027-01-09T16:35:00.000Z'))).toBe('quiet_hours'); // 06:35
      expect(send).not.toHaveBeenCalled();
      expect(db.getRows('notification_log')).toEqual([]);
      const result = await runAt('2027-01-09T17:35:00.000Z'); // 07:35
      expect(result.decisions[0]).toMatchObject({ outcome: 'sent', recapAt: '2027-01-09T15:00:00.000Z' });
      expect(send).toHaveBeenCalledTimes(1);
    });

    it('the evening hours of the window are quiet too', async () => {
      person();
      expect(outcomeOf(await runAt('2027-01-09T06:35:00.000Z'))).toBe('quiet_hours'); // Fri 22:35 in Los Angeles
      expect(outcomeOf(await runAt('2027-01-09T11:35:00.000Z'))).toBe('quiet_hours'); // Sat 03:35
      expect(outcomeOf(await runAt(PUSH_CLOSES_AT))).toBe('missed');
      expect(send).not.toHaveBeenCalled();
    });

    it('a person with no preferences row is treated as the reminder treats them: quiet 22:00 to 07:00', async () => {
      // No row: New York times the window (Sat 15:00Z), the device zone (Los Angeles) the quiet hours.
      person(USER, { prefs: null });
      expect(outcomeOf(await runAt('2027-01-09T14:35:00.000Z'))).toBe('not_yet'); // Sat 06:35 in Los Angeles
      expect(outcomeOf(await runAt('2027-01-09T15:35:00.000Z'))).toBe('sent'); // 07:35
      // The run created no preferences row of its own.
      expect(db.writesTo('notification_preferences')).toEqual([]);
    });

    it('the quiet-hours test is the orchestrator’s, on the zone the orchestrator uses', () => {
      const defaults = { quiet_hours_start: '22:00', quiet_hours_end: '07:00', quiet_hours_timezone: 'America/New_York' };
      expect(recapPersonTimezone(defaults, 'Pacific/Honolulu')).toBe('Pacific/Honolulu');
      expect(recapPersonTimezone(defaults, 'UTC')).toBe('America/New_York'); // 'UTC' is a stored default, not a device zone
      expect(recapPersonTimezone(defaults, null)).toBe('America/New_York');
      expect(recapPersonTimezone({ quiet_hours_timezone: 'Asia/Kolkata' }, 'Pacific/Honolulu')).toBe('Asia/Kolkata');
      expect(recapPersonTimezone({ quiet_hours_timezone: 'Not/AZone' }, 'Not/AZone')).toBe('America/New_York');
      const at = (iso: string) => new Date(iso);
      expect(recapInQuietHours(defaults, at('2027-01-09T07:59:00.000Z'), LA)).toBe(true); // Fri 23:59
      expect(recapInQuietHours(defaults, at('2027-01-09T15:00:00.000Z'), LA)).toBe(false); // Sat 07:00, the end is not quiet
      expect(recapInQuietHours({ ...defaults, quiet_hours_start: null }, at('2027-01-09T07:59:00.000Z'), LA)).toBe(false);
      expect(recapInQuietHours({ ...defaults, quiet_hours_end: null }, at('2027-01-09T07:59:00.000Z'), LA)).toBe(false);
    });
  });

  describe('once per trial', () => {
    beforeEach(() => person());

    it('a delivered recap for this trial ends it', async () => {
      seedRows(db, 'notification_log', [recapLog()]);
      expect(outcomeOf(await runAt())).toBe('already_sent');
      expect(send).not.toHaveBeenCalled();
    });

    it('the key is the trial: a recap of an earlier trial, or another push, does not count', async () => {
      seedRows(db, 'notification_log', [
        recapLog({ data: { dedupeKey: 'trial_recap:2026-06-11T17:00:00.000Z', variant: 'active' } }),
        recapLog({ data: null }),
        recapLog({ notification_type: 'trial_ending_reminder', data: { dedupeKey: DEDUPE_KEY } }),
        recapLog({ user_id: OTHER_USER }),
      ]);
      expect(outcomeOf(await runAt())).toBe('sent');
      expect(send.mock.calls[0][2]).toMatchObject({ dedupeKey: DEDUPE_KEY });
      expect(DEDUPE_KEY).toBe(`trial_recap:${ENDS}`);
    });

    it('a suppression that a later hour cannot change ends it too, so the log does not grow every hour', async () => {
      for (const reason of ['category_disabled', 'test_user', 'dormant_user', 'type_interval']) {
        db.getRows('notification_log').length = 0;
        seedRows(db, 'notification_log', [recapLog({ suppressed: true, suppression_reason: reason })]);
        expect(outcomeOf(await runAt()), reason).toBe('gave_up');
      }
      expect(send).not.toHaveBeenCalled();
    });

    it('an attempt that reached nobody is retried, up to three times; quiet-hours and daily-cap rows do not count', async () => {
      expect(TRIAL_RECAP_PUSH_MAX_ATTEMPTS).toBe(3);
      const failed = (reason: string) => recapLog({ suppressed: true, suppression_reason: reason });
      seedRows(db, 'notification_log', [failed('no_delivery'), failed('no_delivery'), failed('frequency_cap'), failed('frequency_cap'), failed('frequency_cap'), failed('quiet_hours'), failed('quiet_hours'), failed('quiet_hours')]);
      expect(outcomeOf(await runAt())).toBe('sent');
      expect(send).toHaveBeenCalledTimes(1);
      seedRows(db, 'notification_log', [failed('no_delivery')]);
      expect(outcomeOf(await runAt())).toBe('gave_up');
      expect(send).toHaveBeenCalledTimes(1);
    });

    it('the orchestrator’s own answer is the outcome when it does not deliver', async () => {
      send.mockResolvedValueOnce({ sent: false, reason: 'frequency_cap' });
      const result = await runAt();
      expect(result).toMatchObject({ sent: 0, outcomes: { frequency_cap: 1 } });
      send.mockResolvedValueOnce({ sent: false });
      expect(outcomeOf(await runAt())).toBe('not_sent');
    });

    it('a log that cannot be read is an error for that person, not a second push', async () => {
      db.failOnce('notification_log', 'select');
      const result = await runAt();
      expect(result).toMatchObject({ sent: 0, outcomes: { error: 1 } });
      expect(result.decisions).toEqual([{ userId: USER, outcome: 'error' }]);
      expect(send).not.toHaveBeenCalled();
    });
  });

  describe('renewal off and the switch', () => {
    it('a trial that will not renew gets no push (it gets the card)', async () => {
      person(USER, { profile: { subscription_will_renew: false } });
      seedRows(db, 'food_log_entries', [meal(), meal(), meal()]);
      const result = await runAt();
      expect(result.decisions).toEqual([{ userId: USER, outcome: 'renewal_off', variant: 'renewal_off', recapAt: RECAP_AT, pushClosesAt: PUSH_CLOSES_AT }]);
      expect(result.sent).toBe(0);
      expect(send).not.toHaveBeenCalled();
      expect(db.getRows('notification_log')).toEqual([]);
    });

    it('a renewal state the store never reported is not "off"', async () => {
      person(USER, { profile: { subscription_will_renew: null } });
      expect(outcomeOf(await runAt())).toBe('sent');
    });

    it('trial_recap_push off, trial_recap off or the master switch off: no push', async () => {
      person();
      for (const [key, value] of [['trial_recap_push', 'off'], ['trial_recap', 'off'], ['conversion_sprint_enabled', 'off']] as const) {
        config(key, value);
        expect(outcomeOf(await runAt()), key).toBe('push_off');
        config(key, key === 'trial_recap' ? 'conversion_clients' : 'on');
      }
      expect(send).not.toHaveBeenCalled();
      // The card reaching every client does not widen the push: it is still on.
      config('trial_recap', 'all_clients');
      expect(outcomeOf(await runAt())).toBe('sent');
    });
  });

  describe('what is sent', () => {
    beforeEach(() => person());

    it('active: the counts of the trial so far, the counted day and the trial’s key', async () => {
      seedRows(db, 'food_log_entries', [
        meal(),
        meal(),
        // Not counted: a draft, a deleted meal, a meal before the trial, a meal dated after now.
        meal({ entry_status: 'draft' }),
        meal({ deleted_at: NOW }),
        meal({ logged_at: '2027-01-03T20:00:00.000Z' }),
        meal({ logged_at: hoursFromNow(2) }),
      ]);
      // Not counted: a live session, a workout before the trial, a workout dated tomorrow.
      seedRows(db, 'exercise_logs', [workout(), workout({ status: 'in_progress' }), workout({ exercise_date: '2027-01-02' }), workout({ exercise_date: '2027-01-09' })]);
      const result = await runAt();
      expect(send).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledWith(USER, 'trial_recap', { dedupeKey: DEDUPE_KEY, variant: 'active', dayNumber: 5, mealsLogged: 2, workoutsCompleted: 1 });
      expect(TRIAL_RECAP_PUSH_TYPE).toBe('trial_recap');
      expect(result.decisions[0]).toMatchObject({ outcome: 'sent', variant: 'active', dayNumber: 5 });
    });

    it('kickstart: 0 or 1 actions; a draft and a deleted meal do not make someone active', async () => {
      seedRows(db, 'food_log_entries', [meal(), meal({ entry_status: 'draft' }), meal({ deleted_at: NOW })]);
      await runAt();
      expect(send).toHaveBeenCalledWith(USER, 'trial_recap', { dedupeKey: DEDUPE_KEY, variant: 'kickstart', dayNumber: 5, mealsLogged: 1, workoutsCompleted: 0 });
    });

    it('nothing but counts, an enum and the key leaves the run: no link, no name, no text', async () => {
      seedRows(db, 'food_log_entries', [meal(), meal()]);
      await runAt();
      const data = send.mock.calls[0][2] as Record<string, unknown>;
      expect(Object.keys(data).sort()).toEqual(['dayNumber', 'dedupeKey', 'mealsLogged', 'variant', 'workoutsCompleted']);
    });

    it('counts that cannot be read are an error for that person; the others still get theirs', async () => {
      person(OTHER_USER);
      db.failOnce('food_log_entries', 'select');
      const result = await runAt();
      expect(result).toMatchObject({ candidates: 2, sent: 1, outcomes: { error: 1, sent: 1 } });
      expect(send).toHaveBeenCalledTimes(1);
    });
  });

  describe('dry run', () => {
    it('returns the same decisions and sends and writes nothing', async () => {
      person();
      person(OTHER_USER, { devices: [device(SHIPPED)] });
      person(THIRD, { profile: { subscription_will_renew: false } });
      seedRows(db, 'food_log_entries', [meal(), meal()]);
      db.clearLog();
      const result = await runAt(NOW, { dryRun: true });
      expect(result).toMatchObject({ dryRun: true, candidates: 3, sent: 0, skipped_no_capable_device: 1, outcomes: { would_send: 1, renewal_off: 1, skipped_no_capable_device: 1 } });
      expect(result.decisions).toContainEqual({ userId: USER, outcome: 'would_send', variant: 'active', dayNumber: 5, recapAt: RECAP_AT, pushClosesAt: PUSH_CLOSES_AT });
      expect(send).not.toHaveBeenCalled();
      expect(db.writes).toEqual([]);
    });
  });

  it('the run reads the candidate list or fails: an unreadable profiles table is an error, not "nobody"', async () => {
    person();
    db.failOnce('profiles', 'select');
    await expect(runAt()).rejects.toThrow(/trial recap candidates read failed/);
  });

  it('the run never touches the trial reminder or any profile', async () => {
    person();
    await runAt();
    expect(db.writesTo('profiles')).toEqual([]);
    expect(db.getRows('profiles')[0].trial_reminder_sent_at).toBeNull();
  });
});

describe('end to end (real orchestrator, real PushService, the vendor call replaced)', () => {
  let delivered: Array<{ token: Row; notification: PushNotification }>;
  let vendorAccepts: boolean;
  beforeEach(() => {
    delivered = [];
    vendorAccepts = true;
    vi.spyOn(PushService as never, 'sendToToken').mockImplementation((async (token: Row, notification: PushNotification) => {
      delivered.push({ token, notification });
      return { success: vendorAccepts, token: String(token.token) };
    }) as never);
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('one push, to the 1.2.2 device only, opening Home with no deep link; then never again for this trial', async () => {
    const capable = device(CAPABLE);
    person(USER, { devices: [device(SHIPPED), capable, device(SHIPPED, { platform: 'android' })] });
    seedRows(db, 'food_log_entries', [meal(), meal()]);
    seedRows(db, 'exercise_logs', [workout()]);

    expect(await runAt()).toMatchObject({ sent: 1, outcomes: { sent: 1 } });
    expect(delivered).toHaveLength(1);
    expect(delivered[0].token.token).toBe(capable.token);
    const { notification } = delivered[0];
    expect(notification.title).toBe('Your first 5 days of Pro');
    expect(notification.body).toBe('2 meals logged and 1 workout done. See your recap.');
    expect(notification.data).toMatchObject({ type: 'trial_recap', category: 'journey', screen: 'dashboard', variant: 'active' });
    // No link, no route, and none of the counts travel as data: the type, where it opens, the
    // variant, and the keys the orchestrator adds to every push that has a dedupe key.
    expect(Object.keys(notification.data ?? {}).sort()).toEqual(['category', 'dedupeKey', 'groupKey', 'notification_id', 'screen', 'type', 'variant']);
    expect(notification.data?.dedupeKey).toBe(DEDUPE_KEY);

    const rows = logRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ notification_type: 'trial_recap', notification_category: 'journey', suppressed: false, title: 'Your first 5 days of Pro' });
    expect((rows[0].data as Row).dedupeKey).toBe(DEDUPE_KEY);

    // The next hourly runs, on this instance and on a fresh one.
    expect(outcomeOf(await runAt('2027-01-08T20:35:00.000Z'))).toBe('already_sent');
    NotificationOrchestrator.resetInProcessGuards();
    expect(outcomeOf(await runAt('2027-01-08T21:35:00.000Z'))).toBe('already_sent');
    expect(delivered).toHaveLength(1);
    expect(logRows()).toHaveLength(1);
  });

  it('kickstart copy for someone who has logged nothing', async () => {
    person();
    expect(await runAt()).toMatchObject({ sent: 1 });
    expect(delivered[0].notification.title).toBe('Day 5 of your Pro trial');
    expect(delivered[0].notification.body).toBe('Log one meal today and watch your day add up.');
    expect(delivered[0].notification.data).toMatchObject({ screen: 'dashboard', variant: 'kickstart' });
  });

  it('a person whose only devices are shipped apps: nothing is delivered and no log row is written, hour after hour', async () => {
    person(USER, { devices: [device(SHIPPED), device(SHIPPED, { platform: 'android' })] });
    for (const hour of [NOW, '2027-01-08T20:35:00.000Z', '2027-01-08T21:35:00.000Z']) {
      expect(await runAt(hour)).toMatchObject({ sent: 0, skipped_no_capable_device: 1, decisions: [] });
    }
    expect(delivered).toEqual([]);
    expect(db.getRows('notification_log')).toEqual([]);
    expect(db.writes).toEqual([]);
  });

  it('the journey toggle off: one suppressed row, then the run stops asking', async () => {
    person(USER, { prefs: { journey_enabled: false } });
    expect(outcomeOf(await runAt())).toBe('category_disabled');
    expect(outcomeOf(await runAt('2027-01-08T20:35:00.000Z'))).toBe('gave_up');
    expect(outcomeOf(await runAt('2027-01-08T21:35:00.000Z'))).toBe('gave_up');
    expect(delivered).toEqual([]);
    expect(logRows()).toHaveLength(1);
    expect(logRows()[0]).toMatchObject({ suppressed: true, suppression_reason: 'category_disabled' });
  });

  it('a robot or review account gets no recap push', async () => {
    person(USER, { profile: { email: 'robot@example.com' } });
    expect(outcomeOf(await runAt())).toBe('test_user');
    expect(outcomeOf(await runAt('2027-01-08T20:35:00.000Z'))).toBe('gave_up');
    expect(delivered).toEqual([]);
    expect(logRows()).toHaveLength(1);
  });

  it('a vendor that refuses is retried by later runs, three times in all, and then left', async () => {
    person();
    vendorAccepts = false;
    const hours = [NOW, '2027-01-08T20:35:00.000Z', '2027-01-08T21:35:00.000Z', '2027-01-08T22:35:00.000Z', '2027-01-08T23:35:00.000Z'];
    const outcomes: Array<string | undefined> = [];
    for (const hour of hours) outcomes.push(outcomeOf(await runAt(hour)));
    expect(outcomes).toEqual(['no_delivery', 'no_delivery', 'no_delivery', 'gave_up', 'gave_up']);
    expect(delivered).toHaveLength(3);
    expect(logRows()).toHaveLength(3);
    expect(logRows().every((r) => r.suppressed === true)).toBe(true);
  });

  it('a vendor that recovers: the retry delivers and that is the end of it', async () => {
    person();
    vendorAccepts = false;
    expect(outcomeOf(await runAt())).toBe('no_delivery');
    vendorAccepts = true;
    expect(outcomeOf(await runAt('2027-01-08T20:35:00.000Z'))).toBe('sent');
    expect(outcomeOf(await runAt('2027-01-08T21:35:00.000Z'))).toBe('already_sent');
    expect(logRows().filter((r) => r.suppressed === false)).toHaveLength(1);
  });

  it('quiet hours and renewal off leave the log empty', async () => {
    person(USER, { profile: { timezone: 'Pacific/Honolulu' }, prefs: { quiet_hours_timezone: 'America/New_York' } });
    person(OTHER_USER, { profile: { subscription_will_renew: false } });
    const result = await runAt('2027-01-09T15:35:00.000Z', { userId: USER });
    expect(outcomeOf(result)).toBe('quiet_hours');
    expect(outcomeOf(await runAt(NOW, { userId: OTHER_USER }), OTHER_USER)).toBe('renewal_off');
    expect(delivered).toEqual([]);
    expect(db.getRows('notification_log')).toEqual([]);
  });
});
