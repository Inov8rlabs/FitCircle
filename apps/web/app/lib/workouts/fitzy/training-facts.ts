/**
 * Collects `TrainingFacts` for the §8.2 training context from the DB. Two depths:
 *  - `light`: profile, plan header + next day, 4-week adherence, stalled lifts — the Fitzy chat
 *    grounding (every chat turn; a handful of small queries, failures are non-fatal upstream);
 *  - `full`: + plan days/exercises with refs, main-lift top sets, PRs, last week's hard sets,
 *    pain flags — workout prompts (plan generation, edits).
 *
 * Must not import ./guard or the Fitzy chat service (the chat service imports this module).
 */
import { createAdminSupabase } from '@/lib/supabase-admin';
import {
  addDays,
  localDateOf,
  mondayOf,
  toDisplay,
  volumeBand,
  volumeStatus,
  workingSets,
  type MuscleGroup,
  type PerformedSet,
} from '@/lib/workouts/engine';
import { WorkoutLibraryService } from '@/lib/workouts/services/library-service';
import { weekNumber, type PlanBuild } from '@/lib/workouts/services/plans-build';
import { check } from '@/lib/workouts/services/plans-http';
import { WorkoutPlanService, type LoadedPlan } from '@/lib/workouts/services/plans-service';
import { TrainingProfileService, type TrainingContext } from '@/lib/workouts/services/profile-service';
import { dueDay } from '@/lib/workouts/services/sessions-plan';
import type { Effort, ExerciseRow, PrKind } from '@/lib/workouts/types';

import { renderChatTrainingLines, renderTrainingContext, type TrainingFacts, type TrainingFactsTopSet } from './context';
import { loadedToBuild, planRefs, type PlanRefs } from './plan-refs';

export interface LoadedTraining {
  facts: TrainingFacts;
  ctx: TrainingContext;
  loaded: LoadedPlan | null;
  build: PlanBuild | null;
  refs: PlanRefs | null;
  rows: Map<string, ExerciseRow>;
}

const CONTEXT_MUSCLES: readonly MuscleGroup[] = ['chest', 'quads', 'hamstrings', 'glutes', 'lats', 'upper_back', 'front_delts', 'side_delts', 'biceps', 'triceps'];
const isoWeekdayOf = (date: string) => ((new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7) + 1;

/** The profile lines of the training context (also used for a profile change that is not saved yet). */
export function profileFactsOf(ctx: TrainingContext): TrainingFacts['profile'] {
  const p = ctx.profile;
  if (!p) return null;
  return {
    goal: p.goal,
    experience: ctx.experience,
    days_per_week: p.days_per_week,
    schedule_mode: p.schedule_mode,
    session_minutes: p.session_minutes,
    equipment_key: p.active_equipment_profile,
    equipment: ctx.equipment.filter((e) => e !== 'bodyweight'),
    limitations: ctx.limitations,
    needs_clearance: ctx.needsClearance,
  };
}

export async function loadTraining(
  userId: string,
  headerTz: string | null,
  opts: { depth: 'light' | 'full'; now?: Date; planId?: string | null } = { depth: 'full' }
): Promise<LoadedTraining> {
  const sb = createAdminSupabase();
  const now = opts.now ?? new Date();
  const ctx = await TrainingProfileService.context(userId, headerTz);
  const today = localDateOf(now.toISOString(), ctx.timezone);
  const p = ctx.profile;

  const loaded = opts.planId ? await WorkoutPlanService.load(userId, opts.planId) : await WorkoutPlanService.activePlan(userId);
  const rows = loaded
    ? await WorkoutLibraryService.byIds(
        loaded.exercises.flatMap((e) => [e.exercise_id, e.substituted_from_exercise_id ?? '']).filter(Boolean),
        userId
      )
    : new Map<string, ExerciseRow>();
  const build = loaded ? loadedToBuild(loaded, rows) : null;
  const refs = build ? planRefs(build) : null;

  // Next day.
  let nextDay: { id: string; name: string } | null = null;
  if (loaded && loaded.days.length) {
    const days = [...loaded.days].sort((a, b) => a.position - b.position);
    if (loaded.plan.schedule_mode === 'fixed') {
      const wd = isoWeekdayOf(today);
      nextDay = days.filter((d) => d.weekday != null).sort((a, b) => ((a.weekday! - wd + 7) % 7) - ((b.weekday! - wd + 7) % 7))[0] ?? days[0];
    } else nextDay = dueDay({ plan: loaded.plan, days }, today, isoWeekdayOf(today));
  }

  // Adherence (last 4 weeks).
  const from28 = addDays(today, -27);
  const logs = (check(
    await sb
      .from('exercise_logs')
      .select('id, exercise_date, has_exercise_log')
      .eq('user_id', userId)
      .eq('status', 'completed')
      .eq('is_deleted', false)
      .eq('has_exercise_log', true)
      .gte('exercise_date', opts.depth === 'full' ? addDays(today, -55) : from28)
      .lte('exercise_date', today)
      .order('exercise_date', { ascending: false })
      .limit(200)
  ) ?? []) as { id: string; exercise_date: string }[];
  const recent = logs.filter((l) => l.exercise_date >= from28);
  const perWeek = loaded
    ? loaded.plan.schedule_mode === 'fixed'
      ? loaded.days.filter((d) => d.weekday != null).length || loaded.days.length
      : p?.days_per_week ?? loaded.days.length
    : null;
  const adherence = { done: recent.length, planned: perWeek != null ? perWeek * 4 : null, last_session: logs[0]?.exercise_date ?? null };

  // Stalled lifts (engine state).
  const planExerciseIds = [...new Set((loaded?.exercises ?? []).map((e) => e.exercise_id))];
  const progress = planExerciseIds.length
    ? ((check(
        await sb.from('exercise_progress').select('exercise_id, stall_count').eq('user_id', userId).in('exercise_id', planExerciseIds)
      ) ?? []) as { exercise_id: string; stall_count: number }[])
    : [];
  const stallBy = new Map<string, number>();
  for (const r of progress) stallBy.set(r.exercise_id, Math.max(stallBy.get(r.exercise_id) ?? 0, Number(r.stall_count ?? 0)));
  const slugOf = (id: string) => rows.get(id)?.slug ?? rows.get(id)?.name ?? 'exercise';
  const stalled = [...stallBy].filter(([, n]) => n >= 2).map(([id, n]) => ({ slug: slugOf(id), sessions: n }));

  const facts: TrainingFacts = {
    today,
    unit: ctx.unit,
    profile: profileFactsOf(ctx),
    plan:
      loaded && build && refs
        ? {
            name: loaded.plan.name,
            template_key: loaded.plan.template_key ?? null,
            week_number: weekNumber(loaded.plan.started_on ?? null, today),
            block_weeks: Number(loaded.plan.block_weeks),
            next_day_ref: nextDay ? refs.refByDay.get(nextDay.id) ?? null : null,
            next_day_name: nextDay?.name ?? null,
            days: build.days.map((d) => ({
              ref: refs.refByDay.get(d.id!)!,
              name: d.name,
              exercises: d.exercises.map((e) => ({
                ref: refs.refByExercise.get(e.id!)!,
                slug: e.exercise.slug ?? e.exercise.name,
                main: e.is_main,
                target_sets: e.target_sets,
                rep_min: e.rep_min,
                rep_max: e.rep_max,
                target_seconds: e.target_seconds,
              })),
            })),
          }
        : null,
    adherence,
    main_lifts: [],
    stalled,
    prs: [],
    volume: null,
    pain: [],
  };
  if (opts.depth === 'light') return { facts, ctx, loaded, build, refs, rows };

  // ---- full depth -----------------------------------------------------------
  const logIds = logs.map((l) => l.id);
  const dateOf = new Map(logs.map((l) => [l.id, l.exercise_date]));
  const wex = logIds.length
    ? ((check(await sb.from('workout_exercises').select('id, exercise_log_id, exercise_id, effort').in('exercise_log_id', logIds)) ?? []) as {
        id: string;
        exercise_log_id: string;
        exercise_id: string;
        effort: Effort | null;
      }[])
    : [];
  const sets = wex.length
    ? ((check(await sb.from('exercise_sets').select('*').in('workout_exercise_id', wex.map((w) => w.id))) ?? []) as (PerformedSet & {
        workout_exercise_id: string;
      })[])
    : [];
  const setsBy = new Map<string, PerformedSet[]>();
  for (const s of sets) setsBy.set(s.workout_exercise_id, [...(setsBy.get(s.workout_exercise_id) ?? []), { ...s, set_number: Number(s.set_number) }]);
  const extraIds = [...new Set(wex.map((w) => w.exercise_id).filter((id) => !rows.has(id)))];
  if (extraIds.length) for (const [k, v] of await WorkoutLibraryService.byIds(extraIds, userId)) rows.set(k, v);

  // Main lifts: last 3 sessions' top set.
  const mains = [...new Set((build?.days ?? []).flatMap((d) => d.exercises.filter((e) => e.is_main).map((e) => e.exercise.id)))].slice(0, 6);
  for (const id of mains) {
    const sessions = wex
      .filter((w) => w.exercise_id === id)
      .sort((a, b) => (dateOf.get(b.exercise_log_id)! < dateOf.get(a.exercise_log_id)! ? -1 : 1))
      .slice(0, 3)
      .map((w): TrainingFactsTopSet | null => {
        const ws = workingSets(setsBy.get(w.id) ?? []);
        if (!ws.length) return null;
        const top = [...ws].sort((a, b) => Number(b.weight_kg ?? 0) - Number(a.weight_kg ?? 0) || Number(b.reps ?? 0) - Number(a.reps ?? 0) || Number(b.duration_seconds ?? 0) - Number(a.duration_seconds ?? 0))[0];
        return {
          weight: top.weight_kg != null && Number(top.weight_kg) > 0 ? toDisplay(Number(top.weight_kg), ctx.unit) : null,
          reps: top.reps ?? null,
          seconds: top.reps == null ? (top.duration_seconds ?? null) : null,
          effort: w.effort ?? null,
        };
      })
      .filter((x): x is TrainingFactsTopSet => !!x);
    if (sessions.length) facts.main_lifts.push({ slug: slugOf(id), sessions });
  }

  // PRs (14 days, non-baseline).
  const prRows = (check(
    await sb
      .from('personal_records')
      .select('exercise_id, kind, value, previous_value, achieved_at')
      .eq('user_id', userId)
      .gte('achieved_at', `${addDays(today, -14)}T00:00:00Z`)
      .not('previous_value', 'is', null)
      .limit(50)
  ) ?? []) as { exercise_id: string; kind: PrKind; value: number }[];
  const missingPr = [...new Set(prRows.map((r) => r.exercise_id).filter((id) => !rows.has(id)))];
  if (missingPr.length) for (const [k, v] of await WorkoutLibraryService.byIds(missingPr, userId)) rows.set(k, v);
  const seenPr = new Set<string>();
  for (const r of prRows) {
    const key = `${r.exercise_id}|${r.kind}`;
    if (seenPr.has(key) || facts.prs.length >= 8) continue;
    seenPr.add(key);
    const kgKind = r.kind === 'weight' || r.kind === 'e1rm' || r.kind === 'volume';
    facts.prs.push({ slug: slugOf(r.exercise_id), kind: r.kind, value: kgKind ? toDisplay(Number(r.value), ctx.unit) : Number(r.value) });
  }

  // Last week's hard sets (Mon–Sun before this week).
  const lastMon = addDays(mondayOf(today), -7);
  const lastSun = addDays(lastMon, 6);
  const totals: Partial<Record<MuscleGroup, number>> = {};
  for (const w of wex) {
    const d = dateOf.get(w.exercise_log_id)!;
    if (d < lastMon || d > lastSun) continue;
    const row = rows.get(w.exercise_id);
    if (!row) continue;
    const n = workingSets(setsBy.get(w.id) ?? []).length;
    for (const m of row.primary_muscle_groups ?? []) totals[m] = (totals[m] ?? 0) + n;
    for (const m of row.secondary_muscle_groups ?? []) if (!(row.primary_muscle_groups ?? []).includes(m)) totals[m] = (totals[m] ?? 0) + n * 0.5;
  }
  const band = volumeBand(ctx.experience);
  facts.volume = {
    band: [band.min, band.max],
    muscles: CONTEXT_MUSCLES.map((m) => ({ muscle: m, hard_sets: totals[m] ?? 0, status: volumeStatus(totals[m] ?? 0, band) })),
  };

  // Pain flags (14 days): exercise + date only.
  const from14 = addDays(today, -14);
  for (const w of wex) {
    const d = dateOf.get(w.exercise_log_id)!;
    if (d < from14) continue;
    if ((setsBy.get(w.id) ?? []).some((s) => s.pain_flag === true) && !facts.pain.some((x) => x.slug === slugOf(w.exercise_id) && x.date === d)) {
      facts.pain.push({ slug: slugOf(w.exercise_id), date: d });
    }
  }
  return { facts, ctx, loaded, build, refs, rows };
}

/** §8.2 full block. */
export async function trainingContextText(userId: string, headerTz: string | null, now?: Date): Promise<string> {
  return renderTrainingContext((await loadTraining(userId, headerTz, { depth: 'full', now })).facts);
}

/** §8.2 compact chat lines (null without a training profile, or when migration 142 is missing). */
export async function chatTrainingLines(userId: string, timezone: string | null): Promise<string | null> {
  if (!(await TrainingProfileService.loadRow(userId))) return null;
  const t = await loadTraining(userId, timezone, { depth: 'light' });
  return renderChatTrainingLines(t.facts);
}
