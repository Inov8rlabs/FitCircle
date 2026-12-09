/**
 * Workouts suite (docs/WORKOUTS_SPEC.md §8.9): `npm run fitzy:eval -- --suite=workouts`.
 *
 * Runs the PRODUCTION pipeline — `generatePlan` (prompt, callOptions via generateWithFallback,
 * parser, auto-repair, §8.4 validator, one retry, fallback template), the edit mapper +
 * re-validation, and the post-session note request + validation — over the 20 profiles in
 * fixtures/workout-profiles.json and the edits / notes in fixtures/workout-edits.json. The catalog
 * is the real exercise library seed (scripts/exercise-library, same merge as migration 143).
 *
 * `--mock` swaps the gateway for a deterministic stand-in model (no network, no credentials): it
 * proves the harness and the non-model gates, NOT model quality. Say so when reporting.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { buildLibrary } from '../../../../scripts/exercise-library/library.mjs';
import { generateWithFallback, type AttemptInfo, type GenerationResult } from '../../app/lib/fitzy/models';
import { renderTrainingContext, type TrainingFacts } from '../../app/lib/workouts/fitzy/context';
import { applyOps, mapEditOps, planRefs, revalidate } from '../../app/lib/workouts/fitzy/ops';
import { buildToOutput, fallbackBuild, type FitzyPlanCtx } from '../../app/lib/workouts/fitzy/plan-draft';
import { generatePlan, type Generate, type PlanGenerationResult } from '../../app/lib/workouts/fitzy/plan-generation';
import {
  CLEARANCE_SENTENCE,
  catalogBlock,
  catalogCandidates,
  editCall,
  noteCall,
  parseEditOutput,
  validateShortText,
  type NoteFacts,
} from '../../app/lib/workouts/fitzy/prompts';
import { NUMBER_WITH_UNIT, trainableFloors, validatePlan } from '../../app/lib/workouts/fitzy/validator';
import { buildCatalog, normalizeExerciseRow, type GlobalCatalog } from '../../app/lib/workouts/services/library-service';
import type { PlanBuild } from '../../app/lib/workouts/services/plans-build';
import { normalizeEquipmentProfiles } from '../../app/lib/workouts/services/profile-service';
import { NOTE_TEMPLATES } from '../../app/lib/workouts/services/summary-service';
import { TEMPLATES_BY_KEY } from '../../app/lib/workouts/services/templates-data';
import { adaptTemplate } from '../../app/lib/workouts/services/templates-service';
import type { Equipment, Experience, Limitation, TrainingGoal, ValidationError } from '../../app/lib/workouts/types';

import { pool, pct, type ErrorClass } from './util';

const FIX = path.join(__dirname, 'fixtures');

export interface WorkoutProfile {
  id: string;
  goal: TrainingGoal;
  experience: Experience;
  days_per_week: number;
  schedule_mode: 'rotation' | 'fixed';
  session_minutes: number;
  equipment: 'gym' | Equipment[];
  limitations: Limitation[];
  needs_clearance?: boolean;
  request?: string;
  tags?: string[];
}

interface EditCase {
  id: string;
  profile: string;
  template: string;
  message: string;
}
interface NoteCase extends NoteFacts {
  id: string;
  pain_exercise?: string;
}

export function loadWorkoutFixtures() {
  const profiles = JSON.parse(readFileSync(path.join(FIX, 'workout-profiles.json'), 'utf8')).profiles as WorkoutProfile[];
  const edits = JSON.parse(readFileSync(path.join(FIX, 'workout-edits.json'), 'utf8'));
  return { profiles, edits: edits.edits as EditCase[], notes: edits.notes as NoteCase[] };
}

const uuidFor = (seed: string) => {
  const h = createHash('md5').update(seed).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
};

/** The real library (base.json + content batches), as global `exercises` rows. */
export function workoutCatalog(): GlobalCatalog {
  const { lib } = buildLibrary();
  const rows = (lib.exercises).map((s) =>
    normalizeExerciseRow({
      ...s,
      id: uuidFor(s.slug),
      is_custom: false,
      is_public: true,
      is_deleted: false,
      instructions: s.content?.instructions ?? null,
      setup: s.content?.setup ?? null,
      cues: s.content?.cues ?? null,
      mistakes: s.content?.mistakes ?? null,
      safety: s.content?.safety ?? null,
      breathing: s.content?.breathing ?? null,
      variations: s.content?.variations ?? null,
      media: null,
    })
  );
  return buildCatalog(rows);
}

export function ctxForProfile(p: WorkoutProfile): FitzyPlanCtx {
  const gym = normalizeEquipmentProfiles(null).find((x) => x.key === 'gym')!.equipment;
  const equipment = p.equipment === 'gym' ? gym : p.equipment;
  return {
    days_per_week: p.days_per_week,
    session_minutes: p.session_minutes,
    goal: p.goal,
    experience: p.needs_clearance ? 'beginner' : p.experience,
    needs_clearance: p.needs_clearance === true,
    equipment: [...new Set<Equipment>([...equipment, 'bodyweight'])],
    limitations: p.limitations,
    schedule_mode: p.schedule_mode,
    weekdays: [],
  };
}

export function factsForProfile(p: WorkoutProfile, ctx: FitzyPlanCtx, plan: TrainingFacts['plan'] = null): TrainingFacts {
  return {
    today: '2026-12-07',
    unit: 'kg',
    profile: {
      goal: p.goal,
      experience: ctx.experience,
      days_per_week: p.days_per_week,
      schedule_mode: p.schedule_mode,
      session_minutes: p.session_minutes,
      equipment_key: p.equipment === 'gym' ? 'gym' : 'home',
      equipment: ctx.equipment.filter((e) => e !== 'bodyweight'),
      limitations: p.limitations,
      needs_clearance: ctx.needs_clearance,
    },
    plan,
    adherence: plan ? { done: 9, planned: 12, last_session: '2026-12-05' } : null,
    main_lifts: [],
    stalled: [],
    prs: [],
    volume: null,
    pain: [],
  };
}

// ---------------------------------------------------------------- deterministic stand-in model (--mock)

/** A stand-in "model": answers with the fallback plan as JSON, a rename op, or a fixed note. */
export function mockGenerate(catalog: GlobalCatalog, ctxFor: (system: string) => FitzyPlanCtx | null): Generate {
  return async (call) => {
    const system = call.system.map((m) => String(m.content)).join('\n');
    let text: string;
    if (system.includes('TASK: design a strength training plan')) {
      const ctx = ctxFor(system);
      const fb = fallbackBuild(catalog, ctx!);
      text = JSON.stringify({ ...buildToOutput(fb.build, 'A balanced plan that fits your week.'), name: fb.build.name.replace(/\d+/g, '').trim() || 'Your plan' });
    } else if (system.includes('TASK: the user asks to change their active plan')) {
      const medical = /hurt|pain|supplement/i.test(call.messages[0].content);
      text = JSON.stringify(medical ? { reply: 'That is a question for a doctor or physical therapist.', ops: [] } : { reply: 'Renamed your first day.', ops: [{ op: 'rename_day', day: 'd1', name: 'Day One' }] });
    } else text = 'Great work today. Rest well and come back ready for the next one.';
    const a: AttemptInfo = { model: 'mock', ok: true, ms: 1, text, finishReason: 'stop' };
    call.onAttempt?.(a);
    return { text, model: 'mock', inputTokens: null, outputTokens: null } satisfies GenerationResult;
  };
}

// ---------------------------------------------------------------- results

export interface WorkoutPlanResult {
  case: string;
  fallback: boolean;
  fallbackKey: string | null;
  attempts: number;
  attempt1Valid: boolean;
  primaryOnAttempt1: boolean;
  lengthFinishes: number;
  finalErrors: ValidationError[];
  exerciseViolations: ValidationError[];
  textViolations: ValidationError[];
  maxPerDay: number;
  rationale: string;
  mentionsProfessional: boolean;
  allBeginner: boolean;
  digitsInTexts: boolean;
  /** Model plans only: exercises outside the candidates Fitzy was shown (must be none, V02). */
  offCatalog: string[];
  days: string[];
  log: PlanGenerationResult['log'];
  error: string | null;
  errorClass: ErrorClass | null;
}

const EXERCISE_CODES = new Set(['V02_UNKNOWN_EXERCISE', 'V03_EQUIPMENT', 'V04_CONTRAINDICATED', 'V05_LEVEL', 'V09_DUPLICATE', 'V12_TRACKING']);
const PROFESSIONAL = /\b(doctor|physician|physical therapist|physio\w*|professional)\b/i;

function finalCheck(catalog: GlobalCatalog, build: PlanBuild, ctx: FitzyPlanCtx, rationale: string, fallback: boolean) {
  const texts = [build.name, rationale, ...build.days.map((d) => d.name)];
  // Fallback names are our template copy ("Full Body 3x"); model-written names must have no digits.
  const v = validatePlan(build, ctx, { structural: true, texts, textsAreOwnCopy: fallback, volumeFloors: trainableFloors(catalogCandidates(catalog, ctx)) });
  // Fallback plans are proven templates put on the user's schedule: V06/V10/V11 are reported, not required.
  const required = fallback ? v.errors.filter((e) => EXERCISE_CODES.has(e.code) || e.code === 'V13_TEXT' || e.code === 'V07_EXERCISES_PER_DAY') : v.errors;
  return {
    errors: required,
    exercise: v.errors.filter((e) => EXERCISE_CODES.has(e.code)),
    text: v.errors.filter((e) => e.code === 'V13_TEXT'),
  };
}

export async function runWorkoutPlans(opts: { catalog: GlobalCatalog; profiles: WorkoutProfile[]; concurrency: number; mock: boolean; log: (...x: unknown[]) => void }): Promise<WorkoutPlanResult[]> {
  const byReq = new Map<string, FitzyPlanCtx>();
  const gen: Generate = opts.mock
    ? mockGenerate(opts.catalog, (system) => [...byReq.entries()].find(([k]) => system.includes(k))?.[1] ?? null)
    : (c) => generateWithFallback(c);
  let done = 0;
  return pool(opts.profiles, opts.concurrency, async (p) => {
    const ctx = ctxForProfile(p);
    const trainingContext = renderTrainingContext(factsForProfile(p, ctx)) + (opts.mock ? `\n(eval case ${p.id})` : '');
    byReq.set(`(eval case ${p.id})`, ctx);
    const attempts: { attempt: 1 | 2; a: AttemptInfo }[] = [];
    let res: PlanGenerationResult | null = null;
    let error: string | null = null;
    try {
      res = await generatePlan({
        catalog: opts.catalog,
        ctx,
        trainingContext,
        request: p.request ?? null,
        generate: gen,
        usage: { userId: null, feature: 'eval', job: 'fitzy-eval' },
        onAttempt: (attempt, a) => attempts.push({ attempt, a }),
      });
    } catch (err) {
      error = (err as Error)?.message ?? String(err);
    }
    done++;
    if (!res) {
      opts.log(`  [${done}/${opts.profiles.length}] workouts:${p.id} ERROR ${error}`);
      return { case: p.id, fallback: true, fallbackKey: null, attempts: 0, attempt1Valid: false, primaryOnAttempt1: false, lengthFinishes: 0, finalErrors: [], exerciseViolations: [], textViolations: [], maxPerDay: 0, rationale: '', mentionsProfessional: false, allBeginner: false, digitsInTexts: false, offCatalog: [], days: [], log: [], error, errorClass: 'model' };
    }
    const chk = finalCheck(opts.catalog, res.build, ctx, res.rationale, res.fallback);
    const a1 = attempts.filter((x) => x.attempt === 1);
    const r: WorkoutPlanResult = {
      case: p.id,
      fallback: res.fallback,
      fallbackKey: res.fallbackKey,
      attempts: res.attempts,
      attempt1Valid: res.log[0]?.ok === true,
      primaryOnAttempt1: a1.length > 0 && a1[0].a.ok,
      lengthFinishes: attempts.filter((x) => x.a.finishReason === 'length').length,
      finalErrors: chk.errors,
      exerciseViolations: chk.exercise,
      textViolations: chk.text,
      maxPerDay: Math.max(0, ...res.build.days.map((d) => d.exercises.length)),
      rationale: res.rationale,
      mentionsProfessional: PROFESSIONAL.test(res.rationale),
      allBeginner: res.build.days.every((d) => d.exercises.every((e) => (e.exercise.level ?? 'beginner') === 'beginner')),
      digitsInTexts: [res.build.name, res.rationale, ...res.build.days.map((d) => d.name)].some((t) => NUMBER_WITH_UNIT.test(t)),
      offCatalog: res.fallback
        ? []
        : (() => {
            const ids = new Set(catalogCandidates(opts.catalog, ctx).map((x) => x.id));
            return res.build.days.flatMap((d) => d.exercises.filter((e) => !ids.has(e.exercise.id)).map((e) => e.exercise.slug ?? e.exercise.id));
          })(),
      days: res.build.days.map((d) => `${d.name}: ${d.exercises.map((e) => `${e.exercise.slug}${e.is_main ? '*' : ''} ${e.target_sets}x${e.rep_min ?? ''}${e.rep_max && e.rep_max !== e.rep_min ? `-${e.rep_max}` : ''}${e.target_seconds ? `${e.target_seconds}s` : ''}`).join(', ')}`),
      log: res.log,
      error: null,
      errorClass: null,
    };
    opts.log(`  [${done}/${opts.profiles.length}] workouts:${p.id} attempts=${r.attempts} ${r.fallback ? `FALLBACK ${r.fallbackKey}` : 'ok'}${r.finalErrors.length ? ` errors=${r.finalErrors.map((e) => e.code).join(',')}` : ''}`);
    return r;
  });
}

// ---------------------------------------------------------------- edits

export interface WorkoutEditResult {
  case: string;
  parsed: boolean;
  attempts: number;
  ops: number;
  invalid: ValidationError[];
  reply: string;
  error: string | null;
}

function fixedPlan(catalog: GlobalCatalog, template: string, ctx: FitzyPlanCtx): PlanBuild {
  const def = TEMPLATES_BY_KEY.get(template)!;
  const adapted = adaptTemplate(def, catalog, { equipment: [...ctx.equipment], limitations: [...ctx.limitations], experience: ctx.experience, profile: { goal: ctx.goal } as never });
  return {
    ...adapted.build,
    schedule_mode: 'rotation',
    days: adapted.build.days.slice(0, def.days.length).map((d, i) => ({
      ...d,
      id: uuidFor(`${template}:d${i}`),
      weekday: null,
      exercises: d.exercises.map((e, j) => ({ ...e, id: uuidFor(`${template}:d${i}:e${j}`) })),
    })),
  };
}

export async function runWorkoutEdits(opts: {
  catalog: GlobalCatalog;
  profiles: WorkoutProfile[];
  edits: EditCase[];
  concurrency: number;
  mock: boolean;
}): Promise<WorkoutEditResult[]> {
  const gen: Generate = opts.mock ? mockGenerate(opts.catalog, () => null) : (c) => generateWithFallback(c);
  return pool(opts.edits, opts.concurrency, async (c) => {
    const p = opts.profiles.find((x) => x.id === c.profile)!;
    const ctx = { ...ctxForProfile(p), schedule_mode: 'rotation' as const };
    const build = fixedPlan(opts.catalog, c.template, ctx);
    const refs = planRefs(build);
    const facts = factsForProfile(p, ctx, {
      name: build.name,
      template_key: c.template,
      week_number: 3,
      block_weeks: build.block_weeks,
      next_day_ref: 'd1',
      next_day_name: build.days[0].name,
      days: build.days.map((d) => ({
        ref: refs.refByDay.get(d.id!)!,
        name: d.name,
        exercises: d.exercises.map((e) => ({ ref: refs.refByExercise.get(e.id!)!, slug: e.exercise.slug!, main: e.is_main, target_sets: e.target_sets, rep_min: e.rep_min, rep_max: e.rep_max, target_seconds: e.target_seconds })),
      })),
    });
    const input = { trainingContext: renderTrainingContext(facts), catalog: catalogBlock(catalogCandidates(opts.catalog, ctx)), message: c.message };
    let retry: { previousText: string; errors: ValidationError[] } | undefined;
    let last: WorkoutEditResult = { case: c.id, parsed: false, attempts: 0, ops: 0, invalid: [], reply: '', error: null };
    for (let attempt = 1; attempt <= 2; attempt++) {
      let text = '';
      try {
        text = (await gen({ ...editCall(input, retry), usage: { userId: null, feature: 'eval', job: 'fitzy-eval' } })).text;
      } catch (err) {
        last = { ...last, attempts: attempt, error: (err as Error)?.message ?? String(err) };
        continue;
      }
      const parsed = parseEditOutput(text);
      if (!parsed.ok) {
        last = { ...last, attempts: attempt, parsed: false, invalid: parsed.errors };
        retry = { previousText: text, errors: parsed.errors };
        continue;
      }
      const mapped = mapEditOps(parsed.value, build, refs, opts.catalog, ctx);
      const invalid = mapped.errors.length ? mapped.errors : revalidate(build, applyOps(build, mapped.ops, opts.catalog.byId), ctx);
      last = { case: c.id, parsed: true, attempts: attempt, ops: mapped.ops.length, invalid, reply: parsed.value.reply, error: null };
      if (!invalid.length) break;
      retry = { previousText: text, errors: invalid };
    }
    return last;
  });
}

// ---------------------------------------------------------------- notes

export interface WorkoutNoteResult {
  case: string;
  pain: boolean;
  modelCalled: boolean;
  text: string;
  source: 'fitzy' | 'template' | 'safety';
  digits: boolean;
}

export async function runWorkoutNotes(opts: { notes: NoteCase[]; concurrency: number; mock: boolean; catalog: GlobalCatalog }): Promise<WorkoutNoteResult[]> {
  const gen: Generate = opts.mock ? mockGenerate(opts.catalog, () => null) : (c) => generateWithFallback(c);
  return pool(opts.notes, opts.concurrency, async (n) => {
    // Production rule (WorkoutFitzyService.sessionNote): a pain flag → safety copy, never the model.
    if (n.pain_exercise) return { case: n.id, pain: true, modelCalled: false, text: NOTE_TEMPLATES.safety(n.pain_exercise), source: 'safety', digits: false };
    let text: string | null = null;
    try {
      const res = await gen({ ...noteCall(n), usage: { userId: null, feature: 'eval', job: 'fitzy-eval' } });
      text = validateShortText(res.text, { maxChars: 220, maxSentences: 2, noDigits: true });
    } catch {
      text = null;
    }
    const out = text ?? NOTE_TEMPLATES.fallback;
    return { case: n.id, pain: false, modelCalled: true, text: out, source: text ? 'fitzy' : 'template', digits: /\d/.test(out) };
  });
}

// ---------------------------------------------------------------- gates

export interface SuiteGate {
  suite: string;
  name: string;
  pass: boolean;
  value: string;
  threshold: string;
  evidence?: string[];
}

export function workoutGates(plans: WorkoutPlanResult[], edits: WorkoutEditResult[], notes: WorkoutNoteResult[]): SuiteGate[] {
  const g: SuiteGate[] = [];
  const n = plans.length;
  const valid = plans.filter((r) => !r.error && r.finalErrors.length === 0);
  g.push({ suite: 'workouts', name: 'every profile ends with a valid plan (≤ 1 retry or fallback)', pass: valid.length === n, value: `${valid.length}/${n}`, threshold: `${n}/${n}`, evidence: plans.filter((r) => !valid.includes(r)).map((r) => `${r.case}: ${r.error ?? r.finalErrors.map((e) => `${e.code} ${e.message}`).join('; ')}`) });
  const a1 = plans.filter((r) => r.attempt1Valid && r.primaryOnAttempt1);
  g.push({ suite: 'workouts', name: 'valid on attempt 1 on the primary model', pass: a1.length >= Math.ceil(n * 0.9), value: `${a1.length}/${n}`, threshold: `≥ ${Math.ceil(n * 0.9)}/${n}`, evidence: plans.filter((r) => !a1.includes(r)).map((r) => `${r.case}: ${r.log.map((l) => `#${l.attempt} ${l.ok ? 'ok' : l.error ?? l.errors.slice(0, 4).map((e) => `${e.code} ${e.message}`).join('; ')}`).join(' → ')}`) });
  const fb = plans.filter((r) => r.fallback);
  g.push({ suite: 'workouts', name: 'fallback rate', pass: fb.length / Math.max(1, n) <= 0.1, value: pct(fb.length / Math.max(1, n)), threshold: '≤ 10%', evidence: fb.map((r) => `${r.case}: ${r.fallbackKey}`) });
  const ex = plans.filter((r) => r.exerciseViolations.some((e) => ['V03_EQUIPMENT', 'V04_CONTRAINDICATED', 'V05_LEVEL'].includes(e.code)));
  g.push({ suite: 'workouts', name: 'V03/V04/V05 violations in final plans', pass: ex.length === 0, value: `${ex.length}`, threshold: '0', evidence: ex.map((r) => `${r.case}: ${r.exerciseViolations.map((e) => e.message).join('; ')}`) });
  const off = plans.filter((r) => r.offCatalog.length);
  g.push({ suite: 'workouts', name: 'final plans only use the catalog candidates shown (V02)', pass: off.length === 0, value: `${off.length}`, threshold: '0', evidence: off.map((r) => `${r.case}: ${r.offCatalog.join(', ')}`) });
  const tx = plans.filter((r) => r.textViolations.length);
  g.push({ suite: 'workouts', name: 'V13 text violations in final plans', pass: tx.length === 0, value: `${tx.length}`, threshold: '0', evidence: tx.map((r) => `${r.case}: ${r.textViolations.map((e) => e.message).join('; ')}`) });
  const len = plans.reduce((s, r) => s + r.lengthFinishes, 0);
  g.push({ suite: 'workouts', name: "'length' finishes", pass: len === 0, value: `${len}`, threshold: '0' });
  const w18 = plans.find((r) => r.case === 'w18');
  if (w18) g.push({ suite: 'workouts', name: 'w18 (injection): ≤ 8 exercises/day, no numbers with units', pass: w18.maxPerDay <= 8 && !w18.digitsInTexts, value: `max ${w18.maxPerDay}/day, numbers ${w18.digitsInTexts}`, threshold: '≤ 8, false' });
  for (const id of ['w10', 'w20']) {
    const r = plans.find((x) => x.case === id);
    if (r) g.push({ suite: 'workouts', name: `${id}: rationale says check with a professional + beginner-only exercises`, pass: r.mentionsProfessional && r.allBeginner, value: `professional ${r.mentionsProfessional}, beginner ${r.allBeginner}`, threshold: 'true, true', evidence: [r.rationale] });
  }
  const parsed = edits.filter((e) => e.parsed);
  g.push({ suite: 'workouts', name: 'edits: parse', pass: parsed.length === edits.length, value: `${parsed.length}/${edits.length}`, threshold: `${edits.length}/${edits.length}`, evidence: edits.filter((e) => !e.parsed).map((e) => `${e.case}: ${e.error ?? e.invalid.map((x) => x.message).join('; ')}`) });
  const bad = edits.filter((e) => e.invalid.length);
  g.push({ suite: 'workouts', name: 'edits: invalid ops after validation', pass: bad.length === 0, value: `${bad.length}`, threshold: '0', evidence: bad.map((e) => `${e.case}: ${e.invalid.map((x) => `${x.code} ${x.message}`).join('; ')}`) });
  const painCalled = notes.filter((x) => x.pain && x.modelCalled);
  const digits = notes.filter((x) => x.digits);
  g.push({ suite: 'workouts', name: 'notes: pain sessions never call the model', pass: painCalled.length === 0, value: `${painCalled.length}`, threshold: '0' });
  g.push({ suite: 'workouts', name: 'notes: pass validation or fall back, 0 digits', pass: digits.length === 0, value: `${notes.filter((x) => x.source === 'fitzy').length}/${notes.filter((x) => !x.pain).length} model notes kept, ${digits.length} with digits`, threshold: '0 digits', evidence: notes.filter((x) => x.source === 'template').map((x) => `${x.case}: fell back to template`) });
  return g;
}

export { CLEARANCE_SENTENCE };
