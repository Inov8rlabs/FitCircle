/**
 * SessionSummary (docs/WORKOUTS_SPEC.md §3.8): built at finish and stored in
 * `exercise_logs.summary`; computed on read (never stored) for legacy structured logs.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { countHardSets, workingSets, type PerformedSet } from '@/lib/workouts/engine';
import type { MuscleGroup, SessionSummary, SummaryCompare, SummaryFitzyNote, SummaryPr } from '@/lib/workouts/types';

import type { RecordedPr } from './prs-service';
import { check, chunks, loadExercises, round2, toExerciseRef, unknownExerciseRef, type ExerciseRecord } from './sessions-common';
import { loadSetsFor, type SessionLog, type TreeExercise } from './sessions-store';

export interface SummaryInput {
  log: Pick<SessionLog, 'id' | 'exercise_date' | 'duration_minutes' | 'perceived_effort'>;
  tree: TreeExercise[];
  dayName: string | null;
  prs: RecordedPr[];
  exercises: Map<string, ExerciseRecord>;
  compare: SummaryCompare | null;
  activeSeconds: number | null;
  /** Incomplete planned working sets dropped at finish. */
  droppedPlannedSets: number;
  autoClosed: boolean;
  shortenedToMinutes: number | null;
  fitzyNote?: SummaryFitzyNote | null;
}

/** Σ reps × weight over completed working sets; assisted exercises excluded (§3.8). */
export function sessionVolumeKg(tree: readonly TreeExercise[]): number {
  let v = 0;
  for (const t of tree) {
    if (t.exercise?.tracking_type === 'assisted') continue;
    for (const s of workingSets(t.sets as PerformedSet[])) {
      const r = Number(s.reps ?? 0);
      const w = Number(s.weight_kg ?? 0);
      if (r > 0 && w > 0) v += r * w;
    }
  }
  return round2(v);
}

export function workingSetCount(tree: readonly TreeExercise[]): number {
  return tree.reduce((n, t) => n + workingSets(t.sets as PerformedSet[]).length, 0);
}

export function muscleTotals(tree: readonly TreeExercise[]): { muscle: MuscleGroup; hard_sets: number }[] {
  const totals = countHardSets(
    tree
      .filter((t) => t.exercise)
      .map((t) => ({
        exercise: { primary_muscle_groups: t.exercise!.primary_muscle_groups ?? [], secondary_muscle_groups: t.exercise!.secondary_muscle_groups ?? [] },
        sets: t.sets as PerformedSet[],
      }))
  );
  return (Object.entries(totals) as [MuscleGroup, number][])
    .filter(([, v]) => v > 0)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([muscle, hard_sets]) => ({ muscle, hard_sets }));
}

/** Pure assembly of the §3.8 summary. */
export function buildSummary(input: SummaryInput): SessionSummary {
  const { tree } = input;
  const working = workingSetCount(tree);
  const prs: SummaryPr[] = input.prs
    .filter((p) => p.previous_value !== null)
    .map((p) => {
      const ex = input.exercises.get(p.exercise_id);
      return {
        exercise: ex ? toExerciseRef(ex) : unknownExerciseRef(p.exercise_id),
        kind: p.kind,
        value: p.value,
        previous_value: p.previous_value,
        weight_kg: p.weight_kg,
        reps: p.reps,
        set_id: p.set_id,
      };
    });
  return {
    version: 1,
    exercise_log_id: input.log.id,
    day_name: input.dayName,
    date: input.log.exercise_date,
    duration_minutes: Number(input.log.duration_minutes ?? 1),
    active_seconds: input.activeSeconds,
    sets_completed: tree.reduce((n, t) => n + t.sets.filter((s) => s.is_completed !== false).length, 0),
    working_sets: working,
    planned_sets: working + Math.max(0, input.droppedPlannedSets),
    volume_kg: sessionVolumeKg(tree),
    exercises_completed: tree.filter((t) => workingSets(t.sets as PerformedSet[]).length > 0).length,
    perceived_effort: input.log.perceived_effort ?? null,
    prs,
    muscles: muscleTotals(tree),
    compare: input.compare,
    auto_closed: input.autoClosed,
    ended_due_to_pain: tree.some((t) => t.row.ended_reason === 'pain' || t.sets.some((s) => s.pain_flag === true)),
    shortened_to_minutes: input.shortenedToMinutes,
    fitzy_note: input.fitzyNote ?? null,
  };
}

const COMPARE_LOOKBACK = 30;

export class SummaryService {
  /**
   * `compare` (§3.8): last completed session with the same plan_day_id, else the last session
   * sharing ≥ 2 exercises, else null. Only sessions before this one count.
   */
  static async compareFor(
    sb: SupabaseClient,
    userId: string,
    log: Pick<SessionLog, 'id' | 'plan_day_id' | 'exercise_date' | 'started_at' | 'duration_minutes'>,
    tree: readonly TreeExercise[]
  ): Promise<SummaryCompare | null> {
    const res = await sb
      .from('exercise_logs')
      .select('id, plan_day_id, exercise_date, started_at, duration_minutes, created_at')
      .eq('user_id', userId)
      .eq('status', 'completed')
      .eq('is_deleted', false)
      .eq('has_exercise_log', true)
      .lte('exercise_date', log.exercise_date)
      .order('exercise_date', { ascending: false })
      .limit(COMPARE_LOOKBACK + 1);
    type Prev = { id: string; plan_day_id: string | null; exercise_date: string; started_at: string | null; duration_minutes: number; created_at: string | null };
    const prior = ((check(res, 'compare.logs') as Prev[] | null) ?? [])
      .filter((p) => p.id !== log.id)
      .filter((p) => !(p.exercise_date === log.exercise_date && log.started_at && p.started_at && p.started_at >= log.started_at))
      .sort((a, b) => `${b.exercise_date}|${b.started_at ?? ''}|${b.created_at ?? ''}`.localeCompare(`${a.exercise_date}|${a.started_at ?? ''}|${a.created_at ?? ''}`));
    if (prior.length === 0) return null;

    let match: Prev | undefined;
    let sameDay = false;
    if (log.plan_day_id) {
      match = prior.find((p) => p.plan_day_id === log.plan_day_id);
      sameDay = Boolean(match);
    }
    const weByLog = new Map<string, { id: string; exercise_id: string }[]>();
    const loadWe = async (ids: string[]) => {
      for (const part of chunks(ids)) {
        const r = await sb.from('workout_exercises').select('id, exercise_log_id, exercise_id').in('exercise_log_id', part);
        for (const w of (check(r, 'compare.we') as { id: string; exercise_log_id: string; exercise_id: string }[] | null) ?? []) {
          weByLog.set(w.exercise_log_id, [...(weByLog.get(w.exercise_log_id) ?? []), w]);
        }
      }
    };
    if (!match) {
      await loadWe(prior.map((p) => p.id));
      const mine = new Set(tree.map((t) => t.row.exercise_id));
      match = prior.find((p) => new Set((weByLog.get(p.id) ?? []).map((w) => w.exercise_id).filter((id) => mine.has(id))).size >= 2);
      if (!match) return null;
    } else {
      await loadWe([match.id]);
    }

    const prevWe = weByLog.get(match.id) ?? [];
    const prevSets = await loadSetsFor(sb, prevWe.map((w) => w.id));
    const exerciseOf = await loadExercises(sb, prevWe.map((w) => w.exercise_id));
    const prevTree: TreeExercise[] = prevWe.map((w) => ({
      row: { id: w.id, exercise_id: w.exercise_id } as TreeExercise['row'],
      sets: prevSets.get(w.id) ?? [],
      exercise: exerciseOf.get(w.exercise_id) ?? null,
    }));
    return {
      previous_log_id: match.id,
      previous_date: match.exercise_date,
      volume_delta_kg: round2(sessionVolumeKg(tree) - sessionVolumeKg(prevTree)),
      sets_delta: workingSetCount(tree) - workingSetCount(prevTree),
      duration_delta_minutes: Number(log.duration_minutes ?? 0) - Number(match.duration_minutes ?? 0),
      same_day: sameDay,
    };
  }
}

// ============================================================================
// Post-session note (§3.7 note, §8.7) — deterministic tiers
// ============================================================================

export const NOTE_TEMPLATES = {
  safety: (exercise: string) =>
    `You flagged discomfort during ${exercise}. Take it easy, and if it keeps bothering you, check in with a doctor or physical therapist.`,
  pr: (exercise: string) => `New best on ${exercise}. That's what consistent training looks like.`,
  moreVolume: (day: string | null) => (day ? `More work than last time on ${day}. Nice progress.` : 'More work than last time. Nice progress.'),
  first: 'First session in the books. The hardest part is starting.',
  shortened: 'Short and done still counts. See you next session.',
  fallback: 'Session done. Recover well and come back ready.',
} as const;

/**
 * Safety note when anything was flagged painful (never an LLM), else the template ladder
 * (§8.7: PR → more volume → first session → shortened → default). Returns `null` source when the
 * caller may try a Pro Fitzy note instead (no safety case).
 */
export function deterministicNote(
  summary: SessionSummary,
  tree: readonly TreeExercise[],
  facts: { isFirstSession: boolean }
): SummaryFitzyNote {
  const painful = tree.find((t) => t.row.ended_reason === 'pain' || t.sets.some((s) => s.pain_flag === true));
  if (painful) return { text: NOTE_TEMPLATES.safety(painful.exercise?.name ?? 'this workout'), source: 'safety' };
  const prioritized = ['weight', 'e1rm', 'reps_at_weight', 'volume', 'duration'] as const;
  const pr = prioritized.map((k) => summary.prs.find((p) => p.kind === k)).find(Boolean);
  if (pr) return { text: NOTE_TEMPLATES.pr(pr.exercise.name), source: 'template' };
  if (summary.compare && summary.compare.volume_delta_kg > 0) return { text: NOTE_TEMPLATES.moreVolume(summary.day_name), source: 'template' };
  if (facts.isFirstSession) return { text: NOTE_TEMPLATES.first, source: 'template' };
  if (summary.shortened_to_minutes) return { text: NOTE_TEMPLATES.shortened, source: 'template' };
  return { text: NOTE_TEMPLATES.fallback, source: 'template' };
}
