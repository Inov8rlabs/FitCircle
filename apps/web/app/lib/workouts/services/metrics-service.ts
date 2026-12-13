/**
 * GET /api/admin/workouts/metrics — loads the Workouts product-fit scorecard facts from the DB
 * (docs/WORKOUTS_SPEC.md §10.8) and hands them to the pure builder (lib/workouts/metrics/scorecard.ts).
 * Read-only. Test / robot / review / internal accounts are classified with the PMF rules
 * (PmfService.loadPeople) and removed by the builder. Each optional source is fail-soft: a
 * missing table (e.g. migration 144 not applied) shows as "not measured", never as zero.
 */
import { reportTimeZone } from '@/lib/ads/config';
import { todayInTz } from '@/lib/ads/dates';
import { chunk, db, selectAll } from '@/lib/ads/services/db';
import { POPULATION_METHOD, PmfService } from '@/lib/pmf/services/pmf-service';
import type { PmfPeriod } from '@/lib/pmf/types';
import { proSourceOf } from '@/lib/rewards/pro-state';
import { isSchemaMissingError } from '@/lib/workouts/http';
import {
  buildWorkoutsScorecard,
  type ActivePlanFact,
  type EndedWithPlanFact,
  type GateEventFact,
  type ProPeriodFact,
  type SessionFact,
  type TeaserEventFact,
  type WorkoutsScorecard,
} from '@/lib/workouts/metrics/scorecard';
import { WORKOUTS_TEASER_CARD_TYPE } from '@/lib/workouts/teaser-card';

const DAY = 86_400_000;
const STORE_PLATFORMS = new Set(['app_store', 'play_store', 'stripe']);
/** A store period running this far past the trial end = a paid renewal happened. */
const PAID_AFTER_TRIAL_MS = 2 * DAY;

interface TrialProfileRow {
  id: string;
  trial_started_at: string | null;
  trial_ends_at: string | null;
  trial_converted_at: string | null;
  subscription_tier: string | null;
  subscription_status: string | null;
  subscription_platform: string | null;
  subscription_product_id: string | null;
  subscription_expires_at: string | null;
}

/**
 * The trial converted to paid AT ITS END: trial_converted_at within 2 days of trial_ends_at (the
 * webhook also stamps it on a purchase long after an unpaid trial ended, which is a re-subscribe),
 * or — no stamp — the store period ran well past the trial end. Pure.
 */
export function trialConverted(p: Pick<TrialProfileRow, 'trial_ends_at' | 'trial_converted_at' | 'subscription_platform' | 'subscription_expires_at'>): boolean {
  const end = Date.parse(p.trial_ends_at ?? '');
  if (p.trial_converted_at) {
    const conv = Date.parse(p.trial_converted_at);
    return !Number.isFinite(end) || !Number.isFinite(conv) || conv <= end + PAID_AFTER_TRIAL_MS;
  }
  const exp = Date.parse(p.subscription_expires_at ?? '');
  return !!p.subscription_platform && STORE_PLATFORMS.has(p.subscription_platform) && Number.isFinite(end) && Number.isFinite(exp) && exp - end > PAID_AFTER_TRIAL_MS;
}

/** Bought a subscription after an unpaid trial ended: trial_converted_at stamped more than 2 days after the end. Pure. */
export function resubscribedAfterTrial(p: Pick<TrialProfileRow, 'trial_ends_at' | 'trial_converted_at'>): boolean {
  const end = Date.parse(p.trial_ends_at ?? '');
  const conv = Date.parse(p.trial_converted_at ?? '');
  return Number.isFinite(end) && Number.isFinite(conv) && conv > end + PAID_AFTER_TRIAL_MS;
}

async function optional<T>(run: () => Promise<T>): Promise<T | null> {
  try {
    return await run();
  } catch (err) {
    if (isSchemaMissingError(err) || /does not exist|schema cache/i.test(String((err as Error)?.message ?? err))) return null;
    throw err;
  }
}

export class WorkoutMetricsService {
  static async scorecard(period: PmfPeriod, opts: { now?: Date } = {}): Promise<WorkoutsScorecard> {
    const now = opts.now ?? new Date();
    const timeZone = reportTimeZone();
    const today = todayInTz(timeZone, now);
    const nowIso = now.toISOString();
    // Oldest instant any metric reads: the habit week-2 cohort (period + 14 days) and the trials
    // that started in the window (their sessions), with a day of slack.
    const since = new Date(now.getTime() - (period + 15) * DAY).toISOString();
    const windowStart = new Date(now.getTime() - period * DAY).toISOString();

    const [teaserRows, profiles, gateRows, trialRows, passRows, sessionRows, planRows] = await Promise.all([
      selectAll<{ user_id: string; event: string; created_at: string; decision_id: string }>(() =>
        db()
          .from('home_feed_events')
          .select('user_id, event, created_at, decision_id')
          .eq('card_type', WORKOUTS_TEASER_CARD_TYPE)
          .gte('created_at', windowStart)
          .order('created_at', { ascending: true })
      ),
      selectAll<{ user_id: string; completed_at: string | null }>(() =>
        db().from('training_profiles').select('user_id, completed_at').gte('completed_at', windowStart).order('user_id', { ascending: true })
      ),
      optional(() =>
        selectAll<GateEventFact>(() =>
          db().from('workout_gate_events').select('user_id, paywall_trigger, access_state, created_at').gte('created_at', windowStart).order('created_at', { ascending: true })
        )
      ),
      selectAll<TrialProfileRow>(() =>
        db()
          .from('profiles')
          .select('id, trial_started_at, trial_ends_at, trial_converted_at, subscription_tier, subscription_status, subscription_platform, subscription_product_id, subscription_expires_at')
          .or(`trial_started_at.gte.${since},trial_ends_at.gte.${since}`)
          .order('id', { ascending: true })
      ),
      selectAll<{ user_id: string; granted_at: string | null; reward: { expiresAt?: string } | null }>(() =>
        db()
          .from('reward_claims')
          .select('user_id, granted_at, reward')
          .eq('offer', 'pro_pass')
          .eq('status', 'granted')
          .gte('granted_at', since)
          .order('granted_at', { ascending: true })
      ),
      // Every completed guided session (the first one per user is all-time).
      selectAll<{ id: string; user_id: string; started_at: string | null; created_at: string; plan_id: string | null }>(() =>
        db()
          .from('exercise_logs')
          .select('id, user_id, started_at, created_at, plan_id')
          .not('client_session_id', 'is', null)
          .eq('status', 'completed')
          .eq('is_deleted', false)
          .order('id', { ascending: true })
      ),
      selectAll<{ id: string; user_id: string; schedule_mode: 'fixed' | 'rotation'; started_on: string | null; created_at: string; status: string }>(() =>
        db().from('workout_plans').select('id, user_id, schedule_mode, started_on, created_at, status').in('status', ['active', 'inactive', 'archived']).order('id', { ascending: true })
      ),
    ]);

    // ---- teaser variants from the served decisions ----
    const decisionIds = [...new Set(teaserRows.map((r) => r.decision_id))];
    const variantOf = new Map<string, string | null>();
    for (const part of chunk(decisionIds, 150)) {
      const rows = await selectAll<{ id: string; cards: Array<{ type?: string; variant?: string }> | null }>(() =>
        db().from('home_feed_decisions').select('id, cards').in('id', part).order('id', { ascending: true })
      ).catch(() => [] as Array<{ id: string; cards: Array<{ type?: string; variant?: string }> | null }>);
      for (const d of rows) variantOf.set(d.id, (d.cards ?? []).find((c) => c?.type === WORKOUTS_TEASER_CARD_TYPE)?.variant ?? null);
    }
    const teaserEvents: TeaserEventFact[] = teaserRows.map((r) => ({ user_id: r.user_id, event: r.event, created_at: r.created_at, variant: variantOf.get(r.decision_id) ?? null }));

    // ---- Pro periods ----
    const proPeriods: ProPeriodFact[] = [];
    for (const p of trialRows) {
      if (!p.trial_started_at) continue;
      proPeriods.push({ user_id: p.id, kind: 'trial', started_at: p.trial_started_at, ends_at: p.trial_ends_at, converted: trialConverted(p) });
    }
    for (const c of passRows) {
      if (!c.granted_at) continue;
      proPeriods.push({ user_id: c.user_id, kind: 'pass', started_at: c.granted_at, ends_at: c.reward?.expiresAt ?? null, converted: false });
    }

    // ---- sessions + media coverage (window only) ----
    const sessions: SessionFact[] = sessionRows.map((s) => ({ id: s.id, user_id: s.user_id, started_at: s.started_at ?? s.created_at, plan_id: s.plan_id }));
    const windowSessions = sessions.filter((s) => s.started_at >= windowStart);
    if (windowSessions.length) {
      const exRows: Array<{ exercise_log_id: string; exercise_id: string }> = [];
      for (const part of chunk(windowSessions.map((s) => s.id), 150)) {
        exRows.push(
          ...(await selectAll<{ exercise_log_id: string; exercise_id: string }>(() =>
            db().from('workout_exercises').select('exercise_log_id, exercise_id').in('exercise_log_id', part).order('exercise_log_id', { ascending: true })
          ))
        );
      }
      const withMedia = new Set<string>();
      for (const part of chunk([...new Set(exRows.map((r) => r.exercise_id))], 150)) {
        const rows = await selectAll<{ id: string }>(() => db().from('exercises').select('id').in('id', part).not('media', 'is', null).order('id', { ascending: true }));
        for (const r of rows) withMedia.add(r.id);
      }
      const perLog = new Map<string, { total: number; media: number }>();
      for (const r of exRows) {
        const cur = perLog.get(r.exercise_log_id) ?? { total: 0, media: 0 };
        cur.total++;
        if (withMedia.has(r.exercise_id)) cur.media++;
        perLog.set(r.exercise_log_id, cur);
      }
      for (const s of windowSessions) {
        const c = perLog.get(s.id);
        s.exercises = c?.total ?? 0;
        s.exercisesWithMedia = c?.media ?? 0;
      }
    }

    // ---- active plans (adherence) ----
    const active = planRows.filter((p) => p.status === 'active');
    const days: Array<{ plan_id: string; weekday: number | null }> = [];
    for (const part of chunk(active.map((p) => p.id), 150)) {
      days.push(...(await selectAll<{ plan_id: string; weekday: number | null }>(() => db().from('plan_days').select('plan_id, weekday').in('plan_id', part).order('plan_id', { ascending: true }))));
    }
    const perWeek = new Map<string, number | null>();
    for (const part of chunk([...new Set(active.map((p) => p.user_id))], 150)) {
      const rows = await selectAll<{ user_id: string; days_per_week: number | null }>(() =>
        db().from('training_profiles').select('user_id, days_per_week').in('user_id', part).order('user_id', { ascending: true })
      );
      for (const r of rows) perWeek.set(r.user_id, r.days_per_week);
    }
    const activePlans: ActivePlanFact[] = active.map((p) => {
      const own = days.filter((d) => d.plan_id === p.id);
      return {
        id: p.id,
        user_id: p.user_id,
        schedule_mode: p.schedule_mode,
        started_on: p.started_on,
        weekdays: own.map((d) => d.weekday).filter((w): w is number => typeof w === 'number'),
        days_per_week: perWeek.get(p.user_id) ?? own.length,
      };
    });

    // ---- ended trials / passes with a plan (re-subscribe) ----
    const plansByUser = new Map<string, number[]>();
    for (const p of planRows) {
      const list = plansByUser.get(p.user_id) ?? [];
      list.push(Date.parse(p.created_at));
      plansByUser.set(p.user_id, list);
    }
    const profileById = new Map(trialRows.map((p) => [p.id, p]));
    const endedWithPlan: EndedWithPlanFact[] = [];
    const hadPlanBefore = (userId: string, endedAt: string) => (plansByUser.get(userId) ?? []).some((c) => c < Date.parse(endedAt));
    for (const p of trialRows) {
      if (!p.trial_started_at || !p.trial_ends_at || p.trial_ends_at > nowIso || trialConverted(p)) continue;
      if (hadPlanBefore(p.id, p.trial_ends_at)) endedWithPlan.push({ user_id: p.id, kind: 'trial', ended_at: p.trial_ends_at, resubscribed: resubscribedAfterTrial(p) });
    }
    const passUsers = new Set(passRows.map((c) => c.user_id));
    const passProfiles = new Map<string, TrialProfileRow>();
    for (const part of chunk([...passUsers].filter((id) => !profileById.has(id)), 150)) {
      const rows = await selectAll<TrialProfileRow>(() =>
        db()
          .from('profiles')
          .select('id, trial_started_at, trial_ends_at, trial_converted_at, subscription_tier, subscription_status, subscription_platform, subscription_product_id, subscription_expires_at')
          .in('id', part)
          .order('id', { ascending: true })
      );
      for (const r of rows) passProfiles.set(r.id, r);
    }
    for (const c of passRows) {
      const end = c.reward?.expiresAt;
      if (!end || end > nowIso || !hadPlanBefore(c.user_id, end)) continue;
      const prof = profileById.get(c.user_id) ?? passProfiles.get(c.user_id);
      endedWithPlan.push({ user_id: c.user_id, kind: 'pass', ended_at: end, resubscribed: !!prof && proSourceOf(prof, now) === 'store' });
    }

    // ---- population ----
    const ids = new Set<string>([
      ...teaserEvents.map((e) => e.user_id),
      ...profiles.map((p) => p.user_id),
      ...(gateRows ?? []).map((g) => g.user_id),
      ...proPeriods.map((p) => p.user_id),
      ...sessions.map((s) => s.user_id),
      ...activePlans.map((p) => p.user_id),
      ...endedWithPlan.map((e) => e.user_id),
    ]);
    const people = await PmfService.loadPeople([...ids]);
    const testReasons = new Map<string, string | null>([...people.entries()].map(([id, p]) => [id, p.testReason]));

    return buildWorkoutsScorecard({
      now,
      period,
      today,
      timeZone,
      populationMethod: POPULATION_METHOD,
      testReasons,
      teaserEvents,
      trainingProfiles: profiles,
      gateEvents: gateRows,
      proPeriods,
      sessions,
      activePlans,
      endedWithPlan,
    });
  }
}
