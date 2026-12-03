/**
 * Circle rounds — the pure part (docs/CIRCLE_ROUNDS_SPEC.md). A circle is the group;
 * each challenge period is a round. The circle's start/end dates are always the
 * CURRENT round's days; finished rounds live in fitcircles.metadata.rounds[].
 * No I/O.
 */
import { addDays, circleDays, daysBetween } from './circle-days';
import { isSnapshot, type WrapupSnapshot } from './circle-wrapup';

export const ROUND_BACKDATE_DAYS = 7;
export const ROUND_LEAD_DAYS = 30;
export const ROUND_MAX_DAYS = 92;
export const ROUND_MIN_GOAL = 1_000;
export const ROUND_MAX_GOAL = 50_000;

/** metadata.round — the current round (absent = round 1, never re-run). */
export interface CurrentRoundMeta {
  number: number;
  name: string;
  started_by?: string;
  started_at?: string;
  challenge_id?: string | null;
  daily_goal_steps?: number | null;
  opted_out?: string[];
}

/** metadata.rounds[] — a finished round. */
export interface PastRoundMeta {
  number: number;
  name: string;
  first_day: string;
  last_day: string;
  total_days: number;
  winner_names: string[];
  wrapup: WrapupSnapshot | null;
}

export interface RoundView {
  number: number;
  name: string;
  first_day: string;
  last_day: string;
  total_days: number;
  daily_goal_steps: number | null;
  participant_count: number;
  me_opted_out: boolean;
  /** Winners once this round's results are final (metadata.wrapup); [] before. */
  winner_names: string[];
}

export interface PastRoundView {
  number: number;
  name: string;
  first_day: string;
  last_day: string;
  total_days: number;
  winner_names: string[];
  has_results: boolean;
}

export interface NextRoundView {
  number: number;
  name: string;
  first_day: string;
  last_day: string;
  daily_goal_steps: number | null;
  member_count: number;
  earliest_first_day: string;
  latest_first_day: string;
}

type Meta = Record<string, any> | null | undefined;

export function currentRoundOf(metadata: Meta): CurrentRoundMeta {
  const r = metadata?.round;
  if (r && typeof r === 'object' && Number.isInteger(r.number) && r.number >= 1) {
    return {
      number: r.number,
      name: typeof r.name === 'string' && r.name.trim() ? r.name : `Round ${r.number}`,
      started_by: r.started_by,
      started_at: r.started_at,
      challenge_id: r.challenge_id ?? null,
      daily_goal_steps: typeof r.daily_goal_steps === 'number' ? r.daily_goal_steps : null,
      opted_out: Array.isArray(r.opted_out) ? r.opted_out.filter((x: unknown) => typeof x === 'string') : [],
    };
  }
  return { number: 1, name: 'Round 1', opted_out: [] };
}

export function pastRoundsOf(metadata: Meta): PastRoundMeta[] {
  const list = Array.isArray(metadata?.rounds) ? metadata!.rounds : [];
  return list
    .filter((r: any) => r && Number.isInteger(r.number) && typeof r.first_day === 'string' && typeof r.last_day === 'string')
    .map((r: any) => ({
      number: r.number,
      name: typeof r.name === 'string' ? r.name : `Round ${r.number}`,
      first_day: r.first_day,
      last_day: r.last_day,
      total_days: Number(r.total_days) || daysBetween(r.first_day, r.last_day) + 1,
      winner_names: Array.isArray(r.winner_names) ? r.winner_names : [],
      wrapup: isSnapshot(r.wrapup) ? r.wrapup : null,
    }))
    .sort((a: PastRoundMeta, b: PastRoundMeta) => b.number - a.number);
}

export const isOptedOut = (metadata: Meta, userId: string): boolean =>
  currentRoundOf(metadata).opted_out!.some((id) => id.toLowerCase() === userId.toLowerCase());

/** Member ids taking part in the current round. */
export function roundParticipants(metadata: Meta, memberIds: string[]): string[] {
  const out = new Set(currentRoundOf(metadata).opted_out!.map((id) => id.toLowerCase()));
  return memberIds.filter((id) => !out.has(id.toLowerCase()));
}

export function winnerNamesOf(snapshot: WrapupSnapshot | null): string[] {
  return snapshot ? snapshot.standings.filter((s) => s.rank === 1 && s.value !== null).map((s) => s.display_name) : [];
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** "December round" when the round starts in the first week of a month, else "Round N". */
export function defaultRoundName(number: number, firstDay: string): string {
  const day = Number(firstDay.slice(8, 10));
  return day <= 7 ? `${MONTHS[Number(firstDay.slice(5, 7)) - 1]} round` : `Round ${number}`;
}

export function lastDayOfMonth(day: string): string {
  const [y, m] = [Number(day.slice(0, 4)), Number(day.slice(5, 7))];
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
}

/**
 * Prefill for the next round. First day: the day after the last round when it is no
 * more than a week back (synced steps still count), else today. Length: the rest of
 * that month when it starts on the 1st, else the previous round's length.
 */
export function nextRoundDefaults(
  circle: { start_date: string; end_date: string; metadata?: Meta },
  today: string,
  memberCount: number,
  dailyGoalSteps: number | null
): NextRoundView {
  const prev = circleDays(circle.start_date, circle.end_date);
  const number = currentRoundOf(circle.metadata).number + 1;
  const afterPrev = addDays(prev.last_day, 1);
  const backdateFloor = addDays(today, -ROUND_BACKDATE_DAYS);
  const earliest = afterPrev > backdateFloor ? afterPrev : backdateFloor;
  const first = afterPrev >= backdateFloor ? afterPrev : today;
  const last = first.endsWith('-01') ? lastDayOfMonth(first) : addDays(first, Math.min(prev.total_days, ROUND_MAX_DAYS) - 1);
  return {
    number,
    name: defaultRoundName(number, first),
    first_day: first,
    last_day: last,
    daily_goal_steps: dailyGoalSteps,
    member_count: memberCount,
    earliest_first_day: earliest,
    latest_first_day: addDays(today, ROUND_LEAD_DAYS),
  };
}

export interface RoundInput {
  name?: string;
  first_day?: string;
  last_day?: string;
  daily_goal_steps?: number | null;
}

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Resolved round settings, or the first validation problem. */
export function resolveRoundInput(
  input: RoundInput,
  defaults: NextRoundView,
  isStepsCircle: boolean
): { ok: true; name: string; first_day: string; last_day: string; daily_goal_steps: number | null } | { ok: false; message: string } {
  const first = input.first_day ?? defaults.first_day;
  const last = input.last_day ?? (input.first_day ? addDays(first, daysBetween(defaults.first_day, defaults.last_day)) : defaults.last_day);
  if (!DAY_RE.test(first) || !DAY_RE.test(last)) return { ok: false, message: 'Dates must be calendar days (YYYY-MM-DD)' };
  if (first < defaults.earliest_first_day) return { ok: false, message: `The round can start on ${defaults.earliest_first_day} at the earliest` };
  if (first > defaults.latest_first_day) return { ok: false, message: 'The round must start within the next 30 days' };
  if (last < first) return { ok: false, message: 'The last day must be on or after the first day' };
  if (daysBetween(first, last) + 1 > ROUND_MAX_DAYS) return { ok: false, message: `A round can last up to ${ROUND_MAX_DAYS} days` };

  const name = (input.name ?? '').trim().slice(0, 40) || (input.first_day ? defaultRoundName(defaults.number, first) : defaults.name);
  if (name.length < 2) return { ok: false, message: 'Round name is too short' };

  let goal: number | null = null;
  if (isStepsCircle) {
    goal = input.daily_goal_steps ?? defaults.daily_goal_steps ?? null;
    if (goal !== null) {
      goal = Math.round(goal);
      if (goal < ROUND_MIN_GOAL || goal > ROUND_MAX_GOAL) return { ok: false, message: 'Daily goal must be between 1,000 and 50,000 steps' };
    }
  }
  return { ok: true, name, first_day: first, last_day: last, daily_goal_steps: goal };
}

/** steps-8k-daily for 8,000 (challengeDailyStepGoal reads it back); custom goals keep the exact number in the name. */
export function stepsTemplateId(goal: number): string | null {
  return goal % 1000 === 0 ? `steps-${goal / 1000}k-daily` : null;
}

export function roundViews(
  circle: { start_date: string; end_date: string; metadata?: Meta },
  memberIds: string[],
  viewerId: string | null
): { round: RoundView; past_rounds: PastRoundView[] } {
  const days = circleDays(circle.start_date, circle.end_date);
  const cur = currentRoundOf(circle.metadata);
  return {
    round: {
      number: cur.number,
      name: cur.name,
      ...days,
      daily_goal_steps: cur.daily_goal_steps ?? null,
      participant_count: roundParticipants(circle.metadata, memberIds).length,
      me_opted_out: viewerId ? isOptedOut(circle.metadata, viewerId) : false,
      winner_names: winnerNamesOf(isSnapshot(circle.metadata?.wrapup) ? circle.metadata!.wrapup : null),
    },
    past_rounds: pastRoundsOf(circle.metadata).map(({ wrapup, ...r }) => ({ ...r, has_results: !!wrapup })),
  };
}
