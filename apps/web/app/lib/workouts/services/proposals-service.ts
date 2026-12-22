/**
 * Training proposals (docs/WORKOUTS_SPEC.md §3.11, §8.6): list, accept (apply the stored diff),
 * decline, and the insert/supersede helpers used by the Fitzy and weekly generators.
 *
 * Accept applies ops to an in-memory copy of the plan, re-validates (§8.4; structural rules as a
 * no-regression check), then writes through `WorkoutPlanService.replace` (optimistic version
 * guard). On a write error the pre-image is written back (best effort). Expiry is evaluated on
 * read and by the sessions cron.
 */
import { randomUUID } from 'crypto';

import { createAdminSupabase } from '@/lib/supabase-admin';
import type { PlanWriteInput, ProposalAcceptInput, ProposalDeclineInput } from '@/lib/workouts/schemas';
import type {
  FitzyTrainingProposalRow,
  Plan,
  PlanDraft,
  PlanSource,
  Proposal,
  ProposalAcceptResponse,
  ProposalDeclineResponse,
  ProposalDiff,
  ProposalKind,
  ProposalOp,
  ProposalSource,
  ProposalStatus,
  ProposalValidation,
  ProposalsListResponse,
} from '@/lib/workouts/types';

import { applyOps, buildToWrite, loadedToBuild, revalidate } from '../fitzy/ops';
import { planCtxFrom } from '../fitzy/plan-draft';
import { isEmptyDelta, normalizeDelta, profileUpdateFrom, readProfilePart } from '../fitzy/profile-changes';
import { candidateIds } from '../fitzy/prompts';

import { WorkoutLibraryService } from './library-service';
import { buildToDraft, writeDaysToBuild, type PlanBuild } from './plans-build';
import { WorkoutHttpError, check, notFound } from './plans-http';
import { WorkoutPlanService } from './plans-service';
import { TrainingProfileService, type TrainingContext } from './profile-service';
import { proposalDto } from './recap-service';

const PREVIEW_KINDS = new Set<ProposalKind>(['new_plan', 'new_block', 'reduce_days']);

type FitzyProfileRow = NonNullable<TrainingContext['profile']>;

export interface ProposalInsert {
  kind: ProposalKind;
  source: ProposalSource;
  title: string;
  rationale: string | null;
  diff: ProposalDiff;
  plan_id?: string | null;
  week_of?: string | null;
  supersedes_id?: string | null;
  model?: string | null;
  validation?: ProposalValidation | null;
  expires_at: string | null;
}

const notPending = (status: ProposalStatus) =>
  new WorkoutHttpError(409, 'PROPOSAL_NOT_PENDING', 'This suggestion was already handled', { status });

const hasOps = (d: ProposalDiff): d is { ops: ProposalOp[]; base_plan_version: number | null } => Array.isArray((d as { ops?: unknown }).ops);
const hasPlan = (d: ProposalDiff): d is { plan: PlanWriteInput } => !!(d as { plan?: unknown }).plan;

export class WorkoutProposalService {
  // ------------------------------------------------------------------ reads

  static async row(userId: string, id: string): Promise<FitzyTrainingProposalRow> {
    const row = check(
      await createAdminSupabase().from('fitzy_training_proposals').select('*').eq('id', id).eq('user_id', userId).maybeSingle()
    );
    if (!row) throw notFound('Suggestion not found');
    return row;
  }

  /** Pending rows past expires_at → expired (on read). Returns the row as it now stands. */
  static async expireIfStale(row: FitzyTrainingProposalRow, now: Date = new Date()): Promise<FitzyTrainingProposalRow> {
    if (row.status !== 'pending' || !row.expires_at || Date.parse(row.expires_at) > now.getTime()) return row;
    const nowIso = now.toISOString();
    await createAdminSupabase()
      .from('fitzy_training_proposals')
      .update({ status: 'expired', decided_at: nowIso, updated_at: nowIso })
      .eq('id', row.id)
      .eq('status', 'pending');
    return { ...row, status: 'expired', decided_at: nowIso };
  }

  static async list(userId: string, statuses: ProposalStatus[], ctx: TrainingContext, now: Date = new Date()): Promise<ProposalsListResponse> {
    // Read pending too so stale ones can be expired, then filter.
    const want = new Set(statuses);
    const read = [...new Set<ProposalStatus>([...statuses, ...(want.has('expired') ? (['pending'] as const) : [])])];
    const rows = (check(
      await createAdminSupabase()
        .from('fitzy_training_proposals')
        .select('*')
        .eq('user_id', userId)
        .in('status', read)
        .order('created_at', { ascending: false })
        .limit(50)
    ) ?? []) as FitzyTrainingProposalRow[];
    const fresh = await Promise.all(rows.map((r) => this.expireIfStale(r, now)));
    const items = await Promise.all(fresh.filter((r) => want.has(r.status)).map((r) => this.toDto(userId, r, ctx)));
    return { items };
  }

  static async toDto(userId: string, row: FitzyTrainingProposalRow, ctx: Pick<TrainingContext, 'experience' | 'timezone'>): Promise<Proposal> {
    const dto = proposalDto(row);
    if (!PREVIEW_KINDS.has(row.kind)) return dto;
    try {
      dto.preview = await this.preview(userId, row, ctx);
    } catch (err) {
      console.warn('[WorkoutProposalService] preview failed:', (err as Error)?.message ?? err);
    }
    return dto;
  }

  /** PlanDraft for new_plan / reduce_days (the stored PlanWrite) and new_block (ops on the current plan). */
  static async preview(userId: string, row: FitzyTrainingProposalRow, ctx: Pick<TrainingContext, 'experience'>): Promise<PlanDraft | null> {
    const diff = row.diff;
    if (hasPlan(diff)) return buildToDraft(await this.writeToBuild(userId, diff.plan, 'fitzy', ctx));
    if (!hasOps(diff)) return null;
    const replace = diff.ops.find((o): o is Extract<ProposalOp, { op: 'replace_plan' }> => o.op === 'replace_plan');
    if (replace) return buildToDraft(await this.writeToBuild(userId, replace.plan, 'template', ctx));
    if (!row.plan_id) return null;
    const loaded = await WorkoutPlanService.load(userId, row.plan_id);
    const rows = await WorkoutLibraryService.byIds(this.exerciseIdsOf(loaded.exercises, diff.ops), userId);
    return buildToDraft(applyOps(loadedToBuild(loaded, rows), diff.ops, rows).build);
  }

  static async writeToBuild(userId: string, write: PlanWriteInput, source: PlanSource, ctx: Pick<TrainingContext, 'experience'>): Promise<PlanBuild> {
    const rows = await WorkoutLibraryService.visibleByIds(
      write.days.flatMap((d) => d.exercises.map((e) => e.exerciseId)),
      userId
    );
    return {
      name: write.name,
      goal: write.goal ?? null,
      source,
      template_key: null,
      template_version: null,
      schedule_mode: write.scheduleMode,
      block_weeks: write.blockWeeks,
      deload_every_weeks: write.deloadEveryWeeks ?? null,
      days: writeDaysToBuild(write.days, rows, ctx.experience),
    };
  }

  private static exerciseIdsOf(exercises: readonly { exercise_id: string; substituted_from_exercise_id: string | null }[], ops: readonly ProposalOp[]): string[] {
    const ids = exercises.flatMap((e) => [e.exercise_id, e.substituted_from_exercise_id ?? '']);
    for (const op of ops) {
      if (op.op === 'swap_exercise') ids.push(op.to_exercise_id, op.from_exercise_id);
      if (op.op === 'add_exercise') ids.push(op.exercise_id);
    }
    return [...new Set(ids.filter(Boolean))];
  }

  // ------------------------------------------------------------------ writes

  static async insert(userId: string, p: ProposalInsert, now: Date = new Date()): Promise<FitzyTrainingProposalRow> {
    const nowIso = now.toISOString();
    const row: FitzyTrainingProposalRow = {
      id: randomUUID(),
      user_id: userId,
      plan_id: p.plan_id ?? null,
      kind: p.kind,
      source: p.source,
      title: [...p.title].slice(0, 80).join(''),
      rationale: p.rationale ? [...p.rationale].slice(0, 280).join('') : null,
      diff: p.diff,
      status: 'pending',
      week_of: p.week_of ?? null,
      supersedes_id: p.supersedes_id ?? null,
      model: p.model ? p.model.slice(0, 80) : null,
      validation: p.validation ?? null,
      expires_at: p.expires_at,
      decided_at: null,
      created_at: nowIso,
      updated_at: nowIso,
    };
    check(await createAdminSupabase().from('fitzy_training_proposals').insert(row));
    return row;
  }

  /** Set a final status, guarded on `pending` (races: the first decision wins). */
  static async finish(row: FitzyTrainingProposalRow, status: ProposalStatus, now: Date = new Date()): Promise<FitzyTrainingProposalRow> {
    const nowIso = now.toISOString();
    const updated = (check(
      await createAdminSupabase()
        .from('fitzy_training_proposals')
        .update({ status, decided_at: nowIso, updated_at: nowIso })
        .eq('id', row.id)
        .eq('status', 'pending')
        .select('*')
    ) ?? []);
    if (!updated.length) {
      const current = await this.row(row.user_id, row.id);
      throw notPending(current.status);
    }
    return updated[0];
  }

  static async decline(userId: string, id: string, input: ProposalDeclineInput, ctx: TrainingContext): Promise<ProposalDeclineResponse> {
    const row = await this.expireIfStale(await this.row(userId, id));
    if (row.status !== 'pending') throw notPending(row.status);
    const done = await this.finish(row, 'declined');
    if (input.reason) console.info('[proposals] declined', JSON.stringify({ kind: row.kind, source: row.source, reason: input.reason }));
    return { proposal: await this.toDto(userId, done, ctx) };
  }

  /**
   * Accept: the proposal is CLAIMED first (pending → accepted, first request wins), then applied.
   * Two concurrent accepts can therefore never both create a plan (and both pass the free plan-limit
   * count). On failure the claim is undone: PLAN_CHANGED / PLAN_INVALID → failed, anything else
   * (e.g. the plan limit, a transient error) → pending again so the user can retry.
   */
  static async accept(userId: string, id: string, input: ProposalAcceptInput, ctx: TrainingContext): Promise<ProposalAcceptResponse> {
    const row = await this.expireIfStale(await this.row(userId, id));
    if (row.status !== 'pending') throw notPending(row.status);
    const claimed = await this.finish(row, 'accepted');
    try {
      return await this.applyAccepted(userId, claimed, input, ctx);
    } catch (err) {
      const failed = err instanceof WorkoutHttpError && (err.code === 'PLAN_CHANGED' || err.code === 'PLAN_INVALID');
      await this.unclaim(claimed, failed ? 'failed' : 'pending').catch((e) =>
        console.error('[WorkoutProposalService.accept] unclaim failed:', (e as Error)?.message ?? e)
      );
      throw err;
    }
  }

  /** Undo an accept claim (guarded on `accepted` so a concurrent decision is never overwritten). */
  private static async unclaim(row: FitzyTrainingProposalRow, status: 'pending' | 'failed'): Promise<void> {
    const nowIso = new Date().toISOString();
    check(
      await createAdminSupabase()
        .from('fitzy_training_proposals')
        .update({ status, decided_at: status === 'pending' ? null : nowIso, updated_at: nowIso })
        .eq('id', row.id)
        .eq('status', 'accepted')
    );
  }

  private static async applyAccepted(
    userId: string,
    row: FitzyTrainingProposalRow,
    input: ProposalAcceptInput,
    ctx: TrainingContext
  ): Promise<ProposalAcceptResponse> {
    const diff = row.diff;

    // new_plan: create the plan (plan limit applies).
    if (hasPlan(diff)) {
      // "Something changed" (§8.10): the plan was built for a changed profile, so save that first.
      const saved = await this.applyProfileChange(userId, diff, ctx);
      const planCtx = saved?.ctx ?? ctx;
      try {
        const write = { ...diff.plan, ...(input.name ? { name: input.name } : {}) };
        const build = await this.writeToBuild(userId, write, 'fitzy', planCtx);
        const plan = await WorkoutPlanService.createFromBuild(userId, build, { activate: input.activate }, planCtx);
        await this.stampOrigin(plan.id, row.id);
        return { proposal: await this.toDto(userId, row, planCtx), plan };
      } catch (err) {
        // No plan, so no profile change either (e.g. the plan limit): the person accepted them together.
        if (saved?.before) {
          await TrainingProfileService.restoreChangeFields(saved.before).catch((e) =>
            console.error('[WorkoutProposalService.accept] profile restore failed:', (e as Error)?.message ?? e)
          );
        }
        throw err;
      }
    }
    if (!hasOps(diff) || !row.plan_id) throw new WorkoutHttpError(422, 'PLAN_INVALID', 'This suggestion cannot be applied');

    let loaded;
    try {
      loaded = await WorkoutPlanService.load(userId, row.plan_id);
    } catch {
      throw new WorkoutHttpError(409, 'PLAN_CHANGED', 'This plan no longer exists');
    }
    if (loaded.plan.status === 'archived') {
      throw new WorkoutHttpError(409, 'PLAN_CHANGED', 'This plan was archived');
    }

    // replace_plan (reduce_days): a new plan replaces the current one.
    const replace = diff.ops.find((o): o is Extract<ProposalOp, { op: 'replace_plan' }> => o.op === 'replace_plan');
    if (replace) {
      const build = await this.writeToBuild(userId, replace.plan, 'template', ctx);
      const plan = await WorkoutPlanService.createFromBuild(userId, build, { activate: replace.activate }, ctx);
      await this.stampOrigin(plan.id, row.id);
      if (replace.archive_current) await WorkoutPlanService.archive(userId, loaded.plan.id);
      return { proposal: await this.toDto(userId, row, ctx), plan };
    }

    const rows = await WorkoutLibraryService.byIds(this.exerciseIdsOf(loaded.exercises, diff.ops), userId);
    const before = loadedToBuild(loaded, rows);
    const applied = applyOps(before, diff.ops, rows);
    if (applied.missing.length) {
      throw new WorkoutHttpError(409, 'PLAN_CHANGED', 'This plan changed since the suggestion was made', {
        base_plan_version: diff.base_plan_version,
        version: loaded.plan.version,
      });
    }
    const planCtx = { ...planCtxFrom(ctx), schedule_mode: loaded.plan.schedule_mode };
    // Fitzy-written ops may only introduce the candidates Fitzy is shown (V02, §17 2026-12-08).
    const fitzyIds = row.source === 'fitzy_plan' || row.source === 'fitzy_chat' ? candidateIds(await WorkoutLibraryService.globalCatalog(), planCtx) : undefined;
    const errors = revalidate(before, applied, planCtx, [], fitzyIds);
    if (errors.length) {
      throw new WorkoutHttpError(422, 'PLAN_INVALID', 'This change no longer fits your plan', { errors });
    }

    const contentOps = diff.ops.some((o) => o.op !== 'deload_week' && o.op !== 'set_started_on');
    let plan: Plan;
    if (contentOps) {
      const write = { ...buildToWrite(applied.build, { keepIds: true, activate: false }), version: Number(loaded.plan.version) };
      try {
        plan = await WorkoutPlanService.replace(userId, loaded.plan.id, write, ctx);
      } catch (err) {
        if (err instanceof WorkoutHttpError && err.code === 'VERSION_CONFLICT') {
          throw new WorkoutHttpError(409, 'PLAN_CHANGED', 'This plan changed on another device');
        }
        await this.restore(userId, loaded.plan.id, before, ctx);
        throw err;
      }
    }
    if (applied.patch.deload_week_of || applied.patch.started_on) {
      check(
        await createAdminSupabase()
          .from('workout_plans')
          .update({ ...applied.patch, updated_at: new Date().toISOString() })
          .eq('id', loaded.plan.id)
          .eq('user_id', userId)
      );
    }
    plan = await WorkoutPlanService.get(userId, loaded.plan.id, ctx);
    return { proposal: await this.toDto(userId, row, ctx), plan };
  }

  /** Best-effort pre-image restore after a partial write. */
  /**
   * Saves the profile change a "something changed" plan was built for, read against the profile as it
   * is now (so an edit made since the suggestion is kept). Null when the suggestion has none or
   * nothing is left to change. A stored change that does not parse fails the accept: creating a plan
   * for equipment the profile does not list would be worse than asking again.
   */
  private static async applyProfileChange(
    userId: string,
    diff: ProposalDiff,
    ctx: TrainingContext
  ): Promise<{ ctx: TrainingContext; before: FitzyProfileRow } | null> {
    let part;
    try {
      part = readProfilePart(diff);
    } catch {
      throw new WorkoutHttpError(422, 'PLAN_INVALID', 'This suggestion cannot be applied');
    }
    if (!part || !ctx.profile) return null;
    // A copy: the undo must not depend on whether the store hands out the row it later changes.
    const before = structuredClone(ctx.profile);
    const delta = normalizeDelta(before, part.delta);
    if (isEmptyDelta(delta)) return null;
    // No time-zone header here: the accept must not rewrite the stored zone.
    await TrainingProfileService.update(userId, profileUpdateFrom(before, delta), null);
    return { ctx: await TrainingProfileService.context(userId, ctx.timezone), before };
  }

  private static async restore(userId: string, planId: string, before: PlanBuild, ctx: TrainingContext): Promise<void> {
    try {
      for (const keepIds of [true, false]) {
        const current = await WorkoutPlanService.load(userId, planId);
        try {
          await WorkoutPlanService.replace(userId, planId, { ...buildToWrite(before, { keepIds, activate: false }), version: Number(current.plan.version) }, ctx);
          return;
        } catch (err) {
          if (!keepIds) throw err;
        }
      }
    } catch (err) {
      console.error('[WorkoutProposalService] restore failed:', (err as Error)?.message ?? err);
    }
  }

  private static async stampOrigin(planId: string, proposalId: string): Promise<void> {
    const { error } = await createAdminSupabase().from('workout_plans').update({ origin_proposal_id: proposalId }).eq('id', planId);
    if (error) console.warn('[WorkoutProposalService] origin stamp failed:', error.message ?? error);
  }

  /** Mark a proposal superseded (revisions). */
  static async supersede(row: FitzyTrainingProposalRow): Promise<void> {
    await this.finish(row, 'superseded').catch(() => undefined);
  }
}
