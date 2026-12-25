/**
 * The four v1 system promos (ACTIVATION_JOURNEY_SPEC §3), defined in code.
 * Ops pause them with PROMOS_DISABLED_KEYS; copy changes ship with the server.
 *
 * All copy is honest product copy: no invented stats or social proof, and
 * pro_value only claims what Pro really unlocks right now (creatives backed by
 * a feature gate are only offered while that gate is live — see
 * EntitlementService / feature_gates; the Fitzy weekly plan + memory are Pro
 * by tier, FITZY_V2_SPEC).
 */
import { TIER_LIMITS } from '../config/tier-limits';
import { DEFAULT_TRIAL_DAYS, trialDayAdjective } from '../config/trial';
import type { IconKey } from '../design/icons';
import { SLOT_DEFS, slotForMinutes, type MealSlot } from '../journey/meal-slots';

import { trialComeback, trialRecap } from './conversion-promos';
import type { CreativeOption, PromoDefinition, PromoMatchInput } from './engine';
import type { PromoAction, PromoTheme } from './types';

/**
 * Feed score anchors (DefaultRanker: header 990, campaign 970, hydration 960,
 * referral 950, pro_upsell 940, fitzy_focus 900). With at most 2 promo-category
 * cards per promo@1 feed (G7), ranking decides who stays: the activation
 * promos outrank the evergreen referral card (it returns once they're logged,
 * dismissed or capped). Rules can still boost/move `promo:<key>` or `referral`.
 */
export const PROMO_SCORES = {
  first_meal: 985, // directly under the header (position ≤ 2, guardrail-pinned)
  log_meal_now: 965, // just under a campaign card, above hydration
  fitzy_recommendations: 956, // the personalized paywall card: just above pro_value, which steps aside while it shows
  pro_value: 955, // above referral (paywall reach is an activation goal), where pro_upsell sat otherwise
  meet_fitzy: 905, // just above the Fitzy focus card
  synced_while_away: 980, // facts the user has not seen yet: right under the header
} as const;

/** Hours after sign-up before pro_value may show (never before the user has seen value). */
export const PRO_VALUE_MIN_HOURS_SINCE_SIGNUP = 18;

export const PAYWALL_PLACEMENT_FEED = 'feed_pro_value';
export const PAYWALL_PLACEMENT_FITZY_RECOMMENDATIONS = 'fitzy_recommendations';

const theme = (colors: string[]): PromoTheme => ({ background: { kind: 'gradient', colors }, foreground: 'light' });

const THEMES = {
  firstMeal: theme(['#312E81', '#6D28D9', '#BE185D']),
  logMeal: theme(['#064E3B', '#047857', '#0E7490']),
  pro: theme(['#1E1B4B', '#4338CA', '#7C3AED']),
  fitzy: theme(['#0C4A6E', '#0369A1', '#6D28D9']),
};

const logMealAction = (meal?: MealSlot): PromoAction => ({
  type: 'open_screen',
  params: { screen: 'log_meal', ...(meal ? { meal } : {}) },
  fallback: [{ type: 'open_screen', params: { screen: 'food_log' } }],
});

const hoursSince = (iso: string | null, now: Date): number | null => {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : (now.getTime() - t) / 3_600_000;
};

// ---------------------------------------------------------------------------- first_meal

export const firstMeal: PromoDefinition = {
  key: 'first_meal',
  kind: 'utility',
  score: PROMO_SCORES.first_meal,
  caps: { cooldownHoursAfterDismiss: 24, hideAfterConversion: true },
  // Utility: worth showing even when the state read failed.
  requiresState: false,
  audience: ({ journey }) => (journey.hasLoggedMeal === false ? null : journey.hasLoggedMeal === null ? 'meals_unknown' : 'has_meal'),
  creatives: () => [
    {
      id: 'first_meal_v1',
      weight: 100,
      layout: 'hero',
      theme: THEMES.firstMeal,
      icon: 'camera',
      emoji: '📸',
      eyebrow: 'Your first step',
      title: 'Snap your first meal',
      body: "Take a photo of what you're eating and get calories and macros in seconds. Or just describe it.",
      primary: { label: 'Snap a meal', action: logMealAction() },
      dismissible: true,
    },
  ],
};

// ---------------------------------------------------------------------------- log_meal_now

export const LOG_MEAL_COPY: Record<MealSlot, { title: string; body: string; icon: IconKey; emoji: string; label: string }> = {
  breakfast: { title: 'Log your breakfast', body: 'Snap it and see calories and macros in seconds.', icon: 'meal', emoji: '🍳', label: 'Log breakfast' },
  lunch: { title: 'Log your lunch', body: 'A quick photo is all it takes.', icon: 'meal', emoji: '🥗', label: 'Log lunch' },
  snack: { title: 'Log your snack', body: "Snap it so today's picture is complete.", icon: 'meal', emoji: '🍎', label: 'Log snack' },
  dinner: { title: 'Log your dinner', body: 'Snap dinner to round out your day.', icon: 'meal', emoji: '🍽️', label: 'Log dinner' },
};

/**
 * The open slot right now (the user's local meal window, not yet logged), or null.
 * Independent of the meal-reminder PUSH toggles: those only control notifications,
 * so the card covers all four meals (snack's push is off by default).
 */
export function openSlot({ journey }: PromoMatchInput): MealSlot | null {
  const slot = slotForMinutes(journey.localMinutes);
  if (!slot || !journey.loggedSlotsToday || journey.loggedSlotsToday.includes(slot)) return null;
  return slot;
}

export const logMealNow: PromoDefinition = {
  key: 'log_meal_now',
  kind: 'promo',
  score: PROMO_SCORES.log_meal_now,
  caps: { cooldownHoursAfterDismiss: 2 },
  requiresState: true,
  audience: (input) => {
    const { journey } = input;
    if (journey.hasLoggedMeal !== true) return journey.hasLoggedMeal === null ? 'meals_unknown' : 'no_meal_yet';
    if (journey.loggedSlotsToday === null) return 'slots_unknown';
    const slot = slotForMinutes(journey.localMinutes);
    if (!slot) return 'outside_slots';
    if (journey.loggedSlotsToday.includes(slot)) return 'slot_logged';
    return null;
  },
  creatives: (input) => {
    const slot = openSlot(input);
    if (!slot) return [];
    const c = LOG_MEAL_COPY[slot];
    return [
      {
        id: `log_meal_now_${slot}`,
        weight: 100,
        layout: 'banner',
        theme: THEMES.logMeal,
        icon: c.icon,
        emoji: c.emoji,
        title: c.title,
        body: c.body,
        primary: { label: c.label, action: logMealAction(slot) },
        dismissible: true,
      },
    ];
  },
};

// ---------------------------------------------------------------------------- pro_value

const paywallAction: PromoAction = { type: 'paywall', params: { placement: PAYWALL_PLACEMENT_FEED } };

/**
 * A/B creatives. `requires` = feature gates that must be live (premium) for
 * the claim to be true; a creative whose gate is dark is not offered.
 */
export function proValueCreatives(live: Set<string> | null): CreativeOption[] {
  const has = (k: string) => live?.has(k) === true;
  const historyBody = has('ads_removed')
    ? 'Pro keeps your full history and trends, and removes ads.'
    : `Pro keeps your full history and trends, not just the last ${TIER_LIMITS.free.historyDays} days.`;
  return [
    {
      id: 'pro_value_scans',
      weight: 34,
      available: has('food_ai_unlimited'),
      layout: 'banner',
      theme: THEMES.pro,
      icon: 'camera',
      emoji: '📸',
      eyebrow: 'FitCircle Pro',
      title: "See exactly what's in every bite",
      // No number: the free allowance is lifetime + remote config (TRIAL_FIRST_SPEC §5–§6), so a
      // static count could be wrong for this viewer. Never "unlimited" about scans: Pro scans are
      // metered by a fair-use ceiling (CONVERSION_SPRINT_SPEC §8.6).
      body: 'With Pro, every photo and description gets its calories and macros.',
      primary: { label: 'See Pro', action: paywallAction },
      dismissible: true,
    },
    {
      // Weekly plan + memory are Pro by tier (FITZY_V2_SPEC), independent of feature_gates.
      id: 'pro_value_coach',
      weight: 33,
      layout: 'banner',
      theme: THEMES.pro,
      icon: 'calendar',
      emoji: '🗓️',
      eyebrow: 'FitCircle Pro',
      title: 'A coach that plans your week',
      body: 'With Pro, Fitzy builds a weekly plan around your goals and remembers what works for you.',
      primary: { label: 'See Pro', action: paywallAction },
      dismissible: true,
    },
    {
      id: 'pro_value_history',
      weight: 33,
      available: has('history_extended'),
      layout: 'banner',
      theme: THEMES.pro,
      icon: 'trend',
      emoji: '📈',
      eyebrow: 'FitCircle Pro',
      title: 'Your whole journey, in one place',
      body: historyBody,
      primary: { label: 'See Pro', action: paywallAction },
      dismissible: true,
    },
  ];
}

export const proValue: PromoDefinition = {
  key: 'pro_value',
  kind: 'promo',
  score: PROMO_SCORES.pro_value,
  caps: { perWeek: 3, cooldownHoursAfterDismiss: 48, hideAfterConversion: true },
  requiresState: true,
  audience: ({ ctx, journey }) => {
    if (ctx.isPro !== false) return ctx.isPro === null ? 'tier_unknown' : 'already_pro';
    if (ctx.subscriptionsEnabled !== true) return 'subscriptions_off';
    if (journey.hasLoggedMeal !== true) return journey.hasLoggedMeal === null ? 'meals_unknown' : 'no_meal_yet';
    const h = hoursSince(journey.signupAt, ctx.now);
    if (h === null) return 'signup_unknown';
    if (h < PRO_VALUE_MIN_HOURS_SINCE_SIGNUP) return 'too_new';
    return null;
  },
  creatives: ({ liveProFeatures }) => proValueCreatives(liveProFeatures),
};

// ---------------------------------------------------------------------------- meet_fitzy

export const FITZY_PROMPT_MAX = 200;
const MEAL_TITLE_MAX = 120;

/** The chat prefill seeded from the user's last meal (plain text, ≤ 200). */
export function fitzyPromptFor(lastMeal: PromoMatchInput['journey']['lastMeal']): string {
  const title = (lastMeal?.title ?? '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f<>[\]`]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const meal = lastMeal?.mealType && lastMeal.mealType in SLOT_DEFS ? lastMeal.mealType : 'meal';
  if (!title) return 'What do you think of my last meal?';
  const clipped = [...title].length > MEAL_TITLE_MAX ? `${[...title].slice(0, MEAL_TITLE_MAX - 1).join('').trimEnd()}…` : title;
  return `What do you think of my ${meal}: ${clipped}?`.slice(0, FITZY_PROMPT_MAX);
}

export const meetFitzy: PromoDefinition = {
  key: 'meet_fitzy',
  kind: 'promo',
  score: PROMO_SCORES.meet_fitzy,
  caps: { cooldownHoursAfterDismiss: 72, hideAfterConversion: true },
  requiresState: true,
  audience: ({ journey }) => {
    if (journey.hasLoggedMeal !== true) return journey.hasLoggedMeal === null ? 'meals_unknown' : 'no_meal_yet';
    if (journey.fitzyOpenedAt === undefined) return 'fitzy_unknown';
    if (journey.fitzyOpenedAt !== null) return 'fitzy_opened';
    return null;
  },
  creatives: ({ ctx, journey }) => {
    // Pro / trial users can chat: the original card, prompt prefilled from their last meal.
    if (ctx?.isPro === true) {
      return [
        {
          id: 'meet_fitzy_v1',
          weight: 100,
          layout: 'banner',
          theme: THEMES.fitzy,
          icon: 'chat',
          emoji: '💬',
          title: 'Meet Fitzy, your AI coach',
          body: 'Ask anything about your meals. Fitzy can tell you what is working and what to try next.',
          primary: {
            label: 'Chat with Fitzy',
            action: { type: 'open_screen', params: { screen: 'fitzy', prompt: fitzyPromptFor(journey.lastMeal) }, fallback: [{ type: 'open_screen', params: { screen: 'fitzy' } }] },
          },
          dismissible: true,
        },
      ];
    }
    // Free users (TRIAL_FIRST_SPEC §3.1): no promise of free chat and no prefilled question that
    // would end in the paywall. The daily focus is free; chat is Pro (with a trial when eligible).
    return [
      {
        id: journey?.trialEligible === true ? 'meet_fitzy_free_trial' : 'meet_fitzy_free',
        weight: 100,
        layout: 'banner',
        theme: THEMES.fitzy,
        icon: 'chat',
        emoji: '💬',
        title: 'Meet Fitzy, your AI coach',
        body:
          journey?.trialEligible === true
            ? `Get a free daily focus from Fitzy. Chatting with Fitzy is part of Pro, with a free ${trialDayAdjective(journey?.trialDays ?? DEFAULT_TRIAL_DAYS)} trial.`
            : 'Get a free daily focus from Fitzy. Chatting with Fitzy is part of Pro.',
        primary: { label: 'Meet Fitzy', action: { type: 'open_screen', params: { screen: 'fitzy' } } },
        dismissible: true,
      },
    ];
  },
};

// ---------------------------------------------------------------------------- fitzy_recommendations

/**
 * Trial-first teaser (docs/TRIAL_FIRST_SPEC.md §3). Shows EARLY (session 1, no sign-up delay — most
 * users are lost on day 0) to free (non-Pro, non-trial) users whose onboarding is complete with at
 * least one goal AND for whom a REAL free weekly-plan preview exists (generated eagerly at
 * onboarding completion — plan-warmup.ts), so "Fitzy has recommendations for you" is literally true.
 * Trial copy only when the user can still start the trial.
 */
export function fitzyRecommendationsCreatives(trialEligible: boolean, trialDays: number = DEFAULT_TRIAL_DAYS): CreativeOption[] {
  const action: PromoAction = { type: 'paywall', params: { placement: PAYWALL_PLACEMENT_FITZY_RECOMMENDATIONS } };
  return [
    {
      id: trialEligible ? 'fitzy_recs_trial' : 'fitzy_recs_pro',
      weight: 100,
      layout: 'banner',
      theme: THEMES.fitzy,
      icon: 'sparkles',
      emoji: '✨',
      eyebrow: 'Fitzy',
      title: 'Fitzy has recommendations for you',
      body: trialEligible
        ? `Start your free ${trialDayAdjective(trialDays)} trial to get your personalized plan.`
        : 'Go Pro to get your personalized weekly plan from Fitzy.',
      primary: { label: trialEligible ? 'Start free trial' : 'See Pro', action },
      dismissible: true,
    },
  ];
}

export const fitzyRecommendations: PromoDefinition = {
  key: 'fitzy_recommendations',
  kind: 'promo',
  score: PROMO_SCORES.fitzy_recommendations,
  // Early but not spammy: shown on at most 3 distinct days a week (any number of sessions within a
  // day — the D0 window is the point), gone for 72 h after a dismiss, gone for good after a purchase.
  caps: { perWeek: 3, cooldownHoursAfterDismiss: 72, hideAfterConversion: true },
  requiresState: true,
  audience: ({ ctx, journey }) => {
    if (ctx.isPro !== false) return ctx.isPro === null ? 'tier_unknown' : 'already_pro';
    if (ctx.subscriptionsEnabled !== true) return 'subscriptions_off';
    if (journey.fitzyRecommendationsReady !== true) return journey.fitzyRecommendationsReady == null ? 'goals_unknown' : 'no_goals';
    if (journey.fitzyPlanReady !== true) return journey.fitzyPlanReady === false ? 'no_plan_yet' : 'plan_unknown';
    return null;
  },
  creatives: ({ journey }) => fitzyRecommendationsCreatives(journey.trialEligible === true, journey.trialDays),
};

/**
 * One paywall card at a time: when fitzy_recommendations is selected, pro_value steps aside
 * (the personalized card is the stronger, more specific reason to start the trial), and so does
 * meet_fitzy (one Fitzy card). A Pro lifecycle card still supersedes the paywall cards
 * (pro-lifecycle SUPERSEDED_PROMO_KEYS).
 */
export const PROMO_EXCLUSIONS: ReadonlyArray<{ winner: string; loser: string }> = [
  { winner: 'fitzy_recommendations', loser: 'pro_value' },
  // One Fitzy card at a time on day 0: the personalized teaser replaces the generic intro.
  { winner: 'fitzy_recommendations', loser: 'meet_fitzy' },
];

// ---------------------------------------------------------------------------- synced_while_away

/**
 * "Synced while you were away" (docs/PUSH_NOTIFICATIONS.md §8.5): the same facts
 * as the health_sync_update push the user has not opened (last 24 h). A
 * utility card (not a promo): it reports the user's own data.
 */
export const syncedWhileAway: PromoDefinition = {
  key: 'synced_while_away',
  kind: 'utility',
  score: PROMO_SCORES.synced_while_away,
  caps: { cooldownHoursAfterDismiss: 24 },
  requiresState: false,
  audience: ({ journey }) => (journey.healthSyncAway ? null : 'nothing_synced'),
  creatives: ({ journey }) => {
    const s = journey.healthSyncAway;
    if (!s) return [];
    const steps = s.kind === 'step_goal';
    return [
      {
        id: `synced_while_away_${steps ? 'steps' : 'workout'}`,
        weight: 100,
        layout: 'banner',
        theme: THEMES.logMeal,
        icon: steps ? 'steps' : 'stopwatch',
        emoji: steps ? '👟' : '⏱️',
        eyebrow: 'Synced while you were away',
        title: s.title.slice(0, 44),
        body: s.body.replace(/\s*Tap to see[^.]*\.?$/, '').slice(0, 120),
        primary: steps
          ? { label: 'See your steps', action: { type: 'open_screen', params: { screen: 'step_history' }, fallback: [{ type: 'dismiss', params: {} }] } }
          : { label: 'Got it', action: { type: 'dismiss', params: {} } },
        dismissible: true,
      },
    ];
  },
};

/**
 * In evaluation order (ranking is by score, not this order). New promos are appended:
 * api/admin/home-feed/__tests__/promo-styles-routes.test.ts pins the ordered key list.
 * `trial_comeback` and `trial_recap` are defined in conversion-promos.ts (CONVERSION_SPRINT_SPEC §4.7, §7.1).
 */
export const SYSTEM_PROMOS: readonly PromoDefinition[] = [firstMeal, logMealNow, fitzyRecommendations, proValue, meetFitzy, syncedWhileAway, trialComeback, trialRecap];

export const SYSTEM_PROMO_KEYS = SYSTEM_PROMOS.map((p) => p.key);
