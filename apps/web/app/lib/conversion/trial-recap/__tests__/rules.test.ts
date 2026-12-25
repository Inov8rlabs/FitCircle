/**
 * Trial recap rules (docs/CONVERSION_SPRINT_SPEC.md §7.1): timing against the trial-ending
 * reminder across time zones and clock changes, the short-trial and 48-hour skips, the windows of
 * the card and the push, the counted day number, the variants, the streak and rank rules of §1.2,
 * and every line of the card copy.
 *
 * Pure: no database, no clock. The reminder's own timing (lib/trials/reminder.ts) is the real one.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { TEXT_LIMITS } from '@/lib/promos/creative';
import type { JourneyTrialRecap } from '@/lib/promos/types';
import { hasEmoji } from '@/lib/text/strip-emoji';
import { REMINDER_LOCAL_HOUR, REMINDER_LOOKAHEAD_MS, reminderSendAt } from '@/lib/trials/reminder';

import {
  NEW_NOTIFICATION_PREFERENCES,
  RECAP_BODY_MAX,
  RECAP_CIRCLE_NAME_MAX,
  RECAP_MAX_LEAD_MS,
  RECAP_PUSH_MIN_LEAD_MS,
  REMINDER_DEFAULT_TIMEZONE,
  TRIAL_RECAP_COPY,
  preferencesOrDefaults,
  recapActivityBody,
  recapAt,
  recapCardPhase,
  recapCircleName,
  recapDayNumber,
  recapEndsOn,
  recapPossible,
  recapPushPhase,
  recapRankPosition,
  recapStreak,
  recapVariant,
  recapWindow,
  reminderTimezone,
  trialRecapCardCopy,
  trialRecapDedupeKey,
  type RecapTrialFields,
} from '../rules';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const at = (iso: string) => new Date(iso);
const trial = (startedAt: string, endsAt: string, over: Partial<RecapTrialFields> = {}): RecapTrialFields => ({
  subscription_status: 'trialing',
  subscription_will_renew: true,
  trial_started_at: startedAt,
  trial_ends_at: endsAt,
  ...over,
});
const sevenDays = (startedAt: string) => trial(startedAt, new Date(Date.parse(startedAt) + 7 * DAY).toISOString());
const window = (t: RecapTrialFields, tz: string) => {
  const w = recapWindow(t, tz);
  if (!w.eligible) throw new Error(`expected a recap window, got ${w.reason}`);
  return w;
};
const hourFormats = new Map<string, Intl.DateTimeFormat>();
const localHour = (instant: Date, tz: string) => {
  let format = hourFormats.get(tz);
  if (!format) {
    format = new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: '2-digit', hourCycle: 'h23' });
    hourFormats.set(tz, format);
  }
  return Number(format.format(instant)) % 24;
};

const ZONES = ['America/New_York', 'America/Los_Angeles', 'Europe/London', 'Asia/Kolkata', 'Asia/Kathmandu', 'Pacific/Auckland', 'Australia/Lord_Howe', 'UTC'];
/** Trial ends around a clock change of each hemisphere and in mid-winter: every 3 h over 8 days. */
const SWEEPS = ['2027-01-08T00:00:00Z', '2027-03-10T00:00:00Z', '2027-03-24T00:00:00Z', '2027-03-31T00:00:00Z', '2027-09-22T00:00:00Z', '2027-10-27T00:00:00Z', '2027-11-03T00:00:00Z'];
function* trialEnds(): Generator<Date> {
  for (const from of SWEEPS) for (let h = 0; h < 8 * 24; h += 3) yield new Date(Date.parse(from) + h * HOUR + 17 * 60_000);
}
/** Every 7-day trial of the sweep in every zone, with its window; built once for the suites that walk it. */
interface SweepCase {
  tz: string;
  end: Date;
  trial: RecapTrialFields;
  win: ReturnType<typeof window>;
}
let sweepCases: SweepCase[] | null = null;
function sweep(): SweepCase[] {
  if (!sweepCases) {
    sweepCases = [];
    for (const tz of ZONES) {
      for (const end of trialEnds()) {
        const t = trial(new Date(end.getTime() - 7 * DAY).toISOString(), end.toISOString());
        sweepCases.push({ tz, end, trial: t, win: window(t, tz) });
      }
    }
  }
  return sweepCases;
}
/** The sweeps do tens of thousands of time-zone conversions: slow on a machine that is busy with other builds. */
const SWEEP_TIMEOUT_MS = 60_000;

describe('recapAt', () => {
  it('is exactly 24 h before the reminder of the same trial end in the same time zone, in every zone and across clock changes', () => {
    let checked = 0;
    const offHours = new Set<number>();
    for (const { tz, end, win: w } of sweep()) {
      const reminder = reminderSendAt(end, tz);
      const label = `${tz} ${end.toISOString()}`;
      expect(recapAt(end, tz).getTime(), label).toBe(reminder.getTime() - 24 * HOUR);
      expect(w.reminderAt.getTime(), label).toBe(reminder.getTime());
      expect(w.recapAt.getTime(), label).toBe(reminder.getTime() - 24 * HOUR);
      expect(w.pushClosesAt.getTime(), label).toBe(reminder.getTime() - 6 * HOUR);
      // The reminder is at 10:00 local; the recap is 24 h earlier, which is 10:00 too except
      // across a clock change (9:00 or 11:00; 9:30 or 10:30 on Lord Howe, which moves half an hour).
      expect(localHour(reminder, tz), label).toBe(REMINDER_LOCAL_HOUR);
      const recapHour = localHour(w.recapAt, tz);
      expect([9, 10, 11], label).toContain(recapHour);
      if (recapHour !== 10) offHours.add(recapHour);
      checked += 1;
    }
    expect(checked).toBe(ZONES.length * SWEEPS.length * 64);
    // The sweep really crosses clock changes in both directions.
    expect([...offHours].sort((x, y) => x - y)).toEqual([9, 11]);
  }, SWEEP_TIMEOUT_MS);

  it('a trial that started before 10:00 local: the reminder is two mornings before the end, the recap three', () => {
    // Los Angeles (UTC-8). Started Mon Jan 4 09:00, ends Mon Jan 11 09:00.
    const w = window(sevenDays('2027-01-04T17:00:00.000Z'), 'America/Los_Angeles');
    expect(w.reminderAt.toISOString()).toBe('2027-01-09T18:00:00.000Z'); // Sat 10:00
    expect(w.recapAt.toISOString()).toBe('2027-01-08T18:00:00.000Z'); // Fri 10:00
    expect(w.pushClosesAt.toISOString()).toBe('2027-01-09T12:00:00.000Z'); // Sat 04:00
  });

  it('a trial that started after 10:00 local: the reminder is the morning before the end, the recap two', () => {
    // Started Mon Jan 4 11:00, ends Mon Jan 11 11:00.
    const w = window(sevenDays('2027-01-04T19:00:00.000Z'), 'America/Los_Angeles');
    expect(w.reminderAt.toISOString()).toBe('2027-01-10T18:00:00.000Z'); // Sun 10:00
    expect(w.recapAt.toISOString()).toBe('2027-01-09T18:00:00.000Z'); // Sat 10:00
  });

  it('across the spring clock change the recap is 24 h earlier, not 10:00 the day before', () => {
    // New York moves to UTC-4 on Sun Mar 14 2027. The trial ends Mon Mar 15 10:00 EDT.
    const w = window(sevenDays('2027-03-08T14:00:00.000Z'), 'America/New_York');
    expect(w.reminderAt.toISOString()).toBe('2027-03-14T14:00:00.000Z'); // Sun 10:00 EDT
    expect(w.recapAt.toISOString()).toBe('2027-03-13T14:00:00.000Z'); // Sat 09:00 EST
    expect(localHour(w.recapAt, 'America/New_York')).toBe(9);
  });

  it('across the autumn clock change too', () => {
    // New York moves back to UTC-5 on Sun Nov 7 2027. The trial ends Mon Nov 8 11:00 EST.
    const w = window(sevenDays('2027-11-01T16:00:00.000Z'), 'America/New_York');
    expect(w.reminderAt.toISOString()).toBe('2027-11-07T15:00:00.000Z'); // Sun 10:00 EST
    expect(w.recapAt.toISOString()).toBe('2027-11-06T15:00:00.000Z'); // Sat 11:00 EDT
    expect(localHour(w.recapAt, 'America/New_York')).toBe(11);
  });

  it('the same trial has a different recapAt in a different zone', () => {
    const t = sevenDays('2027-01-04T17:00:00.000Z');
    expect(window(t, 'Asia/Kolkata').recapAt.toISOString()).toBe('2027-01-09T04:30:00.000Z'); // Sat 10:00 IST
    expect(window(t, 'America/Los_Angeles').recapAt.toISOString()).toBe('2027-01-08T18:00:00.000Z');
    // An unusable zone is read as the reminder's default, never an error.
    expect(window(t, 'Not/AZone').recapAt.getTime()).toBe(window(t, REMINDER_DEFAULT_TIMEZONE).recapAt.getTime());
  });
});

describe('who gets a recap', () => {
  it('no recap for a trial shorter than 5 days: the 3-day exit-save trial never has one', () => {
    const start = '2027-01-04T17:00:00.000Z';
    const ending = (ms: number) => trial(start, new Date(Date.parse(start) + ms).toISOString());
    for (const tz of ZONES) {
      expect(recapWindow(ending(3 * DAY), tz)).toEqual({ eligible: false, reason: 'short_trial' });
      expect(recapWindow(ending(5 * DAY - 1000), tz)).toEqual({ eligible: false, reason: 'short_trial' });
      expect(recapWindow(ending(7 * DAY), tz).eligible).toBe(true);
      expect(recapWindow(ending(14 * DAY), tz).eligible).toBe(true);
    }
    const now = at('2027-01-06T18:00:00.000Z');
    expect(recapPossible(ending(3 * DAY), now)).toBe(false);
  });

  it('no recap when recapAt is less than 48 h after the trial started', () => {
    // New York, 5-day trial ending Mon Nov 8 2027 09:59 EST, the day after the clocks went back.
    // The reminder is Sat 10:00 EDT (48 h 59 min before the end), the recap Fri 10:00 EDT:
    // 47 h 1 min after the start.
    const short = trial('2027-11-03T14:59:00.000Z', '2027-11-08T14:59:00.000Z');
    expect(reminderSendAt(at('2027-11-08T14:59:00.000Z'), 'America/New_York').toISOString()).toBe('2027-11-06T14:00:00.000Z');
    expect(recapWindow(short, 'America/New_York')).toEqual({ eligible: false, reason: 'too_close_to_start' });
    // Started 59 minutes earlier, the recap is exactly on the 48 h line: allowed.
    const onTheLine = trial('2027-11-03T14:00:00.000Z', '2027-11-08T14:59:00.000Z');
    expect(recapWindow(onTheLine, 'America/New_York')).toMatchObject({ eligible: true });
    // A 7-day trial always has at least 48 h before its recap.
    for (const { win: w } of sweep()) expect(w.recapAt.getTime() - w.startedAt.getTime()).toBeGreaterThanOrEqual(48 * HOUR);
  }, SWEEP_TIMEOUT_MS);

  it('only a profile in a trial with both dates', () => {
    const start = '2027-01-04T17:00:00.000Z';
    const end = '2027-01-11T17:00:00.000Z';
    const tz = 'UTC';
    expect(recapWindow(trial(start, end, { subscription_status: 'active' }), tz)).toEqual({ eligible: false, reason: 'not_trialing' });
    expect(recapWindow(trial(start, end, { subscription_status: null }), tz)).toEqual({ eligible: false, reason: 'not_trialing' });
    expect(recapWindow({}, tz)).toEqual({ eligible: false, reason: 'not_trialing' });
    expect(recapWindow(trial(start, end, { trial_started_at: null }), tz)).toEqual({ eligible: false, reason: 'no_trial_dates' });
    expect(recapWindow(trial(start, 'not a date'), tz)).toEqual({ eligible: false, reason: 'no_trial_dates' });
    expect(recapWindow(trial(end, start), tz)).toEqual({ eligible: false, reason: 'no_trial_dates' });
    // Renewal off does not change the timing: that trial still gets the card.
    expect(recapWindow(trial(start, end, { subscription_will_renew: false }), tz).eligible).toBe(true);
  });
});

describe('the windows', () => {
  const t = sevenDays('2027-01-04T17:00:00.000Z');
  const w = window(t, 'America/Los_Angeles'); // recap Fri Jan 8 18:00Z, reminder Sat Jan 9 18:00Z, ends Mon Jan 11 17:00Z
  const offset = (base: Date, ms: number) => new Date(base.getTime() + ms);

  it('the card is live from recapAt until the trial ends', () => {
    expect(recapCardPhase(w, offset(w.recapAt, -1))).toBe('not_yet');
    expect(recapCardPhase(w, w.recapAt)).toBe('live');
    expect(recapCardPhase(w, w.reminderAt)).toBe('live');
    expect(recapCardPhase(w, offset(w.endsAt, -1))).toBe('live');
    expect(recapCardPhase(w, w.endsAt)).toBe('over');
  });

  it('the push goes from recapAt until 6 h before the reminder, then it is missed', () => {
    expect(recapPushPhase(w, offset(w.recapAt, -1))).toBe('not_yet');
    expect(recapPushPhase(w, w.recapAt)).toBe('open');
    expect(recapPushPhase(w, offset(w.recapAt, 17 * HOUR + 59 * 60_000))).toBe('open');
    expect(recapPushPhase(w, offset(w.reminderAt, -6 * HOUR))).toBe('missed');
    expect(recapPushPhase(w, w.reminderAt)).toBe('missed');
    expect(w.pushClosesAt.getTime() - w.recapAt.getTime()).toBe(18 * HOUR);
  });

  it('the no-read gate never hides a live recap, and the cron span holds every push window', () => {
    for (const { tz, end, trial: tr, win } of sweep()) {
      // The card: from recapAt to the last second of the trial.
      expect(recapPossible(tr, win.recapAt), `${tz} ${end.toISOString()}`).toBe(true);
      expect(recapPossible(tr, offset(win.endsAt, -1000))).toBe(true);
      // The cron reads trials ending in (now + RECAP_PUSH_MIN_LEAD_MS, now + RECAP_MAX_LEAD_MS].
      expect(win.endsAt.getTime() - win.recapAt.getTime()).toBeLessThanOrEqual(RECAP_MAX_LEAD_MS);
      expect(win.endsAt.getTime() - win.pushClosesAt.getTime()).toBeGreaterThan(RECAP_PUSH_MIN_LEAD_MS);
    }
    // Certainly too early, over, or not a trial: no read.
    expect(recapPossible(t, offset(w.endsAt, -RECAP_MAX_LEAD_MS - 1))).toBe(false);
    expect(recapPossible(t, w.endsAt)).toBe(false);
    expect(recapPossible({ ...t, subscription_status: 'active' }, w.recapAt)).toBe(false);
    expect(recapPossible({}, w.recapAt)).toBe(false);
    // The reminder cron looks at the 50 h before the end: the recap opens before that.
    expect(RECAP_MAX_LEAD_MS).toBeGreaterThan(REMINDER_LOOKAHEAD_MS);
  }, SWEEP_TIMEOUT_MS);
});

describe('the day number', () => {
  it('counts local days since the trial started, the start day included', () => {
    const started = at('2027-01-04T17:00:00.000Z'); // Mon 09:00 in Los Angeles
    const LA = 'America/Los_Angeles';
    expect(recapDayNumber(started, started, LA)).toBe(1);
    expect(recapDayNumber(started, at('2027-01-05T07:59:00.000Z'), LA)).toBe(1); // Mon 23:59
    expect(recapDayNumber(started, at('2027-01-05T08:00:00.000Z'), LA)).toBe(2); // Tue 00:00
    expect(recapDayNumber(started, at('2027-01-08T18:00:00.000Z'), LA)).toBe(5); // Fri 10:00, the recap
    expect(recapDayNumber(started, at('2027-01-10T18:00:00.000Z'), LA)).toBe(7);
  });

  it('is counted in the person zone, so the same instants give different numbers in different places', () => {
    const started = at('2027-01-04T07:30:00.000Z'); // Sun 23:30 in Los Angeles, Mon 13:00 in Kolkata
    const now = at('2027-01-08T18:00:00.000Z'); // Fri 10:00 in Los Angeles, Fri 23:30 in Kolkata
    expect(recapDayNumber(started, now, 'America/Los_Angeles')).toBe(6);
    expect(recapDayNumber(started, now, 'Asia/Kolkata')).toBe(5);
    // Never below 1, and an unusable zone counts in UTC.
    expect(recapDayNumber(now, started, 'UTC')).toBe(1);
    expect(recapDayNumber(started, now, 'Not/AZone')).toBe(recapDayNumber(started, now, 'UTC'));
  });

  it('a 7-day trial reaches its recap on day 5 or 6, never a fixed number', () => {
    const numbers = new Set<number>();
    for (const { tz, win: w } of sweep()) numbers.add(recapDayNumber(w.startedAt, w.recapAt, tz));
    expect([...numbers].sort((x, y) => x - y)).toEqual([5, 6]);
  }, SWEEP_TIMEOUT_MS);

  it('the end date is the local day the trial ends on', () => {
    const end = at('2027-01-08T03:00:00.000Z');
    expect(recapEndsOn(end, 'America/Los_Angeles')).toBe('January 7');
    expect(recapEndsOn(end, 'Asia/Kolkata')).toBe('January 8');
    expect(recapEndsOn(end, 'Not/AZone')).toBe('January 8');
  });

  it('one dedupe key per trial, whatever the timestamp looked like', () => {
    expect(trialRecapDedupeKey(at('2027-01-11T17:00:00+00:00'))).toBe('trial_recap:2027-01-11T17:00:00.000Z');
    expect(trialRecapDedupeKey(at('2027-01-11T09:00:00-08:00'))).toBe('trial_recap:2027-01-11T17:00:00.000Z');
    expect(trialRecapDedupeKey(at('2027-01-11T17:00:01Z'))).not.toBe(trialRecapDedupeKey(at('2027-01-11T17:00:00Z')));
  });
});

describe('the reminder zone', () => {
  it('quiet-hours zone, then the profile zone, then New York', () => {
    expect(reminderTimezone('Europe/Paris', 'Asia/Tokyo')).toBe('Europe/Paris');
    expect(reminderTimezone(null, 'Asia/Tokyo')).toBe('Asia/Tokyo');
    expect(reminderTimezone('Not/AZone', 'Asia/Tokyo')).toBe('Asia/Tokyo');
    expect(reminderTimezone(undefined, null)).toBe('America/New_York');
    expect(reminderTimezone('', 'Not/AZone')).toBe('America/New_York');
    // The stored default wins over the profile zone, exactly as it does for the reminder.
    expect(reminderTimezone('America/New_York', 'Asia/Tokyo')).toBe('America/New_York');
  });

  it('a person with no preferences row is timed on the row the reminder will create', () => {
    expect(preferencesOrDefaults(null)).toEqual({ quiet_hours_start: '22:00', quiet_hours_end: '07:00', quiet_hours_timezone: 'America/New_York' });
    expect(preferencesOrDefaults(undefined)).toEqual(NEW_NOTIFICATION_PREFERENCES);
    expect(preferencesOrDefaults(null)).not.toBe(NEW_NOTIFICATION_PREFERENCES);
    // A stored row is taken as it is: quiet hours switched off stay off.
    expect(preferencesOrDefaults({ quiet_hours_timezone: 'Asia/Tokyo' })).toEqual({ quiet_hours_start: null, quiet_hours_end: null, quiet_hours_timezone: 'Asia/Tokyo' });
  });

  it('is the resolver and the defaults of the code it mirrors (those files are not this slice’s to change)', () => {
    const services = join(__dirname, '..', '..', '..', 'services');
    // If one of these three fails, the reminder now picks its zone differently: change
    // reminderTimezone (and NEW_NOTIFICATION_PREFERENCES) in ../rules to match, then this pin.
    const reminder = readFileSync(join(services, 'trial-reminder-service.ts'), 'utf8').replace(/\s+/g, ' ');
    expect(reminder, 'the reminder default zone').toMatch(/const DEFAULT_TZ = 'America\/New_York'/);
    expect(reminder, 'the reminder zone resolver').toContain('const tz = [prefs?.quiet_hours_timezone, c.timezone].find((z) => isValidTimezone(z)) ?? DEFAULT_TZ;');
    expect(reminder, 'the zone the reminder is timed in').toMatch(/decideTrialReminder\(\{[^}]*\btimezone: tz\b[^}]*\}\)/);
    expect(REMINDER_DEFAULT_TIMEZONE).toBe('America/New_York');
    // The row the reminder creates for a person who has none (NotificationPreferencesService.createDefaults).
    const preferences = readFileSync(join(services, 'notification-preferences-service.ts'), 'utf8');
    const created = /private static async createDefaults[\s\S]*?\.upsert\(\s*\{([\s\S]*?)\}/.exec(preferences)?.[1] ?? '';
    for (const [column, value] of Object.entries(NEW_NOTIFICATION_PREFERENCES)) expect(created, column).toContain(`${column}: '${value}'`);
  });
});

describe('variant', () => {
  it('active with at least 2 actions, kickstart with 0 or 1, renewal_off when the trial will not renew', () => {
    const v = (willRenew: boolean | null | undefined, mealsLogged: number, workoutsCompleted: number) => recapVariant({ willRenew, mealsLogged, workoutsCompleted });
    expect(v(true, 0, 0)).toBe('kickstart');
    expect(v(true, 1, 0)).toBe('kickstart');
    expect(v(true, 0, 1)).toBe('kickstart');
    expect(v(true, 1, 1)).toBe('active');
    expect(v(true, 2, 0)).toBe('active');
    expect(v(true, 0, 2)).toBe('active');
    expect(v(false, 0, 0)).toBe('renewal_off');
    expect(v(false, 9, 3)).toBe('renewal_off');
    // Unknown is not "off".
    expect(v(null, 3, 0)).toBe('active');
    expect(v(undefined, 0, 0)).toBe('kickstart');
    // A count that is not a whole positive number counts as nothing.
    expect(v(true, Number.NaN, 1)).toBe('kickstart');
    expect(v(true, -4, 1)).toBe('kickstart');
  });
});

describe('streak', () => {
  const today = '2027-01-08';
  it('the stored length when it is at least 2 and the last engagement was today or yesterday', () => {
    expect(recapStreak({ current_streak: 4, last_engagement_date: '2027-01-08' }, today)).toBe(4);
    expect(recapStreak({ current_streak: 4, last_engagement_date: '2027-01-07' }, today)).toBe(4);
    expect(recapStreak({ current_streak: 2, last_engagement_date: '2027-01-07T00:00:00+00:00' }, today)).toBe(2);
    expect(recapStreak({ current_streak: '3', last_engagement_date: '2027-01-08' }, today)).toBe(3);
  });

  it('nothing for a streak under 2, an older last day (it may be broken), or no row', () => {
    expect(recapStreak({ current_streak: 1, last_engagement_date: '2027-01-08' }, today)).toBeNull();
    expect(recapStreak({ current_streak: 0, last_engagement_date: '2027-01-08' }, today)).toBeNull();
    expect(recapStreak({ current_streak: 9, last_engagement_date: '2027-01-06' }, today)).toBeNull();
    expect(recapStreak({ current_streak: 9, last_engagement_date: null }, today)).toBeNull();
    expect(recapStreak({ current_streak: 9, last_engagement_date: '2027-01-09' }, today)).toBeNull();
    expect(recapStreak({ current_streak: 9 }, today)).toBeNull();
    expect(recapStreak(null, today)).toBeNull();
  });
});

describe('rank (spec §1.2)', () => {
  const board = (...values: number[]) => values.map((value, i) => ({ userId: `u${i + 1}`, value }));
  const position = (userId: string, entries: ReturnType<typeof board>, realRecentlyActiveMembers = 3) => recapRankPosition({ userId, entries, realRecentlyActiveMembers });

  it('only with more ranked members than the position claimed', () => {
    const three = board(900, 700, 500);
    expect(position('u1', three)).toBe(1);
    expect(position('u2', three)).toBe(2);
    expect(position('u3', three)).toBeNull(); // "Top 3" of three says nothing
    expect(position('u1', board(900))).toBeNull();
    expect(position('u2', board(900, 700))).toBeNull();
    expect(position('u1', board(900, 700))).toBe(1);
    expect(position('u4', board(900, 700, 500, 300, 100))).toBe(4);
    expect(position('u5', board(900, 700, 500, 300, 100))).toBeNull();
  });

  it('only in a Circle with at least 3 real, recently active members', () => {
    const three = board(900, 700, 500);
    expect(position('u1', three, 2)).toBeNull();
    expect(position('u1', three, 0)).toBeNull();
    expect(position('u1', three, 3)).toBe(1);
    expect(position('u1', three, 12)).toBe(1);
  });

  it('only for a person on the board with progress of their own', () => {
    expect(position('nobody', board(900, 700, 500))).toBeNull();
    // Tied on zero behind one leader: no claim for the people with nothing.
    expect(position('u2', board(900, 0, 0, 0))).toBeNull();
    expect(position('u1', board(900, 0, 0, 0))).toBe(1);
    expect(position('u2', [{ userId: 'u1', value: 5 }, { userId: 'u2', value: Number.NaN }, { userId: 'u3', value: 1 }])).toBeNull();
  });

  it('ranks ties the way the board does (1, 1, 3)', () => {
    const tied = board(900, 900, 500, 100);
    expect(position('u1', tied)).toBe(1);
    expect(position('u2', tied)).toBe(1);
    expect(position('u3', tied)).toBe(3);
    expect(position('u4', tied)).toBeNull();
  });
});

describe('card copy (§7.1 table)', () => {
  const recap = (over: Partial<JourneyTrialRecap> = {}): JourneyTrialRecap => ({ variant: 'active', dayNumber: 5, mealsLogged: 9, workoutsCompleted: 3, ...over });
  const LONG_CIRCLE = 'The Early Morning Marathon Training Circle For Friends 2027!'; // 60 characters

  it('active: "Your first {n} days of Pro" and the four parts in order', () => {
    expect(LONG_CIRCLE).toHaveLength(60);
    expect(trialRecapCardCopy(recap({ streakDays: 4, rank: { position: 2, circleName: 'Morning Movers' } }))).toEqual({
      variant: 'active',
      eyebrow: 'TRIAL RECAP',
      title: 'Your first 5 days of Pro',
      body: '9 meals logged · 3 workouts done · 4-day streak · Top 2 in Morning Movers',
      button: 'Keep it going',
    });
    expect(trialRecapCardCopy(recap({ dayNumber: 6 }))?.title).toBe('Your first 6 days of Pro');
    expect(trialRecapCardCopy(recap({ dayNumber: 1 }))?.title).toBe('Your first day of Pro');
    expect(trialRecapCardCopy(recap({ rank: { position: 1, circleName: 'Morning Movers' } }))?.body).toBe('9 meals logged · 3 workouts done · 1st in Morning Movers');
  });

  it('a part whose count is zero is dropped, and one of something is singular', () => {
    expect(recapActivityBody({ mealsLogged: 9, workoutsCompleted: 0 })).toBe('9 meals logged');
    expect(recapActivityBody({ mealsLogged: 0, workoutsCompleted: 3 })).toBe('3 workouts done');
    expect(recapActivityBody({ mealsLogged: 1, workoutsCompleted: 1 })).toBe('1 meal logged · 1 workout done');
    expect(recapActivityBody({ mealsLogged: 2, workoutsCompleted: 0, streakDays: 1 })).toBe('2 meals logged');
    expect(recapActivityBody({ mealsLogged: 2, workoutsCompleted: 0, streakDays: 2 })).toBe('2 meals logged · 2-day streak');
    expect(recapActivityBody({ mealsLogged: 0, workoutsCompleted: 0 })).toBe('');
    expect(recapActivityBody({ mealsLogged: 4, workoutsCompleted: 0, rank: { position: 0, circleName: 'Morning Movers' } })).toBe('4 meals logged');
    expect(recapActivityBody({ mealsLogged: 4, workoutsCompleted: 0, rank: { position: 2, circleName: '   ' } })).toBe('4 meals logged');
    for (const body of [recapActivityBody({ mealsLogged: 0, workoutsCompleted: 5 }), recapActivityBody({ mealsLogged: 3, workoutsCompleted: 0, streakDays: 0 })]) {
      expect(body).not.toMatch(/\b0 /);
    }
  });

  it('the Circle name is cut to 24 characters with an ellipsis and repeated as plain text', () => {
    expect(RECAP_CIRCLE_NAME_MAX).toBe(24);
    expect(recapCircleName(LONG_CIRCLE)).toBe('The Early Morning Marath…');
    expect(Array.from(recapCircleName(LONG_CIRCLE))).toHaveLength(25);
    expect(recapCircleName('Morning Movers')).toBe('Morning Movers');
    expect(recapCircleName('x'.repeat(24))).toBe('x'.repeat(24));
    expect(recapCircleName('x'.repeat(25))).toBe(`${'x'.repeat(24)}…`);
    // A cut that lands on a space leaves no space before the ellipsis.
    expect(recapCircleName(`${'x'.repeat(23)} and more`)).toBe(`${'x'.repeat(23)}…`);
    // Markup, control characters and emoji never reach a system card.
    expect(recapCircleName('  Run\n<b>Club</b> [x](y) `go`  ')).toBe('Run b Club /b x (y) go');
    expect(hasEmoji(recapCircleName('Fire \u{1F525} Circle \u{1F3C3}\u{200D}\u{2640}\u{FE0F}'))).toBe(false);
    expect(recapCircleName('Fire \u{1F525} Circle')).toBe('Fire Circle');
    expect(recapCircleName('\u{1F525}\u{1F525}')).toBe('');
    expect(recapCircleName(null)).toBe('');
    expect(recapCircleName(42)).toBe('');
  });

  it('stays within 120 characters: the rank is the first part to go, then the streak', () => {
    expect(RECAP_BODY_MAX).toBe(TEXT_LIMITS.body);
    const facts = { mealsLogged: 21, workoutsCompleted: 6, streakDays: 5, rank: { position: 3, circleName: LONG_CIRCLE } };
    const full = '21 meals logged · 6 workouts done · 5-day streak · Top 3 in The Early Morning Marath…';
    expect(recapActivityBody(facts)).toBe(full);
    expect(full.length).toBeLessThanOrEqual(120);
    // Every length from "everything fits" down: parts leave from the end, the rank first.
    expect(recapActivityBody(facts, full.length)).toBe(full);
    expect(recapActivityBody(facts, full.length - 1)).toBe('21 meals logged · 6 workouts done · 5-day streak');
    expect(recapActivityBody(facts, 47)).toBe('21 meals logged · 6 workouts done');
    expect(recapActivityBody(facts, 20)).toBe('21 meals logged');
    expect(recapActivityBody(facts, 10)).toBe('');
    // The rank is never kept in place of a part before it.
    expect(recapActivityBody({ ...facts, rank: { position: 1, circleName: 'A' } }, 40)).toBe('21 meals logged · 6 workouts done');
    for (let max = 0; max <= 130; max++) {
      const body = recapActivityBody(facts, max);
      expect(body.length).toBeLessThanOrEqual(max);
      expect(full.startsWith(body)).toBe(true);
    }
    // Counts no real trial reaches still fit, or leave parts out; never an over-long line.
    const huge = recapActivityBody({ mealsLogged: 999_999_999_999, workoutsCompleted: 999_999_999_999, streakDays: 999_999_999_999, rank: { position: 999_999_999_999, circleName: LONG_CIRCLE } });
    expect(huge.length).toBeLessThanOrEqual(120);
  });

  it('kickstart: "Day {n} of your Pro trial" and one honest nudge', () => {
    const expected = { variant: 'kickstart', eyebrow: 'PRO TRIAL', title: 'Day 5 of your Pro trial', body: 'Snap one meal today. Calories and macros are counted for you.', button: 'Log a meal' };
    expect(trialRecapCardCopy(recap({ variant: 'kickstart', mealsLogged: 0, workoutsCompleted: 0 }))).toEqual(expected);
    expect(trialRecapCardCopy(recap({ variant: 'kickstart', mealsLogged: 1, workoutsCompleted: 0 }))).toEqual(expected);
    // Facts that say `active` with fewer than 2 actions read as kickstart: no recap line is invented.
    expect(trialRecapCardCopy(recap({ variant: 'active', mealsLogged: 1, workoutsCompleted: 0 }))).toEqual(expected);
    expect(trialRecapCardCopy(recap({ variant: 'active', mealsLogged: 0, workoutsCompleted: 0, streakDays: 6 }))).toEqual(expected);
  });

  it('renewal_off: the activity line, or with none the day the trial is on until', () => {
    expect(trialRecapCardCopy(recap({ variant: 'renewal_off', endsOn: 'January 11' }))).toEqual({
      variant: 'renewal_off',
      eyebrow: 'TRIAL RECAP',
      title: 'Your first 5 days of Pro',
      body: '9 meals logged · 3 workouts done',
      button: 'Keep it going',
    });
    expect(trialRecapCardCopy(recap({ variant: 'renewal_off', mealsLogged: 1, workoutsCompleted: 0, endsOn: 'January 11' }))?.body).toBe('1 meal logged');
    expect(trialRecapCardCopy(recap({ variant: 'renewal_off', mealsLogged: 0, workoutsCompleted: 0, endsOn: 'January 11' }))).toMatchObject({
      variant: 'renewal_off',
      title: 'Your first 5 days of Pro',
      body: 'Your trial is on until January 11.',
      button: 'Keep it going',
    });
    // Nothing to say and no date: no card.
    expect(trialRecapCardCopy(recap({ variant: 'renewal_off', mealsLogged: 0, workoutsCompleted: 0 }))).toBeNull();
    expect(trialRecapCardCopy(recap({ variant: 'renewal_off', mealsLogged: 0, workoutsCompleted: 0, endsOn: '  ' }))).toBeNull();
  });

  it('no card without a recap or a usable day number', () => {
    expect(trialRecapCardCopy(null)).toBeNull();
    expect(trialRecapCardCopy(undefined)).toBeNull();
    expect(trialRecapCardCopy(recap({ dayNumber: 0 }))).toBeNull();
    expect(trialRecapCardCopy(recap({ dayNumber: Number.NaN }))).toBeNull();
    expect(trialRecapCardCopy(recap({ dayNumber: 2.5 }))).toBeNull();
  });

  it('every line fits its limit and follows the copy rules: no emoji, no price, percent or deadline word, "Circle" never "Squad"', () => {
    const everyRecap: JourneyTrialRecap[] = [];
    for (const variant of ['active', 'kickstart', 'renewal_off'] as const) {
      for (const dayNumber of [1, 3, 5, 6, 14, 30, 9999]) {
        for (const [mealsLogged, workoutsCompleted] of [[0, 0], [1, 0], [0, 1], [1, 1], [9, 3], [9999, 9999]]) {
          for (const streakDays of [undefined, 2, 9999]) {
            for (const rank of [undefined, { position: 1, circleName: LONG_CIRCLE }, { position: 99, circleName: LONG_CIRCLE }]) {
              everyRecap.push({ variant, dayNumber, mealsLogged, workoutsCompleted, ...(streakDays ? { streakDays } : {}), ...(rank ? { rank } : {}), endsOn: 'September 30' });
            }
          }
        }
      }
    }
    for (const r of everyRecap) {
      const copy = trialRecapCardCopy(r)!;
      expect(copy, JSON.stringify(r)).not.toBeNull();
      expect(copy.eyebrow.length).toBeLessThanOrEqual(TEXT_LIMITS.eyebrow);
      expect(copy.title.length, copy.title).toBeLessThanOrEqual(TEXT_LIMITS.title);
      expect(copy.body.length, copy.body).toBeLessThanOrEqual(TEXT_LIMITS.body);
      expect(copy.button.length).toBeLessThanOrEqual(TEXT_LIMITS.label);
      for (const line of [copy.eyebrow, copy.title, copy.body, copy.button]) {
        expect(line.trim()).toBe(line);
        expect(hasEmoji(line), line).toBe(false);
        expect(line).not.toMatch(/squad/i);
        expect(line).not.toMatch(/[%$€£]|\b(off|discount|price|save|free|unlimited|hurry|limited|last chance|only today|one-time|first year)\b/i);
      }
    }
    // The fixed strings of the table.
    expect(TRIAL_RECAP_COPY.recapEyebrow).toBe('TRIAL RECAP');
    expect(TRIAL_RECAP_COPY.kickstartEyebrow).toBe('PRO TRIAL');
    expect(TRIAL_RECAP_COPY.recapButton).toBe('Keep it going');
    expect(TRIAL_RECAP_COPY.kickstartButton).toBe('Log a meal');
  });
});
