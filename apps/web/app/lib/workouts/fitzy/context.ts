/**
 * Structured training context (docs/WORKOUTS_SPEC.md §8.2). Pure renderers: the service collects
 * `TrainingFacts` from the DB; the live eval builds them from fixtures, so the wording the model
 * sees is identical in both. Exercises appear by slug, plan entities by short refs (d1…, e1…)
 * that the server maps back — the model never handles UUIDs. Weights are in the user's unit.
 *
 * No imports from the Fitzy chat service (it imports ./chat-context, which imports this).
 */
import type { Equipment, Experience, Limitation, MuscleGroup, PrKind, TrainingGoal, VolumeStatus, WeightUnit } from '@/lib/workouts/types';

export interface TrainingFactsProfile {
  goal: TrainingGoal | null;
  experience: Experience | null;
  days_per_week: number | null;
  schedule_mode: 'rotation' | 'fixed';
  session_minutes: number | null;
  equipment_key: string;
  equipment: Equipment[];
  limitations: Limitation[];
  needs_clearance: boolean;
}

export interface TrainingFactsPlanExercise {
  ref: string;
  slug: string;
  main: boolean;
  target_sets: number;
  rep_min: number | null;
  rep_max: number | null;
  target_seconds: number | null;
}

export interface TrainingFactsPlan {
  name: string;
  template_key: string | null;
  week_number: number | null;
  block_weeks: number;
  next_day_ref: string | null;
  next_day_name: string | null;
  days: { ref: string; name: string; exercises: TrainingFactsPlanExercise[] }[];
}

export interface TrainingFactsTopSet {
  /** Display unit already applied. */
  weight: number | null;
  reps: number | null;
  seconds: number | null;
  effort: 'easy' | 'solid' | 'max' | null;
}

export interface TrainingFacts {
  today: string;
  unit: WeightUnit;
  profile: TrainingFactsProfile | null;
  plan: TrainingFactsPlan | null;
  /** Last 4 weeks. `planned` null without an active plan. */
  adherence: { done: number; planned: number | null; last_session: string | null } | null;
  /** Newest first, ≤ 3 sessions per lift. */
  main_lifts: { slug: string; sessions: TrainingFactsTopSet[] }[];
  stalled: { slug: string; sessions: number }[];
  /** Last 14 days, display unit. */
  prs: { slug: string; kind: PrKind; value: number }[];
  volume: { band: [number, number]; muscles: { muscle: MuscleGroup; hard_sets: number; status: VolumeStatus }[] } | null;
  /** Last 14 days: never any detail beyond exercise + date. */
  pain: { slug: string; date: string }[];
}

const num = (x: number) => String(Math.round(x * 100) / 100);

function targetText(e: TrainingFactsPlanExercise): string {
  if (e.target_seconds != null && e.rep_min == null) return `${e.target_sets} sets ${e.target_seconds}s`;
  const lo = e.rep_min ?? e.rep_max;
  const hi = e.rep_max ?? e.rep_min;
  return `${e.target_sets} sets ${lo === hi ? lo : `${lo}-${hi}`}`;
}

function topSetText(s: TrainingFactsTopSet): string {
  const head = s.seconds != null && s.reps == null ? `${s.seconds}s` : s.weight != null && s.weight > 0 ? `${num(s.weight)}x${s.reps ?? 0}` : `${s.reps ?? 0} reps`;
  return s.effort ? `${head} ${s.effort}` : head;
}

export function profileLine(p: TrainingFactsProfile): string {
  return (
    `profile: goal=${p.goal ?? 'unset'} experience=${p.experience ?? 'unset'} days_per_week=${p.days_per_week ?? 'unset'} ` +
    `schedule=${p.schedule_mode} session_minutes=${p.session_minutes ?? 'unset'}${p.needs_clearance ? ' needs_clearance=true (treat as beginner, be conservative)' : ''}`
  );
}

function planHeader(plan: TrainingFactsPlan): string {
  const tpl = plan.template_key ? ` (template ${plan.template_key})` : '';
  const week = plan.week_number != null ? `, week ${plan.week_number} of ${plan.block_weeks}` : '';
  const next = plan.next_day_ref ? `, next day ${plan.next_day_ref}` : '';
  return `active plan: "${plan.name}"${tpl}${week}${next}`;
}

function adherenceLine(a: NonNullable<TrainingFacts['adherence']>): string {
  const planned = a.planned != null ? `${a.done} of ${a.planned} planned sessions` : `${a.done} sessions`;
  return `adherence (last 4 weeks): ${planned}; last session ${a.last_session ?? 'none'}`;
}

function stalledLine(stalled: TrainingFacts['stalled']): string {
  return `stalled: ${stalled.length ? stalled.map((s) => `${s.slug} (${s.sessions} sessions without progress)`).join(', ') : 'none'}`;
}

/**
 * Full block for workout prompts (§8.2), ≤ ~1,000 tokens. `health: false` (AI consent rests only on
 * legacy chat evidence, whose copy never mentioned injury data) leaves out limitations and pain
 * flags; the server still filters every exercise by them, so plans stay safe (§17 2026-12-08).
 */
export function renderTrainingContext(f: TrainingFacts, opts: { health?: boolean } = {}): string {
  const health = opts.health !== false;
  const out: string[] = [`TRAINING CONTEXT (${f.today}, units: ${f.unit})`];
  if (!f.profile) out.push('profile: none yet');
  else {
    out.push(profileLine(f.profile));
    out.push(`equipment(${f.profile.equipment_key}): ${f.profile.equipment.join(', ') || 'bodyweight'}`);
    if (health) out.push(`limitations: ${f.profile.limitations.join(', ') || 'none'}`);
  }
  if (f.plan) {
    out.push(planHeader(f.plan));
    for (const d of f.plan.days) {
      const list = d.exercises.map((e) => `${e.ref} ${e.slug}${e.main ? ' main' : ''} ${targetText(e)}`).join(' | ');
      out.push(`  ${d.ref} "${d.name}": ${list}`);
    }
  } else out.push('active plan: none');
  if (f.adherence) out.push(adherenceLine(f.adherence));
  if (f.main_lifts.length) {
    out.push(`main lifts (last 3 sessions: top set, effort): ${f.main_lifts.map((m) => `${m.slug} ${m.sessions.map(topSetText).join(' | ')}`).join(' ; ')}`);
  }
  out.push(stalledLine(f.stalled));
  out.push(`recent PRs (14 days): ${f.prs.length ? f.prs.map((p) => `${p.slug} ${p.kind} ${num(p.value)}`).join(', ') : 'none'}`);
  if (f.volume) {
    const label = (s: VolumeStatus) => (s === 'in_band' ? 'ok' : s);
    out.push(
      `weekly hard sets vs band ${f.volume.band[0]}-${f.volume.band[1]} (last week): ${f.volume.muscles.map((m) => `${m.muscle} ${num(m.hard_sets)} ${label(m.status)}`).join(', ')}`
    );
  }
  if (health) out.push(`pain flags (14 days): ${f.pain.length ? f.pain.map((p) => `pain flagged on ${p.slug} on ${p.date}`).join('; ') : 'none'}`);
  return out.join('\n');
}

/**
 * Compact 4-line version for the Fitzy chat grounding (§8.2): profile, plan + next day,
 * adherence, stalled lifts. null without a training profile.
 */
export function renderChatTrainingLines(f: Pick<TrainingFacts, 'profile' | 'plan' | 'adherence' | 'stalled'>): string | null {
  if (!f.profile) return null;
  const lines = [`Training ${profileLine(f.profile)}`];
  lines.push(
    f.plan
      ? `Training ${planHeader({ ...f.plan, next_day_ref: null })}${f.plan.next_day_name ? `; next workout "${f.plan.next_day_name}"` : ''}`
      : 'Training plan: none yet (they can get one in the Workouts tab).'
  );
  lines.push(`Training ${f.adherence ? adherenceLine(f.adherence) : 'adherence: no sessions yet'}`);
  lines.push(`Training ${stalledLine(f.stalled)}`);
  return lines.join('\n');
}
