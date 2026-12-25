/**
 * The web funnel's quiz answers (docs/CONVERSION_SPRINT_SPEC.md §5.2 to §5.4).
 *
 * Five taps, no free text, nothing health-derived. The answers live in sessionStorage under
 * `fc_funnel_v1` (this tab only). They are never put in a URL, a cookie or a pixel call, and the
 * only analytics properties built from them are the product enums of §10.
 *
 * Beside the answers the record keeps where the visit began: the ad landing page key (`lp`) and
 * whether that visit was ChatGPT-tagged (`lpt`). Both are a page key and a flag; no identifier
 * and no query value from an ad is stored.
 *
 * Also here: the mapping from the quiz's activity answer to the plan engine's id, and the one
 * function the reveal and the finish step use to compute the Blueprint in the browser with the
 * existing pure engines (lib/onboarding/plan.ts, lib/onboarding/blueprint.ts). No API call.
 *
 * Pure apart from the four browser helpers (readFunnelDraft, writeFunnelDraft, updateFunnelDraft,
 * clearFunnelDraft); readDraftFrom and writeDraftTo take the storage as a parameter so tests can pass a fake.
 */
import type { AdLandingPage } from '@/lib/ad-landing/campaigns';
import { parseLandingParam, parseLandingTagged } from '@/lib/ad-landing/signup-handoff';
import { BLUEPRINT_EQUIPMENT, computeBlueprint, type BlueprintEquipment, type OnboardingBlueprint } from '@/lib/onboarding/blueprint';
import {
  computePlan,
  PLAN_HEIGHT_RANGE_CM,
  PLAN_WEIGHT_RANGE_KG,
  type PLAN_ACTIVITY_FACTORS,
  type PlanTargets,
} from '@/lib/onboarding/plan';

/** sessionStorage key of the quiz answers. */
export const FUNNEL_STORAGE_KEY = 'fc_funnel_v1';

/** Question 1: "What do you want most from the next 21 days?" */
export const FUNNEL_GOALS = ['lose_weight', 'build_muscle', 'stay_active', 'eat_healthier'] as const;
export type FunnelGoal = (typeof FUNNEL_GOALS)[number];

/** Question 2: "What usually gets in the way?" */
export const FUNNEL_OBSTACLES = ['logging', 'workouts', 'alone', 'schedule'] as const;
export type FunnelObstacle = (typeof FUNNEL_OBSTACLES)[number];

/** Question 3: "Where will you train?" The Blueprint engine's own equipment ids. */
export const FUNNEL_EQUIPMENT = BLUEPRINT_EQUIPMENT;
export type FunnelEquipment = BlueprintEquipment;

/** Question 4: "How many days a week?" */
export const FUNNEL_DAYS = [2, 3, 4, 5, 6] as const;
export type FunnelDays = (typeof FUNNEL_DAYS)[number];

/** Question 5: "How active are you day to day?" The web onboarding's own option ids. */
export const FUNNEL_ACTIVITY = ['sedentary', 'light', 'moderate', 'very_active'] as const;
export type FunnelActivity = (typeof FUNNEL_ACTIVITY)[number];

/** The quiz questions, in the order they are asked. */
export const FUNNEL_QUESTIONS = ['goal', 'obstacle', 'equipment', 'daysPerWeek', 'activity'] as const;
export type FunnelQuestion = (typeof FUNNEL_QUESTIONS)[number];

/** What is stored: every answer given so far, plus where the visit began. */
export interface FunnelDraft {
  goal: FunnelGoal | null;
  obstacle: FunnelObstacle | null;
  equipment: FunnelEquipment | null;
  daysPerWeek: FunnelDays | null;
  activity: FunnelActivity | null;
  /** The ad landing page the visit began on (`lp`), or null. */
  landing: AdLandingPage | null;
  /** That landing visit was ChatGPT-tagged (`lpt=1`). */
  tagged: boolean;
}

export const EMPTY_FUNNEL_DRAFT: FunnelDraft = Object.freeze({
  goal: null,
  obstacle: null,
  equipment: null,
  daysPerWeek: null,
  activity: null,
  landing: null,
  tagged: false,
});

/** All five answers. */
export interface FunnelAnswers {
  goal: FunnelGoal;
  obstacle: FunnelObstacle;
  equipment: FunnelEquipment;
  daysPerWeek: FunnelDays;
  activity: FunnelActivity;
}

/**
 * What a Blueprint and a commitment need: questions 1, 3 and 4. The activity answer refines the
 * targets when it is known (the lost-answers form on /start/finish does not ask it again).
 */
export interface FunnelPlanAnswers {
  goal: FunnelGoal;
  equipment: FunnelEquipment;
  daysPerWeek: FunnelDays;
  activity: FunnelActivity | null;
}

const oneOf = <T extends string | number>(options: readonly T[], value: unknown): T | null =>
  (options as readonly unknown[]).includes(value) ? (value as T) : null;

export const isFunnelGoal = (v: unknown): v is FunnelGoal => oneOf(FUNNEL_GOALS, v) !== null;
export const isFunnelObstacle = (v: unknown): v is FunnelObstacle => oneOf(FUNNEL_OBSTACLES, v) !== null;
export const isFunnelEquipment = (v: unknown): v is FunnelEquipment => oneOf(FUNNEL_EQUIPMENT, v) !== null;
export const isFunnelDays = (v: unknown): v is FunnelDays => oneOf(FUNNEL_DAYS, v) !== null;
export const isFunnelActivity = (v: unknown): v is FunnelActivity => oneOf(FUNNEL_ACTIVITY, v) !== null;

/** All five answers, or null while one is missing. */
export function completeAnswers(draft: FunnelDraft): FunnelAnswers | null {
  const { goal, obstacle, equipment, daysPerWeek, activity } = draft;
  if (!goal || !obstacle || !equipment || !daysPerWeek || !activity) return null;
  return { goal, obstacle, equipment, daysPerWeek, activity };
}

/** The answers a Blueprint needs (questions 1, 3 and 4), or null while one is missing. */
export function planAnswers(draft: FunnelDraft): FunnelPlanAnswers | null {
  const { goal, equipment, daysPerWeek } = draft;
  if (!goal || !equipment || !daysPerWeek) return null;
  return { goal, equipment, daysPerWeek, activity: draft.activity };
}

/** The first question without an answer, or null when all five are answered. */
export function firstUnanswered(draft: FunnelDraft): FunnelQuestion | null {
  return FUNNEL_QUESTIONS.find((q) => draft[q] === null) ?? null;
}

// ------------------------------------------------------------------------------------ storage

type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

function sessionStore(): Store | null {
  try {
    return typeof window !== 'undefined' ? window.sessionStorage : null;
  } catch {
    return null; // storage blocked (private mode / settings)
  }
}

/**
 * Reads the record from `storage` strictly: a value that is not one of the options is dropped, so
 * nothing typed into storage by hand can reach the engines, the commitment or an analytics
 * property. Null when there is no readable record.
 */
export function readDraftFrom(storage: Store | null): FunnelDraft | null {
  if (!storage) return null;
  let raw: string | null = null;
  try {
    raw = storage.getItem(FUNNEL_STORAGE_KEY);
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    const r = parsed as Record<string, unknown>;
    const landing = parseLandingParam(typeof r.landing === 'string' ? r.landing : null);
    return {
      goal: oneOf(FUNNEL_GOALS, r.goal),
      obstacle: oneOf(FUNNEL_OBSTACLES, r.obstacle),
      equipment: oneOf(FUNNEL_EQUIPMENT, r.equipment),
      daysPerWeek: oneOf(FUNNEL_DAYS, r.daysPerWeek),
      activity: oneOf(FUNNEL_ACTIVITY, r.activity),
      landing,
      tagged: landing !== null && r.tagged === true,
    };
  } catch {
    return null;
  }
}

/** Stores the record in `storage`. Returns whether it was written (false: storage blocked or full). */
export function writeDraftTo(draft: FunnelDraft, storage: Store | null): boolean {
  if (!storage) return false;
  try {
    storage.setItem(FUNNEL_STORAGE_KEY, JSON.stringify({ v: 1, ...draft }));
    return true;
  } catch {
    return false;
  }
}

/**
 * The newest record written on this page load. Read only when sessionStorage has none (storage
 * blocked or full), so the quiz still reaches the reveal in the same tab. It is gone on the next
 * full page load, and /start/finish then asks the three plan questions again.
 */
let memory: FunnelDraft | null = null;

/** The record of this tab: sessionStorage, else the in-memory copy, else an empty record. */
export function readFunnelDraft(): FunnelDraft {
  return readDraftFrom(sessionStore()) ?? (memory ? { ...memory } : { ...EMPTY_FUNNEL_DRAFT });
}

/** Stores the record for this tab. Returns whether sessionStorage took it. */
export function writeFunnelDraft(draft: FunnelDraft): boolean {
  memory = { ...draft };
  return writeDraftTo(draft, sessionStore());
}

/** Reads, changes and stores the record; answers with the new record. */
export function updateFunnelDraft(patch: Partial<FunnelDraft>): FunnelDraft {
  const next: FunnelDraft = { ...readFunnelDraft(), ...patch };
  writeFunnelDraft(next);
  return next;
}

export function clearFunnelDraft(): void {
  memory = null;
  try {
    sessionStore()?.removeItem(FUNNEL_STORAGE_KEY);
  } catch {
    // ignore
  }
}

/**
 * Where the visit began, from the query of /start (`lp=<page>[&lpt=1]`): the page key when it is
 * one we know, and the tagged flag only together with a page. Anything else is ignored.
 */
export function landingFromQuery(search: string | URLSearchParams | null | undefined): { landing: AdLandingPage | null; tagged: boolean } {
  let params: URLSearchParams;
  try {
    params = typeof search === 'string' ? new URLSearchParams(search) : (search ?? new URLSearchParams());
  } catch {
    return { landing: null, tagged: false };
  }
  const landing = parseLandingParam(params.get('lp'));
  return { landing, tagged: landing !== null && parseLandingTagged(params.get('lpt')) };
}

// ------------------------------------------------------------------------------------ engines

/** The activity ids the plan engine knows. Any other id silently gets its default factor. */
export type EngineActivityLevel = keyof typeof PLAN_ACTIVITY_FACTORS;

/**
 * The quiz's activity answer as the plan engine's id. The web's `moderate` is the engine's
 * `active` (as onboarding/page.tsx maps it); the other three ids are the same on both sides.
 * Unknown or missing: null, which the engine reads as "not sent".
 */
export function engineActivityLevel(activity: FunnelActivity | null | undefined): EngineActivityLevel | null {
  if (activity === 'moderate') return 'active';
  return activity === 'sedentary' || activity === 'light' || activity === 'very_active' ? activity : null;
}

/** The sex options of the optional body step: the profile's own values. */
export const FUNNEL_SEX = ['female', 'male', 'non_binary', 'prefer_not_to_say'] as const;
export type FunnelSex = (typeof FUNNEL_SEX)[number];
export const isFunnelSex = (v: unknown): v is FunnelSex => oneOf(FUNNEL_SEX, v) !== null;

/** Body details entered on /start/finish, in metric units. Never stored in the browser, never sent to analytics. */
export interface FunnelBody {
  heightCm: number;
  weightKg: number;
  sex: FunnelSex | null;
}

/** The ranges the plan engine accepts (the same check the profile-completion card uses). */
export function bodyInRange(body: { heightCm: number; weightKg: number }): boolean {
  return (
    Number.isFinite(body.heightCm) &&
    Number.isFinite(body.weightKg) &&
    body.heightCm >= PLAN_HEIGHT_RANGE_CM.min &&
    body.heightCm <= PLAN_HEIGHT_RANGE_CM.max &&
    body.weightKg >= PLAN_WEIGHT_RANGE_KG.min &&
    body.weightKg <= PLAN_WEIGHT_RANGE_KG.max
  );
}

export interface FunnelPlan {
  blueprint: OnboardingBlueprint;
  targets: PlanTargets;
  /**
   * True only when the targets were computed from this person's own height and weight
   * (`basis: 'personal'`). While false the calorie and protein numbers are the engine's
   * reference-body figures and must not be shown.
   */
  personal: boolean;
}

function browserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

/**
 * The Blueprint for these answers, computed in the browser. `body` (in range) makes the targets
 * personal; without it the engine uses its reference body and reports `basis: 'default'`.
 */
export function funnelPlan(
  answers: FunnelPlanAnswers,
  body: FunnelBody | null = null,
  opts: { timeZone?: string; now?: Date } = {}
): FunnelPlan {
  const activityLevel = engineActivityLevel(answers.activity);
  const usable = body && bodyInRange(body) ? body : null;
  const targets = computePlan({
    goal: answers.goal,
    heightCm: usable ? usable.heightCm : null,
    weightKg: usable ? usable.weightKg : null,
    // The engine's own ids: anything that is not male or female uses its sex-neutral midpoint.
    sex: usable?.sex === 'male' || usable?.sex === 'female' ? usable.sex : usable?.sex === 'non_binary' ? 'other' : (usable?.sex ?? null),
    activityLevel,
    equipment: answers.equipment,
    daysPerWeek: answers.daysPerWeek,
  });
  const blueprint = computeBlueprint(
    { goal: answers.goal, activityLevel, equipment: answers.equipment, daysPerWeek: answers.daysPerWeek },
    targets,
    opts.timeZone ?? browserTimeZone(),
    opts.now ?? new Date()
  );
  return { blueprint, targets, personal: targets.basis === 'personal' };
}
