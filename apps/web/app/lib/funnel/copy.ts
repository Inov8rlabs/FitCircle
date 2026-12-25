/**
 * Every sentence the web funnel shows that is not built from a live figure
 * (docs/CONVERSION_SPRINT_SPEC.md §5.2 to §5.5). Kept in one file so one test can read all of it.
 *
 * Copy rules (the ad-landing rules of components/ad-landing/AdLanding.tsx): general wellness only,
 * no weight-loss or medical claim, no body-image pressure, Fitzy is an "AI assistant", and no
 * invented rating, review, count or testimonial. No figure about money or a trial is written here:
 * those come from the live offer (useWebOffer) and the checkout status route.
 */
import type { WebFunnelStepViewedStep } from '@/lib/analytics';

import type { FunnelActivity, FunnelDays, FunnelEquipment, FunnelGoal, FunnelObstacle, FunnelQuestion, FunnelSex } from './answers';

export interface QuizOption<V extends string | number> {
  value: V;
  label: string;
  /** A second, quieter line (the activity options). */
  detail?: string;
}

export interface QuizQuestion<V extends string | number> {
  /** The analytics step id of this screen. */
  step: WebFunnelStepViewedStep;
  title: string;
  options: readonly QuizOption<V>[];
}

export const QUIZ_GOAL: QuizQuestion<FunnelGoal> = {
  step: 'quiz_goal',
  title: 'What do you want most from the next 21 days?',
  options: [
    { value: 'lose_weight', label: 'Lose weight' },
    { value: 'build_muscle', label: 'Build muscle' },
    { value: 'stay_active', label: 'Stay active' },
    { value: 'eat_healthier', label: 'Eat better' },
  ],
};

export const QUIZ_OBSTACLE: QuizQuestion<FunnelObstacle> = {
  step: 'quiz_obstacle',
  title: 'What usually gets in the way?',
  options: [
    { value: 'logging', label: 'Logging meals takes too long' },
    { value: 'workouts', label: "I'm not sure what to do in a workout" },
    { value: 'alone', label: 'I lose motivation on my own' },
    { value: 'schedule', label: 'My week keeps changing' },
  ],
};

export const QUIZ_EQUIPMENT: QuizQuestion<FunnelEquipment> = {
  step: 'quiz_place',
  title: 'Where will you train?',
  options: [
    { value: 'full_gym', label: 'Full gym' },
    { value: 'home_dumbbells', label: 'Home with dumbbells' },
    { value: 'bodyweight', label: 'No equipment' },
  ],
};

export const QUIZ_DAYS: QuizQuestion<FunnelDays> = {
  step: 'quiz_days',
  title: 'How many days a week?',
  options: [
    { value: 2, label: '2' },
    { value: 3, label: '3' },
    { value: 4, label: '4' },
    { value: 5, label: '5' },
    { value: 6, label: '6' },
  ],
};

/** The web onboarding's own activity options (onboarding/page.tsx), word for word. */
export const QUIZ_ACTIVITY: QuizQuestion<FunnelActivity> = {
  step: 'quiz_activity',
  title: 'How active are you day to day?',
  options: [
    { value: 'sedentary', label: 'Sedentary', detail: 'Little to no exercise' },
    { value: 'light', label: 'Lightly Active', detail: '1-3 days per week' },
    { value: 'moderate', label: 'Moderately Active', detail: '3-5 days per week' },
    { value: 'very_active', label: 'Very Active', detail: '6-7 days per week' },
  ],
};

export const QUIZ: { [Q in FunnelQuestion]: QuizQuestion<string | number> } = {
  goal: QUIZ_GOAL,
  obstacle: QUIZ_OBSTACLE,
  equipment: QUIZ_EQUIPMENT,
  daysPerWeek: QUIZ_DAYS,
  activity: QUIZ_ACTIVITY,
};

// ------------------------------------------------------------------------------------ reveal

export const REVEAL_TITLE = 'Your 21-day Blueprint';
export const REVEAL_CTA = 'Save my Blueprint';
export const REVEAL_CTA_NOTE = 'Free account. No card needed to save your plan.';

export const LOCKED_CALORIES_LABEL = 'Daily calories';
export const LOCKED_PROTEIN_LABEL = 'Daily protein';
/** Under each locked row on the reveal (before sign-up). */
export const LOCKED_HINT_BEFORE_SIGNUP = 'Add your height and weight after sign-up to see your number.';
/** Under each locked row on the finish step (the fields are on that page). */
export const LOCKED_HINT_AFTER_SIGNUP = 'Add your height and weight to see your number.';

/** The one feature block of the reveal, chosen by the answer to question 2. */
export const FEATURE_BLOCKS: Record<FunnelObstacle, string> = {
  logging: 'Snap a photo. Calories and macros are counted for you.',
  workouts: 'Every session is planned, with video demos to follow.',
  alone: 'Join a 21-day Circle and keep each other going.',
  schedule: 'Tell Fitzy what changed and your plan is rebuilt around it.',
};

/**
 * Which block the reveal shows. The `schedule` block says Fitzy rebuilds the plan, so it is shown
 * only when the server says that is true for a signed-out web visitor (`fitzyPlanUpdate`, from
 * resolvePaywallHighlights); otherwise the `workouts` block stands in.
 */
export function featureBlockFor(obstacle: FunnelObstacle, fitzyPlanUpdate: boolean): FunnelObstacle {
  return obstacle === 'schedule' && !fitzyPlanUpdate ? 'workouts' : obstacle;
}

// ------------------------------------------------------------------------------------ ready, finish

export const READY_TITLE = 'Your account is ready';
export const READY_BODY = 'One more step and your 21-day Blueprint is set.';
export const READY_CTA = 'Continue';

export const FINISH_CONSENT_NOT_NOW = 'Not now';
export const FINISH_CONSENT_AGREE = 'Agree and continue';
export const FINISH_CONSENT_UNCHECKED = 'Tick the box to agree, or choose Not now.';
export const FINISH_LOST_ANSWERS = 'We could not find your answers on this device.';
export const FINISH_DETAILS_TITLE = 'Two answers to finish your Blueprint';
export const FINISH_DETAILS_BODY = 'Your height and weight set your daily calorie and protein targets. You can skip this step. To see your numbers, enter both.';
export const FINISH_DETAILS_SAVE = 'Save and see my numbers';
export const FINISH_DETAILS_SKIP = 'Skip for now';
export const FINISH_SAVED_TITLE = 'Your Blueprint is set';
export const FINISH_CONTINUE = 'Continue';

export const SEX_LABELS: Record<FunnelSex, string> = {
  female: 'Female',
  male: 'Male',
  non_binary: 'Non-binary',
  prefer_not_to_say: 'Prefer not to say',
};

// ------------------------------------------------------------------------------------ plan choice

export const CHECKOUT_TITLE = 'Choose how to start';
export const CHECKOUT_FREE_CTA = 'Continue with the free plan';
export const CHECKOUT_PLANS_UNAVAILABLE = 'Plans are not available here right now.';
export const CHECKOUT_PAY_CTA_NO_TRIAL = 'Continue to payment';
export const CHECKOUT_CARD_NOTE = 'Card required. Payment is handled by Stripe, where you confirm these subscription terms before you pay.';
export const CHECKOUT_FAILED = 'Checkout could not be started. Please try again.';
/** Shown for 409 PRICE_CHANGED when the route sent no message of its own. */
export const CHECKOUT_PROCESSING_FALLBACK = 'We are still confirming your plan. This can take a minute.';
export const CHECKOUT_PRICE_CHANGED_FALLBACK = 'Prices were updated. Reload this page to continue.';

/** The trial button. `trialDays` is the live quote's; this is never called with a typed number. */
export function trialCta(trialDays: number): string {
  return `Start ${trialDays}-day free trial`;
}
