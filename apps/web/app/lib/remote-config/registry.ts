/**
 * Remote config registry (docs/TRIAL_FIRST_SPEC.md §6). Keys, types, bounds and code
 * defaults live here: adding a key needs a deploy, changing a value (Admin Tools →
 * remote_config_defaults / remote_config_rules) does not.
 *
 * Types: `int` (bounded integer), `enum` (one of `options`), `string_list` (array of
 * strings matching `itemPattern`, at most `maxItems`). Server-side only: no client
 * endpoint serves these values, EXCEPT the keys in CLIENT_VISIBLE_KEYS, which
 * GET /api/mobile/paywall/config serves (docs/PAYWALL_DEFAULT_PLAN.md). That route
 * reads exactly those keys by name; it never takes a key from the request.
 *
 * Premium abuse ceilings are deliberately NOT here (lib/config/tier-limits.ts).
 */

import { REVIEW_EMAILS, TEST_LAB_DOMAINS } from '@/lib/ads/test-users';
import { SHIELD_RULES } from '@/lib/streaks/streak-config';

export type RemoteConfigType = 'int' | 'enum' | 'string_list';

export type RemoteConfigValue = number | string | string[];

interface KeyDefBase {
  unit: string;
  description: string;
}

export interface IntKeyDef extends KeyDefBase {
  type: 'int';
  /** Served when no rule matches and no admin default is set (or both are invalid). */
  default: number;
  min: number;
  max: number;
}

export interface EnumKeyDef extends KeyDefBase {
  type: 'enum';
  default: string;
  options: readonly string[];
}

export interface StringListKeyDef extends KeyDefBase {
  type: 'string_list';
  default: readonly string[];
  maxItems: number;
  /** Every item must match this (RegExp source, anchored). */
  itemPattern: string;
}

export type RemoteConfigKeyDef = IntKeyDef | EnumKeyDef | StringListKeyDef;

/** An exact email, or `@domain` (empty local part) for every address at that domain. */
const EMAIL_OR_DOMAIN_PATTERN = '^[^\\s@]*@[A-Za-z0-9-]+(\\.[A-Za-z0-9-]+)+$';

const UUID_PATTERN = '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';

export const REMOTE_CONFIG_REGISTRY = {
  free_food_ai_analyses_total: {
    type: 'int',
    default: 5,
    min: 0,
    max: 1000,
    unit: 'analyses (lifetime)',
    description: 'Lifetime AI food analyses (photo, voice, describe, Fix, estimate-item) for non-paying users. Pro / trial users only have the daily abuse ceiling.',
  },
  free_fitzy_messages_per_day: {
    type: 'int',
    default: 0,
    min: 0,
    max: 200,
    unit: 'messages/day',
    description: 'Fitzy chat messages per UTC day for non-paying users. 0 = chat requires Pro or a free trial (the first message opens the paywall).',
  },
  trial_days: {
    type: 'int',
    default: 7,
    min: 1,
    max: 31,
    unit: 'days',
    description:
      'Length of the FitCircle Pro free trial: the Stripe web checkout trial (platform web) and every server-written trial promise (paywall headlines, food AI / Fitzy upgrade messages, promo cards, Pro lifecycle copy). MUST equal the App Store / Play intro offer for that platform. Change it with Admin Tools → Free trial (trial sync, docs/TRIAL_SYNC.md), which updates both stores first and then this default.',
  },
  integrity_enforce_android: {
    type: 'enum',
    default: 'block',
    options: ['block', 'log', 'off'],
    unit: 'mode',
    description:
      'Android app-integrity checks for clients that declare integrity_v1. block = a failing device gets 403 INTEGRITY_FAILED; log = verify and record but allow; off = skip verification.',
  },
  integrity_device_error_fail_open: {
    type: 'enum',
    default: 'true',
    options: ['true', 'false'],
    unit: 'boolean',
    description:
      'true = an integrity_v1 client with no token because of its phone (outdated Play Store / Play services, Play unreachable, timeouts) is allowed and recorded as device_error:<code>. false = those requests are blocked again (missing_token).',
  },
  integrity_internal_error_policy: {
    type: 'enum',
    default: 'block',
    options: ['block', 'fail_open'],
    unit: 'mode',
    description:
      'What an integrity_v1 Android request gets when the integrity check breaks on OUR side (a bug: request body read before the check, unexpected exception). block = 503 INTEGRITY_UNAVAILABLE, retryable ("try again"; never the device-block screen; refresh keeps the session). fail_open = allow and record (the pre-2026-11-13 behaviour). Emergency switch only: Google / network / database outages always fail open regardless.',
  },
  integrity_bypass_user_ids: {
    type: 'string_list',
    default: [],
    maxItems: 200,
    itemPattern: UUID_PATTERN,
    unit: 'user ids',
    description: 'Internal test accounts allowed to sign in and stay signed in (login + refresh only) from builds that fail the Android integrity check.',
  },
  integrity_reviewer_emails: {
    type: 'string_list',
    default: [...REVIEW_EMAILS, ...TEST_LAB_DOMAINS.map((d) => `@${d}`)],
    maxItems: 200,
    itemPattern: EMAIL_OR_DOMAIN_PATTERN,
    unit: 'emails / @domains',
    description:
      'App Store / Play reviewer and pre-launch robot accounts never blocked by the app-integrity check. Exact emails apply to login (after the password check), Google sign-in (verified id token) and refresh (verified refresh token); @domain entries apply to Google sign-in only (the only place the mailbox is proven). Never on register. Platform-agnostic (Android Play Integrity now, iOS App Attest later).',
  },
  // Retention fixes (2026-11-09). Kill switches: set the default to 'off' in Admin Tools.
  day1_morning_push: {
    type: 'enum',
    default: 'on',
    options: ['on', 'off'],
    unit: 'switch',
    description:
      'Day-1 morning push: one personalised push the local morning after sign-up (circle / breakfast / start-a-circle), skipped when the user already opened the app that morning. Daily cap, quiet hours and the Journey toggle still apply. off = never sent (a rule can turn it off for one platform or channel).',
  },
  day1_morning_push_hour: {
    type: 'int',
    default: 8,
    min: 6,
    max: 11,
    unit: 'local hour',
    description: 'Local hour the Day-1 morning push starts going out (sent from :00 to :59 of this hour, user-local time).',
  },
  quiet_hours_deferral: {
    type: 'enum',
    default: 'on',
    options: ['on', 'off'],
    unit: 'switch',
    description:
      'on = setup / meal-reminder / Day-1 pushes that hit quiet hours are held and released at the end of quiet hours (user-local, at most one held push per user per morning, cap re-checked). off = they are dropped as before.',
  },
  // Paywall default plan (docs/PAYWALL_DEFAULT_PLAN.md). Served to the apps by
  // GET /api/mobile/paywall/config (iOS 1.1.4 b98+, Android 1.1.4 vc61+; older apps keep monthly).
  paywall_default_plan: {
    type: 'enum',
    default: 'annual',
    options: ['annual', 'monthly'],
    unit: 'plan',
    description:
      'Plan pre-selected when a paywall opens (onboarding, standard, contextual, Locked). A deep-link plan= or an experiment arm that forces a plan (e.g. annualOnly) still wins. Read by the apps at launch / sign-in and re-checked when the paywall opens.',
  },
  paywall_badge_plan: {
    type: 'enum',
    default: 'annual',
    options: ['annual', 'monthly', 'none'],
    unit: 'plan',
    description:
      'Plan row that shows the "Best value" badge on the paywall. none = no badge. Hidden when that plan is not in the store offering.',
  },
  // Streak shield economy (docs/STREAKS-SPEC.md). Served to every app and the web
  // as `shield_rules` on the streak responses, so no client hard-codes these numbers.
  streak_shield_earn_interval_days: {
    type: 'int',
    default: SHIELD_RULES.EARN_INTERVAL_DAYS,
    min: 3,
    max: 60,
    unit: 'streak days',
    description:
      'Free users earn exactly 1 streak shield each time their streak reaches a multiple of this many days (7 = day 7, 14, 21, ...). Pro users have unlimited shields. Never retroactive: only streak growth after the change earns at the new interval.',
  },
  streak_shield_starter_count: {
    type: 'int',
    default: SHIELD_RULES.STARTER_SHIELDS,
    min: 0,
    max: 3,
    unit: 'shields',
    description:
      'Shields a new user starts with, granted once when they complete onboarding (an inventory first created any other way starts with the same number). Never above the max balance. Existing users are not topped up when this changes.',
  },
  streak_shield_max_balance: {
    type: 'int',
    default: SHIELD_RULES.MAX_SHIELD_BALANCE,
    min: 1,
    max: 10,
    unit: 'shields',
    description:
      'Most shields a free user can bank across all shield types (earned, starter, bought with XP). Shields earned while the bank is full are dropped. Lowering it never takes shields away; users above it just stop earning until they are below it.',
  },
  // Trial timeline on every paywall placement (docs/ENGAGEMENT_115_SPEC.md §14.1). Served as
  // `trialTimeline: boolean` by GET /api/mobile/paywall/config (1.1.5 apps; older apps ignore it).
  paywall_trial_timeline: {
    type: 'enum',
    default: 'on',
    options: ['on', 'off'],
    unit: 'switch',
    description:
      'on = every paywall placement shows the trial timeline (today / reminder / first charge) under the plan cards when the selected plan has a confirmed free trial (never shown otherwise). off = hidden on every placement except where the onboarding_paywall arm payload trial_timeline says true (the arm payload wins on onboarding).',
  },
  // Release 1.1.5 engagement (docs/ENGAGEMENT_115_SPEC.md §8). The daily-scan and weekly-Fitzy
  // allowances stay 0 by default; deploy adds `{platforms:['ios'|'android'], appVersionGte:'1.1.5'}`
  // rules (→ 2 and → 3). Requests without a version (crons, web, old builds) resolve 0 = 1.1.4 behaviour.
  free_food_ai_daily_after_total: {
    type: 'int',
    default: 0,
    min: 0,
    max: 50,
    unit: 'scans per local day',
    description:
      'Free AI scans per local day (X-Client-Timezone) once the lifetime starter allowance (free_food_ai_analyses_total) is used up. 0 = none (the starter allowance is all a free user gets, 1.1.4 behaviour). Only give it to apps >= 1.1.5 via version rules: older apps pre-gate on the lifetime count.',
  },
  free_fitzy_messages_per_week: {
    type: 'int',
    default: 0,
    min: 0,
    max: 100,
    unit: 'messages per local week (Mon 00:00)',
    description:
      'Free Fitzy messages per local week (Monday 00:00 in X-Client-Timezone). > 0 replaces free_fitzy_messages_per_day for that request. 0 = off (the daily key applies). Onboarding-tour messages and messages sent on a trial never count. Only for apps >= 1.1.5 via version rules.',
  },
  meal_share_prompt: {
    type: 'enum',
    default: 'on',
    options: ['on', 'off'],
    unit: 'switch',
    description:
      'Served as entitlements clientConfig.mealSharePrompt. on = the 1.1.5 meal-logged success sheet shows the "Share to circles" card (nothing is posted until the user taps Share). off = the success sheet shows without the card.',
  },
  meal_share_large_circle_threshold: {
    type: 'int',
    default: 20,
    min: 2,
    max: 500,
    unit: 'active members',
    description:
      'Circles with more active members than this (the user included) start with the share toggle OFF on the meal-logged success sheet (share-targets reason large_circle).',
  },
  streak_save_offer: {
    type: 'enum',
    default: 'on',
    options: ['on', 'off'],
    unit: 'switch',
    description:
      'on = the next-day push for a free user whose streak broke with no shield is a streak_save_offer (save it with Pro), and entitlements clientConfig.streakSaveOffer shows the dashboard "Save your streak" card instead of the auto-fired shield paywall. off = a plain dont_miss_twice push and the old dashboard behaviour.',
  },
  streak_save_offer_min_streak: {
    type: 'int',
    default: 3,
    min: 2,
    max: 30,
    unit: 'streak days',
    description: 'Smallest lost streak that gets a streak save offer (push + GET /streaks/save-offer). Shorter streaks get the streak_restart variant.',
  },
  streak_milestone_push: {
    type: 'enum',
    default: 'on',
    options: ['on', 'off'],
    unit: 'switch',
    description:
      'on = a milestone_achieved push when a streak milestone was reached but the app did not show the celebration in-app (no streak_celebration_v1 client feature, or a background sync claim). off = never pushed (the in-app pending celebration still works).',
  },
  dont_miss_twice_push: {
    type: 'enum',
    default: 'on',
    options: ['on', 'off'],
    unit: 'switch',
    description:
      'Per-user switch for the next-day "Don\'t miss twice" / streak save push (cron, so only userIds / percent rules match: there is no platform or version). The hard kill is the env DONT_MISS_TWICE_PUSH_ENABLED.',
  },
  // 1.1.5 (2026-11-17): the nightly "N of M checked in today" summary cards cluttered circle chat.
  // 1.1.5 apps show a live "Today: N of M checked in" strip above the thread instead
  // (GET /circles/:id/messages todayCheckins). Global switch: the cron has no user context.
  circle_daily_summary_post: {
    type: 'enum',
    default: 'off',
    options: ['on', 'off'],
    unit: 'switch',
    description:
      'on = the nightly circle-daily-summary cron writes a daily_summary chat post ("2 of 6 checked in today") into each circle with a check-in (pre-1.1.5 behaviour). off = no chat post; the bundled circle_daily_summary push still goes out. Already-stored posts are untouched (1.1.5 apps hide them, older apps still show them). Resolved without a user (only the admin default applies).',
  },
  // Rewarded Pro (docs/REWARDED_PRO_SPEC.md §1): rewarded videos that unlock a Pro pass, Fitzy
  // messages or a streak shield, plus Pro days for circle-round winners. Served to the apps only
  // through GET /api/mobile/rewards, paywall config rewardedOption/skipAllowed, the rewarded_offer@1
  // feed card and Fitzy details.rewarded — and only to clients that declare rewarded@1.
  rewarded_ads_enabled: {
    type: 'int',
    default: 1,
    min: 0,
    max: 1,
    unit: 'switch (0/1)',
    description: 'Master switch for rewarded videos. 0 = no rewarded offer anywhere (rewards endpoint, feed card, Fitzy limit, paywall), and the onboarding paywall shows "Later" again. Winner Pro days are separate (winner_pro_days).',
  },
  rewarded_pro_pass_hours: {
    type: 'int',
    default: 24,
    min: 1,
    max: 168,
    unit: 'hours',
    description: 'Length of one rewarded Pro pass. A pass claimed while one is running extends it from its current end.',
  },
  rewarded_pro_pass_window_days: {
    type: 'int',
    default: 7,
    min: 0,
    max: 60,
    unit: 'days since signup',
    description: 'Pro passes are offered while days since signup < this (0 = never). After it, the feed card offers Fitzy messages (or a shield) instead.',
  },
  rewarded_feed_offer: {
    type: 'enum',
    default: 'auto',
    options: ['auto', 'pro_pass'],
    unit: 'feed card offer',
    description:
      'What the Home feed video card offers. auto = a Pro pass inside the signup window (rewarded_pro_pass_window_days), else Fitzy messages or a shield. pro_pass = the Pro pass for every free user, outside paywalls (feed card, its Keep Pro chip and pass-ending push); paywalls keep the signup window. The daily cap still applies.',
  },
  rewarded_pro_pass_max_per_day: {
    type: 'int',
    default: 1,
    min: 0,
    max: 5,
    unit: 'passes per local day',
    description: 'Pro pass claims per user-local day (X-Client-Timezone, else the profile timezone).',
  },
  rewarded_fitzy_messages: {
    type: 'int',
    default: 10,
    min: 1,
    max: 100,
    unit: 'messages',
    description: 'Extra free Fitzy messages one video unlocks. They add to the free allowance for the rest of the local day (weekly mode: the rest of the local week).',
  },
  rewarded_fitzy_max_per_day: {
    type: 'int',
    default: 2,
    min: 0,
    max: 10,
    unit: 'unlocks per local day',
    description: 'Fitzy message unlocks per user-local day. 0 = never offered.',
  },
  rewarded_shield_max_per_week: {
    type: 'int',
    default: 1,
    min: 0,
    max: 7,
    unit: 'shields per 7 days',
    description: 'Streak shields earnable by video per rolling 7 days (0 = never offered). The shield bank max (streak_shield_max_balance) still applies.',
  },
  rewarded_require_ssv: {
    type: 'int',
    default: 0,
    min: 0,
    max: 1,
    unit: 'switch (0/1)',
    description: '1 = grant only after AdMob server-side verification (SSV) reaches /api/ads/admob-ssv (the client polls). 0 = trust the client reward callback too; SSV is still recorded when it arrives.',
  },
  onboarding_paywall_skip_allowed: {
    type: 'int',
    default: 0,
    min: 0,
    max: 1,
    unit: 'switch (0/1)',
    description: 'rewarded@1 clients only: 0 = hard onboarding paywall (free trial or a video, no "Later"); 1 = also show "Later". Always treated as 1 when rewarded ads are off or the video option is unavailable, so nobody is trapped.',
  },
  // Contextual signals sent with every AdMob request (rewarded + native) by clients that read
  // GET /api/mobile/rewards adTargeting. Hints only: Google decides which ads serve.
  ads_keywords: {
    type: 'string_list',
    default: ['fitness', 'workout', 'gym', 'sports', 'running', 'healthy eating', 'nutrition', 'mobile games'],
    maxItems: 12,
    itemPattern: "^[A-Za-z0-9][A-Za-z0-9 &'-]{1,39}$",
    unit: 'keywords',
    description: 'Keywords describing what users do in the app, sent with every ad request (AdRequest keywords) to nudge ads toward fitness, sports, gyms and games. Hints only.',
  },
  ads_content_urls: {
    type: 'string_list',
    default: ['https://www.fitcircle.ai/'],
    maxItems: 4,
    itemPattern: '^https://[A-Za-z0-9.-]+(/[A-Za-z0-9._~%/?=&-]*)?$',
    unit: 'https URLs',
    description: 'Public pages that describe the app content, for contextual ad targeting. The first is the request content URL; the rest are neighboring content URLs. Empty = none.',
  },
  winner_pro_days: {
    type: 'int',
    default: 7,
    min: 0,
    max: 31,
    unit: 'days',
    description: 'Pro days granted to each winner of a finished circle round (0 = off). Extends running free Pro; skipped for subscribers and trials (they keep the badge only).',
  },
  workouts_free_plan_limit: {
    type: 'int',
    default: 3,
    min: 1,
    max: 50,
    unit: 'saved plans',
    description: 'Saved (non-archived) workout plans a free user may keep (docs/WORKOUTS_SPEC.md §10.1). Pro (workouts_unlimited_plans) is unlimited.',
  },
  workouts_teaser_enabled: {
    type: 'enum',
    default: 'true',
    options: ['true', 'false'],
    unit: 'boolean',
    description:
      'Kill switch of the Home feed Workouts teaser card (workouts_teaser@1, docs/WORKOUTS_SPEC.md §10.5). false = the card is never served; the Workouts Pro gate itself is unaffected.',
  },
  workouts_teaser_cooldown_days: {
    type: 'int',
    default: 7,
    min: 0,
    max: 60,
    unit: 'days',
    description: 'Days the Workouts teaser card stays hidden after the user dismisses it (0 = it comes back on the next feed load).',
  },
  workouts_teaser_media_slugs: {
    type: 'string_list',
    default: ['goblet-squat', 'barbell-front-squat', 'dumbbell-bench-press', 'romanian-deadlift'],
    maxItems: 10,
    itemPattern: '^[a-z0-9][a-z0-9-]{1,79}$',
    unit: 'exercise slugs',
    description:
      'Library exercises whose licensed demo the Workouts teaser (intro) rotates through, one per user per day. Slugs without media are skipped; no media at all (or media env unset) = the app shows the muscle map.',
  },
  // Wave 0: Q5 Conversion & Survival Sprint (docs/WAVE0_Q5_SPRINT_SPEC.md §7).
  wave0_q5_enabled: {
    type: 'enum',
    default: 'on',
    options: ['on', 'off'],
    unit: 'switch',
    description:
      'Master kill switch for all Wave 0 user-facing changes (21-day Blueprint, starter circles, 5-Minute Save, Q5 offering override, and authenticated Web Workouts v1.2.0). off = instantly reverts every surface without a release.',
  },
  onboarding_blueprint_enabled: {
    type: 'enum',
    default: 'on',
    options: ['on', 'off'],
    unit: 'switch',
    description: 'on = v3_plan and Web /onboarding show the 21-day Blueprint workout match and Commit to 21 days CTA.',
  },
  starter_squad_enabled: {
    type: 'enum',
    default: 'on',
    options: ['on', 'off'],
    unit: 'switch',
    description: 'on = 1-tap auto-matched 21-day Starter Circle (5-8 people) shown in onboarding, starter_squad@1 Home Feed card, and Circles empty state.',
  },
  starter_squad_cooldown_days: {
    type: 'int',
    default: 5,
    min: 1,
    max: 30,
    unit: 'days',
    description: 'Days before a dismissed starter_squad@1 Home Feed card returns.',
  },
  quick_save_enabled: {
    type: 'enum',
    default: 'on',
    options: ['on', 'off'],
    unit: 'switch',
    description: 'on = quick_save@1 5-Minute Save anti-quitter card shown on slip-risk days (missed yesterday or evening unlogged).',
  },
  paywall_offering_id: {
    type: 'enum',
    default: 'default',
    options: ['default', 'q5_trial_14d', 'q5_trial_7d', 'q5_annual_3999_7d', 'q5_annual_3999_3d'],
    unit: 'offering',
    description:
      "Optional RevenueCat offering override served by GET /api/mobile/paywall/config (default = offerings.current). Experiment arm payload offering_id overrides this. Only served while wave0_q5_enabled is on. q5_annual_3999_7d and q5_annual_3999_3d are served only to apps that declare paywall_exit_save@1 (1.2.2 and later). For older apps a rule or default holding one of these two values is skipped: they get the next q5_trial_* value that still applies to them, or no override at all (RevenueCat's current offering). A q5_trial_* value that is overwritten is no longer served to anyone. To keep a live q5_trial_* override for older apps, leave it as the default and add the q5_annual_3999_* value as a rule.",
  },
  web_workouts_enabled: {
    type: 'enum',
    default: 'on',
    options: ['on', 'off'],
    unit: 'switch',
    description: 'on = authenticated Web Workouts v1.2.0 UI at /exercise-log and Workouts nav label. off = reverts Web /exercise-log to the legacy Activity view.',
  },
  // Tiered annual pricing + exit-save offer (docs/PAYWALL_DEFAULT_PLAN.md §6; lib/paywall/exit-save.ts).
  // Everything ships dark: with these defaults no client sees a new price, a struck figure or an offer.
  paywall_anchor_mode: {
    type: 'enum',
    default: 'monthly_12x',
    options: ['monthly_12x', 'reference_annual', 'none'],
    unit: 'mode',
    description:
      "Struck-through comparison on the annual plan. Sent to the apps only together with a q5_annual_3999_* offering; with any other offering the paywall looks as before. monthly_12x = 12 x the monthly price, labelled as paying monthly. reference_annual = the offering's reference_annual package (do not use until that product is really sold). none = no struck figure; the apps keep their Save N% badge, web /upgrade drops its Save N% chip as well.",
  },
  paywall_exit_save_enabled: {
    type: 'enum',
    default: 'off',
    options: ['on', 'off'],
    unit: 'switch',
    description:
      'Kill switch for the exit-save offer (apps 1.2.2 and later, and web /upgrade). off = the offer is never served. Independent of wave0_q5_enabled. Usually takes effect within about 30 seconds; an idle server instance can answer one more request from a copy up to 10 minutes old. A web checkout of the offer always reads this switch fresh.',
  },
  paywall_exit_save_offering_id: {
    type: 'enum',
    default: 'none',
    options: ['none', 'q5_exit_save_2999', 'q5_exit_save_2999_notrial'],
    unit: 'offering',
    description:
      'RevenueCat offering sold by the exit-save offer. none = no offer. q5_exit_save_2999_notrial = the same price with no free trial, in the apps and on web /upgrade. Experiment arm payload exit_save_offering_id overrides this, but cannot turn the offer on while paywall_exit_save_enabled is off.',
  },
  paywall_exit_save_placements: {
    type: 'enum',
    default: 'onboarding_and_gates',
    options: ['onboarding_only', 'onboarding_and_gates', 'all_closable'],
    unit: 'mode',
    description:
      'Which paywalls may show the exit-save offer in the apps: onboarding_only, onboarding_and_gates (onboarding plus feature-limit paywalls), all_closable (every paywall except the Locked screen). Not applied on web.',
  },
  paywall_exit_save_on_cancel: {
    type: 'enum',
    default: 'on',
    options: ['on', 'off'],
    unit: 'switch',
    description:
      'on = cancelling the App Store / Google Play payment sheet, or returning from a cancelled Stripe checkout of the annual plan, may show the exit-save offer.',
  },
  paywall_exit_save_cooldown_days: {
    type: 'int',
    default: 30,
    min: 1,
    max: 90,
    unit: 'days',
    description: 'Minimum days between two showings of the exit-save offer to the same person on the same device or browser.',
  },
  trial_sync_excluded_products: {
    type: 'string_list',
    default: [],
    maxItems: 20,
    itemPattern: '^[A-Za-z0-9][A-Za-z0-9._:-]{0,149}$',
    unit: 'product ids',
    description:
      'Store products whose free-trial length is intentionally different from trial_days. Trial sync never changes them and ignores them when it checks that the stores agree. App Store: the product id. Google Play: productId:basePlanId.',
  },
  // Conversion sprint (docs/CONVERSION_SPRINT_SPEC.md §3.2; lib/conversion/flags.ts resolves them).
  // Features that need store, RevenueCat or Stripe setup default to today's behaviour; the rest are on,
  // and everything an app shows reaches only clients that declare conversion@1.
  conversion_sprint_enabled: {
    type: 'enum',
    default: 'on',
    options: ['on', 'off'],
    unit: 'switch',
    description:
      'Master switch of the conversion sprint. off removes every app and web surface of the sprint. Two things outlive it on purpose: the web billing changes (web_billing_v2, web_billing_emails, web_checkout_terms_consent) and a comeback offer that is open and whose deadline sentence was shown.',
  },
  trial_comeback: {
    type: 'enum',
    default: 'off',
    options: ['off', 'on'],
    unit: 'switch',
    description:
      'Comeback offer for people whose trial ended without a subscription. off stops new offers, cards and pushes; offers already open stay honoured until they expire.',
  },
  trial_comeback_window_hours: {
    type: 'int',
    default: 48,
    min: 24,
    max: 168,
    unit: 'hours',
    description: 'Length of the comeback offer window, counted from the first time the person sees the offer.',
  },
  trial_comeback_open_days: {
    type: 'int',
    default: 14,
    min: 1,
    max: 30,
    unit: 'days',
    description: 'Days after the trial ended in which the comeback offer can first be opened.',
  },
  trial_comeback_lockout_days: {
    type: 'int',
    default: 30,
    min: 0,
    max: 365,
    unit: 'days',
    description:
      'After a comeback offer expires unredeemed, days during which the exit-save price is not offered to that person. An offer whose deadline sentence was shown uses at least 90.',
  },
  trial_comeback_deadline_copy: {
    type: 'enum',
    default: 'off',
    options: ['off', 'on'],
    unit: 'switch',
    description:
      'on = the comeback offer may show its "available until" sentence. Set per platform with a rule. The service still withholds the sentence unless every setup condition holds.',
  },
  trial_comeback_auto_present: {
    type: 'enum',
    default: 'on',
    options: ['on', 'off'],
    unit: 'switch',
    description: 'on = the comeback offer opens by itself once, the first time the app is opened with an unopened offer.',
  },
  trial_comeback_push: {
    type: 'enum',
    default: 'saved_plan',
    options: ['off', 'saved_plan'],
    unit: 'mode',
    description: 'Who gets the trial_comeback push. saved_plan = only people with a saved workout plan. off = nobody.',
  },
  trial_comeback_prior_price: {
    type: 'enum',
    default: 'any',
    options: ['any', 'current_ladder'],
    unit: 'mode',
    description:
      'any = every lapsed trialist who is eligible gets a comeback offer. current_ladder = only people whose trial was sold under the current price ladder.',
  },
  trial_recap: {
    type: 'enum',
    default: 'conversion_clients',
    options: ['off', 'conversion_clients', 'all_clients'],
    unit: 'mode',
    description: 'Who gets the trial recap card on Home: nobody, only apps that declare conversion@1, or every app that renders promo cards.',
  },
  trial_recap_push: {
    type: 'enum',
    default: 'on',
    options: ['on', 'off'],
    unit: 'switch',
    description: 'on = the trial recap push is sent (devices that declare conversion@1 only).',
  },
  first_meal_result: {
    type: 'enum',
    default: 'on',
    options: ['on', 'off'],
    unit: 'switch',
    description: 'on = onboarding shows the result of the first meal the person logs before the paywall (apps that declare conversion@1).',
  },
  first_meal_result_wait_s: {
    type: 'int',
    default: 20,
    min: 5,
    max: 45,
    unit: 'seconds',
    description: 'Longest time onboarding waits for the first-meal analysis before it moves on.',
  },
  onboarding_web_prefill: {
    type: 'enum',
    default: 'on',
    options: ['on', 'off'],
    unit: 'switch',
    description: 'on = app onboarding opens with the goal, training place and days from the web quiz already selected. Every step is still shown.',
  },
  paywall_fitzy_tile: {
    type: 'enum',
    default: 'on',
    options: ['on', 'off'],
    unit: 'switch',
    description:
      'on = the paywall may show the "Tell Fitzy what changed" highlight. It is sent only while Fitzy workout plans are enabled and are a Pro feature.',
  },
  paywall_trigger_heroes: {
    type: 'enum',
    default: 'on',
    options: ['on', 'off'],
    unit: 'switch',
    description: 'on = a paywall opened from a specific limit shows a hero that matches what the person was doing.',
  },
  scan_meter_surfaces: {
    type: 'enum',
    default: 'all',
    options: ['legacy', 'all'],
    unit: 'mode',
    description: 'all = the free scan meter is shown on every surface that starts a scan. legacy = only where 1.2.1 shows it.',
  },
  pass_keep_pro_hours: {
    type: 'int',
    default: 3,
    min: 0,
    max: 24,
    unit: 'hours',
    description: 'Hours before a rewarded Pro pass ends in which the Keep Pro banner is shown. 0 = no banner.',
  },
  web_funnel: {
    type: 'enum',
    default: 'off',
    options: ['off', 'on'],
    unit: 'switch',
    description: 'on = the web quiz funnel (/start) is live.',
  },
  web_funnel_trial_countries: {
    type: 'string_list',
    default: ['US'],
    maxItems: 60,
    itemPattern: '^[A-Z]{2}$',
    unit: 'country codes',
    description: 'Countries (two-letter codes) where the web funnel shows its paid step.',
  },
  web_checkout_terms_consent: {
    type: 'enum',
    default: 'off',
    options: ['off', 'on'],
    unit: 'switch',
    description:
      "on = Stripe Checkout sessions require Stripe's Terms checkbox. Turn on only after the Terms URL is set in the Stripe Dashboard. While it is off the web funnel shows no paid step. Not under the master switch.",
  },
  web_billing_v2: {
    type: 'enum',
    default: 'on',
    options: ['on', 'off'],
    unit: 'switch',
    description:
      'off = Stripe Checkout sessions are created exactly as before the conversion sprint: no new session parameters, no ledger row, the new request fields are refused and rewarded-pass holders get 409 again. Not under the master switch.',
  },
  web_billing_emails: {
    type: 'enum',
    default: 'on',
    options: ['on', 'off'],
    unit: 'switch',
    description:
      'off = no trial-started or plan-active email is sent for web checkouts, and the trial reminder for Stripe-billed people behaves as before. Not under the master switch.',
  },
  conversion_manual_checks: {
    type: 'string_list',
    default: [],
    maxItems: 30,
    itemPattern: '^[a-z0-9_]{2,60}(=[0-9]{1,3})?$',
    unit: 'check ids',
    description:
      "The owner's record of setup checks that cannot be read from code (Readiness view). One id per completed check; stripe_renewal_notice_days carries its number, e.g. stripe_renewal_notice_days=30. An id the Readiness view does not list is ignored.",
  },
} as const satisfies Record<string, RemoteConfigKeyDef>;

/**
 * The only keys a client endpoint may serve: the paywall keys (default plan, badge, trial timeline, offering,
 * anchor mode and the exit-save offer) via GET /api/mobile/paywall/config, and user-scoped switches via
 * GET /api/mobile/entitlements `clientConfig`. Enum keys only. The paywall config route also serves three int
 * keys that are deliberately not listed here: onboarding_paywall_skip_allowed, rewarded_pro_pass_hours and
 * paywall_exit_save_cooldown_days (as exitSave.cooldownDays).
 * The seven conversion-sprint switches (docs/CONVERSION_SPRINT_SPEC.md §3.2) reach clients as
 * `clientConfig.conversion` and the paywall `highlights`, resolved by lib/conversion; the int keys those
 * objects carry (first_meal_result_wait_s, pass_keep_pro_hours) are read by name in the service.
 */
export const CLIENT_VISIBLE_KEYS = [
  'paywall_default_plan',
  'paywall_badge_plan',
  'paywall_trial_timeline',
  'paywall_offering_id',
  'meal_share_prompt',
  'streak_save_offer',
  'wave0_q5_enabled',
  'onboarding_blueprint_enabled',
  'starter_squad_enabled',
  'quick_save_enabled',
  'web_workouts_enabled',
  'paywall_anchor_mode',
  'paywall_exit_save_enabled',
  'paywall_exit_save_offering_id',
  'paywall_exit_save_placements',
  'paywall_exit_save_on_cancel',
  'conversion_sprint_enabled',
  'trial_comeback',
  'first_meal_result',
  'paywall_fitzy_tile',
  'paywall_trigger_heroes',
  'scan_meter_surfaces',
  'web_funnel',
] as const satisfies readonly RemoteConfigKey[];

export type RemoteConfigKey = keyof typeof REMOTE_CONFIG_REGISTRY;

type KeysOfType<T extends RemoteConfigType> = {
  [K in RemoteConfigKey]: (typeof REMOTE_CONFIG_REGISTRY)[K]['type'] extends T ? K : never;
}[RemoteConfigKey];

export type IntConfigKey = KeysOfType<'int'>;
export type EnumConfigKey = KeysOfType<'enum'>;
export type ListConfigKey = KeysOfType<'string_list'>;

export const REMOTE_CONFIG_KEYS = Object.keys(REMOTE_CONFIG_REGISTRY) as RemoteConfigKey[];

export function isRemoteConfigKey(key: string): key is RemoteConfigKey {
  return Object.prototype.hasOwnProperty.call(REMOTE_CONFIG_REGISTRY, key);
}

export function keyDef(key: RemoteConfigKey): RemoteConfigKeyDef {
  return REMOTE_CONFIG_REGISTRY[key];
}

/** The code default as a plain value (lists are copied). */
export function codeDefault(key: RemoteConfigKey): RemoteConfigValue {
  const def = keyDef(key);
  return def.type === 'string_list' ? [...def.default] : def.default;
}

/** Validate a value against the key's type + bounds. Returns the value or null when invalid. */
export function validValue(key: RemoteConfigKey, value: unknown): RemoteConfigValue | null {
  const def = keyDef(key);
  if (def.type === 'int') {
    if (typeof value !== 'number' || !Number.isInteger(value)) return null;
    if (value < def.min || value > def.max) return null;
    return value;
  }
  if (def.type === 'enum') {
    return typeof value === 'string' && def.options.includes(value) ? value : null;
  }
  if (!Array.isArray(value) || value.length > def.maxItems) return null;
  const re = new RegExp(def.itemPattern);
  if (!value.every((v) => typeof v === 'string' && re.test(v))) return null;
  return [...(value as string[])];
}

/** Human message for an invalid value (400 responses). */
export function valueError(key: RemoteConfigKey): string {
  const def = keyDef(key);
  if (def.type === 'enum') return `Expected one of: ${def.options.join(', ')}`;
  if (def.type === 'string_list') return `Expected an array of at most ${def.maxItems} strings matching ${def.itemPattern}`;
  return `Expected an integer between ${def.min} and ${def.max}`;
}
