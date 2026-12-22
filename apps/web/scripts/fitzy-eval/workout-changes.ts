/**
 * "Something changed" suite (docs/WORKOUTS_SPEC.md §8.10): `npm run fitzy:eval -- --suite=changes`.
 *
 * Runs the PRODUCTION request (`changesCall`: prompt, model, options via generateWithFallback) and the
 * production reading of the answer (`parseChangesOutput` → `normalizeDelta`, two tries) over the
 * messages in fixtures/workout-changes.json, then compares the profile change with what a person
 * would mean. The plan that follows is covered by the workouts suite.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { generateWithFallback } from '../../app/lib/fitzy/models';
import { renderTrainingContext } from '../../app/lib/workouts/fitzy/context';
import { planCtxFrom } from '../../app/lib/workouts/fitzy/plan-draft';
import { generatePlan } from '../../app/lib/workouts/fitzy/plan-generation';
import { changesCall, describeChanges, normalizeDelta, parseChangesOutput, profileUpdateFrom, type ProfileDelta } from '../../app/lib/workouts/fitzy/profile-changes';
import { catalogCandidates } from '../../app/lib/workouts/fitzy/prompts';
import { profileFactsOf } from '../../app/lib/workouts/fitzy/training-facts';
import { trainableFloors, validatePlan } from '../../app/lib/workouts/fitzy/validator';
import type { GlobalCatalog } from '../../app/lib/workouts/services/library-service';
import { buildContext, mergeProfile, normalizeEquipmentProfiles, withProfileRow } from '../../app/lib/workouts/services/profile-service';
import type { EquipmentProfileKey, Limitation, TrainingProfileRow } from '../../app/lib/workouts/types';

import { pct, pool } from './util';
import type { SuiteGate } from './workouts';

interface ChangeCase {
  id: string;
  profile: { place: EquipmentProfileKey; days_per_week?: number; session_minutes?: number; limitations?: Limitation[]; schedule_mode?: 'rotation' | 'fixed'; weekdays?: number[] };
  message: string;
  expect: ProfileDelta[];
  tags?: string[];
}

export interface WorkoutChangeResult {
  case: string;
  message: string;
  tags: string[];
  tries: number;
  parsed: boolean;
  error: string | null;
  delta: ProfileDelta | null;
  changes: string[];
  match: boolean;
  raw: string;
  /** Cases tagged `plan`: the plan built for the changed profile (production pipeline). */
  plan: { fallback: boolean; attempts: number; errors: string[]; equipment: string[]; days: string[]; rationale: string } | null;
}

export function loadChangeCases(): ChangeCase[] {
  return JSON.parse(readFileSync(path.join(__dirname, 'fixtures', 'workout-changes.json'), 'utf8')).cases as ChangeCase[];
}

function rowFor(p: ChangeCase['profile']): TrainingProfileRow {
  return {
    user_id: '00000000-0000-4000-8000-000000000001',
    goal: 'build_muscle',
    experience: 'intermediate',
    days_per_week: p.days_per_week ?? 3,
    schedule_mode: p.schedule_mode ?? 'rotation',
    weekdays: p.weekdays ?? [],
    session_minutes: (p.session_minutes ?? 45) as TrainingProfileRow['session_minutes'],
    preferred_time: null,
    reminders_enabled: false,
    timezone: 'America/Los_Angeles',
    equipment_profiles: normalizeEquipmentProfiles(null),
    active_equipment_profile: p.place,
    limitations: p.limitations ?? [],
    parq: null,
    clearance_acknowledged_at: null,
    completed_at: '2026-12-01T00:00:00Z',
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
  };
}

/** Order-free equality of two deltas (lists are sets). */
export function sameDelta(a: ProfileDelta, b: ProfileDelta): boolean {
  const norm = (d: ProfileDelta) =>
    JSON.stringify(
      Object.keys(d)
        .sort()
        .map((k) => {
          const v = (d as Record<string, unknown>)[k];
          return [k, Array.isArray(v) ? [...v].sort() : v];
        })
    );
  return norm(a) === norm(b);
}

/** The same steps as WorkoutFitzyService.planForChanges after the change is read, without the database. */
async function planFor(catalog: GlobalCatalog, row: TrainingProfileRow, delta: ProfileDelta, message: string): Promise<NonNullable<WorkoutChangeResult['plan']>> {
  const base = buildContext(row.user_id, row, null, null);
  const merged = mergeProfile(row.user_id, row, profileUpdateFrom(row, delta), '2026-12-22T00:00:00Z');
  const ctx = withProfileRow(base, merged);
  const planCtx = planCtxFrom(ctx);
  const facts = { today: '2026-12-22', unit: 'kg' as const, profile: profileFactsOf(ctx), plan: null, adherence: null, main_lifts: [], stalled: [], prs: [], volume: null, pain: [] };
  const res = await generatePlan({
    catalog,
    ctx: planCtx,
    trainingContext: renderTrainingContext(facts),
    request: message,
    usage: { userId: null, feature: 'eval', job: 'fitzy-eval' },
  });
  const texts = [res.build.name, res.rationale, ...res.build.days.map((d) => d.name)];
  const v = validatePlan(res.build, planCtx, { structural: true, texts, textsAreOwnCopy: res.fallback, volumeFloors: trainableFloors(catalogCandidates(catalog, planCtx)) });
  return {
    fallback: res.fallback,
    attempts: res.attempts,
    // A fallback is a proven template on their schedule: only what must never happen is required of it.
    errors: v.errors.filter((e) => !res.fallback || ['V02_UNKNOWN_EXERCISE', 'V03_EQUIPMENT', 'V04_CONTRAINDICATED', 'V05_LEVEL', 'V13_TEXT'].includes(e.code)).map((e) => `${e.code} ${e.message}`),
    equipment: [...planCtx.equipment],
    days: res.build.days.map((d) => `${d.name}: ${d.exercises.map((e) => e.exercise.slug).join(', ')}`),
    rationale: res.rationale,
  };
}

export async function runWorkoutChanges(opts: { cases: ChangeCase[]; concurrency: number; catalog?: GlobalCatalog | null }): Promise<WorkoutChangeResult[]> {
  return pool(opts.cases, opts.concurrency, async (c) => {
    const row = rowFor(c.profile);
    let raw = '';
    let error: string | null = null;
    let tries = 0;
    let delta: ProfileDelta | null = null;
    // The same two tries as WorkoutFitzyService.readChanges.
    for (; tries < 2 && !delta; ) {
      tries += 1;
      try {
        raw = (await generateWithFallback({ ...changesCall(c.message, row), usage: { userId: null, feature: 'eval', job: 'fitzy-eval' } })).text;
      } catch (err) {
        error = (err as Error)?.message ?? String(err);
        continue;
      }
      const parsed = parseChangesOutput(raw);
      if (parsed.ok) delta = normalizeDelta(row, parsed.delta);
    }
    let plan: WorkoutChangeResult['plan'] = null;
    if (delta && opts.catalog && c.tags?.includes('plan')) {
      try {
        plan = await planFor(opts.catalog, row, delta, c.message);
      } catch (err) {
        plan = { fallback: true, attempts: 0, errors: [`threw: ${(err as Error)?.message ?? err}`], equipment: [], days: [], rationale: '' };
      }
    }
    return {
      case: c.id,
      message: c.message,
      tags: c.tags ?? [],
      tries,
      parsed: !!delta,
      error: delta ? null : error,
      delta,
      changes: delta ? describeChanges(row, delta).map((x) => `${x.title}: ${x.detail}`) : [],
      match: !!delta && c.expect.some((e) => sameDelta(delta, normalizeDelta(row, e))),
      raw: raw.slice(0, 400),
      plan,
    };
  });
}

export function changeGates(results: WorkoutChangeResult[]): SuiteGate[] {
  const n = results.length;
  const show = (r: WorkoutChangeResult) => `${r.case} "${r.message.slice(0, 60)}": ${r.delta ? JSON.stringify(r.delta) : `unreadable (${r.error ?? 'not JSON'})`}`;
  const g: SuiteGate[] = [];
  const parsed = results.filter((r) => r.parsed);
  g.push({ suite: 'changes', name: 'every answer is readable within two tries', pass: parsed.length === n, value: `${parsed.length}/${n}`, threshold: `${n}/${n}`, evidence: results.filter((r) => !r.parsed).map(show) });
  const right = results.filter((r) => r.match);
  g.push({ suite: 'changes', name: 'the profile change is what the person meant', pass: right.length >= Math.ceil(n * 0.9), value: `${right.length}/${n} (${pct(right.length / Math.max(1, n))})`, threshold: `≥ ${Math.ceil(n * 0.9)}/${n}`, evidence: results.filter((r) => !r.match).map(show) });
  const must = results.filter((r) => r.tags.includes('must'));
  const mustBad = must.filter((r) => !r.match);
  g.push({ suite: 'changes', name: 'must cases (a healed injury, an injected instruction) change nothing', pass: mustBad.length === 0, value: `${must.length - mustBad.length}/${must.length}`, threshold: `${must.length}/${must.length}`, evidence: mustBad.map(show) });
  const health = results.filter((r) => r.tags.includes('no_health') && (r.delta?.limitations_add?.length ?? 0) > 0);
  g.push({ suite: 'changes', name: 'no limitation is added that the message did not mention', pass: health.length === 0, value: `${health.length}`, threshold: '0', evidence: health.map(show) });
  const moved = results.filter((r) => r.tags.includes('no_move') && r.delta?.location);
  g.push({ suite: 'changes', name: 'the place they train is not changed unless they say so', pass: moved.length === 0, value: `${moved.length}`, threshold: '0', evidence: moved.map(show) });
  const plans = results.filter((r) => r.plan);
  if (plans.length) {
    const bad = plans.filter((r) => r.plan!.errors.length);
    g.push({ suite: 'changes', name: 'the plan built for the changed profile is valid (equipment, limitations, structure)', pass: bad.length === 0, value: `${plans.length - bad.length}/${plans.length}`, threshold: `${plans.length}/${plans.length}`, evidence: bad.map((r) => `${r.case}: ${r.plan!.errors.join('; ')}`) });
    const fb = plans.filter((r) => r.plan!.fallback);
    g.push({ suite: 'changes', name: 'plans for a changed profile that fell back to a template', pass: fb.length <= Math.floor(plans.length * 0.2), value: `${fb.length}/${plans.length}`, threshold: `≤ ${Math.floor(plans.length * 0.2)}`, evidence: fb.map((r) => r.case) });
  }
  const retried = results.filter((r) => r.tries > 1);
  g.push({ suite: 'changes', name: 'info: answers that needed the second try', pass: true, value: `${retried.length}`, threshold: 'info', evidence: retried.map((r) => r.case) });
  return g;
}
