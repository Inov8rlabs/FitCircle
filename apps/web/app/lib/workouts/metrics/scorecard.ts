/**
 * Workouts product-fit scorecard (docs/WORKOUTS_SPEC.md §10.8; WORKOUTS_PRO_GATE_CONTRACT §2b). PURE:
 * facts in (loaded by services/metrics-service.ts), sections out. Wire shape = WorkoutsScorecard
 * (vendored into Admin Tools components/modules/pmf/workouts-types.ts).
 *
 * Rules: DB facts only (never Amplitude, never estimated); robots / review / demo / internal
 * accounts removed with the PMF rules before anything is counted; every rate carries its n;
 * n < 20 → lowSample; the owner's confirmed thresholds ride as `target` (shown for comparison, never pass / fail here).
 * "Guided session" = an exercise_logs row created by the Workouts session API
 * (client_session_id set), status completed, not deleted.
 */
import type { PmfPeriod } from '@/lib/pmf/types';

export const LOW_SAMPLE_N = 20;
const DAY = 86_400_000;

export type WorkoutsSectionId = 'reach' | 'gate' | 'trial_activation' | 'habit' | 'adherence' | 'conversion' | 'content';
export type WorkoutsUnit = 'percent' | 'count' | 'number';
export interface WorkoutsWindow {
  start: string;
  end: string;
}
export interface WorkoutsTarget {
  value: number;
  direction: 'higher';
  label: string;
}
export interface WorkoutsBreakdownRow {
  key: string;
  label: string;
  value: number | null;
  numerator: number | null;
  n: number;
  lowSample: boolean;
}
export interface WorkoutsMetric {
  id: string;
  label: string;
  definition: string;
  unit: WorkoutsUnit;
  value: number | null;
  numerator: number | null;
  n: number;
  nLabel: string;
  lowSample: boolean;
  target: WorkoutsTarget | null;
  window: WorkoutsWindow | null;
  notMeasured: { reason: string } | null;
  breakdown?: WorkoutsBreakdownRow[];
}
export interface WorkoutsSection {
  id: WorkoutsSectionId;
  title: string;
  description: string;
  metrics: WorkoutsMetric[];
}
export interface WorkoutsScorecard {
  generatedAt: string;
  period: PmfPeriod;
  today: string;
  timeZone: string;
  window: WorkoutsWindow;
  lowSampleN: number;
  population: { method: string; excluded: { total: number; byReason: Record<string, number> } };
  sections: WorkoutsSection[];
  notes: string[];
}

/** Targets confirmed by the owner 2026-12-11. */
export const WORKOUTS_TARGETS = {
  trial_activation_rate: { value: 40, direction: 'higher', label: 'Target ≥ 40%' },
  habit_week2_active: { value: 30, direction: 'higher', label: 'Target ≥ 30%' },
  plan_adherence_28d: { value: 60, direction: 'higher', label: 'Target ≥ 60%' },
} as const satisfies Record<string, WorkoutsTarget>;

// ---------------------------------------------------------------------------
// Facts
// ---------------------------------------------------------------------------

export interface TeaserEventFact {
  user_id: string;
  event: string;
  created_at: string;
  /** intro | plan_saved from the served decision, or null when unknown. */
  variant: string | null;
}
export interface GateEventFact {
  user_id: string;
  paywall_trigger: string;
  access_state: string | null;
  created_at: string;
}
/** One Pro period (store trial or video pass). */
export interface ProPeriodFact {
  user_id: string;
  kind: 'trial' | 'pass';
  started_at: string;
  /** Planned / actual end; null = unknown (then "running" until now). */
  ends_at: string | null;
  /** trial only: became a paid subscription at the end. */
  converted: boolean;
}
export interface SessionFact {
  id: string;
  user_id: string;
  started_at: string;
  plan_id: string | null;
  /** Exercises in the session / of them with licensed media (exercises.media). null = not loaded. */
  exercises?: number | null;
  exercisesWithMedia?: number | null;
}
export interface ActivePlanFact {
  id: string;
  user_id: string;
  schedule_mode: 'fixed' | 'rotation';
  started_on: string | null;
  /** ISO weekdays (1–7) of the plan's days (fixed mode). */
  weekdays: number[];
  /** training_profiles.days_per_week (rotation mode), else the number of plan days. */
  days_per_week: number | null;
}
/** A trial (unpaid) or pass that ended, for a user who had a plan before the end. */
export interface EndedWithPlanFact {
  user_id: string;
  kind: 'trial' | 'pass';
  ended_at: string;
  /** Has a store / web subscription now that started after the end. */
  resubscribed: boolean;
}

export interface ScorecardFacts {
  now: Date;
  period: PmfPeriod;
  today: string;
  timeZone: string;
  populationMethod: string;
  /** user id → test reason (null = real user). Users missing from the map count as real. */
  testReasons: ReadonlyMap<string, string | null>;
  teaserEvents: TeaserEventFact[];
  /** training_profiles.completed_at per user. */
  trainingProfiles: Array<{ user_id: string; completed_at: string | null }>;
  /** null = the gate counter table is missing (migration 144 not applied). */
  gateEvents: GateEventFact[] | null;
  proPeriods: ProPeriodFact[];
  /** Every completed guided session (all time; the first one per user is derived here). */
  sessions: SessionFact[];
  activePlans: ActivePlanFact[];
  endedWithPlan: EndedWithPlanFact[];
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const t = (iso: string | null | undefined) => (iso ? Date.parse(iso) : NaN);
const ymd = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const round1 = (x: number) => Math.round(x * 10) / 10;

export function median(xs: readonly number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function rate(id: string, label: string, definition: string, numerator: number, n: number, nLabel: string, window: WorkoutsWindow | null, target: WorkoutsTarget | null = null): WorkoutsMetric {
  return {
    id,
    label,
    definition,
    unit: 'percent',
    value: n > 0 ? round1((numerator / n) * 100) : null,
    numerator,
    n,
    nLabel,
    lowSample: n < LOW_SAMPLE_N,
    target,
    window,
    notMeasured: null,
  };
}

function count(id: string, label: string, definition: string, value: number, nLabel: string, window: WorkoutsWindow | null): WorkoutsMetric {
  return { id, label, definition, unit: 'count', value, numerator: null, n: value, nLabel, lowSample: false, target: null, window, notMeasured: null };
}

function number(id: string, label: string, definition: string, value: number | null, n: number, nLabel: string, window: WorkoutsWindow | null): WorkoutsMetric {
  return { id, label, definition, unit: 'number', value: value === null ? null : round1(value), numerator: null, n, nLabel, lowSample: n < LOW_SAMPLE_N, target: null, window, notMeasured: null };
}

function notMeasured(id: string, label: string, definition: string, unit: WorkoutsUnit, reason: string): WorkoutsMetric {
  return { id, label, definition, unit, value: null, numerator: null, n: 0, nLabel: '', lowSample: false, target: null, window: null, notMeasured: { reason } };
}

function breakdownRow(key: string, label: string, numerator: number, n: number): WorkoutsBreakdownRow {
  return { key, label, value: n > 0 ? round1((numerator / n) * 100) : null, numerator, n, lowSample: n < LOW_SAMPLE_N };
}

/** ISO weekday (1 = Mon … 7 = Sun) of a YYYY-MM-DD. */
const isoWeekdayOf = (d: string) => {
  const w = new Date(`${d}T00:00:00Z`).getUTCDay();
  return w === 0 ? 7 : w;
};

/** Scheduled training days of one plan in [from, to] (inclusive dates). Pure. */
export function scheduledDays(plan: Pick<ActivePlanFact, 'schedule_mode' | 'started_on' | 'weekdays' | 'days_per_week'>, from: string, to: string): number {
  const start = plan.started_on && plan.started_on > from ? plan.started_on : from;
  if (start > to) return 0;
  const days = Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / DAY) + 1;
  if (plan.schedule_mode === 'fixed') {
    const set = new Set(plan.weekdays);
    let n = 0;
    for (let i = 0; i < days; i++) if (set.has(isoWeekdayOf(ymd(Date.parse(`${start}T00:00:00Z`) + i * DAY)))) n++;
    return n;
  }
  const perWeek = Math.max(0, Math.min(7, plan.days_per_week ?? plan.weekdays.length ?? 0));
  return Math.round((perWeek * days) / 7);
}

// ---------------------------------------------------------------------------
// Build
// ---------------------------------------------------------------------------

export function buildWorkoutsScorecard(f: ScorecardFacts): WorkoutsScorecard {
  const now = f.now.getTime();
  const from = now - f.period * DAY;
  const window: WorkoutsWindow = { start: ymd(from), end: ymd(now) };
  const inWindow = (iso: string | null | undefined, a = from, b = now) => {
    const x = t(iso);
    return Number.isFinite(x) && x >= a && x <= b;
  };

  // ---- population: drop test accounts everywhere --------------------------------
  const excludedIds = new Map<string, string>();
  const real = (userId: string) => {
    const reason = f.testReasons.get(userId) ?? null;
    if (reason) excludedIds.set(userId, reason);
    return !reason;
  };
  const teaser = f.teaserEvents.filter((e) => real(e.user_id));
  const profiles = f.trainingProfiles.filter((p) => real(p.user_id));
  const gate = f.gateEvents ? f.gateEvents.filter((e) => real(e.user_id)) : null;
  const periods = f.proPeriods.filter((p) => real(p.user_id));
  const sessions = f.sessions.filter((s) => real(s.user_id));
  const plans = f.activePlans.filter((p) => real(p.user_id));
  const ended = f.endedWithPlan.filter((e) => real(e.user_id));
  const byReason: Record<string, number> = {};
  for (const reason of excludedIds.values()) byReason[reason] = (byReason[reason] ?? 0) + 1;

  const sessionsByUser = new Map<string, number[]>();
  for (const s of sessions) {
    const x = t(s.started_at);
    if (!Number.isFinite(x)) continue;
    const list = sessionsByUser.get(s.user_id) ?? [];
    list.push(x);
    sessionsByUser.set(s.user_id, list);
  }
  for (const list of sessionsByUser.values()) list.sort((a, b) => a - b);

  // ---- reach ----------------------------------------------------------------------
  const tw = teaser.filter((e) => inWindow(e.created_at));
  const usersWith = (events: TeaserEventFact[], kinds: string[], variant?: string) =>
    new Set(events.filter((e) => kinds.includes(e.event) && (variant === undefined || e.variant === variant)).map((e) => e.user_id));
  const viewers = usersWith(tw, ['impression']);
  const tappers = new Set([...usersWith(tw, ['tap', 'cta'])].filter((u) => viewers.has(u)));
  const dismissers = usersWith(tw, ['dismiss']);
  const variants: Array<[string, string]> = [
    ['intro', 'Intro'],
    ['plan_saved', 'Plan saved'],
  ];
  const tapRate = rate('teaser_tap_rate', 'Teaser tap rate', 'Users who tapped the Workouts teaser card (CTA or card) ÷ users who saw it, in the window.', tappers.size, viewers.size, 'teaser viewers', window);
  tapRate.breakdown = variants.map(([key, label]) => {
    const v = usersWith(tw, ['impression'], key);
    const tp = [...usersWith(tw, ['tap', 'cta'], key)].filter((u) => v.has(u)).length;
    return breakdownRow(key, label, tp, v.size);
  });
  const viewersMetric = count('teaser_viewers', 'Saw the teaser', 'Distinct users with a Workouts teaser impression (home_feed_events, card_type workouts_teaser).', viewers.size, 'users', window);
  viewersMetric.breakdown = variants.map(([key, label]) => ({ key, label, value: usersWith(tw, ['impression'], key).size, numerator: null, n: usersWith(tw, ['impression'], key).size, lowSample: false }));
  const reach: WorkoutsSection = {
    id: 'reach',
    title: 'Reach',
    description: 'Who the Workouts teaser reached and how many got started.',
    metrics: [
      viewersMetric,
      tapRate,
      rate('teaser_dismiss_rate', 'Teaser dismiss rate', 'Users who dismissed the teaser ÷ users who saw it, in the window.', [...dismissers].filter((u) => viewers.has(u)).length, viewers.size, 'teaser viewers', window),
      count('training_profiles_completed', 'Training profiles completed', 'Users who finished the Workouts setup (training_profiles.completed_at) in the window.', profiles.filter((p) => inWindow(p.completed_at)).length, 'users', window),
      notMeasured('workouts_tab_visitors', 'Workouts tab visitors', 'Users who opened the Workouts tab.', 'count', 'The server has no record of tab visits (client analytics only); never estimated.'),
    ],
  };

  // ---- gate -----------------------------------------------------------------------
  const gateMissing = 'The gate counter table (migration 144) is not applied yet.';
  const gw = gate?.filter((e) => inWindow(e.created_at)) ?? [];
  const gateSection: WorkoutsSection = {
    id: 'gate',
    title: 'Gate',
    description: 'Starts and plan saves the Pro gate blocked (403 PREMIUM_REQUIRED, workouts_training).',
    metrics: gate
      ? [
          count('gate_blocked_sessions', 'Blocked session starts', 'workout_start 403s in the window.', gw.filter((e) => e.paywall_trigger === 'workout_start').length, 'blocked requests', window),
          count('gate_blocked_plan_saves', 'Blocked plan saves', 'workout_plan_save 403s (create / instantiate / activate / edit / swap / skip) in the window.', gw.filter((e) => e.paywall_trigger === 'workout_plan_save').length, 'blocked requests', window),
          (() => {
            const m = count('gate_blocked_users', 'Users who hit the gate', 'Distinct users with at least one gate 403 in the window.', new Set(gw.map((e) => e.user_id)).size, 'users', window);
            const states = ['free', 'trial_ended', 'pass_ended', 'lapsed'];
            m.breakdown = states.map((s) => {
              const n = new Set(gw.filter((e) => e.access_state === s).map((e) => e.user_id)).size;
              return { key: s, label: s.replace('_', ' '), value: n, numerator: null, n, lowSample: false };
            });
            return m;
          })(),
        ]
      : [
          notMeasured('gate_blocked_sessions', 'Blocked session starts', 'workout_start 403s in the window.', 'count', gateMissing),
          notMeasured('gate_blocked_plan_saves', 'Blocked plan saves', 'workout_plan_save 403s in the window.', 'count', gateMissing),
          notMeasured('gate_blocked_users', 'Users who hit the gate', 'Distinct users with at least one gate 403 in the window.', 'count', gateMissing),
        ],
  };

  // ---- trial activation -------------------------------------------------------------
  const started = periods.filter((p) => inWindow(p.started_at));
  const sessionsIn = (userId: string, a: number, b: number) => (sessionsByUser.get(userId) ?? []).filter((x) => x >= a && x <= b).length;
  const periodEnd = (p: ProPeriodFact) => Math.min(now, Number.isFinite(t(p.ends_at)) ? t(p.ends_at) : now);
  const counts = started.map((p) => ({ p, n: sessionsIn(p.user_id, t(p.started_at), periodEnd(p)) }));
  const activation = rate(
    'trial_activation_rate',
    'Trial activation',
    'Of trials and video passes that started in the window: % with ≥ 1 completed guided session during the trial / pass.',
    counts.filter((c) => c.n > 0).length,
    counts.length,
    'trial + pass starts',
    window,
    WORKOUTS_TARGETS.trial_activation_rate
  );
  activation.breakdown = (['trial', 'pass'] as const).map((k) => {
    const sub = counts.filter((c) => c.p.kind === k);
    return breakdownRow(k, k === 'trial' ? 'Store trial' : 'Video pass', sub.filter((c) => c.n > 0).length, sub.length);
  });
  const trialSection: WorkoutsSection = {
    id: 'trial_activation',
    title: 'Trial activation',
    description: 'Does a trial or pass turn into training?',
    metrics: [
      activation,
      number('trial_median_sessions', 'Median sessions per trial', 'Median completed guided sessions during each trial / pass that started in the window (zeros included).', median(counts.map((c) => c.n)), counts.length, 'trial + pass starts', window),
    ],
  };

  // ---- habit --------------------------------------------------------------------------
  const firsts = [...sessionsByUser.entries()].map(([user, list]) => ({ user, first: list[0], list }));
  const cohort = (matureDays: number) => {
    const b = now - matureDays * DAY;
    const a = b - f.period * DAY;
    return { rows: firsts.filter((x) => x.first >= a && x.first <= b), win: { start: ymd(a), end: ymd(b) } };
  };
  const w1 = cohort(7);
  const w2 = cohort(14);
  const weekly = new Map<string, number>();
  for (const s of sessions) {
    const x = t(s.started_at);
    if (!inWindow(s.started_at)) continue;
    const d = new Date(x);
    const monday = ymd(x - ((d.getUTCDay() + 6) % 7) * DAY);
    weekly.set(`${s.user_id}|${monday}`, (weekly.get(`${s.user_id}|${monday}`) ?? 0) + 1);
  }
  const habit: WorkoutsSection = {
    id: 'habit',
    title: 'Habit',
    description: 'Among users with at least one completed guided session.',
    metrics: [
      rate(
        'habit_two_in_first_week',
        '2+ sessions in the first week',
        'Users whose first guided session was 7+ days ago (first session in the window shown): % with ≥ 2 sessions in days 1–7.',
        w1.rows.filter((x) => x.list.filter((s) => s < x.first + 7 * DAY).length >= 2).length,
        w1.rows.length,
        'users with a first session',
        w1.win
      ),
      rate(
        'habit_week2_active',
        'Active in week 2',
        'Users whose first guided session was 14+ days ago (first session in the window shown): % with ≥ 1 session in days 8–14.',
        w2.rows.filter((x) => x.list.some((s) => s >= x.first + 7 * DAY && s < x.first + 14 * DAY)).length,
        w2.rows.length,
        'users with a first session',
        w2.win,
        WORKOUTS_TARGETS.habit_week2_active
      ),
      number('habit_median_sessions_per_active_week', 'Sessions per active week', 'Median completed guided sessions per user-week (Monday–Sunday, UTC) with at least one session, in the window.', median([...weekly.values()]), weekly.size, 'active user-weeks', window),
    ],
  };

  // ---- adherence ------------------------------------------------------------------------
  const adhTo = ymd(now);
  const adhFrom = ymd(now - 27 * DAY);
  let scheduled = 0;
  let done = 0;
  for (const p of plans) {
    const s = scheduledDays(p, adhFrom, adhTo);
    if (s <= 0) continue;
    const completed = sessions.filter((x) => x.plan_id === p.id && x.started_at.slice(0, 10) >= adhFrom && x.started_at.slice(0, 10) <= adhTo).length;
    scheduled += s;
    done += Math.min(completed, s);
  }
  const adherence: WorkoutsSection = {
    id: 'adherence',
    title: 'Plan adherence',
    description: 'Active plans over the last 28 days (not the selected period).',
    metrics: [
      rate(
        'plan_adherence_28d',
        'Plan adherence (28 days)',
        'Completed plan sessions ÷ scheduled plan days over the last 28 days, active plans only (fixed: the plan weekdays; rotation: days per week pro rata). Each plan counts at most its scheduled days.',
        done,
        scheduled,
        'scheduled plan days',
        { start: adhFrom, end: adhTo },
        WORKOUTS_TARGETS.plan_adherence_28d
      ),
    ],
  };

  // ---- conversion ------------------------------------------------------------------------
  const endedTrials = periods.filter((p) => p.kind === 'trial' && p.ends_at && inWindow(p.ends_at));
  const trained = endedTrials.filter((p) => sessionsIn(p.user_id, t(p.started_at), t(p.ends_at)) > 0);
  const untrained = endedTrials.filter((p) => sessionsIn(p.user_id, t(p.started_at), t(p.ends_at)) === 0);
  const endedInWindow = ended.filter((e) => inWindow(e.ended_at));
  const resub = rate(
    'resubscribe_with_plan',
    'Re-subscribe after an ended trial / pass (had a plan)',
    'Users whose trial (unpaid) or video pass ended in the window and who had a saved plan before it ended: % who now hold a store / web subscription started after the end.',
    endedInWindow.filter((e) => e.resubscribed).length,
    endedInWindow.length,
    'ended trials / passes with a plan',
    window
  );
  resub.breakdown = (['trial', 'pass'] as const).map((k) => {
    const sub = endedInWindow.filter((e) => e.kind === k);
    return breakdownRow(k, k === 'trial' ? 'Trial ended' : 'Pass ended', sub.filter((e) => e.resubscribed).length, sub.length);
  });
  const conversion: WorkoutsSection = {
    id: 'conversion',
    title: 'Conversion',
    description: 'Does Workouts drive Pro? Store trials that ended in the window.',
    metrics: [
      rate('trial_to_paid_with_session', 'Trial → paid, trained', 'Store trials that ended in the window with ≥ 1 completed guided session during the trial: % that converted to paid.', trained.filter((p) => p.converted).length, trained.length, 'ended trials', window),
      rate('trial_to_paid_without_session', 'Trial → paid, did not train', 'Store trials that ended in the window with no guided session during the trial: % that converted to paid.', untrained.filter((p) => p.converted).length, untrained.length, 'ended trials', window),
      resub,
    ],
  };

  // ---- content ---------------------------------------------------------------------------
  const contentRows = sessions.filter((s) => inWindow(s.started_at) && (s.exercises ?? 0) > 0);
  const content: WorkoutsSection = {
    id: 'content',
    title: 'Content',
    description: 'Licensed demo coverage in real sessions.',
    metrics: [
      rate(
        'sessions_full_media',
        'Sessions with a demo for every exercise',
        'Completed guided sessions in the window where every exercise had licensed media (exercises.media) ÷ sessions with at least one exercise.',
        contentRows.filter((s) => (s.exercisesWithMedia ?? 0) >= (s.exercises ?? 0)).length,
        contentRows.length,
        'sessions',
        window
      ),
    ],
  };

  return {
    generatedAt: f.now.toISOString(),
    period: f.period,
    today: f.today,
    timeZone: f.timeZone,
    window,
    lowSampleN: LOW_SAMPLE_N,
    population: { method: f.populationMethod, excluded: { total: excludedIds.size, byReason } },
    sections: [reach, gateSection, trialSection, habit, adherence, conversion, content],
    notes: [
      `The window is the last ${f.period} days up to now (UTC instants); cohort metrics show their own window.`,
      'A guided session is a completed workout started in the Workouts session screen (not health-synced or legacy logged workouts).',
      `Rates resting on fewer than ${LOW_SAMPLE_N} are flagged as a low sample. Targets were set by the owner on 2026-12-11.`,
      'Teaser variants come from the served feed decision; events whose decision was not recorded count in the total only.',
    ],
  };
}
