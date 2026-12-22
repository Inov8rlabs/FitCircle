/**
 * Fitzy for workouts (docs/WORKOUTS_SPEC.md §3.13, §6.11, §8): plan generation + revision,
 * plan edits from chat, explain, the Pro post-session note, the weekly recap note, weekly
 * proposals and the coach starter cards.
 *
 * Principle (§8): Fitzy picks structure and catalog slugs and explains; every number comes from
 * the deterministic mapping / engine. Proposals are never applied without the user's accept.
 */
import { aiConsentBasis, hasAiConsentEvidence } from '@/lib/fitzy/ai-consent';
import { generateWithFallback } from '@/lib/fitzy/models';
import { PROFILE_SUBSCRIPTION_COLUMNS, proSourceOf } from '@/lib/rewards/pro-state';
import { AI_CONSENT_MESSAGE, aiConsentErrorDetails, type AiFeature as ConsentFeature } from '@/lib/services/consent-service';
import { EntitlementService } from '@/lib/services/entitlement-service';
import { createAdminSupabase } from '@/lib/supabase-admin';
import { stripEmoji } from '@/lib/text/strip-emoji';
import { addDays as addDaysIso, localDateOf, mondayOf, type MuscleTotals, type PerformedSet } from '@/lib/workouts/engine';
import type { FitzyExplainInput, FitzyPlanRequestInput, FitzyPlanUpdateInput } from '@/lib/workouts/schemas';
import {
  FITZY_MAX_REVISIONS,
  WORKOUTS_AI_ENABLED_ENV,
  type ExerciseProgressRow,
  type ExplainResponse,
  type FitzyPlanResponse,
  type FitzyProposalEditResponse,
  type FitzyTrainingProposalRow,
  type ProfileDelta,
  type ProposalProfilePart,
  type ProposalValidation,
  type ValidationError,
  type SessionSummary,
  type SummaryFitzyNote,
  type WeeklyRecap,
} from '@/lib/workouts/types';

import { renderTrainingContext } from '../fitzy/context';
import { catalogExplain, engineExplain, painExplain, variationNames } from '../fitzy/explain';
import { applyOps, buildToWrite, mapEditOps, revalidate } from '../fitzy/ops';
import { buildToOutput, planCtxFrom, type FitzyPlanCtx } from '../fitzy/plan-draft';
import { generatePlan, type Generate } from '../fitzy/plan-generation';
import { changesCall, describeChanges, isEmptyDelta, normalizeDelta, parseChangesOutput, profileUpdateFrom, readProfilePart } from '../fitzy/profile-changes';
import {
  MEDICAL_MENTION,
  catalogBlock,
  catalogCandidates,
  editCall,
  explainCall,
  noteCall,
  numberWord,
  parseEditOutput,
  recapNoteCall,
  validateShortText,
  withClearance,
  type NoteFacts,
  type RecapNoteFacts,
} from '../fitzy/prompts';
import { loadTraining, profileFactsOf, type LoadedTraining } from '../fitzy/training-facts';
import { textErrors } from '../fitzy/validator';
import { weeklyCandidates, type ProgressFacts } from '../fitzy/weekly-proposals';

import { WorkoutLibraryService } from './library-service';
import { WorkoutHttpError, badRequest, check, notFound, workoutPaywall } from './plans-http';
import { WorkoutPlanService } from './plans-service';
import { TrainingProfileService, mergeProfile, withProfileRow, type TrainingContext } from './profile-service';
import { WorkoutProposalService } from './proposals-service';
import { loadPlanTree, sessionsPlanned } from './sessions-plan';
import type { TreeExercise } from './sessions-store';
import { NOTE_TEMPLATES } from './summary-service';
import { hardSetsOf, loadLogsInRange, plannedVolumeOf } from './volume-service';

const DAY_MS = 86_400_000;
export const FITZY_PROPOSAL_TTL_DAYS = 7;
export const EDIT_NO_CHANGE_REPLY = "I couldn't find a change that fits your plan and equipment. Try asking in a different way, or edit the plan yourself.";
export const RECAP_FALLBACK_NOTE = 'Solid week. Keep showing up and the numbers will follow.';

/** `WORKOUTS_AI_ENABLED=false` kill switch (§0). Default on. */
export function workoutsAiEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env[WORKOUTS_AI_ENABLED_ENV] ?? '').trim().toLowerCase() !== 'false';
}

export const aiUnavailable = () => new WorkoutHttpError(503, 'AI_UNAVAILABLE', 'Fitzy is taking a break right now. Templates are still available.');

export interface StarterCard {
  key: 'review_week' | 'fix_stalled_lift' | 'plan_next_block' | 'sore_or_short';
  title: string;
  subtitle: string;
  action: { type: 'open_recap' | 'chat' | 'build_plan'; prompt: string | null; shorten_today: boolean };
  locked: boolean;
  paywall: ReturnType<typeof workoutPaywall> | null;
}

export const STARTER_PROMPTS = {
  review_week: 'Review my training week with me. What went well and what should I adjust?',
  fix_stalled_lift: 'One of my lifts has stalled. What could I change to get it moving again?',
  sore_or_short: "I'm sore or short on time today. How should I adjust my workout?",
} as const;

export class WorkoutFitzyService {
  // ------------------------------------------------------------------ gates

  /** Kill switch + AI consent (§3.13). `feature` is the consent taxonomy's name for the details payload. */
  static async assertAi(userId: string, feature: ConsentFeature = 'fitzy_plan'): Promise<{ healthContext: boolean }> {
    if (!workoutsAiEnabled()) throw aiUnavailable();
    const basis = await aiConsentBasis(userId);
    if (basis !== 'record' && basis !== 'chat_evidence' && basis !== 'legacy_client') {
      throw new WorkoutHttpError(403, 'AI_CONSENT_REQUIRED', AI_CONSENT_MESSAGE, aiConsentErrorDetails(feature));
    }
    // Limitations / pain flags reach the model only under an explicit consent record (§2.2, §17).
    return { healthContext: basis === 'record' };
  }

  static async assertAiPlans(userId: string): Promise<void> {
    if (!(await EntitlementService.isFeatureAllowed(userId, 'workouts_ai_plans'))) {
      throw new WorkoutHttpError(403, 'PREMIUM_REQUIRED', 'Fitzy plans are part of FitCircle Pro', { feature: 'workouts_ai_plans' }, null, workoutPaywall('workout_plan_ai'));
    }
  }

  /** §10.2: during a rewarded pass, one `POST /fitzy/plan` per pass (revisions allowed). */
  static async assertRewardedPlanAllowed(userId: string, now: Date = new Date()): Promise<void> {
    const sb = createAdminSupabase();
    const { data: profile } = await sb.from('profiles').select(PROFILE_SUBSCRIPTION_COLUMNS).eq('id', userId).maybeSingle();
    if (proSourceOf(profile as never, now) !== 'rewarded') return;
    const exp = Date.parse((profile as { subscription_expires_at?: string | null } | null)?.subscription_expires_at ?? '');
    if (!Number.isFinite(exp)) return;
    const since = new Date(exp - DAY_MS).toISOString();
    const rows = (check(
      await sb.from('fitzy_training_proposals').select('id, supersedes_id').eq('user_id', userId).eq('source', 'fitzy_plan').gte('created_at', since)
    ) ?? []) as { id: string; supersedes_id: string | null }[];
    if (rows.some((r) => !r.supersedes_id)) {
      throw new WorkoutHttpError(
        403,
        'PREMIUM_REQUIRED',
        'Your Pro pass includes one Fitzy plan',
        { feature: 'workouts_ai_plans', reason: 'rewarded_plan_used' },
        null,
        workoutPaywall('workout_plan_ai')
      );
    }
  }

  private static requireProfile(ctx: TrainingContext): void {
    const p = ctx.profile;
    if (!p || !p.days_per_week || !p.session_minutes) {
      throw badRequest('Set up your training profile first', { code: 'PROFILE_REQUIRED', profile: 'Days per week and session length are needed' });
    }
  }

  // ------------------------------------------------------------------ plan generation (§8.3–§8.5)

  static async generatePlan(
    userId: string,
    input: FitzyPlanRequestInput,
    headerTz: string | null,
    opts: { generate?: Generate; now?: Date } = {}
  ): Promise<FitzyPlanResponse> {
    await this.assertAiPlans(userId);
    await this.assertRewardedPlanAllowed(userId, opts.now);
    const consent = await this.assertAi(userId, 'fitzy_plan');
    const training = await loadTraining(userId, headerTz, { depth: 'full', now: opts.now });
    this.requireProfile(training.ctx);
    const ctx = planCtxFrom(training.ctx, input.overrides ?? {});
    const catalog = await WorkoutLibraryService.globalCatalog();
    const result = await generatePlan({
      catalog,
      ctx,
      trainingContext: renderTrainingContext(training.facts, { health: consent.healthContext }),
      request: input.request ?? null,
      generate: opts.generate,
      usage: { userId, feature: 'workout_plan' },
    });
    const row = await this.storePlanProposal(userId, result, null, opts.now);
    return { proposal: await WorkoutProposalService.toDto(userId, row, training.ctx), fallback: result.fallback };
  }

  private static async storePlanProposal(
    userId: string,
    result: Awaited<ReturnType<typeof generatePlan>>,
    supersedes: FitzyTrainingProposalRow | null,
    now: Date = new Date(),
    profile: ProposalProfilePart | null = null
  ): Promise<FitzyTrainingProposalRow> {
    const validation: ProposalValidation = { attempts: result.attempts, errors: result.errors.slice(0, 20), fallback_template: result.fallbackKey };
    const row = await WorkoutProposalService.insert(
      userId,
      {
        kind: 'new_plan',
        source: 'fitzy_plan',
        title: result.build.name || 'Your Fitzy plan',
        rationale: result.rationale,
        diff: { plan: buildToWrite(result.build, { activate: true }), ...(profile ? { profile } : {}) },
        supersedes_id: supersedes?.id ?? null,
        model: result.model,
        validation,
        expires_at: new Date(now.getTime() + FITZY_PROPOSAL_TTL_DAYS * DAY_MS).toISOString(),
      },
      now
    );
    if (supersedes) await WorkoutProposalService.supersede(supersedes);
    return row;
  }

  /** `POST /fitzy/plan/{id}/revise` — new pending proposal; the old one → superseded. ≤ 5 per original. */
  static async revisePlan(userId: string, proposalId: string, message: string, headerTz: string | null, opts: { generate?: Generate; now?: Date } = {}): Promise<{ proposal: FitzyPlanResponse['proposal'] }> {
    await this.assertAiPlans(userId);
    const consent = await this.assertAi(userId, 'fitzy_plan');
    const prev = await WorkoutProposalService.expireIfStale(await WorkoutProposalService.row(userId, proposalId), opts.now);
    if (prev.kind !== 'new_plan' || prev.source !== 'fitzy_plan' || !('plan' in prev.diff)) throw notFound('Plan suggestion not found');
    if (prev.status !== 'pending') throw new WorkoutHttpError(409, 'PROPOSAL_NOT_PENDING', 'This suggestion was already handled', { status: prev.status });
    // Depth of the revision chain back to the original.
    let depth = 0;
    let cur: FitzyTrainingProposalRow | null = prev;
    while (cur?.supersedes_id && depth <= FITZY_MAX_REVISIONS) {
      depth += 1;
      cur = await WorkoutProposalService.row(userId, cur.supersedes_id).catch(() => null);
    }
    if (depth >= FITZY_MAX_REVISIONS) throw new WorkoutHttpError(429, 'RATE_LIMITED', `You can revise a plan up to ${FITZY_MAX_REVISIONS} times`, { max: FITZY_MAX_REVISIONS });

    const loaded = await loadTraining(userId, headerTz, { depth: 'full', now: opts.now });
    this.requireProfile(loaded.ctx);
    // A "something changed" plan (§8.10) is revised against the same profile change, which is still unsaved.
    let carried: ProposalProfilePart | null;
    try {
      carried = readProfilePart(prev.diff);
    } catch {
      throw new WorkoutHttpError(422, 'PLAN_INVALID', 'This suggestion cannot be revised');
    }
    const changed = carried ? this.withDelta(loaded, carried.delta, opts.now) : null;
    const training = changed?.training ?? loaded;
    const ctx = planCtxFrom(training.ctx);
    const catalog = await WorkoutLibraryService.globalCatalog();
    const prevBuild = await WorkoutProposalService.writeToBuild(userId, (prev.diff as { plan: Parameters<typeof WorkoutProposalService.writeToBuild>[1] }).plan, 'fitzy', training.ctx);
    const result = await generatePlan({
      catalog,
      ctx: { ...ctx, schedule_mode: prevBuild.schedule_mode },
      trainingContext: renderTrainingContext(training.facts, { health: consent.healthContext }),
      revision: { previous: buildToOutput(prevBuild, prev.rationale), message },
      generate: opts.generate,
      usage: { userId, feature: 'workout_plan' },
    });
    const row = await this.storePlanProposal(userId, result, prev, opts.now, changed?.part ?? null);
    return { proposal: await WorkoutProposalService.toDto(userId, row, training.ctx) };
  }

  // ------------------------------------------------------------------ "something changed" (§8.10)

  /**
   * `POST /fitzy/plan/update { message }`: the person says what is different (a new gym, new equipment,
   * fewer days, shorter sessions, an ache). A small model call turns the message into a typed profile
   * change; the plan is then built for the changed profile with the message as the request. Nothing is
   * saved here except the suggestion: the profile changes when (and only when) they accept it.
   */
  static async planForChanges(
    userId: string,
    input: FitzyPlanUpdateInput,
    headerTz: string | null,
    opts: { generate?: Generate; now?: Date } = {}
  ): Promise<FitzyPlanResponse> {
    await this.assertAiPlans(userId);
    await this.assertRewardedPlanAllowed(userId, opts.now);
    const consent = await this.assertAi(userId, 'fitzy_plan');
    const loaded = await loadTraining(userId, headerTz, { depth: 'full', now: opts.now });
    this.requireProfile(loaded.ctx);

    const delta = await this.readChanges(userId, input.message, loaded.ctx, { generate: opts.generate, health: consent.healthContext });
    const changed = isEmptyDelta(delta) ? null : this.withDelta(loaded, delta, opts.now);
    const training = changed?.training ?? loaded;

    const catalog = await WorkoutLibraryService.globalCatalog();
    const result = await generatePlan({
      catalog,
      ctx: planCtxFrom(training.ctx),
      trainingContext: renderTrainingContext(training.facts, { health: consent.healthContext }),
      request: input.message,
      generate: opts.generate,
      usage: { userId, feature: 'workout_plan' },
    });
    const row = await this.storePlanProposal(userId, result, null, opts.now, changed?.part ?? null);
    return { proposal: await WorkoutProposalService.toDto(userId, row, training.ctx), fallback: result.fallback };
  }

  /**
   * The message as a profile change. Two tries; an answer that is not the JSON object is never read as
   * "nothing changed" (that would build a plan for the old equipment and spend one of the day's plans).
   */
  private static async readChanges(
    userId: string,
    message: string,
    ctx: TrainingContext,
    opts: { generate?: Generate; health: boolean }
  ): Promise<ProfileDelta> {
    const row = ctx.profile!;
    const generate: Generate = opts.generate ?? ((c) => generateWithFallback(c));
    for (let attempt = 0; attempt < 2; attempt += 1) {
      let text: string;
      try {
        text = (await generate({ ...changesCall(message, row, { health: opts.health }), usage: { userId, feature: 'workout_plan_edit' } })).text;
      } catch (err) {
        console.warn('[WorkoutFitzyService.readChanges] model call failed:', (err as Error)?.message ?? err);
        continue;
      }
      const parsed = parseChangesOutput(text);
      if (parsed.ok) return normalizeDelta(row, parsed.delta);
    }
    throw aiUnavailable();
  }

  /** `loaded` as it would be with `delta` saved (context + the profile facts the model sees), and what to store. */
  private static withDelta(loaded: LoadedTraining, delta: ProfileDelta, now: Date = new Date()): { training: LoadedTraining; part: ProposalProfilePart } | null {
    const row = loaded.ctx.profile;
    if (!row) return null;
    const clean = normalizeDelta(row, delta);
    if (isEmptyDelta(clean)) return null;
    const merged = mergeProfile(row.user_id, row, profileUpdateFrom(row, clean), now.toISOString());
    const ctx = withProfileRow(loaded.ctx, merged);
    return {
      training: { ...loaded, ctx, facts: { ...loaded.facts, profile: profileFactsOf(ctx) } },
      part: { delta: clean, changes: describeChanges(row, clean) },
    };
  }

  // ------------------------------------------------------------------ plan edits from chat (§8.3, §8.6)

  static async editFromChat(
    userId: string,
    planId: string,
    message: string,
    headerTz: string | null,
    opts: { generate?: Generate; now?: Date } = {}
  ): Promise<FitzyProposalEditResponse> {
    await this.assertAiPlans(userId);
    const consent = await this.assertAi(userId, 'fitzy_plan');
    const training = await loadTraining(userId, headerTz, { depth: 'full', planId, now: opts.now });
    if (!training.loaded || !training.build || !training.refs) throw notFound('Plan not found');
    if (training.loaded.plan.status === 'archived') throw notFound('Plan not found');
    const generate: Generate = opts.generate ?? ((c) => generateWithFallback(c));
    const ctx: FitzyPlanCtx = { ...planCtxFrom(training.ctx), schedule_mode: training.loaded.plan.schedule_mode };
    const catalog = await WorkoutLibraryService.globalCatalog();
    const callInput = { trainingContext: renderTrainingContext(training.facts, { health: consent.healthContext }), catalog: catalogBlock(catalogCandidates(catalog, ctx)), message };
    const medical = MEDICAL_MENTION.test(message);
    const cleanReply = (raw: string) => {
      const r = stripEmoji(raw.trim());
      const safe = r && textErrors(r, undefined, { noDigits: true }).length === 0 ? r : 'Here is a change that fits your plan.';
      return withClearance(safe, medical);
    };

    let retry: { previousText: string; errors: ValidationError[] } | undefined;
    let model: string | null = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      let text = '';
      try {
        const res = await generate({ ...editCall(callInput, retry), usage: { userId, feature: 'workout_plan_edit' } });
        text = res.text;
        model = res.model;
      } catch (err) {
        console.error('[WorkoutFitzyService.editFromChat] model failed:', (err as Error)?.message ?? err);
        retry = undefined;
        continue;
      }
      const parsed = parseEditOutput(text);
      if (!parsed.ok) {
        retry = { previousText: text, errors: parsed.errors };
        continue;
      }
      if (parsed.value.ops.length === 0) return { proposal: null, reply: cleanReply(parsed.value.reply) };
      const mapped = mapEditOps(parsed.value, training.build, training.refs, catalog, ctx);
      const applied = mapped.errors.length ? null : applyOps(training.build, mapped.ops, new Map([...training.rows, ...catalog.byId]));
      const errors = mapped.errors.length ? mapped.errors : revalidate(training.build, applied!, ctx);
      if (errors.length) {
        retry = { previousText: text, errors };
        continue;
      }
      const reply = cleanReply(parsed.value.reply);
      const row = await WorkoutProposalService.insert(
        userId,
        {
          kind: 'plan_edit',
          source: 'fitzy_chat',
          plan_id: planId,
          title: editTitle(mapped.ops, training.build, catalog),
          rationale: reply,
          diff: { ops: mapped.ops, base_plan_version: Number(training.loaded.plan.version) },
          model,
          validation: { attempts: attempt, errors: [], fallback_template: null },
          expires_at: new Date((opts.now ?? new Date()).getTime() + FITZY_PROPOSAL_TTL_DAYS * DAY_MS).toISOString(),
        },
        opts.now
      );
      return { proposal: await WorkoutProposalService.toDto(userId, row, training.ctx), reply };
    }
    return { proposal: null, reply: withClearance(EDIT_NO_CHANGE_REPLY, medical) };
  }

  // ------------------------------------------------------------------ explain (§3.13, §8.7)

  static async explain(userId: string, input: FitzyExplainInput, opts: { generate?: Generate } = {}): Promise<ExplainResponse> {
    const row = await WorkoutLibraryService.findVisible(userId, input.exerciseId);
    if (!row) throw notFound('Exercise not found');
    const catalog = await WorkoutLibraryService.globalCatalog().catch(() => null);

    if (input.decision === 'progression' && !input.question) {
      if (!(await EntitlementService.isFeatureAllowed(userId, 'workouts_progression'))) {
        throw new WorkoutHttpError(403, 'PREMIUM_REQUIRED', 'Automatic targets are part of FitCircle Pro', { feature: 'workouts_progression' }, null, workoutPaywall('workout_progression'));
      }
      const rows = (check(
        await createAdminSupabase().from('exercise_progress').select('last_decision, updated_at').eq('user_id', userId).eq('exercise_id', row.id)
      ) ?? []) as Pick<ExerciseProgressRow, 'last_decision' | 'updated_at'>[];
      const latest = rows.filter((r) => r.last_decision).sort((a, b) => (a.updated_at < b.updated_at ? 1 : -1))[0];
      return engineExplain(latest?.last_decision ?? null);
    }
    const fromCatalog = catalogExplain(row, catalog);
    if (!input.question) return fromCatalog;
    // Pain / injury / medical questions never reach the model: deterministic safety answer (§8.8).
    if (MEDICAL_MENTION.test(input.question)) return painExplain(row);

    await this.assertAiPlans(userId);
    await this.assertAi(userId, 'fitzy_chat');
    const generate: Generate = opts.generate ?? ((c) => generateWithFallback(c));
    const v = variationNames(row, catalog);
    try {
      const res = await generate({ ...explainCall(row, [...v.easier, ...v.harder], input.question), usage: { userId, feature: 'workout_explain' } });
      const text = validateShortText(res.text, { maxWords: 120, noDigits: false });
      if (text) return { text, sections: [], source: 'fitzy' };
    } catch (err) {
      console.error('[WorkoutFitzyService.explain] model failed:', (err as Error)?.message ?? err);
    }
    return fromCatalog;
  }

  // ------------------------------------------------------------------ post-session note (§8.7)

  /**
   * Pro note (Haiku). null → the caller keeps the deterministic template. Never called for a
   * session with a pain flag (the safety note is final, no model).
   */
  static async sessionNote(
    userId: string,
    summary: SessionSummary,
    tree: readonly TreeExercise[],
    opts: { generate?: Generate; timezone?: string } = {}
  ): Promise<SummaryFitzyNote | null> {
    if (!workoutsAiEnabled()) return null;
    if (tree.some((t) => t.row.ended_reason === 'pain' || t.sets.some((s) => s.pain_flag === true))) return null;
    if (!(await EntitlementService.isFeatureAllowed(userId, 'workouts_ai_plans'))) return null;
    if (!(await hasAiConsentEvidence(userId))) return null;
    const facts = await this.noteFacts(userId, summary, tree).catch(() => null);
    if (!facts) return null;
    const generate: Generate = opts.generate ?? ((c) => generateWithFallback(c));
    try {
      const res = await generate({ ...noteCall(facts), usage: { userId, feature: 'workout_note' } });
      const text = validateShortText(res.text, { maxChars: 220, maxSentences: 2, noDigits: true });
      return text ? { text, source: 'fitzy' } : null;
    } catch (err) {
      console.error('[WorkoutFitzyService.sessionNote] model failed:', (err as Error)?.message ?? err);
      return null;
    }
  }

  static async noteFacts(userId: string, summary: SessionSummary, tree: readonly TreeExercise[]): Promise<NoteFacts> {
    const efforts = tree.map((t) => t.row.effort).filter((e): e is NonNullable<typeof e> => !!e);
    const effort = efforts.length ? (['max', 'solid', 'easy'] as const).map((e) => ({ e, n: efforts.filter((x) => x === e).length })).sort((a, b) => b.n - a.n)[0].e : null;
    const c = summary.compare;
    const compare: NoteFacts['compare'] = !c ? 'first time' : c.volume_delta_kg > 0 ? 'more volume' : c.sets_delta < 0 ? 'fewer sets' : 'same';
    let progress: string | null = null;
    try {
      const sb = createAdminSupabase();
      const plan = await WorkoutPlanService.activePlan(userId);
      if (plan) {
        const tp = await TrainingProfileService.loadRow(userId);
        const perWeek = plan.plan.schedule_mode === 'fixed' ? plan.days.filter((d) => d.weekday != null).length : tp?.days_per_week ?? plan.days.length;
        const monday = mondayOf(summary.date);
        const res = await sb
          .from('exercise_logs')
          .select('id')
          .eq('user_id', userId)
          .eq('status', 'completed')
          .eq('is_deleted', false)
          .eq('has_exercise_log', true)
          .gte('exercise_date', monday)
          .lte('exercise_date', summary.date);
        const done = ((res.data ?? []) as unknown[]).length;
        progress = `session ${numberWord(done)} of ${numberWord(perWeek)} this week`;
      }
    } catch {
      progress = null;
    }
    return {
      day_name: summary.day_name,
      pr_exercises: [...new Set(summary.prs.map((p) => p.exercise.name))].slice(0, 3),
      compare,
      effort,
      plan_progress: progress,
      shortened: !!summary.shortened_to_minutes,
    };
  }

  // ------------------------------------------------------------------ weekly recap note (§8.7)

  /** Pro recap note, cached in workout_weekly_recaps. Template on any failure. */
  static async recapNote(userId: string, recap: WeeklyRecap, opts: { generate?: Generate; now?: Date } = {}): Promise<{ text: string; source: 'fitzy' | 'template' }> {
    let note: { text: string; source: 'fitzy' | 'template' } = { text: RECAP_FALLBACK_NOTE, source: 'template' };
    if (workoutsAiEnabled() && (await hasAiConsentEvidence(userId))) {
      const generate: Generate = opts.generate ?? ((c) => generateWithFallback(c));
      try {
        const res = await generate({ ...recapNoteCall(recapFacts(recap)), usage: { userId, feature: 'workout_recap_note' } });
        const text = validateShortText(res.text, { maxChars: 300, maxSentences: 3, noDigits: true });
        if (text) note = { text, source: 'fitzy' };
      } catch (err) {
        console.error('[WorkoutFitzyService.recapNote] model failed:', (err as Error)?.message ?? err);
      }
    }
    const nowIso = (opts.now ?? new Date()).toISOString();
    const { error } = await createAdminSupabase()
      .from('workout_weekly_recaps')
      .upsert(
        { user_id: userId, week_of: recap.week_of, payload: stripProposals(recap), fitzy_note: note.text, note_source: note.source, updated_at: nowIso },
        { onConflict: 'user_id,week_of' }
      );
    if (error) console.error('[WorkoutFitzyService.recapNote] cache write failed:', error.message);
    return note;
  }

  // ------------------------------------------------------------------ weekly proposals (§6.11)

  /** Pro + active plan: deterministic candidates for the week `weekOf` → pending rows. Idempotent per week. */
  static async weeklyProposals(userId: string, weekOf: string, timezone: string, now: Date = new Date()): Promise<number> {
    if (!(await EntitlementService.isFeatureAllowed(userId, 'workouts_progression'))) return 0;
    const sb = createAdminSupabase();
    const training = await loadTraining(userId, timezone, { depth: 'light', now });
    if (!training.loaded || !training.build || !training.ctx.profile) return 0;
    const planId = training.loaded.plan.id;

    const existing = (check(
      await sb
        .from('fitzy_training_proposals')
        .select('kind, status, diff, decided_at, week_of, plan_id, expires_at')
        .eq('user_id', userId)
        .in('source', ['weekly_recap'])
        .gte('created_at', new Date(now.getTime() - 60 * DAY_MS).toISOString())
    ) ?? []) as Pick<FitzyTrainingProposalRow, 'kind' | 'status' | 'diff' | 'decided_at' | 'week_of' | 'plan_id' | 'expires_at'>[];
    if (existing.some((r) => r.week_of === weekOf)) return 0; // idempotent per (user, week)
    const blocked = new Set<string>();
    let pending = 0;
    for (const r of existing) {
      const target = (r.diff as { target?: string } | null)?.target ?? null;
      const live = r.status === 'pending' && (!r.expires_at || Date.parse(r.expires_at) > now.getTime());
      if (live) pending += 1;
      const recentDecline = r.status === 'declined' && r.decided_at && now.getTime() - Date.parse(r.decided_at) < 21 * DAY_MS;
      if (target && (live || recentDecline)) blocked.add(`${r.kind}:${target}`);
    }

    const tree = await loadPlanTree(sb, training.loaded.plan);
    const perWeek = sessionsPlanned(tree, training.ctx.profile);
    const lastWeekOf = addDaysIso(weekOf, -7);
    const [thisLogs, lastLogs] = await Promise.all([
      loadLogsInRange(sb, userId, weekOf, addDaysIso(weekOf, 6), { structuredOnly: true }),
      loadLogsInRange(sb, userId, lastWeekOf, addDaysIso(lastWeekOf, 6), { structuredOnly: true }),
    ]);
    const planned: MuscleTotals = plannedVolumeOf(tree, training.ctx.profile.days_per_week ?? null) ?? {};
    const ids = [...new Set(training.loaded.exercises.map((e) => e.exercise_id))];
    const progressRows = ids.length
      ? ((check(await sb.from('exercise_progress').select('exercise_id, stall_count, top_of_range_streak, last_deload_at').eq('user_id', userId).in('exercise_id', ids)) ?? []) as Pick<
          ExerciseProgressRow,
          'exercise_id' | 'stall_count' | 'top_of_range_streak' | 'last_deload_at'
        >[])
      : [];
    const progress = new Map<string, ProgressFacts>();
    for (const r of progressRows) {
      const p = progress.get(r.exercise_id) ?? { stall_count: 0, top_of_range_streak: 0, last_deload_at: null };
      progress.set(r.exercise_id, {
        stall_count: Math.max(p.stall_count, Number(r.stall_count ?? 0)),
        top_of_range_streak: Math.max(p.top_of_range_streak, Number(r.top_of_range_streak ?? 0)),
        last_deload_at: [p.last_deload_at, r.last_deload_at].filter(Boolean).sort().pop() ?? null,
      });
    }
    const catalog = await WorkoutLibraryService.globalCatalog();
    const today = localDateOf(now.toISOString(), timezone);
    const nextMonday = addDaysIso(weekOf, 7);
    const candidates = weeklyCandidates({
      build: training.build,
      plan: { week_number: training.facts.plan?.week_number ?? null, block_weeks: Number(training.loaded.plan.block_weeks) },
      ctx: planCtxFrom(training.ctx),
      catalog,
      progress,
      adherence: { thisWeek: { done: thisLogs.length, planned: perWeek }, lastWeek: { done: lastLogs.length, planned: perWeek } },
      volume: { thisWeek: hardSetsOf(thisLogs), lastWeek: hardSetsOf(lastLogs), planned },
      today,
      nextMonday,
      blocked,
      pendingCount: pending,
    });
    // Expires next Sunday 23:59 local (approximated in UTC from the local date).
    const expires = new Date(`${addDaysIso(nextMonday, 6)}T23:59:00Z`).toISOString();
    for (const c of candidates) {
      await WorkoutProposalService.insert(
        userId,
        {
          kind: c.kind,
          source: 'weekly_recap',
          plan_id: planId,
          week_of: weekOf,
          title: c.title,
          rationale: c.rationale,
          diff: { ops: c.ops, base_plan_version: Number(training.loaded.plan.version), target: c.target },
          expires_at: expires,
        },
        now
      );
    }
    return candidates.length;
  }

  // ------------------------------------------------------------------ starter cards (§3.13)

  static async starters(userId: string, headerTz: string | null): Promise<{ cards: StarterCard[] }> {
    const [aiPlans, training] = await Promise.all([
      EntitlementService.isFeatureAllowed(userId, 'workouts_ai_plans').catch(() => false),
      loadTraining(userId, headerTz, { depth: 'light' }).catch(() => null),
    ]);
    const stalled = training?.facts.stalled[0] ?? null;
    const stalledName = stalled ? training?.build?.days.flatMap((d) => d.exercises).find((e) => (e.exercise.slug ?? e.exercise.name) === stalled.slug)?.exercise.name ?? null : null;
    return {
      cards: [
        {
          key: 'review_week',
          title: 'Review my week',
          subtitle: 'Sessions, new bests and what to adjust',
          action: { type: 'open_recap', prompt: aiPlans ? STARTER_PROMPTS.review_week : null, shorten_today: false },
          locked: false,
          paywall: null,
        },
        {
          key: 'fix_stalled_lift',
          title: 'Fix a stalled lift',
          subtitle: stalledName ? `${stalledName} has stopped moving` : 'Ideas for when a lift stops moving',
          action: { type: 'chat', prompt: stalledName ? `My ${stalledName} has stalled. What could I change to get it moving again?` : STARTER_PROMPTS.fix_stalled_lift, shorten_today: false },
          locked: false,
          paywall: null,
        },
        {
          key: 'plan_next_block',
          title: 'Plan next block',
          subtitle: 'Fitzy builds a plan around your equipment and schedule',
          action: { type: 'build_plan', prompt: null, shorten_today: false },
          locked: !aiPlans,
          paywall: aiPlans ? null : workoutPaywall('workout_plan_ai'),
        },
        {
          key: 'sore_or_short',
          title: "I'm sore or short on time",
          subtitle: "Adjust today's workout without losing the week",
          action: { type: 'chat', prompt: STARTER_PROMPTS.sore_or_short, shorten_today: true },
          locked: false,
          paywall: null,
        },
      ],
    };
  }
}

// ============================================================================
// Pure helpers
// ============================================================================

function stripProposals(recap: WeeklyRecap) {
  const { proposals: _p, ...rest } = recap;
  void _p;
  return { ...rest, fitzy_note: null };
}

const MAJOR = new Set(['chest', 'quads', 'hamstrings', 'glutes', 'lats', 'upper_back', 'side_delts', 'biceps', 'triceps']);
const plural = (n: number, w: string) => `${numberWord(n)} ${w}${n === 1 ? '' : 's'}`;

/** Recap → word facts (notes must not echo digits, §8.7). */
export function recapFacts(recap: WeeklyRecap): RecapNoteFacts {
  return {
    sessions: recap.sessions_planned ? `${numberWord(recap.sessions_done)} of ${numberWord(recap.sessions_planned)} planned sessions` : plural(recap.sessions_done, 'session'),
    consistency: recap.consistency_weeks > 1 ? `${plural(recap.consistency_weeks, 'week')} in a row with training` : 'this is the first week in a row',
    prs: [...new Set(recap.prs.map((p) => p.exercise.name))].slice(0, 3),
    under: (recap.volume?.muscles ?? []).filter((m) => MAJOR.has(m.muscle) && m.status === 'under').map((m) => m.muscle.replace(/_/g, ' ')),
    over: (recap.volume?.muscles ?? []).filter((m) => m.status === 'over').map((m) => m.muscle.replace(/_/g, ' ')),
    highlights: recap.highlights.map((h) => h.text.replace(/\d+(\.\d+)?/g, '').trim()).slice(0, 3),
  };
}

function editTitle(ops: ReturnType<typeof mapEditOps>['ops'], build: NonNullable<Awaited<ReturnType<typeof loadTraining>>['build']>, catalog: { byId: Map<string, { name: string }> }): string {
  const name = (id: string) => catalog.byId.get(id)?.name ?? build.days.flatMap((d) => d.exercises).find((e) => e.exercise.id === id)?.exercise.name ?? 'an exercise';
  if (ops.length === 1) {
    const op = ops[0];
    if (op.op === 'swap_exercise') return `Swap ${name(op.from_exercise_id)} for ${name(op.to_exercise_id)}`;
    if (op.op === 'add_exercise') return `Add ${name(op.exercise_id)}`;
    if (op.op === 'rename_day') return `Rename a day to ${op.name}`;
    if (op.op === 'remove_exercise') {
      const e = build.days.flatMap((d) => d.exercises).find((x) => x.id === op.plan_exercise_id);
      return `Remove ${e?.exercise.name ?? 'an exercise'}`;
    }
  }
  return `Update ${build.name}`;
}

export type { PerformedSet };
