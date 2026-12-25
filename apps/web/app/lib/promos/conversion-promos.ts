/**
 * Conversion sprint system promos (docs/CONVERSION_SPRINT_SPEC.md §4.7, §7.1), defined in code and
 * registered in SYSTEM_PROMOS (system-promos.ts). Pure.
 *
 * `trial_comeback`: the Home door to a lapsed trialist's comeback offer. It is a candidate only
 * for a feed request that declared conversion@1, while the person has a `ready` or `open` offer
 * that this platform can sell (HomeFeedService fills `journey.conversion` from the offers service).
 *
 * The card names the saved plan, or the counts inside the trial, and nothing else. It carries no
 * price, no percent, no deadline and no countdown: those are shown on the offer screen from the
 * live store products, never from the server (spec §1.2).
 *
 * `trial_recap`: what a trialist did in the trial so far, one day before the trial-ending reminder
 * (§7.1). A candidate only while HomeFeedService holds a live recap for the request
 * (`journey.conversion.recap`, read by TrialRecapService from recapAt until the trial ends). Its
 * copy is built by lib/conversion/trial-recap/rules.ts from counts of the person's own rows.
 *
 * Every string is built by a function that keeps it inside the promo@1 wire limits (creative.ts
 * TEXT_LIMITS). A label that does not fit falls back to the wording without it.
 *
 * This file must not import system-promos.ts (which imports it).
 */
import { trialRecapCardCopy } from '@/lib/conversion/trial-recap/rules';

import type { IconKey } from '../design/icons';

import { TEXT_LIMITS } from './creative';
import type { CreativeOption, PromoDefinition } from './engine';
import type { JourneyComebackOffer, JourneyTrialRecap, PromoAction, PromoTheme } from './types';

export const TRIAL_COMEBACK_PROMO_KEY = 'trial_comeback';
export const TRIAL_RECAP_PROMO_KEY = 'trial_recap';

/**
 * Feed score anchors of this file's promos (see PROMO_SCORES in system-promos.ts for the scale).
 * trial_comeback: under the campaign card (970), above log_meal_now (965), so it is the promo that
 * stays in the first four cards. A Pro lifecycle card (988) still outranks it.
 * trial_recap: a utility card under the other two utility promos (first_meal 985,
 * synced_while_away 980), above the campaign card.
 */
export const CONVERSION_PROMO_SCORES = {
  trial_comeback: 968,
  trial_recap: 978,
} as const;

/** `paywall@1` placement the 1.2.2 apps route to the offer screen (spec §4.5). */
export const PAYWALL_PLACEMENT_TRIAL_COMEBACK = 'trial_comeback';

/** The Pro gradient of the other paywall cards (system-promos.ts THEMES.pro). */
const COMEBACK_THEME: PromoTheme = { background: { kind: 'gradient', colors: ['#1E1B4B', '#4338CA', '#7C3AED'] }, foreground: 'light' };

/** Spec §4.7 copy table. */
export const TRIAL_COMEBACK_COPY = {
  eyebrow: 'WELCOME BACK',
  button: 'See my offer',
  savedPlan: {
    title: (week: number, plan: string) => `Week ${week} of ${plan} is ready`,
    titleFallback: (week: number) => `Your Week ${week} plan is ready`,
    body: (day: string) => `Pick up ${day} where you left off.`,
    bodyFallback: 'Pick up where you left off.',
  },
  trialActivity: {
    title: 'Your progress is still here',
    body: (parts: readonly string[]) => `In your trial: ${parts.join(' · ')}.`,
    meals: (n: number) => `${n} ${n === 1 ? 'meal' : 'meals'} logged`,
    workouts: (n: number) => `${n} ${n === 1 ? 'workout' : 'workouts'} done`,
  },
  generic: {
    title: 'Pick up where you left off',
    body: 'Pro is ready when you are.',
  },
} as const;

/**
 * The longest day name the card repeats. A longer one (a sentence typed as a name) would fill the
 * banner body on its own, so the body then reads "Pick up where you left off."
 */
export const TRIAL_COMEBACK_DAY_NAME_MAX = 40;

export type TrialComebackCardVariant = 'saved_plan' | 'trial_activity' | 'generic';

export interface TrialComebackCardCopy {
  /** The copy that is shown. A saved-plan or activity offer whose facts cannot be shown reads as `generic`. */
  variant: TrialComebackCardVariant;
  icon: IconKey;
  title: string;
  body: string;
}

/** A stored label as plain card text: control and markup characters out, whitespace collapsed. */
function plainLabel(value: unknown): string {
  if (typeof value !== 'string') return '';
  return (
    value
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u001f\u007f<>[\]`]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
  );
}

const positiveInt = (value: unknown): number | null => (typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 ? value : null);

const GENERIC_COPY: TrialComebackCardCopy = { variant: 'generic', icon: 'crown', title: TRIAL_COMEBACK_COPY.generic.title, body: TRIAL_COMEBACK_COPY.generic.body };

/**
 * Title and body for one offer (spec §4.7 table), always inside the wire limits:
 *  - saved_plan: "Week {n} of {planName} is ready"; longer than the title limit → "Your Week {n} plan
 *    is ready". Body "Pick up {nextDayName} where you left off."; no day, or a day name longer than
 *    TRIAL_COMEBACK_DAY_NAME_MAX → "Pick up where you left off."
 *  - trial_activity: "In your trial: {meals} meals logged · {workouts} workouts done." A zero count
 *    is left out.
 *  - anything else, or facts that cannot be shown: the generic card.
 */
export function trialComebackCardCopy(offer: Pick<JourneyComebackOffer, 'variant' | 'hero'>): TrialComebackCardCopy {
  const hero = offer.hero;
  if (offer.variant === 'saved_plan' && hero?.kind === 'saved_plan') {
    const week = positiveInt(hero.weekNumber);
    if (week !== null) {
      const c = TRIAL_COMEBACK_COPY.savedPlan;
      const plan = plainLabel(hero.planName);
      const day = plainLabel(hero.nextDayName);
      const named = plan ? c.title(week, plan) : '';
      const title = named && named.length <= TEXT_LIMITS.title ? named : c.titleFallback(week);
      const withDay = day && day.length <= TRIAL_COMEBACK_DAY_NAME_MAX ? c.body(day) : '';
      const body = withDay && withDay.length <= TEXT_LIMITS.body ? withDay : c.bodyFallback;
      if (title.length <= TEXT_LIMITS.title) return { variant: 'saved_plan', icon: 'calendar', title, body };
    }
  }
  if (offer.variant === 'trial_activity' && hero?.kind === 'trial_activity') {
    const c = TRIAL_COMEBACK_COPY.trialActivity;
    const meals = positiveInt(hero.mealsLogged);
    const workouts = positiveInt(hero.workoutsCompleted);
    const parts = [meals !== null ? c.meals(meals) : null, workouts !== null ? c.workouts(workouts) : null].filter((p): p is string => p !== null);
    const body = parts.length > 0 ? c.body(parts) : '';
    if (body && body.length <= TEXT_LIMITS.body) return { variant: 'trial_activity', icon: 'trend', title: c.title, body };
  }
  return GENERIC_COPY;
}

const comebackAction: PromoAction = { type: 'paywall', params: { placement: PAYWALL_PLACEMENT_TRIAL_COMEBACK } };

/** The one creative of the card for this offer (none without an offer). Banner, icon key, no emoji, no countdown. */
export function trialComebackCreatives(offer: JourneyComebackOffer | null | undefined): CreativeOption[] {
  if (!offer) return [];
  const copy = trialComebackCardCopy(offer);
  return [
    {
      id: `trial_comeback_${copy.variant}`,
      weight: 100,
      layout: 'banner',
      theme: COMEBACK_THEME,
      icon: copy.icon,
      eyebrow: TRIAL_COMEBACK_COPY.eyebrow,
      title: copy.title,
      body: copy.body,
      primary: { label: TRIAL_COMEBACK_COPY.button, action: comebackAction },
      dismissible: true,
    },
  ];
}

export const trialComeback: PromoDefinition = {
  key: TRIAL_COMEBACK_PROMO_KEY,
  kind: 'promo',
  score: CONVERSION_PROMO_SCORES.trial_comeback,
  // A dismissal hides the card for 48 h (the offer stays reachable from the Workouts entry points);
  // gone for good once the person subscribes.
  caps: { cooldownHoursAfterDismiss: 48, hideAfterConversion: true },
  requiresState: true,
  audience: ({ ctx, journey }) => {
    const conversion = journey.conversion;
    // Kill-switch obedience: an app that did not declare conversion@1 cannot open the offer screen.
    if (conversion?.client !== true) return 'no_conversion_client';
    if (ctx.isPro === true) return 'already_pro';
    if (ctx.subscriptionsEnabled === false) return 'subscriptions_off';
    const offer = conversion.offer;
    if (!offer || (offer.status !== 'ready' && offer.status !== 'open')) return 'no_offer';
    if (offer.platformHold) return 'platform_hold';
    return null;
  },
  creatives: ({ journey }) => trialComebackCreatives(journey.conversion?.offer),
};

// ---------------------------------------------------------------------------- trial_recap

/** A dismissal hides the recap for 14 days: longer than what is left of any trial it shows in. */
export const TRIAL_RECAP_DISMISS_COOLDOWN_HOURS = 336;

/** `open_screen@1 {"screen":"log_meal"}`; a client that cannot open the logger opens the food log. */
const recapAction: PromoAction = {
  type: 'open_screen',
  params: { screen: 'log_meal' },
  fallback: [{ type: 'open_screen', params: { screen: 'food_log' } }],
};

const RECAP_ICONS: Record<JourneyTrialRecap['variant'], IconKey> = { active: 'chart_bar', renewal_off: 'chart_bar', kickstart: 'camera' };

/** The one creative of the card for this recap (none without one). Banner, icon key, no emoji, no countdown. */
export function trialRecapCreatives(recap: JourneyTrialRecap | null | undefined): CreativeOption[] {
  const copy = trialRecapCardCopy(recap);
  if (!copy || copy.title.length > TEXT_LIMITS.title || copy.body.length > TEXT_LIMITS.body) return [];
  return [
    {
      id: `trial_recap_${copy.variant}`,
      weight: 100,
      layout: 'banner',
      theme: COMEBACK_THEME,
      icon: RECAP_ICONS[copy.variant],
      eyebrow: copy.eyebrow,
      title: copy.title,
      body: copy.body,
      primary: { label: copy.button, action: recapAction },
      dismissible: true,
    },
  ];
}

export const trialRecap: PromoDefinition = {
  key: TRIAL_RECAP_PROMO_KEY,
  // Utility, not marketing: it reports the person's own activity and opens the meal logger.
  kind: 'utility',
  score: CONVERSION_PROMO_SCORES.trial_recap,
  caps: { cooldownHoursAfterDismiss: TRIAL_RECAP_DISMISS_COOLDOWN_HOURS },
  requiresState: true,
  audience: ({ journey }) => {
    const conversion = journey.conversion;
    const recap = conversion?.recap;
    // No recap on the journey: not in a trial, before recapAt, the trial ended, the switch is off,
    // or the read failed. Unknown never matches.
    if (!recap) return 'no_recap';
    // Reach (`trial_recap`): conversion@1 requests, and every promo@1 request under `all_clients`.
    if (conversion?.client !== true && recap.allClients !== true) return 'no_conversion_client';
    return null;
  },
  creatives: ({ journey }) => trialRecapCreatives(journey.conversion?.recap),
};
