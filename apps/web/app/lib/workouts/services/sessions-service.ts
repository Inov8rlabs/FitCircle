/**
 * Live workout sessions (docs/WORKOUTS_SPEC.md §3.7, §3.8, §3.14 auto-close).
 *
 * Identity: the client's `clientSessionId` addresses the session; session-exercise and set ids
 * are client-generated primary keys. Every write is an idempotent upsert so the client outbox
 * (§11.5) can replay in order. `finish` carries the authoritative COMPLETE snapshot.
 *
 * Finish (§3.7 steps 1–10), one method: create-if-missing → reconcile → header → discard when no
 * working set → PRs → engine → rotation → summary → side effects (+ streak claim). Replays of a
 * completed session return the stored result with `replayed: true` and no side effects; a late
 * finish after an auto-close re-runs 2–8 only.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { EntitlementService } from '@/lib/services/entitlement-service';
import { ExerciseService } from '@/lib/services/exercise-service';
import { createAdminSupabase } from '@/lib/supabase-admin';
import type { AutoClaimResult } from '@/lib/types/streak-claiming';
import { localDateOf } from '@/lib/workouts/engine';
import type { SessionHealthLinkInput } from '@/lib/workouts/schemas';
import type {
  LegacyDetectedPr,
  MuscleGroup,
  PrKind,
  Session,
  SessionExerciseWriteInput,
  SessionExercisesSyncInput,
  SessionFinishInput,
  SessionStartInput,
  SessionSummary,
} from '@/lib/workouts/types';
import { SESSION_AUTO_CLOSE_BATCH, SESSION_AUTO_CLOSE_HOURS } from '@/lib/workouts/types';

import { ProgressStateService } from './progress-state-service';
import { PersonalRecordService, type RecordedPr } from './prs-service';
import {
  WorkoutHttpError,
  bodyAreasFor,
  check,
  isUniqueViolation,
  loadExercises,
  loadWeightUnit,
  localParts,
  resolveWorkoutTimezone,
} from './sessions-common';
import { loadActivePlan, loadPlanTree, loadTrainingProfile } from './sessions-plan';
import { afterWorkoutCompleted, claimStreakForLog } from './sessions-side-effects';
import {
  SESSION_LOG_COLUMNS,
  applyExerciseWrites,
  dayNameOf,
  deleteExercises,
  deleteSets,
  findActiveLog,
  findLogByClientId,
  findLogByIdOrClientId,
  isWorkingSet,
  loadTree,
  pruneToSnapshot,
  rollupsFor,
  storedSummary,
  toSession,
  type SessionLog,
  type TreeExercise,
} from './sessions-store';
import { SummaryService, buildSummary } from './summary-service';

export interface FinishResult {
  session: Session;
  summary: SessionSummary | null;
  new_personal_records: LegacyDetectedPr[];
  discarded?: boolean;
  replayed: boolean;
  streak: AutoClaimResult | null;
}

/**
 * 1.2.0 Pro gate (docs/WORKOUTS_SPEC.md §10.4): called ONLY before a NEW session row is created
 * (start, or an offline whole-session finish with no row yet) with the client's `startedAt`.
 * Throws 403 PREMIUM_REQUIRED (`workout_start`) unless allowed. Updating, logging, finishing and
 * discarding an existing session never call it.
 */
export type SessionCreateGate = (startedAt: string) => Promise<void>;

interface FinishContext {
  timezone: string;
  /** See SessionCreateGate (omitted by the cron auto-close: it never creates rows). */
  gate?: SessionCreateGate;
  /** Cron auto-close (§3.14): marks summary.auto_closed. */
  autoClosed?: boolean;
  /** Streak claim options (route: in-app celebration capability). */
  claim?: { inAppCelebration: boolean };
}

const LEGACY_PR_TYPE: Record<PrKind, { type: string; unit: string }> = {
  e1rm: { type: 'best_e1rm', unit: 'kg' },
  weight: { type: 'heaviest_weight', unit: 'kg' },
  reps_at_weight: { type: 'most_reps', unit: 'reps' },
  volume: { type: 'best_volume', unit: 'kg' },
  duration: { type: 'longest_duration', unit: 's' },
};

const sessionClosed = (session: Session) => new WorkoutHttpError(409, 'SESSION_CLOSED', 'This workout is already finished', {}, { session });
const sessionNotFound = () => new WorkoutHttpError(404, 'SESSION_NOT_FOUND', 'Session not found');
/** 5xx so client outboxes retry with backoff (a 4xx would park the finish until the next launch). */
const finishInProgress = () => new WorkoutHttpError(503, 'FINISH_IN_PROGRESS', 'This workout is still being saved. Try again in a moment.');

/** A finish claim older than this is treated as crashed (the replay branch then answers on read). */
const FINISH_CLAIM_TTL_MS = 2 * 60_000;

type FinishClaimStub = { pending?: boolean; finishing_at?: string | null } | null | undefined;

/** True while another request owns the finish (claimed in step 1b, summary not written yet). */
export function isFreshFinishClaim(summary: unknown, now = Date.now()): boolean {
  const s = summary as FinishClaimStub;
  if (!s || s.pending !== true || typeof s.finishing_at !== 'string') return false;
  const at = Date.parse(s.finishing_at);
  return Number.isFinite(at) && now - at < FINISH_CLAIM_TTL_MS;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class WorkoutSessionService {
  /** How long the loser of a concurrent finish waits for the winner's summary before answering 503. */
  static finishWait = { attempts: 8, intervalMs: 500 };

  // ==========================================================================
  // Start / update header — PUT /sessions/{clientSessionId}
  // ==========================================================================

  static async start(
    userId: string,
    clientSessionId: string,
    input: SessionStartInput,
    ctx: { timezone: string; gate?: SessionCreateGate },
    sb: SupabaseClient = createAdminSupabase()
  ): Promise<{ session: Session; created: boolean }> {
    let log = await findLogByClientId(sb, userId, clientSessionId);
    if (log && log.status !== 'in_progress') throw sessionClosed(await this.sessionOf(sb, log));

    const link = await this.resolvePlanDay(sb, userId, input.planDayId ?? null);
    const now = new Date().toISOString();
    let created = false;

    if (!log) {
      if (ctx.gate) await ctx.gate(input.startedAt);
      const other = await findActiveLog(sb, userId, clientSessionId);
      if (other) {
        throw new WorkoutHttpError(409, 'ACTIVE_SESSION_EXISTS', 'Another workout is in progress', {}, { session: await this.sessionOf(sb, other) });
      }
      const insert = await sb
        .from('exercise_logs')
        .insert({
          user_id: userId,
          client_session_id: clientSessionId,
          status: 'in_progress',
          is_deleted: false,
          session_mode: input.mode,
          plan_id: link.planId,
          plan_day_id: link.planDayId,
          exercise_type: 'strengthTraining',
          category: 'strength',
          duration_minutes: 1,
          exercise_date: localDateOf(input.startedAt, ctx.timezone),
          started_at: input.startedAt,
          source: 'manual',
          has_exercise_log: true,
          counts_as_checkin: false,
          is_public: true,
          body_areas: ['fullBody'],
          last_activity_at: now,
          summary: input.shortenedToMinutes ? { pending: true, shortened_to_minutes: input.shortenedToMinutes } : null,
        })
        .select(SESSION_LOG_COLUMNS)
        .single();
      if (insert.error && isUniqueViolation(insert.error)) {
        // Lost a race: the same session (replay) or another in-progress session.
        log = await findLogByClientId(sb, userId, clientSessionId);
        if (!log) {
          const other2 = await findActiveLog(sb, userId, clientSessionId);
          throw new WorkoutHttpError(409, 'ACTIVE_SESSION_EXISTS', 'Another workout is in progress', {}, other2 ? { session: await this.sessionOf(sb, other2) } : null);
        }
        if (log.status !== 'in_progress') throw sessionClosed(await this.sessionOf(sb, log));
      } else {
        log = check(insert, 'session.insert') as unknown as SessionLog;
        created = true;
      }
    }

    if (!created) {
      const patch: Record<string, unknown> = {
        session_mode: input.mode,
        plan_id: link.planId,
        plan_day_id: link.planDayId,
        started_at: input.startedAt,
        exercise_date: localDateOf(input.startedAt, ctx.timezone),
        last_activity_at: now,
      };
      if (input.shortenedToMinutes !== undefined) {
        patch.summary = input.shortenedToMinutes ? { pending: true, shortened_to_minutes: input.shortenedToMinutes } : null;
      }
      check(await sb.from('exercise_logs').update(patch).eq('id', log.id), 'session.header');
    }

    if (input.exercises && input.exercises.length > 0) await applyExerciseWrites(sb, userId, log.id, input.exercises);
    const fresh = (await findLogByClientId(sb, userId, clientSessionId))!;
    return { session: await this.sessionOf(sb, fresh), created };
  }

  // ==========================================================================
  // Incremental sync — PUT /sessions/{clientSessionId}/exercises
  // ==========================================================================

  static async syncExercises(
    userId: string,
    clientSessionId: string,
    input: SessionExercisesSyncInput,
    sb: SupabaseClient = createAdminSupabase()
  ): Promise<Session> {
    const log = await findLogByClientId(sb, userId, clientSessionId);
    if (!log) throw sessionNotFound();
    if (log.status !== 'in_progress') throw sessionClosed(await this.sessionOf(sb, log));

    await applyExerciseWrites(sb, userId, log.id, input.exercises);
    await deleteExercises(sb, log.id, input.deletedExerciseIds);
    await deleteSets(sb, log.id, input.deletedSetIds);
    check(await sb.from('exercise_logs').update({ last_activity_at: new Date().toISOString() }).eq('id', log.id), 'session.touch');
    return this.sessionOf(sb, log);
  }

  // ==========================================================================
  // Finish — POST /sessions/{clientSessionId}/finish
  // ==========================================================================

  static async finish(
    userId: string,
    clientSessionId: string,
    input: SessionFinishInput,
    ctx: FinishContext,
    sb: SupabaseClient = createAdminSupabase()
  ): Promise<FinishResult> {
    // 1. Load or create.
    let log = await findLogByClientId(sb, userId, clientSessionId);
    const prior = log ? storedSummary(log) : null;
    const wasAutoClosed = log?.summary?.auto_closed === true;
    if (log && log.status === 'completed' && !wasAutoClosed) {
      // Another request owns this finish and has not written the summary yet: wait for it.
      if (!prior && isFreshFinishClaim(log.summary)) return this.awaitFinish(sb, userId, clientSessionId, input, ctx);
      const tree = await loadTree(sb, log.id);
      const dayName = await dayNameOf(sb, log.plan_day_id, log.user_id);
      const summary = prior ?? (await this.summaryOnRead(sb, userId, log, tree, dayName));
      return { session: toSession(log, tree, dayName), summary, new_personal_records: this.legacyPrs(summary), replayed: true, streak: null };
    }
    // Side effects already ran when the auto-close completed it (§3.7 step 10).
    const runSideEffects = !(log && log.status === 'completed' && wasAutoClosed);

    const link = await this.resolvePlanDay(sb, userId, input.planDayId ?? null);
    const exerciseDate = localDateOf(input.startedAt, ctx.timezone);
    if (!log) {
      // A session that never reached the server: creating it is a start (gated unless started while Pro).
      if (ctx.gate) await ctx.gate(input.startedAt);
      // Offline whole-session finish: a hidden placeholder (never trips the one-in-progress index).
      const insert = await sb
        .from('exercise_logs')
        .insert({
          user_id: userId,
          client_session_id: clientSessionId,
          status: 'abandoned',
          is_deleted: true,
          session_mode: input.mode,
          plan_id: link.planId,
          plan_day_id: link.planDayId,
          exercise_type: 'strengthTraining',
          category: 'strength',
          duration_minutes: 1,
          exercise_date: exerciseDate,
          started_at: input.startedAt,
          source: 'manual',
          has_exercise_log: true,
          counts_as_checkin: false,
          is_public: true,
          body_areas: ['fullBody'],
          last_activity_at: new Date().toISOString(),
        })
        .select(SESSION_LOG_COLUMNS)
        .single();
      if (insert.error && isUniqueViolation(insert.error)) {
        log = await findLogByClientId(sb, userId, clientSessionId);
        if (!log) {
          check(insert, 'finish.insert'); // throws the insert error
          throw new Error('finish.insert: session row not found after a unique violation');
        }
        if (log.status === 'completed') return this.finish(userId, clientSessionId, input, ctx, sb);
      } else {
        log = check(insert, 'finish.insert') as unknown as SessionLog;
      }
    }
    const logId = log.id;

    // 1b. Claim the finish (single winner). Concurrent finishes of the same session (an outbox
    // retry after a timeout, the auto-close cron racing a returning client) would otherwise both
    // run the pipeline and its side effects. The claim flips the row to `completed` with a
    // `{ pending, finishing_at }` stub; a loser waits for the winner's stored summary.
    const preClaim = { status: log.status, summary: log.summary ?? null, last_activity_at: log.last_activity_at ?? null };
    const pendingShorten = (log.summary as { shortened_to_minutes?: number | null } | null)?.shortened_to_minutes ?? null;
    const claimedAt = new Date().toISOString();
    let claimQuery = sb
      .from('exercise_logs')
      .update({ status: 'completed', summary: { pending: true, finishing_at: claimedAt, shortened_to_minutes: pendingShorten }, last_activity_at: claimedAt })
      .eq('id', logId)
      .eq('user_id', userId);
    if (log.status === 'completed') {
      // Late finish after an auto-close: optimistic on last_activity_at (nothing else writes a completed row's).
      claimQuery = claimQuery.eq('status', 'completed');
      claimQuery = preClaim.last_activity_at ? claimQuery.eq('last_activity_at', preClaim.last_activity_at) : claimQuery.is('last_activity_at', null);
    } else {
      claimQuery = claimQuery.neq('status', 'completed');
    }
    const claimed = (check(await claimQuery.select('id'), 'finish.claim') as { id: string }[] | null) ?? [];
    if (claimed.length === 0) return this.awaitFinish(sb, userId, clientSessionId, input, ctx);

    try {
      return await this.finishClaimed(sb, userId, clientSessionId, input, ctx, { logId, link, exerciseDate, prior, pendingShorten, runSideEffects });
    } catch (err) {
      // Release the claim so a retry re-runs the pipeline instead of replaying a half-finished session.
      try {
        await sb.from('exercise_logs').update(preClaim).eq('id', logId).eq('summary->>finishing_at', claimedAt);
      } catch (releaseErr) {
        console.error('[WorkoutSessionService.finish] claim release failed:', (releaseErr as Error)?.message ?? releaseErr);
      }
      throw err;
    }
  }

  /** Steps 2–9 of finish, run only by the request that won the claim. */
  private static async finishClaimed(
    sb: SupabaseClient,
    userId: string,
    clientSessionId: string,
    input: SessionFinishInput,
    ctx: FinishContext,
    claim: {
      logId: string;
      link: { planDayId: string | null; planId: string | null };
      exerciseDate: string;
      prior: SessionSummary | null;
      pendingShorten: number | null;
      runSideEffects: boolean;
    }
  ): Promise<FinishResult> {
    const { logId, link, exerciseDate, prior, pendingShorten, runSideEffects } = claim;
    let log: SessionLog;

    // 2. Reconcile to the snapshot (incomplete sets are not stored).
    const writes = await applyExerciseWrites(sb, userId, logId, input.exercises, { completedOnly: true });
    await pruneToSnapshot(sb, logId, writes.exerciseIds, writes.setIds);
    const tree = await loadTree(sb, logId);
    const rollups = rollupsFor(tree);
    const durationMinutes = Math.max(1, Math.round(input.activeDurationSeconds / 60));
    const endedAt = input.endedAt;
    const hasWork = tree.some((t) => t.sets.some(isWorkingSet));

    // 4. Nothing performed → discard (abandon).
    if (!hasWork) {
      check(
        await sb
          .from('exercise_logs')
          .update({
            status: 'abandoned',
            is_deleted: true,
            ended_at: endedAt,
            duration_minutes: durationMinutes,
            last_activity_at: new Date().toISOString(),
            summary: null,
            ...rollups,
          })
          .eq('id', logId),
        'finish.discard'
      );
      if (prior) await PersonalRecordService.deleteForLog(userId, logId, { supabase: sb, timezone: ctx.timezone });
      const fresh = (await findLogByClientId(sb, userId, clientSessionId))!;
      return { session: toSession(fresh, tree, await dayNameOf(sb, fresh.plan_day_id, fresh.user_id)), summary: null, new_personal_records: [], discarded: true, replayed: false, streak: null };
    }

    // 3. Header.
    const muscles = new Set<MuscleGroup>();
    for (const t of tree) for (const m of [...(t.exercise?.primary_muscle_groups ?? []), ...(t.exercise?.secondary_muscle_groups ?? [])]) muscles.add(m);
    const countsAsCheckin = durationMinutes >= 10;
    const calories = await this.estimateCalories(sb, userId, durationMinutes);
    check(
      await sb
        .from('exercise_logs')
        .update({
          status: 'completed',
          is_deleted: false,
          session_mode: input.mode,
          plan_id: link.planId,
          plan_day_id: link.planDayId,
          started_at: input.startedAt,
          ended_at: endedAt,
          duration_minutes: durationMinutes,
          exercise_date: exerciseDate,
          perceived_effort: input.perceivedEffort ?? null,
          effort_level: input.perceivedEffort ? input.perceivedEffort * 2 : null,
          body_areas: bodyAreasFor(muscles),
          counts_as_checkin: countsAsCheckin,
          calories_burned: calories,
          calories_estimated: calories !== null,
          notes: input.notes ?? null,
          last_activity_at: new Date().toISOString(),
          ...rollups,
        })
        .eq('id', logId),
      'finish.header'
    );
    log = (await findLogByClientId(sb, userId, clientSessionId))!;

    // 5. PRs.
    let prs: RecordedPr[] = [];
    try {
      prs = await PersonalRecordService.recordForLog(userId, logId, { supabase: sb, timezone: ctx.timezone });
    } catch (err) {
      console.error('[WorkoutSessionService.finish] PRs failed:', (err as Error)?.message ?? err);
    }

    // 6. Engine (all users; shown to Pro only).
    try {
      const [unit, profile, isPro] = await Promise.all([
        loadWeightUnit(sb, userId),
        loadTrainingProfile(sb, userId).catch(() => null),
        EntitlementService.isFeatureAllowed(userId, 'workouts_progression').catch(() => false),
      ]);
      await ProgressStateService.evaluateLog(sb, { userId, logId, tree, unit, today: exerciseDate, performedAt: endedAt, isPro, profile });
    } catch (err) {
      console.error('[WorkoutSessionService.finish] engine failed:', (err as Error)?.message ?? err);
    }

    // 7. Rotation.
    try {
      await this.advanceRotation(sb, userId, link.planDayId, [exerciseDate, localParts(new Date(), ctx.timezone).date]);
    } catch (err) {
      console.error('[WorkoutSessionService.finish] rotation failed:', (err as Error)?.message ?? err);
    }

    // 8. Summary.
    const dayName = await dayNameOf(sb, log.plan_day_id, log.user_id);
    const compare = await SummaryService.compareFor(sb, userId, log, tree).catch(() => null);
    const exercises = await loadExercises(sb, prs.map((p) => p.exercise_id));
    for (const t of tree) if (t.exercise) exercises.set(t.exercise.id, t.exercise);
    const summary = buildSummary({
      log,
      tree,
      dayName,
      prs,
      exercises,
      compare,
      activeSeconds: input.activeDurationSeconds,
      droppedPlannedSets: writes.droppedPlannedSets,
      autoClosed: ctx.autoClosed === true,
      shortenedToMinutes: input.shortenedToMinutes ?? pendingShorten ?? null,
      fitzyNote: prior?.fitzy_note ?? null,
    });
    check(await sb.from('exercise_logs').update({ summary }).eq('id', logId), 'finish.summary');
    log = { ...log, summary };

    // 9. Side effects (+ streak claim) once per session.
    let streak: AutoClaimResult | null = null;
    if (runSideEffects) {
      const facts = { id: logId, exercise_date: log.exercise_date, duration_minutes: durationMinutes, counts_as_checkin: countsAsCheckin };
      await afterWorkoutCompleted(userId, facts);
      streak = await claimStreakForLog(userId, facts, { timezone: ctx.timezone, inAppCelebration: ctx.claim?.inAppCelebration });
    }

    return {
      session: toSession(log, tree, dayName),
      summary,
      new_personal_records: this.legacyPrs(summary),
      replayed: false,
      streak,
    };
  }

  /**
   * The loser of a concurrent finish: wait for the winner's stored summary and replay it.
   * Never runs side effects. 503 FINISH_IN_PROGRESS (client retries) when it takes too long.
   */
  private static async awaitFinish(
    sb: SupabaseClient,
    userId: string,
    clientSessionId: string,
    input: SessionFinishInput,
    ctx: FinishContext
  ): Promise<FinishResult> {
    for (let i = 0; i <= this.finishWait.attempts; i++) {
      if (i > 0) await sleep(this.finishWait.intervalMs);
      const cur = await findLogByClientId(sb, userId, clientSessionId);
      if (!cur) throw sessionNotFound();
      const summary = storedSummary(cur);
      if (cur.status === 'completed' && summary) {
        // The cron auto-closed it first: this client finish is a late finish (§3.14).
        if (summary.auto_closed === true && !ctx.autoClosed) return this.finish(userId, clientSessionId, input, ctx, sb);
        const tree = await loadTree(sb, cur.id);
        const dayName = await dayNameOf(sb, cur.plan_day_id, cur.user_id);
        return { session: toSession(cur, tree, dayName), summary, new_personal_records: this.legacyPrs(summary), replayed: true, streak: null };
      }
      if (cur.status === 'completed' && !isFreshFinishClaim(cur.summary)) {
        // Completed without a summary and no live claim (crashed winner / legacy): answer on read.
        const tree = await loadTree(sb, cur.id);
        const dayName = await dayNameOf(sb, cur.plan_day_id, cur.user_id);
        const onRead = await this.summaryOnRead(sb, userId, cur, tree, dayName);
        return { session: toSession(cur, tree, dayName), summary: onRead, new_personal_records: this.legacyPrs(onRead), replayed: true, streak: null };
      }
      if (cur.status !== 'completed') {
        // The winner discarded it (nothing performed): same answer as its own.
        if (cur.status === 'abandoned' && cur.is_deleted && !cur.summary && cur.ended_at) {
          const tree = await loadTree(sb, cur.id);
          return { session: toSession(cur, tree, await dayNameOf(sb, cur.plan_day_id, cur.user_id)), summary: null, new_personal_records: [], discarded: true, replayed: true, streak: null };
        }
        // The winner released its claim after an error: let the client retry.
        throw finishInProgress();
      }
    }
    throw finishInProgress();
  }

  // ==========================================================================
  // Abandon / active / detail / health link
  // ==========================================================================

  static async abandon(userId: string, clientSessionId: string, sb: SupabaseClient = createAdminSupabase()): Promise<{ abandoned: true }> {
    const log = await findLogByClientId(sb, userId, clientSessionId);
    if (!log) return { abandoned: true }; // nothing synced yet: idempotent no-op
    if (log.status === 'completed') throw sessionClosed(await this.sessionOf(sb, log));
    if (log.status === 'abandoned' && log.is_deleted) return { abandoned: true };
    check(
      await sb
        .from('exercise_logs')
        .update({ status: 'abandoned', is_deleted: true, ended_at: log.ended_at ?? new Date().toISOString(), last_activity_at: new Date().toISOString() })
        .eq('id', log.id),
      'abandon'
    );
    return { abandoned: true };
  }

  static async active(userId: string, sb: SupabaseClient = createAdminSupabase()): Promise<Session | null> {
    const log = await findActiveLog(sb, userId);
    return log ? this.sessionOf(sb, log) : null;
  }

  /** GET /sessions/{idOrClientSessionId}: any completed structured log (legacy → summary on read). */
  static async detail(
    userId: string,
    id: string,
    sb: SupabaseClient = createAdminSupabase()
  ): Promise<{ session: Session; summary: SessionSummary | null }> {
    const log = await findLogByIdOrClientId(sb, userId, id);
    if (!log || (log.is_deleted && log.status !== 'in_progress')) throw sessionNotFound();
    const tree = await loadTree(sb, log.id);
    const dayName = await dayNameOf(sb, log.plan_day_id, log.user_id);
    if (log.status !== 'completed') return { session: toSession(log, tree, dayName), summary: null };
    const summary = storedSummary(log) ?? (tree.length > 0 ? await this.summaryOnRead(sb, userId, log, tree, dayName) : null);
    return { session: toSession(log, tree, dayName), summary };
  }

  static async healthLink(
    userId: string,
    clientSessionId: string,
    input: SessionHealthLinkInput,
    sb: SupabaseClient = createAdminSupabase()
  ): Promise<{ linked: true }> {
    const log = await findLogByClientId(sb, userId, clientSessionId);
    if (!log || log.is_deleted) throw sessionNotFound();
    if (log.status !== 'completed') throw new WorkoutHttpError(400, 'VALIDATION_ERROR', 'Finish the workout before linking it', { status: log.status });
    if (log.healthkit_workout_id === input.externalId) return { linked: true };
    const owner = await sb
      .from('exercise_logs')
      .select('id')
      .eq('user_id', userId)
      .eq('healthkit_workout_id', input.externalId)
      .limit(1);
    const taken = ((check(owner, 'healthLink.owner') as { id: string }[] | null) ?? []).some((r) => r.id !== log.id);
    if (taken) throw new WorkoutHttpError(409, 'ALREADY_LINKED', 'That health record is already linked to another workout');
    const patch: Record<string, unknown> = { healthkit_workout_id: input.externalId };
    if (input.platform === 'health_connect') patch.source_platform = 'health_connect';
    const res = await sb.from('exercise_logs').update(patch).eq('id', log.id);
    if (res.error && isUniqueViolation(res.error)) throw new WorkoutHttpError(409, 'ALREADY_LINKED', 'That health record is already linked to another workout');
    check(res, 'healthLink.update');
    return { linked: true };
  }

  // ==========================================================================
  // Cron: auto-close stale sessions (§3.14)
  // ==========================================================================

  static async autoCloseStale(
    opts: { now?: Date; limit?: number } = {},
    sb: SupabaseClient = createAdminSupabase()
  ): Promise<{ scanned: number; finished: number; abandoned: number; failed: number; proposalsExpired: number }> {
    const now = opts.now ?? new Date();
    const cutoff = new Date(now.getTime() - SESSION_AUTO_CLOSE_HOURS * 3_600_000).toISOString();
    const res = await sb
      .from('exercise_logs')
      .select(SESSION_LOG_COLUMNS)
      .eq('status', 'in_progress')
      .lt('last_activity_at', cutoff)
      .order('last_activity_at', { ascending: true })
      .limit(opts.limit ?? SESSION_AUTO_CLOSE_BATCH);
    const stale = (check(res, 'autoClose.scan') as unknown as SessionLog[] | null) ?? [];
    const out = { scanned: stale.length, finished: 0, abandoned: 0, failed: 0, proposalsExpired: 0 };

    for (const log of stale) {
      try {
        const tree = await loadTree(sb, log.id);
        if (!log.client_session_id || !tree.some((t) => t.sets.some(isWorkingSet))) {
          check(
            await sb
              .from('exercise_logs')
              .update({ status: 'abandoned', is_deleted: true, ended_at: log.last_activity_at ?? now.toISOString(), summary: { pending: false, auto_closed: true } })
              .eq('id', log.id)
              .eq('status', 'in_progress'),
            'autoClose.abandon'
          );
          out.abandoned += 1;
          continue;
        }
        const timezone = await resolveWorkoutTimezone(sb, log.user_id, null);
        await this.finish(log.user_id, log.client_session_id, this.snapshotFromServer(log, tree), { timezone, autoClosed: true }, sb);
        out.finished += 1;
      } catch (err) {
        out.failed += 1;
        console.error('[WorkoutSessionService.autoCloseStale]', log.id, (err as Error)?.message ?? err);
      }
    }

    // Also expire pending proposals past expires_at (§3.14).
    try {
      const exp = await sb
        .from('fitzy_training_proposals')
        .update({ status: 'expired', decided_at: now.toISOString() })
        .eq('status', 'pending')
        .lt('expires_at', now.toISOString())
        .select('id');
      out.proposalsExpired = ((exp.data as unknown[] | null) ?? []).length;
    } catch (err) {
      console.error('[WorkoutSessionService.autoCloseStale] proposal expiry failed:', (err as Error)?.message ?? err);
    }
    return out;
  }

  /** Server-side finish snapshot of a stale session (ended_at = the last set's completed_at). */
  static snapshotFromServer(log: SessionLog, tree: TreeExercise[]): SessionFinishInput {
    const completedTimes = tree.flatMap((t) => t.sets.map((s) => s.completed_at).filter((x): x is string => !!x)).sort();
    const startedAt = log.started_at ?? log.created_at;
    let endedAt = completedTimes[completedTimes.length - 1] ?? log.last_activity_at ?? startedAt;
    if (Date.parse(endedAt) < Date.parse(startedAt)) endedAt = startedAt;
    const active = Math.min(86_400, Math.max(0, Math.round((Date.parse(endedAt) - Date.parse(startedAt)) / 1000)));
    const exercises: SessionExerciseWriteInput[] = tree.map((t) => ({
      id: t.row.id,
      exerciseId: t.row.exercise_id,
      planExerciseId: t.row.plan_exercise_id ?? null,
      position: t.row.position,
      supersetGroup: t.row.superset_group ?? null,
      restSeconds: t.row.rest_seconds ?? null,
      notes: t.row.notes ?? null,
      effort: t.row.effort ?? null,
      swappedFromExerciseId: t.row.swapped_from_exercise_id ?? null,
      endedReason: t.row.ended_reason ?? null,
      sets: t.sets.map((s) => ({
        id: s.id,
        setNumber: s.set_number,
        setType: s.set_type,
        reps: s.reps,
        weightKg: s.weight_kg,
        durationSeconds: s.duration_seconds,
        distanceMeters: s.distance_meters,
        rpe: s.rpe,
        isCompleted: s.is_completed !== false,
        completedAt: s.completed_at ?? null,
        targetReps: s.target_reps,
        targetWeightKg: s.target_weight_kg,
        targetRir: s.target_rir,
        targetSeconds: s.target_seconds,
        painFlag: s.pain_flag === true,
      })),
    }));
    return {
      mode: log.session_mode ?? 'freestyle',
      planDayId: log.plan_day_id ?? null,
      startedAt,
      endedAt,
      activeDurationSeconds: active,
      perceivedEffort: log.perceived_effort ?? null,
      notes: log.notes ?? null,
      shortenedToMinutes: ((log.summary as { shortened_to_minutes?: number | null } | null)?.shortened_to_minutes) ?? null,
      exercises,
    };
  }

  // ==========================================================================
  // Helpers
  // ==========================================================================

  static async sessionOf(sb: SupabaseClient, log: SessionLog): Promise<Session> {
    const [tree, dayName] = await Promise.all([loadTree(sb, log.id), dayNameOf(sb, log.plan_day_id, log.user_id)]);
    return toSession(log, tree, dayName);
  }

  /** The plan day + its plan when both belong to the user; else nulls (an edited plan never blocks sync). */
  private static async resolvePlanDay(sb: SupabaseClient, userId: string, planDayId: string | null): Promise<{ planDayId: string | null; planId: string | null }> {
    if (!planDayId) return { planDayId: null, planId: null };
    const day = (check(await sb.from('plan_days').select('id, plan_id').eq('id', planDayId).maybeSingle(), 'planDay')) ?? null;
    if (!day) return { planDayId: null, planId: null };
    const plan = (check(await sb.from('workout_plans').select('id, user_id').eq('id', day.plan_id).maybeSingle(), 'planOwner')) ?? null;
    if (!plan || plan.user_id !== userId) return { planDayId: null, planId: null };
    return { planDayId: day.id, planId: plan.id };
  }

  /** §3.7 step 7: rotation continues after the finished day; today's swap / skip are cleared. */
  private static async advanceRotation(sb: SupabaseClient, userId: string, planDayId: string | null, dates: string[]): Promise<void> {
    if (!planDayId) return;
    const plan = await loadActivePlan(sb, userId);
    if (!plan) return;
    const tree = await loadPlanTree(sb, plan);
    const idx = tree.days.findIndex((d) => d.id === planDayId);
    if (idx < 0) return;
    const patch: Record<string, unknown> = { rotation_index: (idx + 1) % tree.days.length };
    // The session's local date and the current local date (a session can cross midnight).
    if (plan.today_override?.date && dates.includes(plan.today_override.date)) patch.today_override = null;
    if (plan.skipped_on && dates.includes(plan.skipped_on)) patch.skipped_on = null;
    check(await sb.from('workout_plans').update(patch).eq('id', plan.id).eq('user_id', userId), 'rotation');
  }

  /** MET estimate only when the profile has a weight — never fabricated (§3.7 step 3). */
  private static async estimateCalories(sb: SupabaseClient, userId: string, minutes: number): Promise<number | null> {
    const { data } = await sb.from('profiles').select('weight_kg').eq('id', userId).maybeSingle();
    const w = Number((data as { weight_kg?: number | string | null } | null)?.weight_kg);
    return Number.isFinite(w) && w > 0 ? ExerciseService.estimateCalories('strengthTraining', minutes, w) : null;
  }

  private static async summaryOnRead(sb: SupabaseClient, userId: string, log: SessionLog, tree: TreeExercise[], dayName: string | null): Promise<SessionSummary> {
    const prs = await PersonalRecordService.recordsForLog(sb, userId, log.id).catch(() => [] as RecordedPr[]);
    const exercises = await loadExercises(sb, prs.map((p) => p.exercise_id));
    for (const t of tree) if (t.exercise) exercises.set(t.exercise.id, t.exercise);
    const compare = await SummaryService.compareFor(sb, userId, log, tree).catch(() => null);
    return buildSummary({
      log,
      tree,
      dayName,
      prs,
      exercises,
      compare,
      activeSeconds: null,
      droppedPlannedSets: 0,
      autoClosed: false,
      shortenedToMinutes: null,
    });
  }

  /** `new_personal_records` keeps the legacy DetectedPR shape (§3.7). */
  static legacyPrs(summary: SessionSummary | null): LegacyDetectedPr[] {
    if (!summary) return [];
    return summary.prs.map((p) => ({
      type: LEGACY_PR_TYPE[p.kind].type,
      exercise_type: p.exercise.name,
      value: p.value,
      previous_value: p.previous_value,
      unit: LEGACY_PR_TYPE[p.kind].unit,
    }));
  }
}
