/**
 * Home feed card `workouts_teaser@1` (docs/WORKOUTS_SPEC.md §10.5, HOME_FEED_SPEC §3). PURE:
 * props from the access state, the saved plan, the picked demo and the engine target. The I/O
 * side is `teaser-card-loader.ts`.
 *
 * - Shown only for workouts_access.state ∈ {free, trial_ended, pass_ended, lapsed} while the
 *   `workouts_training` gate is closed (never for pro / trial / pass).
 * - `plan_saved` when the user has a saved plan and their Pro ended; else `intro`.
 * - Copy is fixed by WORKOUTS_PRO_GATE_CONTRACT §2. Numbers are only ever real data: trial days
 *   (remote config `trial_days`), the plan's week number, and an engine working weight from
 *   `exercise_progress` — never invented. Unknown → the sentence is left out.
 */
import { resolveMedia } from './exercise-ref';
import {
  WORKOUTS_ENDED_STATES,
  WORKOUTS_LOCKED_STATES,
  type ExerciseMediaStored,
  type WorkoutsAccessState,
  type WorkoutsTeaserCardProps,
  type WorkoutsTeaserMedia,
} from './types';

export const WORKOUTS_TEASER_CARD_TYPE = 'workouts_teaser';
export const WORKOUTS_TEASER_VERSION = 1;

export const TEASER_COPY = {
  intro: {
    eyebrow: 'NEW · WORKOUTS',
    title: 'Guided workouts are here',
    body: 'Form demos, a plan for your equipment, and weights that go up as you do.',
    ctaTrial: (days: number) => `Try it free for ${days} days`,
    ctaNoTrial: 'Unlock workouts',
    secondary: 'Explore',
  },
  plan_saved: {
    eyebrow: 'YOUR PLAN IS SAVED',
    title: (week: number, plan: string) => `Week ${week} of ${plan} is ready`,
    titleFallback: 'Your plan is ready',
    nextUp: (day: string) => `Next up: ${day}.`,
    bodyFallback: 'Pick up where you left off.',
    cta: 'Keep training',
    secondary: 'Free Pro day',
  },
} as const;

export interface TeaserPlan {
  has_plan: boolean;
  plan_name: string | null;
  next_day_name: string | null;
  week_number: number | null;
}

export interface TeaserInputs {
  state: WorkoutsAccessState;
  trialEligible: boolean;
  trialDays: number;
  plan: TeaserPlan;
  media: WorkoutsTeaserMedia | null;
  /** "Back Squat target 60 kg" from exercise_progress, or null (never made up). */
  target: string | null;
  /** A Pro pass can be watched for right now (placement `workouts_trial_ended`) and the client renders rewarded. */
  rewardedPassAvailable: boolean;
}

export const isTeaserState = (s: WorkoutsAccessState): boolean => WORKOUTS_LOCKED_STATES.includes(s);

/** `plan_saved` (has a plan and Pro ended) | `intro` | null (no card for this state). */
export function teaserVariant(state: WorkoutsAccessState, plan: Pick<TeaserPlan, 'has_plan'>): 'intro' | 'plan_saved' | null {
  if (!isTeaserState(state)) return null;
  return plan.has_plan && WORKOUTS_ENDED_STATES.includes(state) ? 'plan_saved' : 'intro';
}

export function workoutsTeaserProps(i: TeaserInputs): WorkoutsTeaserCardProps | null {
  const variant = teaserVariant(i.state, i.plan);
  if (!variant) return null;
  const common = {
    media: i.media,
    trial_eligible: i.trialEligible,
    trial_days: i.trialDays,
    access_state: i.state,
    plan_name: i.plan.plan_name,
    next_day_name: i.plan.next_day_name,
    week_number: i.plan.week_number,
  };
  if (variant === 'intro') {
    const c = TEASER_COPY.intro;
    return {
      variant,
      eyebrow: c.eyebrow,
      title: c.title,
      body: c.body,
      cta_label: i.trialEligible ? c.ctaTrial(i.trialDays) : c.ctaNoTrial,
      cta_action: 'paywall',
      paywall_trigger: 'workouts_teaser',
      secondary_label: c.secondary,
      secondary_action: 'open_workouts',
      ...common,
    };
  }
  const c = TEASER_COPY.plan_saved;
  const name = i.plan.plan_name?.trim() || null;
  const week = i.plan.week_number;
  const title = name && week != null && week >= 1 ? c.title(week, name) : c.titleFallback;
  const next = i.plan.next_day_name?.trim() || null;
  const body = next ? [c.nextUp(next), i.target ? `${i.target}.` : null].filter(Boolean).join(' ') : c.bodyFallback;
  return {
    variant,
    eyebrow: c.eyebrow,
    title,
    body,
    cta_label: c.cta,
    cta_action: 'paywall',
    paywall_trigger: 'workouts_trial_ended',
    secondary_label: i.rewardedPassAvailable ? c.secondary : null,
    secondary_action: i.rewardedPassAvailable ? 'rewarded_pass' : null,
    ...common,
  };
}

/** Licensed demo of one exercise, or null when it has none / media env unset (client draws the muscle map). */
export function teaserMediaOf(ex: { slug: string | null; name: string; media: ExerciseMediaStored | null | undefined }): WorkoutsTeaserMedia | null {
  const dto = resolveMedia(ex.media);
  if (!dto || !ex.slug) return null;
  const animated = !!dto.animation_url;
  return {
    animation_url: dto.animation_url,
    still_url: dto.still_url,
    width: animated ? dto.animation_width : dto.still_width,
    height: animated ? dto.animation_height : dto.still_height,
    exercise_name: ex.name,
    exercise_slug: ex.slug,
  };
}

/** Deterministic daily rotation: the slug list starting at a per-user-per-day offset. */
export function rotateSlugs(slugs: readonly string[], userId: string, localDate: string): string[] {
  if (slugs.length <= 1) return [...slugs];
  const key = `${userId}|${localDate}`;
  let h = 2166136261;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  const start = (h >>> 0) % slugs.length;
  return [...slugs.slice(start), ...slugs.slice(0, start)];
}

/** "Back Squat target 60 kg" / "… 135 lb"; null for a non-positive weight. */
export function engineTargetText(exerciseName: string, displayWeight: number, unit: 'kg' | 'lb'): string | null {
  if (!Number.isFinite(displayWeight) || displayWeight <= 0) return null;
  const w = Number.isInteger(displayWeight) ? String(displayWeight) : String(Math.round(displayWeight * 100) / 100);
  return `${exerciseName} target ${w} ${unit}`;
}
