/**
 * Trial recap rules (docs/CONVERSION_SPRINT_SPEC.md §7.1). Pure: no I/O and no clock of its own.
 *
 * The recap is a Home card and a push shown one day before the trial-ending reminder:
 *
 *   recapAt = reminderSendAt(trial_ends_at, tz) - 24 h
 *
 * `tz` is the zone the reminder itself is timed in (`reminderTimezone`, the resolver of
 * TrialReminderService.remindOne), so the two never drift apart. The recap never delays, replaces
 * or restyles the reminder: nothing here writes anything the reminder reads.
 *
 *  - No recap for a trial shorter than 5 days, or when recapAt is less than 48 h after the trial
 *    started (the 3-day exit-save trial: its reminder goes on day 2).
 *  - Card: from recapAt until the trial ends.
 *  - Push: from recapAt until 6 h before the reminder. After that it is missed, not sent late.
 *  - The day number is counted, never a fixed "Day 5": local days since the trial started,
 *    the start day included.
 *
 * Copy (§7.1 table, honesty rules §1.2): counts are the person's own rows, a part whose count is
 * zero is dropped, and a rank is shown only when `recapRankPosition` allows it.
 *
 * This file is a leaf for the promo definitions (lib/promos/conversion-promos.ts imports it): it
 * must not import anything from lib/promos except types.
 */
import { competitionRanks } from '@/lib/circles/overtake';
import type { JourneyTrialRecap } from '@/lib/promos/types';
import { addDays, daysBetween, isValidTimezone, localDayOf } from '@/lib/streaks/streak-calculator';
import { stripEmoji } from '@/lib/text/strip-emoji';
import { reminderSendAt } from '@/lib/trials/reminder';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** The recap opens this long before the trial-ending reminder. */
export const RECAP_BEFORE_REMINDER_MS = 24 * HOUR_MS;
/** A trial shorter than this gets no recap. */
export const RECAP_MIN_TRIAL_MS = 5 * DAY_MS;
/** recapAt must be at least this long after the trial started. */
export const RECAP_MIN_AFTER_START_MS = 48 * HOUR_MS;
/** The push window closes this long before the reminder. */
export const RECAP_PUSH_CLOSES_BEFORE_REMINDER_MS = 6 * HOUR_MS;
/**
 * The earliest a recap can open before the trial ends, in any time zone: the reminder leads the
 * end by 24 h to 49 h (two 10:00s are 25 h apart on a clock-change day), the recap by 24 h more.
 * Rounded up; used only to skip people who are certainly too early.
 */
export const RECAP_MAX_LEAD_MS = 75 * HOUR_MS;
/** The latest a recap push can go before the trial ends: 24 h (reminder) + 6 h, less an hour of slack. */
export const RECAP_PUSH_MIN_LEAD_MS = 29 * HOUR_MS;

// ---------------------------------------------------------------------------------------------
// Time zones
// ---------------------------------------------------------------------------------------------

/** TrialReminderService's DEFAULT_TZ. */
export const REMINDER_DEFAULT_TIMEZONE = 'America/New_York';

/** The three notification_preferences columns the recap reads. */
export interface RecapPreferences {
  quiet_hours_start: string | null;
  quiet_hours_end: string | null;
  quiet_hours_timezone: string | null;
}

/**
 * What NotificationPreferencesService.createDefaults stores for a person with no row. The reminder
 * creates that row when it runs, so a person without one is timed on these values.
 */
export const NEW_NOTIFICATION_PREFERENCES: Readonly<RecapPreferences> = {
  quiet_hours_start: '22:00',
  quiet_hours_end: '07:00',
  quiet_hours_timezone: 'America/New_York',
};

/** The stored row, or the defaults the reminder will create when there is none. */
export function preferencesOrDefaults(row: Partial<RecapPreferences> | null | undefined): RecapPreferences {
  if (!row) return { ...NEW_NOTIFICATION_PREFERENCES };
  return {
    quiet_hours_start: row.quiet_hours_start ?? null,
    quiet_hours_end: row.quiet_hours_end ?? null,
    quiet_hours_timezone: row.quiet_hours_timezone ?? null,
  };
}

/**
 * The zone the trial-ending reminder is timed in: the quiet-hours zone, then the profile's, then
 * New York. The same expression as TrialReminderService.remindOne (a test pins the two together).
 */
export function reminderTimezone(quietHoursTimezone: string | null | undefined, profileTimezone: string | null | undefined): string {
  return [quietHoursTimezone, profileTimezone].find((z) => isValidTimezone(z)) ?? REMINDER_DEFAULT_TIMEZONE;
}

// ---------------------------------------------------------------------------------------------
// Timing
// ---------------------------------------------------------------------------------------------

/** The profile columns the timing reads. */
export interface RecapTrialFields {
  subscription_status?: string | null;
  trial_started_at?: string | null;
  trial_ends_at?: string | null;
  subscription_will_renew?: boolean | null;
}

export type RecapSkip = 'not_trialing' | 'no_trial_dates' | 'short_trial' | 'too_close_to_start';

export interface RecapWindow {
  startedAt: Date;
  endsAt: Date;
  /** When the trial-ending reminder is due (lib/trials/reminder.ts). */
  reminderAt: Date;
  /** Exactly 24 h before `reminderAt`. */
  recapAt: Date;
  /** The push goes from `recapAt` until this instant (6 h before the reminder). */
  pushClosesAt: Date;
}

export type RecapEligibility = ({ eligible: true } & RecapWindow) | { eligible: false; reason: RecapSkip };

const msOf = (value: unknown): number | null => {
  if (typeof value !== 'string' || !value) return null;
  const t = Date.parse(value);
  return Number.isNaN(t) ? null : t;
};

/** The trial's two ends, when the profile is in a trial long enough for a recap. */
function trialSpan(trial: RecapTrialFields): { startedAt: Date; endsAt: Date } | { reason: RecapSkip } {
  if (trial.subscription_status !== 'trialing') return { reason: 'not_trialing' };
  const start = msOf(trial.trial_started_at);
  const end = msOf(trial.trial_ends_at);
  if (start === null || end === null || end <= start) return { reason: 'no_trial_dates' };
  if (end - start < RECAP_MIN_TRIAL_MS) return { reason: 'short_trial' };
  return { startedAt: new Date(start), endsAt: new Date(end) };
}

/** recapAt for a trial end in the reminder's zone: exactly 24 h before the reminder. */
export function recapAt(trialEndsAt: Date, timezone: string): Date {
  return new Date(reminderSendAt(trialEndsAt, timezone).getTime() - RECAP_BEFORE_REMINDER_MS);
}

/**
 * Could a recap be live for this profile at `now`, in some time zone? Needs no read: a profile
 * that is not in a long-enough trial, whose trial is over, or whose trial ends more than
 * RECAP_MAX_LEAD_MS from now answers false and costs nothing further.
 */
export function recapPossible(trial: RecapTrialFields, now: Date): boolean {
  const span = trialSpan(trial);
  if ('reason' in span) return false;
  const left = span.endsAt.getTime() - now.getTime();
  return left > 0 && left <= RECAP_MAX_LEAD_MS;
}

/** The recap window of this trial in `timezone` (the reminder's zone), or why there is none. */
export function recapWindow(trial: RecapTrialFields, timezone: string): RecapEligibility {
  const span = trialSpan(trial);
  if ('reason' in span) return { eligible: false, reason: span.reason };
  const zone = isValidTimezone(timezone) ? timezone : REMINDER_DEFAULT_TIMEZONE;
  const reminderAt = reminderSendAt(span.endsAt, zone);
  const at = new Date(reminderAt.getTime() - RECAP_BEFORE_REMINDER_MS);
  if (at.getTime() - span.startedAt.getTime() < RECAP_MIN_AFTER_START_MS) return { eligible: false, reason: 'too_close_to_start' };
  return {
    eligible: true,
    startedAt: span.startedAt,
    endsAt: span.endsAt,
    reminderAt,
    recapAt: at,
    pushClosesAt: new Date(reminderAt.getTime() - RECAP_PUSH_CLOSES_BEFORE_REMINDER_MS),
  };
}

export type RecapCardPhase = 'not_yet' | 'live' | 'over';

/** The card is served from recapAt until the trial ends. */
export function recapCardPhase(window: Pick<RecapWindow, 'recapAt' | 'endsAt'>, now: Date): RecapCardPhase {
  if (now.getTime() < window.recapAt.getTime()) return 'not_yet';
  return now.getTime() < window.endsAt.getTime() ? 'live' : 'over';
}

export type RecapPushPhase = 'not_yet' | 'open' | 'missed';

/** The push goes from recapAt until 6 h before the reminder; later it is missed. */
export function recapPushPhase(window: Pick<RecapWindow, 'recapAt' | 'pushClosesAt'>, now: Date): RecapPushPhase {
  if (now.getTime() < window.recapAt.getTime()) return 'not_yet';
  return now.getTime() < window.pushClosesAt.getTime() ? 'open' : 'missed';
}

/** `n`: local days since the trial started, the start day included (so the start day is day 1). */
export function recapDayNumber(startedAt: Date, now: Date, timezone: string): number {
  const zone = isValidTimezone(timezone) ? timezone : 'UTC';
  return Math.max(1, daysBetween(localDayOf(startedAt, zone), localDayOf(now, zone)) + 1);
}

/** The trial's last day as the card names it ("January 7"), in the person's zone. */
export function recapEndsOn(endsAt: Date, timezone: string): string {
  const zone = isValidTimezone(timezone) ? timezone : 'UTC';
  return endsAt.toLocaleDateString('en-US', { month: 'long', day: 'numeric', timeZone: zone });
}

/** The dedupe key of the recap push: one per trial (the same instant always gives the same key). */
export function trialRecapDedupeKey(trialEndsAt: Date): string {
  return `trial_recap:${trialEndsAt.toISOString()}`;
}

// ---------------------------------------------------------------------------------------------
// Variant and facts
// ---------------------------------------------------------------------------------------------

export type TrialRecapVariant = JourneyTrialRecap['variant'];

/** Actions (meals and workouts) that make a recap `active`. */
export const RECAP_ACTIVE_MIN_ACTIONS = 2;

const count = (value: unknown): number => (typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0);

/**
 * `renewal_off` when the store reports the trial will not renew (exactly `false`; unknown is not
 * "off"); otherwise `active` with at least 2 actions and `kickstart` with 0 or 1.
 */
export function recapVariant(input: { willRenew: boolean | null | undefined; mealsLogged: number; workoutsCompleted: number }): TrialRecapVariant {
  if (input.willRenew === false) return 'renewal_off';
  return count(input.mealsLogged) + count(input.workoutsCompleted) >= RECAP_ACTIVE_MIN_ACTIONS ? 'active' : 'kickstart';
}

/** The shortest streak the card mentions. */
export const RECAP_MIN_STREAK_DAYS = 2;

/**
 * The streak the card may state: the stored current length when it is at least 2 AND the last
 * engagement was today or yesterday (`today` is the person's local date). The stored length is
 * only recalculated when the streak is read, so an older last day means it may already be broken.
 */
export function recapStreak(row: { current_streak?: unknown; last_engagement_date?: unknown } | null | undefined, today: string): number | null {
  if (!row) return null;
  const length = count(typeof row.current_streak === 'string' ? Number(row.current_streak) : row.current_streak);
  if (length < RECAP_MIN_STREAK_DAYS) return null;
  const last = typeof row.last_engagement_date === 'string' ? row.last_engagement_date.slice(0, 10) : '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(last) || last < addDays(today, -1) || last > today) return null;
  return length;
}

/** A Circle needs this many real, recently active members before a rank in it is shown (§1.2). */
export const RECAP_RANK_MIN_ACTIVE_MEMBERS = 3;

/**
 * The position the card may claim on a live board (§1.2), or null:
 *  - the Circle has at least 3 real, recently active members;
 *  - the person is on the board with progress of their own (a value above zero);
 *  - there are more ranked members than the position claimed (never "Top 3" of three).
 * Competition ranking (1, 1, 3), as the board itself ranks.
 */
export function recapRankPosition(input: {
  userId: string;
  entries: ReadonlyArray<{ userId: string; value: number }>;
  realRecentlyActiveMembers: number;
}): number | null {
  if (input.realRecentlyActiveMembers < RECAP_RANK_MIN_ACTIVE_MEMBERS) return null;
  const entries = input.entries.filter((e) => typeof e.value === 'number' && Number.isFinite(e.value));
  const own = entries.find((e) => e.userId === input.userId);
  if (!own || own.value <= 0) return null;
  const position = competitionRanks(entries).get(input.userId);
  if (!position || entries.length <= position) return null;
  return position;
}

// ---------------------------------------------------------------------------------------------
// Card copy (§7.1 table)
// ---------------------------------------------------------------------------------------------

/** promo@1 body limit (lib/promos/creative.ts TEXT_LIMITS.body; a test pins the two together). */
export const RECAP_BODY_MAX = 120;
/** The Circle name is cut to this many characters, with an ellipsis. */
export const RECAP_CIRCLE_NAME_MAX = 24;
export const RECAP_FRAGMENT_SEPARATOR = ' · ';

export const TRIAL_RECAP_COPY = {
  recapEyebrow: 'TRIAL RECAP',
  kickstartEyebrow: 'PRO TRIAL',
  recapTitle: (n: number) => (n === 1 ? 'Your first day of Pro' : `Your first ${n} days of Pro`),
  kickstartTitle: (n: number) => `Day ${n} of your Pro trial`,
  kickstartBody: 'Snap one meal today. Calories and macros are counted for you.',
  renewalOffBody: (date: string) => `Your trial is on until ${date}.`,
  recapButton: 'Keep it going',
  kickstartButton: 'Log a meal',
  meals: (n: number) => `${n} ${n === 1 ? 'meal' : 'meals'} logged`,
  workouts: (n: number) => `${n} ${n === 1 ? 'workout' : 'workouts'} done`,
  streak: (n: number) => `${n}-day streak`,
  rank: (position: number, circleName: string) => (position === 1 ? `1st in ${circleName}` : `Top ${position} in ${circleName}`),
} as const;

/**
 * A Circle's name as the card repeats it: plain text (control and markup characters and emoji
 * out, whitespace collapsed), cut to 24 characters with an ellipsis. Empty when nothing is left.
 */
export function recapCircleName(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const plain = stripEmoji(
    raw
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u001f\u007f<>[\]`]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
  )
    .replace(/\s+/g, ' ')
    .trim();
  const chars = Array.from(plain);
  if (chars.length <= RECAP_CIRCLE_NAME_MAX) return plain;
  return `${chars.slice(0, RECAP_CIRCLE_NAME_MAX).join('').trimEnd()}…`;
}

type RecapFacts = Pick<JourneyTrialRecap, 'mealsLogged' | 'workoutsCompleted' | 'streakDays' | 'rank'>;

/**
 * The activity line: up to four parts joined with " · ", in the order meals, workouts, streak,
 * rank. A part whose count is zero is dropped. Parts are added while the line stays within `max`
 * characters; the rank goes last, so it is the first to go. Empty when there is nothing to say.
 */
export function recapActivityBody(facts: RecapFacts, max: number = RECAP_BODY_MAX): string {
  const c = TRIAL_RECAP_COPY;
  const meals = count(facts.mealsLogged);
  const workouts = count(facts.workoutsCompleted);
  const streak = count(facts.streakDays);
  const position = count(facts.rank?.position);
  const circle = position > 0 ? recapCircleName(facts.rank?.circleName) : '';
  const parts = [
    meals > 0 ? c.meals(meals) : null,
    workouts > 0 ? c.workouts(workouts) : null,
    streak >= RECAP_MIN_STREAK_DAYS ? c.streak(streak) : null,
    circle ? c.rank(position, circle) : null,
  ].filter((p): p is string => p !== null);
  let body = '';
  for (const part of parts) {
    const next = body ? `${body}${RECAP_FRAGMENT_SEPARATOR}${part}` : part;
    if (next.length > max) break;
    body = next;
  }
  return body;
}

export interface TrialRecapCardCopy {
  /** The copy that is shown: `active` facts with fewer than 2 actions read as `kickstart`. */
  variant: TrialRecapVariant;
  eyebrow: string;
  title: string;
  body: string;
  button: string;
}

/**
 * The card for one person's recap (§7.1 table), or null when nothing true can be shown (no usable
 * day number; a `renewal_off` recap with no activity and no end date).
 */
export function trialRecapCardCopy(recap: JourneyTrialRecap | null | undefined): TrialRecapCardCopy | null {
  if (!recap) return null;
  const c = TRIAL_RECAP_COPY;
  const n = count(recap.dayNumber);
  if (n < 1) return null;
  const activity = recapActivityBody(recap);
  if (recap.variant === 'renewal_off') {
    const date = typeof recap.endsOn === 'string' ? recap.endsOn.trim() : '';
    const body = activity || (date ? c.renewalOffBody(date) : '');
    if (!body || body.length > RECAP_BODY_MAX) return null;
    return { variant: 'renewal_off', eyebrow: c.recapEyebrow, title: c.recapTitle(n), body, button: c.recapButton };
  }
  const actions = count(recap.mealsLogged) + count(recap.workoutsCompleted);
  if (recap.variant === 'active' && actions >= RECAP_ACTIVE_MIN_ACTIONS && activity) {
    return { variant: 'active', eyebrow: c.recapEyebrow, title: c.recapTitle(n), body: activity, button: c.recapButton };
  }
  return { variant: 'kickstart', eyebrow: c.kickstartEyebrow, title: c.kickstartTitle(n), body: c.kickstartBody, button: c.kickstartButton };
}

// ---------------------------------------------------------------------------------------------
// The feed's request for the card
// ---------------------------------------------------------------------------------------------

/** What the feed request says about the caller, for the recap gate (HomeFeedService.promoRound). */
export interface TrialRecapRequest {
  platform: 'ios' | 'android' | 'web' | null;
  appVersion: string | null;
  country: string | null;
  /** The feed's zone for this person (x-client-timezone, else the profile's): day number and dates. */
  timezone: string;
  now: Date;
  /** The request declared `conversion@1`. */
  conversionClient: boolean;
}

/** A recap that is live for this request: what the counts read needs. */
export interface TrialRecapPlan {
  /** `trial_recap = all_clients`: promo@1 clients without conversion@1 are served too. */
  allClients: boolean;
  startedAt: Date;
  endsAt: Date;
  /** profiles.subscription_will_renew (false = the trial will not renew). */
  willRenew: boolean | null;
  timezone: string;
  now: Date;
}
