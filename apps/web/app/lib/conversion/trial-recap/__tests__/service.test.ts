/**
 * TrialRecapService (docs/CONVERSION_SPRINT_SPEC.md §7.1): what is counted (a draft meal and a
 * deleted entry are not; an unfinished workout is not), the streak and the live-board rank of
 * §1.2, the gate that decides whether the Home card is live for a feed request, and the facts the
 * card gets. Everything on this path only reads.
 *
 * Real: the service and its rules, ConversionFlags and remote config, the meal-draft and workout
 * filters, the live-Circle loader and the audience loader. Fake: the database, and the board
 * builder (LeaderboardOvertakeService.boardFor), whose own suites cover it. No network.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setKey } from '@/lib/conversion/offers/__tests__/fake-db';
import { resetRemoteConfigCache } from '@/lib/remote-config';
import { LeaderboardOvertakeService, MIN_REAL_ACTIVE_MEMBERS, type CircleBoard } from '@/lib/services/leaderboard-overtake-service';
import { UserAudienceService } from '@/lib/services/user-audience-service';
import { createAdminSupabase } from '@/lib/supabase-admin';
import { resetWorkoutSessionColumnsProbe } from '@/lib/workouts/session-columns';

import { RECAP_RANK_MIN_ACTIVE_MEMBERS, type TrialRecapPlan, type TrialRecapRequest } from '../rules';
import { RECAP_RANK_TIMEOUT_MS, TrialRecapService, type TrialRecapProfile } from '../service';

import { ENDS, LA, NOW, OTHER_USER, RECAP_AT, STARTED, USER, hoursFromNow, meal, preferences, recapDb, seedRows, trialist, workout, type OffersDb } from './fixtures';

vi.mock('@/lib/supabase-admin', () => ({ createAdminSupabase: vi.fn() }));

type Row = Record<string, unknown>;

let db: OffersDb;
const boardFor = vi.fn();

const now = (iso: string = NOW) => new Date(iso);
const profile = (over: Row = {}) => trialist(over) as unknown as TrialRecapProfile;
const request = (over: Partial<TrialRecapRequest> = {}): TrialRecapRequest => ({ platform: 'ios', appVersion: '1.2.2', country: 'US', timezone: LA, now: now(), conversionClient: true, ...over });
const plan = (over: Partial<TrialRecapPlan> = {}): TrialRecapPlan => ({ allClients: false, startedAt: new Date(STARTED), endsAt: new Date(ENDS), willRenew: true, timezone: LA, now: now(), ...over });
const range = (over: Partial<{ startedAt: Date; until: Date; timezone: string }> = {}) => ({ startedAt: new Date(STARTED), until: now(), timezone: LA, ...over });
function config(key: string, value: unknown): void {
  setKey(db, key, value);
  resetRemoteConfigCache();
}
/** The tables read since the last clearLog, without the remote-config ones. */
const dataReads = () => db.reads.filter((t) => !t.startsWith('remote_config') && !t.startsWith('experiment'));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(NOW));
  vi.stubEnv('MEAL_DRAFTS_ENABLED', 'true');
  resetWorkoutSessionColumnsProbe();
  UserAudienceService.resetCache();
  db = recapDb();
  vi.mocked(createAdminSupabase).mockReset().mockReturnValue(db as never);
  boardFor.mockReset().mockResolvedValue(null);
  vi.spyOn(LeaderboardOvertakeService, 'boardFor').mockImplementation(boardFor as never);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('counts', () => {
  it('meals: the confirmed entries logged inside the trial, and only those', async () => {
    seedRows(db, 'food_log_entries', [
      meal(),
      meal({ logged_at: STARTED }),
      meal({ logged_at: NOW }),
      // Not counted:
      meal({ entry_status: 'draft' }), // an unconfirmed draft is not a logged meal
      meal({ deleted_at: '2027-01-07T08:00:00.000Z' }), // deleted
      meal({ logged_at: '2027-01-04T16:59:59.000Z' }), // a second before the trial started
      meal({ logged_at: hoursFromNow(1) }), // after "now"
      meal({ entry_type: 'water' }),
      meal({ entry_type: 'supplement' }),
      meal({ user_id: OTHER_USER }),
    ]);
    expect(await TrialRecapService.counts(USER, range())).toEqual({ mealsLogged: 3, workoutsCompleted: 0 });
    // A draft that the person confirms becomes a meal; a meal they delete stops being one.
    const rows = db.getRows('food_log_entries');
    rows.find((r) => r.entry_status === 'draft')!.entry_status = 'confirmed';
    expect((await TrialRecapService.counts(USER, range())).mealsLogged).toBe(4);
    rows[0].deleted_at = NOW;
    expect((await TrialRecapService.counts(USER, range())).mealsLogged).toBe(3);
  });

  it('workouts: the completed sessions on the trial dates, and only those', async () => {
    seedRows(db, 'exercise_logs', [
      workout(),
      workout({ exercise_date: '2027-01-04' }), // the start day
      workout({ exercise_date: '2027-01-08' }), // today in Los Angeles
      // Not counted:
      workout({ status: 'in_progress' }), // a live session
      workout({ status: 'abandoned' }),
      workout({ is_deleted: true }),
      workout({ exercise_date: '2027-01-03' }), // the day before the trial
      workout({ exercise_date: '2027-01-09' }), // tomorrow
      workout({ user_id: OTHER_USER }),
    ]);
    expect(await TrialRecapService.counts(USER, range())).toEqual({ mealsLogged: 0, workoutsCompleted: 3 });
  });

  it('the workout dates are the person local dates of the trial start and of now', async () => {
    // Trial started Sun Jan 3 23:30 in Los Angeles, which is already Jan 4 in UTC.
    const startedAt = new Date('2027-01-04T07:30:00.000Z');
    seedRows(db, 'exercise_logs', [workout({ exercise_date: '2027-01-03' }), workout({ exercise_date: '2027-01-08' }), workout({ exercise_date: '2027-01-09' })]);
    expect((await TrialRecapService.counts(USER, range({ startedAt }))).workoutsCompleted).toBe(2);
    expect((await TrialRecapService.counts(USER, range({ startedAt, timezone: 'UTC' }))).workoutsCompleted).toBe(1);
    // Sat Jan 9 01:00 in Kolkata is still Fri Jan 8 in Los Angeles.
    const until = new Date('2027-01-08T19:30:00.000Z');
    expect((await TrialRecapService.counts(USER, range({ startedAt, until, timezone: 'Asia/Kolkata' }))).workoutsCompleted).toBe(2);
  });

  it('both reads go through the filters the reader guards require', async () => {
    const eq: Array<[string, string, unknown]> = [];
    const from = db.from.bind(db);
    vi.spyOn(db, 'from').mockImplementation(((table: string) => {
      const query = from(table) as unknown as Record<string, (...args: unknown[]) => unknown>;
      const original = query.eq.bind(query);
      query.eq = (column: unknown, value: unknown) => {
        eq.push([table, String(column), value]);
        return original(column, value);
      };
      return query;
    }) as never);
    await TrialRecapService.counts(USER, range());
    expect(eq).toContainEqual(['food_log_entries', 'entry_status', 'confirmed']); // confirmedOnly
    expect(eq).toContainEqual(['exercise_logs', 'status', 'completed']); // completedOnly
    expect(eq).toContainEqual(['exercise_logs', 'is_deleted', false]);
    expect(eq).toContainEqual(['food_log_entries', 'user_id', USER]);
    expect(eq).toContainEqual(['exercise_logs', 'user_id', USER]);
  });

  it('a read that fails is an error, never a zero', async () => {
    seedRows(db, 'food_log_entries', [meal(), meal()]);
    db.failOnce('food_log_entries', 'select');
    await expect(TrialRecapService.counts(USER, range())).rejects.toThrow(/food_log_entries count failed/);
    db.failOnce('exercise_logs', 'select');
    await expect(TrialRecapService.counts(USER, range())).rejects.toThrow(/exercise_logs count failed/);
    expect(await TrialRecapService.counts(USER, range())).toEqual({ mealsLogged: 2, workoutsCompleted: 0 });
  });
});

describe('streak', () => {
  it('the stored streak when it is at least 2 and alive on the person local day', async () => {
    seedRows(db, 'engagement_streaks', [{ user_id: USER, current_streak: 4, last_engagement_date: '2027-01-07' }]);
    expect(await TrialRecapService.streakDays(USER, now(), LA)).toBe(4);
    // Sat Jan 9 in Kolkata: Jan 7 is two days back, so the stored streak may already be broken.
    expect(await TrialRecapService.streakDays(USER, now(), 'Asia/Kolkata')).toBeNull();
    db.getRows('engagement_streaks')[0].current_streak = 1;
    expect(await TrialRecapService.streakDays(USER, now(), LA)).toBeNull();
    expect(await TrialRecapService.streakDays(OTHER_USER, now(), LA)).toBeNull();
    db.failOnce('engagement_streaks', 'select');
    await expect(TrialRecapService.streakDays(USER, now(), LA)).rejects.toThrow(/engagement_streaks read failed/);
  });
});

describe('preferences', () => {
  it('reads the three quiet-hours columns and never creates the row', async () => {
    expect(await TrialRecapService.preferences(USER)).toEqual({ quiet_hours_start: '22:00', quiet_hours_end: '07:00', quiet_hours_timezone: 'America/New_York' });
    expect(db.getRows('notification_preferences')).toHaveLength(0);
    seedRows(db, 'notification_preferences', [preferences({ quiet_hours_start: null, quiet_hours_end: null, quiet_hours_timezone: 'Asia/Tokyo' })]);
    expect(await TrialRecapService.preferences(USER)).toEqual({ quiet_hours_start: null, quiet_hours_end: null, quiet_hours_timezone: 'Asia/Tokyo' });
    expect(db.writes).toEqual([]);
    db.failOnce('notification_preferences', 'select');
    await expect(TrialRecapService.preferences(USER)).rejects.toThrow(/notification_preferences read failed/);
  });
});

describe('cardPlan: is the card live for this request?', () => {
  beforeEach(() => seedRows(db, 'notification_preferences', [preferences()]));

  it('from recapAt until the trial ends', async () => {
    const at = (iso: string) => TrialRecapService.cardPlan(profile(), request({ now: now(iso) }));
    expect(await at('2027-01-08T17:59:59.000Z')).toBeNull(); // a second early
    expect(await at(RECAP_AT)).toEqual({ allClients: false, startedAt: new Date(STARTED), endsAt: new Date(ENDS), willRenew: true, timezone: LA, now: now(RECAP_AT) });
    expect(await at('2027-01-10T18:00:00.000Z')).not.toBeNull(); // after the reminder, still in the trial
    expect(await at('2027-01-11T16:59:59.000Z')).not.toBeNull();
    expect(await at(ENDS)).toBeNull();
  });

  it('nothing is read for a profile that cannot have a recap now', async () => {
    const cases: Array<[string, Row, string?]> = [
      ['not in a trial', { subscription_status: 'active' }],
      ['free', { subscription_status: null, trial_started_at: null, trial_ends_at: null }],
      ['a 3-day trial', { trial_started_at: '2027-01-07T17:00:00.000Z', trial_ends_at: '2027-01-10T17:00:00.000Z' }],
      ['no start date', { trial_started_at: null }],
      ['the trial is over', {}, '2027-01-11T18:00:00.000Z'],
      ['four days before the end', {}, '2027-01-07T16:00:00.000Z'],
    ];
    for (const [label, over, at] of cases) {
      db.clearLog();
      expect(await TrialRecapService.cardPlan(profile(over), request({ now: now(at ?? NOW) })), label).toBeNull();
      expect(db.reads, label).toEqual([]);
    }
  });

  it('a trial whose recap would open less than 48 h after it started has no card at any hour', async () => {
    // New York, a 5-day trial across the autumn clock change: its recap would open 47 h 1 min in.
    db.getRows('notification_preferences')[0].quiet_hours_timezone = 'America/New_York';
    const short = profile({ timezone: 'America/New_York', trial_started_at: '2027-11-03T14:59:00.000Z', trial_ends_at: '2027-11-08T14:59:00.000Z' });
    for (let hour = 0; hour < 120; hour += 1) {
      const at = new Date(Date.parse('2027-11-03T15:00:00.000Z') + hour * 3_600_000);
      expect(await TrialRecapService.cardPlan(short, request({ now: at })), at.toISOString()).toBeNull();
    }
    // Started 59 minutes earlier, the recap opens exactly 48 h in: that trial has a card.
    const longer = profile({ timezone: 'America/New_York', trial_started_at: '2027-11-03T14:00:00.000Z', trial_ends_at: '2027-11-08T14:59:00.000Z' });
    expect(await TrialRecapService.cardPlan(longer, request({ now: now('2027-11-05T13:59:00.000Z') }))).toBeNull();
    expect(await TrialRecapService.cardPlan(longer, request({ now: now('2027-11-05T14:00:00.000Z') }))).not.toBeNull();
  });

  it('trial_recap = conversion_clients (the default): only a request that declared conversion@1, and the others read nothing of the person', async () => {
    expect(await TrialRecapService.cardPlan(profile(), request())).toMatchObject({ allClients: false });
    db.clearLog();
    expect(await TrialRecapService.cardPlan(profile(), request({ conversionClient: false }))).toBeNull();
    expect(dataReads()).toEqual([]);
  });

  it('trial_recap = all_clients: every request, and the plan says so', async () => {
    config('trial_recap', 'all_clients');
    expect(await TrialRecapService.cardPlan(profile(), request({ conversionClient: false }))).toMatchObject({ allClients: true });
    expect(await TrialRecapService.cardPlan(profile(), request())).toMatchObject({ allClients: true });
  });

  it('trial_recap = off, or the master switch off: no card for anyone and nothing read of the person', async () => {
    config('trial_recap', 'off');
    db.clearLog();
    expect(await TrialRecapService.cardPlan(profile(), request())).toBeNull();
    expect(dataReads()).toEqual([]);
    config('trial_recap', 'all_clients');
    config('conversion_sprint_enabled', 'off');
    db.clearLog();
    expect(await TrialRecapService.cardPlan(profile(), request())).toBeNull();
    expect(await TrialRecapService.cardPlan(profile(), request({ conversionClient: false }))).toBeNull();
    expect(dataReads()).toEqual([]);
  });

  it('recapAt is placed in the zone the reminder uses: the quiet-hours zone, then the profile zone, then New York', async () => {
    const live = async (at: string, p: Row = {}) => (await TrialRecapService.cardPlan(profile(p), request({ now: now(at) }))) !== null;
    // Quiet-hours zone Los Angeles: Fri 18:00Z.
    expect(await live('2027-01-08T17:59:00.000Z')).toBe(false);
    expect(await live('2027-01-08T18:00:00.000Z')).toBe(true);
    // Quiet-hours zone Kolkata: Sat 04:30Z (Sat 10:00 there), whatever the profile says.
    db.getRows('notification_preferences')[0].quiet_hours_timezone = 'Asia/Kolkata';
    expect(await live('2027-01-09T04:29:00.000Z')).toBe(false);
    expect(await live('2027-01-09T04:30:00.000Z')).toBe(true);
    // No usable quiet-hours zone: the profile's (Los Angeles).
    db.getRows('notification_preferences')[0].quiet_hours_timezone = null;
    expect(await live('2027-01-08T17:59:00.000Z')).toBe(false);
    expect(await live('2027-01-08T18:00:00.000Z')).toBe(true);
    // Neither: New York. The trial ends Mon 12:00 there, the reminder is Sun 10:00 (15:00Z), the recap Sat 15:00Z.
    expect(await live('2027-01-09T14:59:00.000Z', { timezone: null })).toBe(false);
    expect(await live('2027-01-09T15:00:00.000Z', { timezone: null })).toBe(true);
    // No preferences row at all: the reminder will create one in New York, so that is the zone.
    db.getRows('notification_preferences').length = 0;
    expect(await live('2027-01-09T14:59:00.000Z')).toBe(false);
    expect(await live('2027-01-09T15:00:00.000Z')).toBe(true);
  });

  it('the feed zone travels on the plan; renewal off is kept as the store reported it', async () => {
    expect(await TrialRecapService.cardPlan(profile({ subscription_will_renew: false }), request({ timezone: 'Asia/Kolkata' }))).toMatchObject({ willRenew: false, timezone: 'Asia/Kolkata' });
    expect(await TrialRecapService.cardPlan(profile({ subscription_will_renew: null }), request())).toMatchObject({ willRenew: null });
  });

  it('a preferences read that fails is an error (the feed then shows no card), and the gate writes nothing', async () => {
    db.failOnce('notification_preferences', 'select');
    await expect(TrialRecapService.cardPlan(profile(), request())).rejects.toThrow(/notification_preferences read failed/);
    await TrialRecapService.cardPlan(profile(), request());
    expect(db.writes).toEqual([]);
  });
});

describe('cardFacts', () => {
  it('active: the counts, the counted day, the live streak', async () => {
    seedRows(db, 'food_log_entries', [meal(), meal(), meal({ entry_status: 'draft' }), meal({ deleted_at: NOW })]);
    seedRows(db, 'exercise_logs', [workout(), workout({ status: 'in_progress' })]);
    seedRows(db, 'engagement_streaks', [{ user_id: USER, current_streak: 4, last_engagement_date: '2027-01-08' }]);
    expect(await TrialRecapService.cardFacts(USER, plan())).toEqual({ variant: 'active', dayNumber: 5, mealsLogged: 2, workoutsCompleted: 1, streakDays: 4 });
    // Two days later the title counts two more days.
    expect((await TrialRecapService.cardFacts(USER, plan({ now: now('2027-01-10T19:00:00.000Z') }))).dayNumber).toBe(7);
    // The reach flag travels with the facts only under all_clients.
    expect(await TrialRecapService.cardFacts(USER, plan({ allClients: true }))).toMatchObject({ allClients: true });
    expect(db.writes).toEqual([]);
  });

  it('kickstart: 0 or 1 actions, and no board is read for a card that shows no activity line', async () => {
    seedRows(db, 'profiles', [trialist()]);
    seedRows(db, 'fitcircle_members', [{ fitcircle_id: 'circle-1', user_id: USER, status: 'active' }]);
    seedRows(db, 'food_log_entries', [meal()]);
    db.clearLog();
    expect(await TrialRecapService.cardFacts(USER, plan())).toEqual({ variant: 'kickstart', dayNumber: 5, mealsLogged: 1, workoutsCompleted: 0 });
    expect(db.reads).not.toContain('fitcircle_members');
    expect(boardFor).not.toHaveBeenCalled();
    db.getRows('food_log_entries').length = 0;
    expect(await TrialRecapService.cardFacts(USER, plan())).toMatchObject({ variant: 'kickstart', mealsLogged: 0, workoutsCompleted: 0 });
  });

  it('renewal_off: the day the trial is on until, in the person zone', async () => {
    seedRows(db, 'food_log_entries', [meal(), meal()]);
    expect(await TrialRecapService.cardFacts(USER, plan({ willRenew: false }))).toEqual({ variant: 'renewal_off', dayNumber: 5, mealsLogged: 2, workoutsCompleted: 0, endsOn: 'January 11' });
    // The trial ends Mon Jan 11 17:00Z, which is already Tuesday in Auckland.
    expect(await TrialRecapService.cardFacts(USER, plan({ willRenew: false, timezone: 'Pacific/Auckland' }))).toMatchObject({ endsOn: 'January 12' });
    expect(await TrialRecapService.cardFacts(USER, plan({ willRenew: null }))).toMatchObject({ variant: 'active' });
  });

  it('the trial is over for a late request: nothing after its end is counted', async () => {
    seedRows(db, 'food_log_entries', [meal(), meal({ logged_at: '2027-01-11T18:00:00.000Z' })]);
    expect((await TrialRecapService.cardFacts(USER, plan({ now: now('2027-01-12T10:00:00.000Z') }))).mealsLogged).toBe(1);
  });

  it('counts that cannot be read are an error; a streak that cannot be read is left out', async () => {
    seedRows(db, 'food_log_entries', [meal(), meal()]);
    seedRows(db, 'engagement_streaks', [{ user_id: USER, current_streak: 4, last_engagement_date: '2027-01-08' }]);
    db.failOnce('exercise_logs', 'select');
    await expect(TrialRecapService.cardFacts(USER, plan())).rejects.toThrow(/exercise_logs count failed/);
    db.failOnce('engagement_streaks', 'select');
    expect(await TrialRecapService.cardFacts(USER, plan())).toEqual({ variant: 'active', dayNumber: 5, mealsLogged: 2, workoutsCompleted: 0 });
  });

  it('an unusable feed zone counts days in UTC instead of failing', async () => {
    seedRows(db, 'food_log_entries', [meal(), meal()]);
    expect(await TrialRecapService.cardFacts(USER, plan({ timezone: 'Not/AZone' }))).toMatchObject({ variant: 'active', dayNumber: 5 });
  });
});

describe('live rank (spec §1.2)', () => {
  const CIRCLE = 'c1c1c1c1-0000-4000-8000-000000000001';
  const CIRCLE_2 = 'c2c2c2c2-0000-4000-8000-000000000002';
  const M2 = 'aaaaaaaa-2222-4333-8444-555555555555';
  const M3 = 'bbbbbbbb-2222-4333-8444-555555555555';
  const M4 = 'cccccccc-2222-4333-8444-555555555555';

  const member = (id: string, over: Row = {}) => trialist({ id, email: `member-${id.slice(0, 4)}@example.test`, subscription_status: null, trial_started_at: null, trial_ends_at: null, ...over });
  const circle = (id: string, name: string, over: Row = {}): Row => ({ id, name, type: 'steps', timezone: LA, start_date: '2027-01-01T00:00:00.000Z', end_date: '2027-02-01T00:00:00.000Z', status: 'active', visibility: 'private', ...over });
  const members = (circleId: string, ...ids: string[]): Row[] => ids.map((user_id) => ({ fitcircle_id: circleId, user_id, status: 'active' }));
  const board = (...values: Array<[string, number]>): CircleBoard => ({ metric: 'total_steps', entries: values.map(([userId, value]) => ({ userId, value, name: 'Member' })) });

  /** The person and three real members seen today, in one live private Circle. */
  function oneCircle(): void {
    seedRows(db, 'profiles', [trialist(), member(M2), member(M3), member(M4)]);
    seedRows(db, 'fitcircles', [circle(CIRCLE, 'Morning Movers')]);
    seedRows(db, 'fitcircle_members', members(CIRCLE, M2, USER, M3, M4));
  }

  it('the same member threshold as the leaderboard push', () => {
    expect(RECAP_RANK_MIN_ACTIVE_MEMBERS).toBe(MIN_REAL_ACTIVE_MEMBERS);
  });

  it('a position on the live board of a Circle with enough real, recently active members', async () => {
    oneCircle();
    boardFor.mockResolvedValue(board([M2, 9000], [USER, 7000], [M3, 4000], [M4, 100]));
    expect(await TrialRecapService.liveRank(USER, now())).toEqual({ position: 2, circleName: 'Morning Movers' });
    // The board is built as this person sees it: they are the viewer.
    expect(boardFor).toHaveBeenCalledTimes(1);
    const asked = boardFor.mock.calls[0][0] as { id: string; memberIds: string[] };
    expect(asked.id).toBe(CIRCLE);
    expect(asked.memberIds[0]).toBe(USER);
    expect([...asked.memberIds].sort()).toEqual([M2, M3, M4, USER].sort());
    expect(db.writes).toEqual([]);
  });

  it('no rank in last place, alone on the board, with no progress, or off the board', async () => {
    oneCircle();
    boardFor.mockResolvedValue(board([M2, 9000], [M3, 7000], [M4, 4000], [USER, 100]));
    expect(await TrialRecapService.liveRank(USER, now())).toBeNull(); // 4th of 4
    boardFor.mockResolvedValue(board([USER, 9000]));
    expect(await TrialRecapService.liveRank(USER, now())).toBeNull();
    boardFor.mockResolvedValue(board([M2, 9000], [USER, 0], [M3, 0], [M4, 0]));
    expect(await TrialRecapService.liveRank(USER, now())).toBeNull();
    boardFor.mockResolvedValue(board([M2, 9000], [M3, 7000], [M4, 4000]));
    expect(await TrialRecapService.liveRank(USER, now())).toBeNull();
    boardFor.mockResolvedValue(null);
    expect(await TrialRecapService.liveRank(USER, now())).toBeNull();
  });

  it('no rank, and no board read, in a Circle with fewer than 3 real recently active members', async () => {
    // Four members, but one is a QA account and one has not been seen for three weeks.
    seedRows(db, 'profiles', [trialist(), member(M2), member(M3, { email: 'robot@example.com' }), member(M4, { last_active_at: hoursFromNow(-21 * 24), created_at: '2026-06-01T00:00:00.000Z' })]);
    seedRows(db, 'fitcircles', [circle(CIRCLE, 'Morning Movers')]);
    seedRows(db, 'fitcircle_members', members(CIRCLE, USER, M2, M3, M4));
    boardFor.mockResolvedValue(board([USER, 9000], [M2, 7000], [M3, 4000], [M4, 100]));
    expect(await TrialRecapService.liveRank(USER, now())).toBeNull();
    expect(boardFor).not.toHaveBeenCalled();
    // The third member comes back: now there are three.
    db.getRows('profiles').find((r) => r.id === M4)!.last_active_at = hoursFromNow(-30);
    UserAudienceService.resetCache();
    expect(await TrialRecapService.liveRank(USER, now())).toEqual({ position: 1, circleName: 'Morning Movers' });
  });

  it('nothing is loaded for a person in no live private Circle', async () => {
    seedRows(db, 'profiles', [trialist()]);
    expect(await TrialRecapService.liveRank(USER, now())).toBeNull();
    // A public Circle and a finished one do not count.
    seedRows(db, 'fitcircles', [circle(CIRCLE, 'Open Steps', { visibility: 'public' }), circle(CIRCLE_2, 'Last Year', { end_date: '2026-12-01T00:00:00.000Z' })]);
    seedRows(db, 'fitcircle_members', [...members(CIRCLE, USER, M2, M3), ...members(CIRCLE_2, USER, M2, M3)]);
    expect(await TrialRecapService.liveRank(USER, now())).toBeNull();
    expect(boardFor).not.toHaveBeenCalled();
  });

  it('with several Circles the best position is the one named; a board that fails is skipped', async () => {
    oneCircle();
    seedRows(db, 'fitcircles', [circle(CIRCLE_2, 'Lunch Walkers')]);
    seedRows(db, 'fitcircle_members', members(CIRCLE_2, USER, M2, M3, M4));
    const boards: Record<string, CircleBoard> = {
      [CIRCLE]: board([M2, 9000], [M3, 8000], [USER, 7000], [M4, 100]),
      [CIRCLE_2]: board([USER, 60], [M2, 50], [M3, 40]),
    };
    boardFor.mockImplementation(async (c: { id: string }) => boards[c.id]);
    expect(await TrialRecapService.liveRank(USER, now())).toEqual({ position: 1, circleName: 'Lunch Walkers' });
    boardFor.mockImplementation(async (c: { id: string }) => {
      if (c.id === CIRCLE_2) throw new Error('board down');
      return boards[c.id];
    });
    expect(await TrialRecapService.liveRank(USER, now())).toEqual({ position: 3, circleName: 'Morning Movers' });
  });

  it('the card gets the rank; a board slower than its time limit costs only the rank', async () => {
    oneCircle();
    seedRows(db, 'food_log_entries', [meal(), meal()]);
    boardFor.mockResolvedValue(board([USER, 9000], [M2, 7000], [M3, 4000], [M4, 100]));
    expect(await TrialRecapService.cardFacts(USER, plan())).toEqual({ variant: 'active', dayNumber: 5, mealsLogged: 2, workoutsCompleted: 0, rank: { position: 1, circleName: 'Morning Movers' } });
    // renewal_off shows the activity line too, so it reads the board.
    expect(await TrialRecapService.cardFacts(USER, plan({ willRenew: false }))).toMatchObject({ variant: 'renewal_off', rank: { position: 1, circleName: 'Morning Movers' } });

    boardFor.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve(board([USER, 9000], [M2, 7000], [M3, 4000])), RECAP_RANK_TIMEOUT_MS + 300)));
    const started = performance.now();
    expect(await TrialRecapService.cardFacts(USER, plan())).toEqual({ variant: 'active', dayNumber: 5, mealsLogged: 2, workoutsCompleted: 0 });
    expect(performance.now() - started).toBeLessThan(RECAP_RANK_TIMEOUT_MS + 250);
    // A Circle read that fails outright is the same: no rank, the card stays.
    db.failOn('fitcircle_members', 'select');
    expect(await TrialRecapService.cardFacts(USER, plan())).toEqual({ variant: 'active', dayNumber: 5, mealsLogged: 2, workoutsCompleted: 0 });
  }, 10_000);
});
