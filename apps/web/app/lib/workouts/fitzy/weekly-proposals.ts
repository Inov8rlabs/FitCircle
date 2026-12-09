/**
 * Weekly proposals (docs/WORKOUTS_SPEC.md §6.11), deterministic and pure. Rule-based candidates in
 * priority order P1–P6; titles and rationales are the §6.13 templates (numbers from the engine);
 * no LLM. The weekly cron (Pro `workouts_progression`, active plan) stores the result as pending
 * `fitzy_training_proposals` rows (source `weekly_recap`).
 */
import { daysBetween, rankSubstitutes, volumeBand, type MuscleGroup, type MuscleTotals } from '@/lib/workouts/engine';
import { engineCatalog, toEngineExercise, type GlobalCatalog } from '@/lib/workouts/services/library-service';
import { dayEstimatedMinutes, type PlanBuild, type PlanBuildExercise } from '@/lib/workouts/services/plans-build';
import { WEEKLY_PROPOSALS_MAX_PENDING, type ExerciseRow, type ProposalKind, type ProposalOp } from '@/lib/workouts/types';

import { buildToWrite, restFor } from './ops';
import { fallbackBuild, repRangeFor, rirFor, type FitzyPlanCtx } from './plan-draft';
import { effectiveExperience, exerciseErrors } from './validator';

export interface ProgressFacts {
  stall_count: number;
  top_of_range_streak: number;
  last_deload_at: string | null;
}

export interface WeeklyInputs {
  build: PlanBuild; // with ids
  plan: { week_number: number | null; block_weeks: number };
  ctx: FitzyPlanCtx;
  catalog: GlobalCatalog;
  /** Per exercise id (max over rep schemes). */
  progress: ReadonlyMap<string, ProgressFacts>;
  adherence: { thisWeek: { done: number; planned: number }; lastWeek: { done: number; planned: number } };
  volume: { thisWeek: MuscleTotals; lastWeek: MuscleTotals; planned: MuscleTotals };
  /** Local date the cron runs (Sunday of `weekOf`). */
  today: string;
  nextMonday: string;
  /** `${kind}:${target}` keys declined in the last 21 days or already pending. */
  blocked: ReadonlySet<string>;
  pendingCount: number;
}

export interface WeeklyCandidate {
  kind: ProposalKind;
  target: string;
  title: string;
  rationale: string;
  ops: ProposalOp[];
}

/** Muscles P4 looks at (minor muscles are always "under" and would spam). */
export const P4_MUSCLES: readonly MuscleGroup[] = ['chest', 'quads', 'hamstrings', 'glutes', 'lats', 'upper_back'];

const MUSCLE_LABEL = (m: string) => m.replace(/_/g, ' ');
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const fmt = (x: number) => String(Math.round(x * 10) / 10);
const clip = (s: string, n: number) => ([...s].length <= n ? s : [...s].slice(0, n - 1).join('') + '…');

export const candidateKey = (c: Pick<WeeklyCandidate, 'kind' | 'target'>) => `${c.kind}:${c.target}`;

function allExercises(build: PlanBuild) {
  return build.days.flatMap((d) => d.exercises.map((e) => ({ day: d, e })));
}

function inPlan(build: PlanBuild, exerciseId: string) {
  return build.days.some((d) => d.exercises.some((e) => e.exercise.id === exerciseId));
}

function firstSubstitute(e: PlanBuildExercise, inputs: WeeklyInputs, opts: { sameGroupOnly?: boolean } = {}): ExerciseRow | null {
  const ranked = rankSubstitutes({
    exercise: toEngineExercise(e.exercise),
    catalog: engineCatalog(inputs.catalog),
    user: { equipment: inputs.ctx.equipment, limitations: inputs.ctx.limitations, experience: effectiveExperience(inputs.ctx) },
    reason: 'preference',
  });
  for (const r of ranked) {
    if (!r.available || r.contraindicated) continue;
    if (opts.sameGroupOnly && r.rank_reason !== 'same_group') continue;
    const row = inputs.catalog.byId.get(r.exercise.id);
    if (!row || inPlan(inputs.build, row.id) || exerciseErrors({ exercise: row }, inputs.ctx).length) continue;
    return row;
  }
  return null;
}

export function weeklyCandidates(inputs: WeeklyInputs): WeeklyCandidate[] {
  const out: WeeklyCandidate[] = [];
  const all = allExercises(inputs.build);
  const prog = (id: string) => inputs.progress.get(id) ?? { stall_count: 0, top_of_range_streak: 0, last_deload_at: null };

  // P1 — ≥ 2 main lifts stalled ≥ 2 → deload week.
  const stalledMains = all.filter((x) => x.e.is_main && prog(x.e.exercise.id).stall_count >= 2);
  const stalledMainNames = [...new Set(stalledMains.map((x) => x.e.exercise.name))];
  if (stalledMainNames.length >= 2) {
    out.push({
      kind: 'deload_week',
      target: 'plan',
      title: 'Take a lighter week',
      rationale: `${stalledMainNames[0]} and ${stalledMainNames[1]} have stalled. A lighter week helps you come back stronger.`,
      ops: [{ op: 'deload_week', week_of: inputs.nextMonday }],
    });
  }

  // P2 — adherence < 60 % two weeks running, days_per_week ≥ 3 → reduce days.
  const n = inputs.ctx.days_per_week ?? 0;
  const { thisWeek, lastWeek } = inputs.adherence;
  const low = (w: { done: number; planned: number }) => w.planned > 0 && w.done / w.planned < 0.6;
  if (n >= 3 && low(thisWeek) && low(lastWeek)) {
    const fb = fallbackBuild(inputs.catalog, { ...inputs.ctx, days_per_week: n - 1, weekdays: [] });
    if (fb.build.days.some((d) => d.exercises.length)) {
      out.push({
        kind: 'reduce_days',
        target: 'plan',
        title: `Switch to a ${n - 1}-day plan?`,
        rationale: `You trained ${thisWeek.done + lastWeek.done} of ${thisWeek.planned + lastWeek.planned} days for two weeks. A plan that fits your week beats a perfect one.`,
        ops: [{ op: 'replace_plan', plan: buildToWrite({ ...fb.build, source: 'template', template_key: fb.key }, { activate: true }), activate: true, archive_current: false }],
      });
    }
  }

  // P3 — stall ≥ 3 after a stall deload in the last 6 weeks → swap.
  for (const { e } of all) {
    const p = prog(e.exercise.id);
    if (!e.id || p.stall_count < 3 || !p.last_deload_at || daysBetween(p.last_deload_at, inputs.today) > 42) continue;
    const to = firstSubstitute(e, inputs);
    if (!to) continue;
    out.push({
      kind: 'swap_exercise',
      target: e.id,
      title: `Try ${to.name} instead of ${e.exercise.name}`,
      rationale: `${e.exercise.name} has stalled even after a reset. A similar move can restart progress.`,
      ops: [{ op: 'swap_exercise', plan_exercise_id: e.id, from_exercise_id: e.exercise.id, to_exercise_id: to.id }],
    });
    break;
  }

  // P4 — a major muscle under band two weeks running (actual and planned) → add sets / an exercise.
  if (inputs.ctx.goal !== 'build_habit') {
    const band = volumeBand(effectiveExperience(inputs.ctx));
    const under = P4_MUSCLES.filter(
      (m) => (inputs.volume.thisWeek[m] ?? 0) < band.min && (inputs.volume.lastWeek[m] ?? 0) < band.min && (inputs.volume.planned[m] ?? 0) < band.min
    ).sort((a, b) => (inputs.volume.thisWeek[a] ?? 0) - (inputs.volume.thisWeek[b] ?? 0));
    for (const m of under) {
      const rationale = `${cap(MUSCLE_LABEL(m))} got ${fmt(inputs.volume.thisWeek[m] ?? 0)} hard sets last week; your range is ${band.min} to ${band.max}.`;
      const dayMinutes = new Map(inputs.build.days.map((d) => [d, dayEstimatedMinutes(d.exercises)]));
      const owners = all
        .filter((x) => x.e.id && (x.e.exercise.primary_muscle_groups ?? []).includes(m) && x.e.target_sets + 2 <= 10)
        .sort((a, b) => a.e.target_sets - b.e.target_sets || dayMinutes.get(a.day)! - dayMinutes.get(b.day)!);
      if (owners.length) {
        const { day, e } = owners[0];
        out.push({ kind: 'add_sets', target: m, title: `Add 2 sets of ${e.exercise.name} on ${day.name}`, rationale, ops: [{ op: 'add_sets', plan_exercise_id: e.id!, delta: 2 }] });
        break;
      }
      const pool = (inputs.catalog.hasCore ? inputs.catalog.rows.filter((r) => r.is_core) : inputs.catalog.rows)
        .filter((r) => (r.primary_muscle_groups ?? []).includes(m) && r.tracking_type !== 'distance_duration' && !inPlan(inputs.build, r.id) && exerciseErrors({ exercise: r }, inputs.ctx).length === 0)
        .sort((a, b) => Number(b.mechanic === 'isolation') - Number(a.mechanic === 'isolation') || a.sort_rank - b.sort_rank);
      const days = inputs.build.days.filter((d) => d.id).sort((a, b) => dayMinutes.get(a)! - dayMinutes.get(b)!);
      if (pool.length && days.length) {
        const row = pool[0];
        const day = days[0];
        const timed = row.tracking_type === 'duration';
        const [lo, hi] = repRangeFor(row, 'hypertrophy');
        out.push({
          kind: 'add_exercise',
          target: m,
          title: `Add ${row.name} on ${day.name}`,
          rationale,
          ops: [
            {
              op: 'add_exercise',
              plan_day_id: day.id!,
              position: day.exercises.length,
              exercise_id: row.id,
              target_sets: 2,
              rep_min: timed ? null : lo,
              rep_max: timed ? null : hi,
              target_seconds: timed ? 30 : null,
              target_rir: rirFor(row, 'hypertrophy', inputs.ctx),
              rest_seconds: restFor(row, false, timed ? null : hi),
              progression_rule: timed ? 'duration' : row.tracking_type === 'reps_only' ? 'reps' : row.tracking_type === 'assisted' ? 'assisted' : 'double',
              is_main: false,
              superset_group: null,
            },
          ],
        });
        break;
      }
    }
  }

  // P5 — reps / duration exercise topped out twice with a harder variation → harder variation.
  for (const { e } of all) {
    if (!e.id || (e.progression_rule !== 'reps' && e.progression_rule !== 'duration')) continue;
    if (prog(e.exercise.id).top_of_range_streak < 2) continue;
    const harder = (e.exercise.variations?.harder ?? [])
      .map((s) => inputs.catalog.bySlug.get(s))
      .find((r): r is ExerciseRow => !!r && !inPlan(inputs.build, r.id) && exerciseErrors({ exercise: r }, inputs.ctx).length === 0);
    if (!harder) continue;
    out.push({
      kind: 'harder_variation',
      target: e.id,
      title: `Ready for ${harder.name}?`,
      rationale: `You've mastered ${e.exercise.name}. ${harder.name} keeps you progressing.`,
      ops: [{ op: 'swap_exercise', plan_exercise_id: e.id, from_exercise_id: e.exercise.id, to_exercise_id: harder.id }],
    });
    break;
  }

  // P6 — block complete → rotate accessories, restart the block next Monday.
  if (inputs.plan.week_number != null && inputs.plan.week_number > inputs.plan.block_weeks) {
    const ops: ProposalOp[] = [];
    for (const { e } of all) {
      if (e.is_main || !e.id) continue;
      const to = firstSubstitute(e, inputs, { sameGroupOnly: true });
      if (to && !ops.some((o) => o.op === 'swap_exercise' && o.to_exercise_id === to.id)) {
        ops.push({ op: 'swap_exercise', plan_exercise_id: e.id, from_exercise_id: e.exercise.id, to_exercise_id: to.id });
      }
    }
    ops.push({ op: 'set_started_on', date: inputs.nextMonday });
    out.push({ kind: 'new_block', target: 'plan', title: 'Start a new block', rationale: 'Block complete. Main lifts stay; accessories rotate to keep things fresh.', ops });
  }

  const room = Math.max(0, WEEKLY_PROPOSALS_MAX_PENDING - inputs.pendingCount);
  return out
    .filter((c) => !inputs.blocked.has(candidateKey(c)))
    .slice(0, room)
    .map((c) => ({ ...c, title: clip(c.title, 80), rationale: clip(c.rationale, 280) }));
}
