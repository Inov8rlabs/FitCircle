import { createHash, randomUUID } from 'crypto';

import { CONVERSION_CLIENT_FEATURE } from '../conversion/client-feature';
import { firstMealNudgeCopy } from '../journey/first-meal-nudge';
import { mealReminderCopy } from '../journey/meal-reminders';
import { audienceSuppression } from '../notifications/audience';
import { pushPlatformFor, recordPushSent, type PushSentOutcome } from '../notifications/push-sent-events';
import { DEFERRED_REASON, isDeferrable, planDeferral } from '../notifications/quiet-hours-deferral';
import { localClockIn, resolveNotificationTimezone } from '../notifications/user-timezone';
import { createAdminSupabase } from '../supabase-admin';
import { stripEmoji } from '../text/strip-emoji';
import { TRIAL_ENDED_TITLE, trialEndedBodyCopy } from '../workouts/trial-ended-copy';

import { ChatInboxService } from './chat-inbox-service';
import {
  NotificationPreferencesService,
  type NotificationCategory,
  type NotificationPreferences,
} from './notification-preferences-service';
import {
  APNS_PAYLOAD_BUDGET_BYTES,
  CIRCLE_CARD_TYPES,
  buildCircleCard,
  byteLength,
  isHttpsUrl,
  presentationFor,
  type CircleCard,
} from './push-presentation';
import { PushService, type PushNotification, type PushSendReport } from './push-service';
import { UserAudienceService } from './user-audience-service';

// ============================================================================
// TYPES
// ============================================================================

export interface NotificationData {
  // Momentum
  currentMomentum?: number;
  daysAway?: number;
  milestoneName?: string;
  decayAmount?: number;
  previousMomentum?: number;

  // Circle
  circleName?: string;
  checkedIn?: number;
  total?: number;
  multiplier?: string;
  friendName?: string;

  // Challenge
  challengeName?: string;
  daysLeft?: number;
  rank?: number;

  // Summary
  workoutsThisWeek?: number;
  mealsThisWeek?: number;
  workoutsThisMonth?: number;
  mealsThisMonth?: number;
  bestStreak?: number;
  streakDays?: number;
  pointsEarned?: number;
  totalPoints?: number;

  // Daily drop
  challengeTitle?: string;

  // Generic
  userName?: string;

  // Circle Chat
  preview?: string;
  emoji?: string; // chat_reaction: the reaction glyph
  reactionVerb?: 'cheered' | 'reacted'; // chat_reaction: cheer kinds (clap/same/muscle) vs any other
  reactionSubject?: 'message' | 'photo' | 'post'; // chat_reaction: what was reacted to
  body?: string;
  senderName?: string;
  /** Chat sender (Communication Notifications on iOS: name + avatar). */
  senderId?: string;
  senderAvatarUrl?: string | null;
  /**
   * Chat burst etiquette (docs/CHAT_NAV_NOTIFICATIONS_CHEERS.md §2.1): a
   * follow-up inside the circle's 2-minute window, delivered passive + silent.
   * Decided by send() for chat_message; callers never set it.
   */
  quiet?: boolean;
  /** A member's own chat message: never dropped by burst control (follow-ups go quiet instead). */
  conversation?: boolean;
  /** iOS app badge (= the recipient's unread chat total). Computed by send() for chat when absent. */
  badge?: number;
  /** chat_cheer: the cheer's optional text. */
  cheerMessage?: string;

  /** Optional https image the iOS service extension attaches (`image_url`). */
  imageUrl?: string;

  // Entity ids forwarded into the push data payload (as strings) when present
  circleId?: string;
  challengeId?: string;
  messageId?: string;

  // Streak shields
  shieldsRemaining?: number | null;
  shieldsGranted?: number;
  unlimited?: boolean;
  lostStreak?: number;
  paywallEligible?: boolean;
  zombieGuard?: boolean;
  lastAutoProtect?: boolean;

  // Deep link
  deepLink?: string;

  /**
   * Idempotency key for the underlying event (docs/PUSH_NOTIFICATIONS.md §3).
   * At most one delivered push per (user, dedupeKey) per 24 h; also becomes the
   * APNs `apns-collapse-id` and the Android notification `tag`. Stored in
   * notification_log.data, so it is queryable (migration 109 indexes it).
   */
  dedupeKey?: string;
  /** Cross-circle coalesced push: how many OTHER circles the event was posted to. */
  otherCircleCount?: number;
  /** Cross-circle rally: the achievement line used as the title. */
  headline?: string;

  // Conversion sprint (docs/CONVERSION_SPRINT_SPEC.md §7.1, §7.2, §5.8)
  /** trial_recap: local days since the trial started, inclusive (copy only; never forwarded to the device). */
  dayNumber?: number;
  /** trial_recap: confirmed meals / completed workouts inside the trial (copy only). */
  mealsLogged?: number;
  workoutsCompleted?: number;
  /** trial_comeback: the conversion_offers row the push is about (forwarded as data.offerId). */
  offerId?: string;
  /**
   * trial_ending_reminder: true ONLY for a person billed through Stripe (web checkout). The body then
   * points at Settings, Billing on the web instead of the store's subscription settings. Anything
   * else, including absent, keeps the wording every other trialist gets.
   */
  stripeBilled?: boolean;

  [key: string]: any;
}

export type NotificationType =
  // Journey: account age + dormancy ladder
  | 'day1_nothing_logged'
  // Guaranteed Day-1 morning push (Day1MorningPushService; copy + screen per variant in data)
  | 'day1_morning'
  | 'day3_circle_invite'
  | 'day14_challenge_nudge'
  | 'day30_monthly_recap'
  | 'dormant_7d'
  | 'dormant_14d'
  | 'dormant_30d'
  | 'win_back_60d'
  // Streak state + logging reminders
  | 'momentum_at_risk'
  | 'near_milestone'
  | 'reset_encouragement'
  // Meal-slot reminders (docs/ACTIVATION_JOURNEY_SPEC.md §4; MealReminderService)
  | 'meal_reminder_breakfast'
  | 'meal_reminder_lunch'
  | 'meal_reminder_snack'
  | 'meal_reminder_dinner'
  // State - Streak shields
  | 'shield_applied'
  | 'streak_lost'
  | 'shield_earned'
  // State - Circle (S5/S6/S12)
  | 'circle_boost_threshold'
  | 'perfect_day'
  | 'friend_joined_circle'
  // State - Challenge (S7/S8/S9)
  | 'challenge_halfway'
  | 'challenge_ending_tomorrow'
  | 'challenge_completed'
  // State - Summary (S10-S15)
  | 'weekly_summary'
  | 'daily_drop'
  | 'milestone_achieved'
  | 'circle_invite_received'
  // Circle Chat (social + celebration)
  | 'chat_message'
  | 'chat_mention'
  | 'chat_rally'
  | 'chat_reaction'
  // A leaderboard cheer, to the member cheered (wire type chat_mention + subtype=cheer).
  | 'chat_cheer'
  // One bundled push per recipient per night covering all their circles' summaries.
  | 'circle_daily_summary'
  // Referrals ("Better Together" — docs/REFERRALS_SPEC.md)
  | 'referral_friend_joined'
  | 'referral_reward_earned'
  | 'referral_reward_banked'
  | 'referral_lifetime'
  | 'referral_invitee_welcome'
  | 'referral_nudge'
  | 'referral_progress'
  // Circle streak + lobby (REFERRALS_SPEC §10)
  | 'circle_streak_saved'
  | 'circle_streak_milestone'
  | 'circle_kickoff'
  // A circle's last day ended for everyone: final standings (docs/CIRCLE_WRAPUP_SPEC.md §2).
  | 'circle_wrapup'
  // Someone started the next round of a finished circle (docs/CIRCLE_ROUNDS_SPEC.md).
  | 'circle_round_started'
  // Wave 0 Day-4 quiet starter squad rebalancer (docs/WAVE0_Q5_SPRINT_SPEC.md §4.3).
  | 'squad_rebalanced'
  // Admin-authored campaign pushes (docs/CAMPAIGNS_SPEC.md §5)
  | 'campaign'
  // Fitzy coaching tips (docs/FITZY_PUSH_NOTIFICATIONS.md; copy built by FitzyPushService)
  | 'fitzy_daily_focus'
  | 'fitzy_weekly_recap'
  | 'fitzy_weekly_plan'
  | 'fitzy_hydration_nudge'
  | 'fitzy_protein_nudge'
  // Day-2 "meet Fitzy" for activated users who never opened Fitzy (ACTIVATION_JOURNEY_SPEC §6)
  | 'fitzy_intro'
  // Transactional: the free trial renews in 24–48 h (ONBOARDING_V2_EXPERIMENT_SPEC §3.2; TrialReminderService)
  | 'trial_ending_reminder'
  // "Finish setting up" for sign-ups who left onboarding midway (OnboardingNudgeService; data.touch = 1 | 2)
  | 'onboarding_finish_reminder'
  // Transactional: free Pro (referral / complimentary) ends tomorrow, and has ended (docs/PRO_LIFECYCLE_PROMPTS.md; ProLifecyclePushService).
  | 'pro_expiring_reminder'
  | 'pro_expired'
  // A rewarded Pro pass ends in ~3 hours (docs/REWARDED_PRO_SPEC.md §7; RewardedProService). Respects cap + quiet hours.
  | 'pro_pass_ending'
  // Win-back ladder for lapsed users (docs/PUSH_NOTIFICATIONS.md §8.4; WinbackService). Copy in data.title/body.
  | 'winback_day3'
  | 'winback_day7'
  | 'winback_day14'
  | 'winback_day30'
  // A real circle member moved past the recipient on the circle leaderboard (§8.6; LeaderboardOvertakeService).
  | 'leaderboard_overtaken'
  // Background health sync brought meaningful new data (§8.5; HealthSyncPushService).
  | 'health_sync_update'
  // 1.1.5 next-day push after a FIRST missed day (docs/ENGAGEMENT_115_SPEC.md §5.2; DontMissTwiceService).
  // Copy in data.title/body; one of the two per lapse, never both.
  | 'dont_miss_twice'
  | 'streak_save_offer'
  // 1.1.5 "Snap your first meal" (docs/ENGAGEMENT_115_SPEC.md §14.7; MealReminderService). Once per user.
  | 'first_meal_nudge'
  // Workouts (docs/WORKOUTS_SPEC.md §11.7; WorkoutReminderService). Only to devices declaring workouts@1.
  | 'workout_reminder'
  | 'workout_recap'
  // Workouts 1.2.0 Pro gate (docs/WORKOUTS_SPEC.md §10.6; WorkoutTrialEndedPushService): the day after a
  // trial / Pro pass ends, users with a saved plan. Only to devices declaring workouts@1.
  | 'workouts_trial_ended'
  // Conversion sprint (docs/CONVERSION_SPRINT_SPEC.md §7.1, §7.2, §11). Only to devices declaring conversion@1.
  // trial_recap: the day before the trial reminder (/api/cron/trial-recap). Copy from counts; opens Home.
  // trial_comeback: the day after a trial ended, people with a saved plan (/api/cron/trial-comeback). Opens the offer.
  | 'trial_recap'
  | 'trial_comeback';

interface NotificationContent {
  title: string;
  body: string;
  category: NotificationCategory;
}

/**
 * Where a tap on the push should land. This is the wire contract with both
 * mobile apps (Android allowlists exactly these values in
 * NotificationDeepLink; iOS maps them in DeepLinkRouter). Types that need an
 * entity id (circle_detail / circle_chat) fall back to the list screen when
 * the id is absent — see screenFor().
 */
export type NotificationScreen =
  | 'dashboard'
  | 'food_log'
  | 'exercise_log'
  | 'circles'
  | 'circle_detail'
  | 'circle_chat'
  | 'challenges'
  | 'streaks'
  | 'invite_hub'
  | 'campaign'
  // Fitzy chat, seeded with the tip from `fitzyTip`. Older app builds don't know this screen and
  // fall back to `type` (fitzy_* → dashboard, where the Fitzy focus card lives).
  | 'fitzy_chat';

export const TYPE_SCREEN_MAP: Record<NotificationType, NotificationScreen> = {
  // Journey
  day1_nothing_logged: 'food_log',
  // Default; the variant's screen rides data.screen (circles / food_log / circle_detail / dashboard).
  day1_morning: 'dashboard',
  day3_circle_invite: 'circles',
  day14_challenge_nudge: 'challenges',
  day30_monthly_recap: 'dashboard',
  dormant_7d: 'dashboard',
  dormant_14d: 'dashboard',
  dormant_30d: 'dashboard',
  win_back_60d: 'dashboard',
  // Streak state + logging reminders
  momentum_at_risk: 'streaks',
  near_milestone: 'streaks',
  reset_encouragement: 'streaks',
  // Shipped 1.0.8/1.0.9 apps route screen=food_log to the Food Log tab (they ignore mealType);
  // 1.1.0 reads data.mealType to open the logger with the slot preselected.
  meal_reminder_breakfast: 'food_log',
  meal_reminder_lunch: 'food_log',
  meal_reminder_snack: 'food_log',
  meal_reminder_dinner: 'food_log',
  shield_applied: 'streaks',
  streak_lost: 'streaks',
  shield_earned: 'streaks',
  // Circle
  circle_boost_threshold: 'circle_detail',
  perfect_day: 'circle_detail',
  friend_joined_circle: 'circle_detail',
  // Challenge
  challenge_halfway: 'challenges',
  challenge_ending_tomorrow: 'challenges',
  challenge_completed: 'challenges',
  // Summary / celebration
  weekly_summary: 'dashboard',
  daily_drop: 'challenges',
  milestone_achieved: 'streaks',
  circle_invite_received: 'circles',
  // Circle chat
  chat_message: 'circle_chat',
  chat_mention: 'circle_chat',
  chat_rally: 'circle_chat',
  chat_reaction: 'circle_chat',
  chat_cheer: 'circle_chat',
  // Single circle → that chat; several circles → no circleId → the circles list.
  circle_daily_summary: 'circle_chat',
  // Referrals
  referral_friend_joined: 'invite_hub',
  referral_reward_earned: 'invite_hub',
  referral_reward_banked: 'invite_hub',
  referral_lifetime: 'invite_hub',
  referral_invitee_welcome: 'invite_hub',
  // The nudged friend should go log a check-in.
  referral_nudge: 'dashboard',
  referral_progress: 'dashboard',
  circle_streak_saved: 'circle_detail',
  circle_streak_milestone: 'circle_detail',
  circle_kickoff: 'circle_detail',
  circle_wrapup: 'circle_detail',
  circle_round_started: 'circle_detail',
  squad_rebalanced: 'circle_detail',
  // Clients route by data.campaignSlug (calendar screen / home card / wizard).
  campaign: 'campaign',
  fitzy_daily_focus: 'fitzy_chat',
  fitzy_weekly_recap: 'fitzy_chat',
  fitzy_weekly_plan: 'fitzy_chat',
  fitzy_hydration_nudge: 'fitzy_chat',
  fitzy_protein_nudge: 'fitzy_chat',
  // Older builds without screen=fitzy_chat still route fitzy_* types to Fitzy (iOS) / fitzy_chat (Android).
  fitzy_intro: 'fitzy_chat',
  // Shipped apps have no subscription screen in the allowlist; the dashboard is safe everywhere.
  trial_ending_reminder: 'dashboard',
  // The apps resume onboarding at the saved step whenever onboarding_completed is false.
  onboarding_finish_reminder: 'dashboard',
  // Shipped apps can only open Home from these; the Pro lifecycle card (with the paywall button) is on Home.
  pro_expiring_reminder: 'dashboard',
  pro_expired: 'dashboard',
  // Home shows the pass chip + "Keep Pro".
  pro_pass_ending: 'dashboard',
  // Win-back: food log (data.route = log_meal_camera for 1.1.0+), circle, Home, campaign (screen per send).
  winback_day3: 'food_log',
  winback_day7: 'circle_detail',
  winback_day14: 'dashboard',
  winback_day30: 'campaign',
  // Circle detail opens on its Leaderboard tab in both apps (no circleId → the circles list).
  leaderboard_overtaken: 'circle_detail',
  health_sync_update: 'dashboard',
  // Variant screen rides data.screen (food_log / exercise_log / dashboard); 1.1.5 also reads data.route.
  dont_miss_twice: 'food_log',
  // Old apps land on Streaks ("use shield" → 402 → the streak_shield paywall); 1.1.5 reads route=streak_save.
  streak_save_offer: 'streaks',
  // Food Log on old apps; data.route = log_meal_camera opens the camera logger (1.1.0+).
  first_meal_nudge: 'food_log',
  // The Exercise tab is the Workouts tab (§11.1); data.deepLink carries workouts/today | workouts/recap.
  workout_reminder: 'exercise_log',
  workout_recap: 'exercise_log',
  // data.deepLink = fitcircle://workouts (the Workouts tab, locked state + "Keep training").
  workouts_trial_ended: 'exercise_log',
  // Home, where the recap card is. No data.deepLink (Android's sanitiser would drop fitcircle://home anyway).
  trial_recap: 'dashboard',
  // Home on a client that does not know the link; data.deepLink = fitcircle://offer/trial_comeback opens the offer.
  trial_comeback: 'dashboard',
};

/** Coach pushes: Android "Coach" channel (FCM falls back to the default channel on older builds). */
export const ANDROID_COACH_CHANNEL_ID = 'fitcircle_coach';
/** Longest tip forwarded to the app in the data payload (never shown on the lock screen). */
export const FITZY_TIP_DATA_MAX = 400;

/** Types whose screen is chosen per send (data.screen), from this allowlist. */
const SCREEN_OVERRIDE_TYPES: Partial<Record<NotificationType, ReadonlySet<NotificationScreen>>> = {
  day1_morning: new Set<NotificationScreen>(['dashboard', 'food_log', 'circles', 'circle_detail', 'challenges']),
  winback_day7: new Set<NotificationScreen>(['circle_detail', 'circles', 'dashboard']),
  winback_day30: new Set<NotificationScreen>(['campaign', 'dashboard', 'fitzy_chat']),
  health_sync_update: new Set<NotificationScreen>(['dashboard', 'exercise_log']),
  dont_miss_twice: new Set<NotificationScreen>(['food_log', 'exercise_log', 'dashboard']),
};

/**
 * 1.1.5 (ENGAGEMENT_115_SPEC §5): `data.route` values a service may set per send, per type.
 * Shipped apps route by `screen` and ignore (iOS) / drop (Android allowlist) an unknown route.
 */
const ROUTE_OVERRIDE_TYPES: Partial<Record<NotificationType, ReadonlySet<string>>> = {
  dont_miss_twice: new Set(['log_meal_camera']),
  streak_save_offer: new Set(['streak_save']),
  milestone_achieved: new Set(['streak_milestone']),
};

/** Types only delivered to devices that declared this X-Client-Features token (PushService.forDevice). */
export const REQUIRED_CLIENT_FEATURE: Partial<Record<NotificationType, string>> = {
  workout_reminder: 'workouts@1',
  workout_recap: 'workouts@1',
  workouts_trial_ended: 'workouts@1',
  trial_recap: CONVERSION_CLIENT_FEATURE,
  trial_comeback: CONVERSION_CLIENT_FEATURE,
};

/** Extra string data keys forwarded for these types (all values stringified; absent keys omitted). */
const STREAK_PUSH_DATA_KEYS: Partial<Record<NotificationType, readonly string[]>> = {
  dont_miss_twice: ['mealType', 'variant', 'missedDate', 'streakDays', 'commitmentDay', 'quickSave'],
  streak_save_offer: ['missedDate', 'lostStreak', 'offerId'],
  milestone_achieved: ['milestone'],
  workout_reminder: ['planDayId', 'localDate'],
  workout_recap: ['week'],
  workouts_trial_ended: ['endedAt', 'accessState'],
  // `variant` only: dayNumber is not in Android's ALLOWED_DATA_KEYS and is not sent.
  trial_recap: ['variant'],
  trial_comeback: ['offerId', 'variant'],
};

/** Where the trial_comeback push opens (iOS DeepLinkRouter `.offer`; Android NotificationDeepLink maps it to a fixed route). */
export const TRIAL_COMEBACK_DEEP_LINK = 'fitcircle://offer/trial_comeback';

/**
 * Types whose `data.deepLink` is decided here, whatever a caller passes: a string is always sent,
 * null is never sent. Every other type forwards the caller's data.deepLink as before.
 */
const FIXED_DEEP_LINK: Partial<Record<NotificationType, string | null>> = {
  trial_recap: null,
  trial_comeback: TRIAL_COMEBACK_DEEP_LINK,
};

export function screenFor(type: NotificationType, data: NotificationData): NotificationScreen {
  const allowed = SCREEN_OVERRIDE_TYPES[type];
  const requested = typeof data.screen === 'string' ? (data.screen as NotificationScreen) : null;
  const screen = (allowed && requested && allowed.has(requested) ? requested : TYPE_SCREEN_MAP[type]) ?? 'dashboard';
  if ((screen === 'circle_detail' || screen === 'circle_chat') && !data.circleId) {
    return 'circles';
  }
  // A campaign screen needs its slug; the win-back day-30 push without one opens Home.
  if (screen === 'campaign' && type !== 'campaign' && !data.campaignSlug) return 'dashboard';
  return screen;
}

export interface NotificationTiming {
  prefs: Pick<NotificationPreferences, 'quiet_hours_start' | 'quiet_hours_end' | 'quiet_hours_timezone'> | null;
  /** IANA zone the user's pushes are timed in. */
  timezone: string;
}

interface NotificationLogEntry {
  id: string;
  user_id: string;
  notification_type: string;
  notification_category: string;
  title: string;
  body: string;
  data: Record<string, any>;
  suppressed: boolean;
  suppression_reason?: string;
}

// ============================================================================
// CONTENT TEMPLATES (Fitzy voice)
// ============================================================================

export const NOTIFICATION_TEMPLATES: Record<
  NotificationType,
  (data: NotificationData) => NotificationContent
> = {
  // ---- Journey: account age + dormancy ladder ----
  day1_nothing_logged: () => ({
    title: 'Your streak starts with one log',
    body: 'You joined FitCircle yesterday. Log a meal or a workout today and day 1 is yours.',
    category: 'journey',
  }),
  // Copy is built per user by Day1MorningPushService (lib/journey/day1-morning.ts) from real Day-0 data.
  day1_morning: (data) => ({
    title: stripEmoji(String(data.title || 'Good morning')) || 'Good morning',
    body: stripEmoji(String(data.body || 'Day 2 starts now. One small log keeps it going.')),
    category: 'journey',
  }),
  day3_circle_invite: () => ({
    title: 'Better together',
    body: "Three days in. Invite a friend to a FitCircle and keep each other honest.",
    category: 'journey',
  }),
  day14_challenge_nudge: () => ({
    title: 'Ready for a challenge?',
    body: 'Two weeks in! Join a challenge and compete with your circle.',
    category: 'journey',
  }),
  day30_monthly_recap: (data) => {
    const parts: string[] = [];
    if (data.workoutsThisMonth) parts.push(`${data.workoutsThisMonth} workouts`);
    if (data.mealsThisMonth) parts.push(`${data.mealsThisMonth} days of meals logged`);
    if (data.bestStreak) parts.push(`a ${data.bestStreak}-day best streak`);
    return {
      title: 'One month with FitCircle',
      body: parts.length
        ? `30 days in: ${parts.join(', ')}. Here's to the next 30!`
        : "30 days in. Here's to the next 30!",
      category: 'journey',
    };
  },
  dormant_7d: () => ({
    title: 'We miss you',
    body: "It's been a week since you last logged. One meal or workout restarts your streak.",
    category: 'journey',
  }),
  dormant_14d: () => ({
    title: "Don't let your progress fade",
    body: 'Two weeks away is tough, but you can bounce back. Your circle is still going — jump back in!',
    category: 'journey',
  }),
  dormant_30d: () => ({
    title: 'Still here for you',
    body: 'A month away happens. Open the app and log one thing. That is all it takes.',
    category: 'journey',
  }),
  win_back_60d: () => ({
    title: 'A fresh start awaits',
    body: "It's never too late to restart. Your friends are still here, and so is your progress.",
    category: 'journey',
  }),

  // ---- Streak state + logging reminders ----
  // Specific and guilt-free (2026-11-13): the real streak, what one log does, and the
  // shield safety net only when the user actually has one. At most once per 3 days.
  momentum_at_risk: (data) => momentumAtRiskCopy(data),
  near_milestone: (data) => {
    const days = data.daysAway || 0;
    return {
      title: 'So close!',
      body: `You're ${days} ${days === 1 ? 'day' : 'days'} from ${data.milestoneName || 'your next milestone'}. Log today to keep going.`,
      category: 'momentum',
    };
  },
  shield_applied: (data) => ({
    title: 'A shield saved your streak',
    body: `You missed yesterday, so a shield kept your ${data.streakDays || 0}-day streak alive.${
      data.unlimited
        ? ' Pro keeps you covered.'
        : data.shieldsRemaining === 0
          ? " That was your last one — show up today to keep it going!"
          : ` ${data.shieldsRemaining ?? 0} shield${data.shieldsRemaining === 1 ? '' : 's'} left.`
    }${data.lastAutoProtect ? ' Shields won\'t cover another miss in a row.' : ''}`,
    category: 'momentum',
  }),
  streak_lost: (data) => ({
    title: `Your ${data.lostStreak || 0}-day streak ended`,
    body: data.zombieGuard
      ? 'Shields can only cover two misses in a row. Log something today to start a fresh streak.'
      : data.paywallEligible
        ? 'No shields left to cover yesterday. Pro members get unlimited shields — or start fresh today!'
        : 'Log a meal, a workout, or check in today to start a new one.',
    category: 'momentum',
  }),
  shield_earned: (data) => ({
    title: 'You earned a streak shield',
    body: `${data.streakDays || 0} days strong! You earned ${data.shieldsGranted === 1 ? 'a streak shield' : `${data.shieldsGranted} streak shields`} — it auto-protects your next missed day.`,
    category: 'celebration',
  }),
  reset_encouragement: () => ({
    title: "You've got this",
    body: 'Yesterday ended a streak, today starts one. A single log is all it takes.',
    category: 'momentum',
  }),
  // Meal-slot reminders: specific, action-led, no guilt, no emoji (ACTIVATION_JOURNEY_SPEC §4).
  // Variants rotate by data.localDate (lib/journey/meal-reminders.ts mealReminderCopy).
  meal_reminder_breakfast: (data) => ({ ...mealReminderCopy('breakfast', data.localDate), category: 'momentum' }),
  meal_reminder_lunch: (data) => ({ ...mealReminderCopy('lunch', data.localDate), category: 'momentum' }),
  meal_reminder_snack: (data) => ({ ...mealReminderCopy('snack', data.localDate), category: 'momentum' }),
  meal_reminder_dinner: (data) => ({ ...mealReminderCopy('dinner', data.localDate, data.currentMomentum), category: 'momentum' }),
  // Same category as the meal reminders (their toggle mutes it); counts toward the daily cap.
  first_meal_nudge: (data) => ({ ...firstMealNudgeCopy(data.mealType), category: 'momentum' }),
  // docs/WORKOUTS_SPEC.md §11.7 copy. No emoji.
  workout_reminder: (data) => ({
    title: 'Training day',
    body:
      typeof data.minutes === 'number' && data.minutes > 0
        ? `${String(data.dayName || 'Your workout')} is ready. About ${data.minutes} minutes.`
        : `${String(data.dayName || 'Your workout')} is ready.`,
    category: 'momentum',
  }),
  // WORKOUTS_PRO_GATE_CONTRACT §2 copy. No emoji, no numbers.
  workouts_trial_ended: (data) => ({
    title: TRIAL_ENDED_TITLE,
    body: trialEndedBodyCopy(typeof data.nextDayName === 'string' ? stripEmoji(data.nextDayName) : null),
    category: 'journey',
  }),
  // CONVERSION_SPRINT_SPEC §7.1 / §7.2. Built from counts and the plan's day name only: no price,
  // percent or deadline can reach either push (data.title / data.body are not read).
  trial_recap: (data) => trialRecapPushCopy(data),
  trial_comeback: (data) => trialComebackPushCopy(data),
  workout_recap: (data) => ({
    title: 'Your training week is in',
    body:
      typeof data.planned === 'number' && data.planned > 0
        ? `${Number(data.done ?? 0)} of ${data.planned} sessions. See your recap.`
        : `${Number(data.done ?? 0)} ${Number(data.done ?? 0) === 1 ? 'session' : 'sessions'} this week. See your recap.`,
    category: 'momentum',
  }),

  // ---- State - Circle (S5/S6/S12) ----
  circle_boost_threshold: (data) => ({
    title: `${data.circleName || 'Your circle'} is heating up`,
    body: `${data.checkedIn || 0}/${data.total || 0} members checked in. Join them for a ${data.multiplier || '1.5'}x boost!`,
    category: 'circle',
  }),
  perfect_day: (data) => ({
    title: 'Perfect day!',
    body: `Everyone in ${data.circleName || 'your circle'} checked in today! That's teamwork at its finest.`,
    category: 'circle',
  }),
  friend_joined_circle: (data) => ({
    title: `New member in ${data.circleName || 'your circle'}`,
    body: `${data.friendName || 'Someone new'} just joined ${data.circleName || 'your circle'}. Give them a warm welcome!`,
    category: 'circle',
  }),

  // ---- State - Challenge (S7/S8/S9) ----
  challenge_halfway: (data) => ({
    title: 'Halfway there',
    body: `"${data.challengeName || 'Your challenge'}" is at the midpoint. ${data.rank ? `You're ranked #${data.rank}. ` : ''}Push through the second half!`,
    category: 'challenge',
  }),
  challenge_ending_tomorrow: (data) => ({
    title: 'Last day tomorrow',
    body: `"${data.challengeName || 'Your challenge'}" ends tomorrow. Give it everything you've got!`,
    category: 'challenge',
  }),
  challenge_completed: (data) => ({
    title: 'Challenge complete',
    body: `"${data.challengeName || 'Your challenge'}" is over. ${data.rank ? `You finished #${data.rank}!` : 'Great effort!'} Check your results.`,
    category: 'challenge',
  }),

  // ---- State - Summary (S10-S15) ----
  weekly_summary: (data) => {
    const parts = [`${data.workoutsThisWeek || 0} workouts`];
    if (typeof data.mealsThisWeek === 'number') parts.push(`${data.mealsThisWeek} days of meals logged`);
    parts.push(`${data.streakDays || 0}-day streak`);
    return {
      title: 'Your week in review',
      body: `${parts.join(', ')}. Nice work this week!`,
      category: 'journey',
    };
  },
  daily_drop: (data) => ({
    title: "Today's challenge is here",
    body: `${data.challengeTitle || 'A new daily challenge'} is waiting for you. Complete it for bonus points!`,
    category: 'challenge',
  }),
  milestone_achieved: (data) =>
    data.title
      ? prebuilt(data, 'Milestone unlocked', 'Tap to celebrate.', 'celebration')
      : {
          title: 'Milestone unlocked',
          body: `You just hit ${data.milestoneName || 'a new milestone'}! Your dedication is paying off.`,
          category: 'celebration',
        },
  circle_invite_received: (data) => ({
    title: "You've been invited",
    body: `${data.friendName || 'Someone'} invited you to join "${data.circleName || 'a FitCircle'}". Check it out!`,
    category: 'social',
  }),

  // ---- Circle Chat ----
  chat_message: (data) => ({
    title: `${data.friendName || 'Someone'} in ${data.circleName || 'your circle'}${otherCirclesSuffix(data)}`,
    body: data.preview || 'sent a message',
    category: 'social',
  }),
  chat_mention: (data) => ({
    title: `${data.friendName || 'Someone'} mentioned you`,
    body: data.preview || 'mentioned you in the chat',
    category: 'social',
  }),
  // One circle: "Big moment in <circle>" / the post. The same event posted to
  // several circles the recipient shares: the achievement is the title and the
  // body names where to celebrate (ChatNotificationService.planEventPushes).
  chat_rally: (data) =>
    (data.otherCircleCount ?? 0) > 0
      ? {
          title: stripEmoji(String(data.headline || data.body || 'Something worth celebrating just happened!')),
          body: `Celebrate in ${data.circleName || 'your circle'}${otherCirclesSuffix(data)}`,
          category: 'celebration',
        }
      : {
          title: `Big moment in ${data.circleName || 'your circle'}`,
          body: stripEmoji(String(data.body || 'Something worth celebrating just happened!')),
          category: 'celebration',
        },
  // Someone reacted to a message you posted (or a meal/streak card about you).
  // Chat Reactions v2 copy: "Ani cheered your message 👏" for clap / high five /
  // strong, "Ani reacted 🥳 to your message" for anything else.
  chat_reaction: (data) => {
    const name = data.friendName || 'Someone';
    const subject = `your ${data.reactionSubject || 'message'}`;
    const emoji = String(data.emoji || '');
    const title =
      data.reactionVerb === 'cheered'
        ? `${name} cheered ${subject} ${emoji}`.trim()
        : `${name} reacted ${emoji ? `${emoji} ` : ''}to ${subject}`;
    const preview = data.preview && data.preview !== 'your photo' ? data.preview : '';
    return {
      title,
      body: preview ? `"${preview}"` : `in ${data.circleName || 'your circle'}`,
      category: 'social',
    };
  },

  // A leaderboard cheer addressed to the recipient: "Ani cheered you 👏" /
  // "Keep going! · Nov steps challenge" (docs/CHAT_NAV_NOTIFICATIONS_CHEERS.md §2.4).
  chat_cheer: (data) => {
    const circle = data.circleName || 'your circle';
    const message = String(data.cheerMessage ?? '').trim();
    return {
      // The emoji is the sender's chosen reaction (user content, like chat_reaction).
      title: `${data.friendName || 'Someone'} cheered you ${String(data.emoji || '')}`.trim(),
      body: message ? `${message} · ${circle}` : `in ${circle}`,
      category: 'social',
    };
  },

  // Copy is built per recipient by DailySummaryService.planSummaryPushes.
  circle_daily_summary: (data) => ({
    title: String(data.title || 'Your circles today'),
    body: String(data.body || 'See how your circles did today.'),
    category: 'social',
  }),

  // ---- Referrals (docs/REFERRALS_SPEC.md §9.3) ----
  referral_friend_joined: (data) => ({
    title: `${data.friendName || 'Your friend'} just joined FitCircle`,
    body: 'Your invite worked! Once they check in on 3 days, you both get a free week of Pro.',
    category: 'social',
  }),
  referral_reward_earned: (data) => ({
    title: 'You both just earned a free week of Pro',
    body: `${data.friendName || 'Your friend'} checked in for the third day. Invite another friend for another free week.`,
    category: 'celebration',
  }),
  referral_reward_banked: (data) => ({
    title: `+${data.days || 7} days of Pro banked`,
    body: `${data.friendName || 'Your friend'} checked in! Your free week kicks in when your current plan ends. Invite another friend for more.`,
    category: 'celebration',
  }),
  referral_lifetime: () => ({
    title: 'Lifetime Pro unlocked',
    body: '100 friends moving because of you. Pro is yours, forever.',
    category: 'celebration',
  }),
  referral_invitee_welcome: (data) => ({
    title: `You and ${data.inviterName || 'your friend'} just earned a free week of Pro`,
    body: 'Thanks for showing up! Invite your own friends: every one who checks in earns you another week.',
    category: 'celebration',
  }),
  referral_progress: (data) => ({
    title: 'One more check-in to unlock Pro',
    body: `Check in tomorrow and you and ${data.inviterName || 'your friend'} both unlock a free week of Pro.`,
    category: 'celebration',
  }),
  circle_streak_saved: (data) => ({
    title: `${data.friendName || 'A friend'} covered for you today`,
    body: `Your ${data.circleName || 'circle'} streak is safe. Pay it forward when someone needs it.`,
    category: 'circle',
  }),
  circle_streak_milestone: (data) => ({
    title: `${data.circleName || 'Your circle'} hit a ${data.streakDays || 0}-day streak`,
    body: 'Most of you showed up every single day. Keep it rolling.',
    category: 'circle',
  }),
  circle_wrapup: (data) => ({
    title: `${data.circleName || 'Your circle'} is complete`,
    body: data.rank && data.memberCount
      ? `You finished #${data.rank} of ${data.memberCount}. Tap to see the final standings.`
      : 'The final standings are in. Tap to see how everyone finished.',
    category: 'circle',
  }),
  circle_round_started: (data) => ({
    title: `${data.circleName || 'Your circle'} is back on`,
    body: `${data.starterName || 'Someone'} started ${data.roundName || 'a new round'}. You're in — ${data.startsPhrase || 'jump back in'}.`,
    category: 'circle',
  }),
  squad_rebalanced: (data) => ({
    title: 'We moved you to an active circle',
    body: data.activeCount
      ? `Your new 21-day circle has ${data.activeCount} active members today. Jump into chat.`
      : 'Your new 21-day circle is active today. Tap to meet the group.',
    category: 'circle',
  }),
  circle_kickoff: (data) => ({
    title: data.kickoffReason === 'full' ? `Your crew is in! ${data.circleName || 'Your circle'} starts now` : `${data.circleName || 'Your circle'} starts now`,
    body: data.kickoffReason === 'full' ? 'Log something today to get the circle streak going.' : 'Seats stay open, so keep inviting friends. Log something today to get the streak going.',
    category: 'circle',
  }),
  // Copy is authored per campaign and rendered (placeholders filled) by
  // CampaignDeliveryService before it gets here.
  campaign: (data) => ({
    title: stripEmoji(String(data.title || 'FitCircle')) || 'FitCircle',
    body: stripEmoji(String(data.body || '')),
    category: 'challenge',
  }),
  referral_nudge: (data) => ({
    title: `${data.inviterName || 'Your friend'} is cheering you on`,
    body: 'Check in today. 3 days of check-ins and you both get a free week of Pro.',
    category: 'social',
  }),

  // ---- Fitzy coaching tips (docs/FITZY_PUSH_NOTIFICATIONS.md) ----
  // Copy is generated / templated and lock-screen-checked by FitzyPushService (lib/fitzy/push.ts);
  // these defaults only apply if a caller omits it.
  fitzy_daily_focus: (data) => ({
    title: stripEmoji(String(data.title || "Today's focus from Fitzy")),
    body: stripEmoji(String(data.body || 'One small, doable idea for today is waiting for you.')),
    category: 'coach',
  }),
  fitzy_weekly_recap: (data) => ({
    title: stripEmoji(String(data.title || 'Your week with Fitzy')),
    body: stripEmoji(String(data.body || 'Your weekly recap is ready. See what went well and what to carry into next week.')),
    category: 'coach',
  }),
  fitzy_weekly_plan: (data) => ({
    title: stripEmoji(String(data.title || 'Plan your week with Fitzy')),
    body: stripEmoji(String(data.body || 'Turn one goal into a few small, doable steps for this week.')),
    category: 'coach',
  }),
  fitzy_hydration_nudge: (data) => ({
    title: stripEmoji(String(data.title || 'Water break?')),
    body: stripEmoji(String(data.body || 'A glass now makes the afternoon easier. Log it in a tap.')),
    category: 'coach',
  }),
  fitzy_protein_nudge: (data) => ({
    title: stripEmoji(String(data.title || 'A protein boost for later')),
    body: stripEmoji(String(data.body || 'A protein-rich snack you enjoy could round out your afternoon.')),
    category: 'coach',
  }),
  fitzy_intro: (data) => ({
    title: stripEmoji(String(data.title || 'Meet Fitzy, your coach')),
    body: stripEmoji(String(data.body || 'Ask me anything about your meals: what is working, and one easy idea to try next.')),
    category: 'coach',
  }),
  // Approved copy (ONBOARDING_V2_EXPERIMENT_SPEC §3.2) — the paywall timeline promises it.
  // Sent 24–48 h before the end, so the day is named: 'tomorrow' or 'on Friday' (data.endsPhrase).
  trial_ending_reminder: (data) => {
    const raw = typeof data.endsPhrase === 'string' ? data.endsPhrase.trim() : '';
    const when = /^(today|tomorrow|on [A-Z][a-z]+( \d{1,2})?)$/.test(raw) ? raw : 'tomorrow';
    // Workouts 1.2.0 (WORKOUTS_SPEC §10.6): name the saved plan when there is one (data.planName).
    const plan = typeof data.planName === 'string' ? stripEmoji(data.planName).trim().slice(0, 60) : '';
    // Billed through Stripe (CONVERSION_SPRINT_SPEC §5.8): the store's Settings → Subscriptions does not list
    // the subscription, so point at the web. Only when the caller says so explicitly.
    if (data.stripeBilled === true) {
      return {
        title: `Your trial ends ${when}`,
        body: plan
          ? `Your FitCircle Pro trial ends ${when}. Keep it to keep training with your ${plan} plan. ${TRIAL_REMINDER_STRIPE_MANAGE_LINE}`
          : `Your FitCircle Pro trial ends ${when}. ${TRIAL_REMINDER_STRIPE_MANAGE_LINE}`,
        category: 'journey',
      };
    }
    return {
      title: `Your trial ends ${when}`,
      body: plan
        ? `Your FitCircle Pro trial ends ${when}. Keep it to keep training with your ${plan} plan, or cancel anytime in Settings → Subscriptions.`
        : `Your FitCircle Pro trial ends ${when}. Keep it, or cancel anytime in Settings → Subscriptions.`,
      category: 'journey',
    };
  },
  // A nudge (journey toggle, counts toward + respects the daily cap). Touch 2 is ~24 h after sign-up.
  onboarding_finish_reminder: (data) =>
    Number(data.touch) === 2
      ? {
          title: 'Your plan is still waiting',
          body: "You're about 2 minutes from done. Pick up right where you left off.",
          category: 'journey',
        }
      : {
          title: 'Your plan is almost ready',
          body: '2 minutes left to finish setting up FitCircle.',
          category: 'journey',
        },
  // Copy is rendered per user by ProLifecyclePushService from the Admin Tools config (data.title / data.body).
  pro_expiring_reminder: (data) => ({
    title: stripEmoji(String(data.title || 'Your free Pro ends tomorrow')),
    body: stripEmoji(String(data.body || 'Keep scanning every meal and your weekly plans from Fitzy. Keep Pro from your Home screen.')),
    category: 'journey',
  }),
  pro_expired: (data) => ({
    title: stripEmoji(String(data.title || 'Your free Pro ended')),
    body: stripEmoji(String(data.body || 'Thanks for trying Pro. You can get it back anytime from your Home screen.')),
    category: 'journey',
  }),
  // Rewarded Pro pass ending (copy in data.title / data.body from RewardedProService; journey toggle).
  pro_pass_ending: (data) => prebuilt(data, 'Your Pro pass ends in 3 hours', 'Keep Fitzy plans and scan every meal. Tap to keep Pro.', 'journey'),
  // Win-back ladder: copy built from the user's real data by lib/journey/winback.ts (journey toggle).
  winback_day3: (data) => prebuilt(data, 'Log tonight in 2 taps', 'Snap your dinner and FitCircle does the counting.', 'journey'),
  winback_day7: (data) => prebuilt(data, 'Pick up where you left off', 'One log tonight gets your week going again.', 'journey'),
  winback_day14: (data) => prebuilt(data, 'Ready for a fresh start?', 'One meal or workout today starts a new streak.', 'journey'),
  winback_day30: (data) => prebuilt(data, 'FitCircle is here when you are', 'Open the app and log one thing. That is all it takes.', 'journey'),
  // Circle leaderboard pass (lib/circles/overtake.ts builds the copy; Circles toggle).
  leaderboard_overtaken: (data) => prebuilt(data, 'Someone moved past you', 'Open your circle to see the leaderboard.', 'circle'),
  // Health sync news (lib/health-sync/push.ts builds the copy; Celebrations toggle).
  health_sync_update: (data) => prebuilt(data, 'New activity synced', 'Tap to see your day.', 'celebration'),
  dont_miss_twice: (data) => prebuilt(data, "Don't miss two days", "Log one meal today and you're back on track.", 'momentum'),
  streak_save_offer: (data) => prebuilt(data, 'Save your streak', 'You missed yesterday. A streak shield can still keep it. Today only.', 'momentum'),
};

/** momentum_at_risk copy from the user's real streak + shields. Pure. */
export function momentumAtRiskCopy(data: NotificationData): NotificationContent {
  const n = Math.max(0, Math.floor(Number(data.currentMomentum) || 0));
  if (n === 0) {
    return {
      title: 'One log starts a streak',
      body: 'Log a meal or a workout today and tomorrow is day 2.',
      category: 'momentum',
    };
  }
  const shields = typeof data.shieldsRemaining === 'number' ? data.shieldsRemaining : null;
  const net = data.unlimited
    ? ' If today gets away from you, Pro shields cover it.'
    : shields !== null && shields > 0
      ? ` If today gets away from you, a shield covers it (${shields} left).`
      : '';
  return {
    title: `Keep your ${n}-day streak going`,
    body: `One meal or workout logged today makes it ${n + 1} days.${net}`,
    category: 'momentum',
  };
}

/** trial_ending_reminder for a person billed through Stripe: where they manage the subscription (§5.8). */
export const TRIAL_REMINDER_STRIPE_MANAGE_LINE = 'Manage it in Settings, Billing on fitcircle.ai.';

/** A whole count from 0 to 999 out of anything a caller passes (not a number → 0). */
function pushCount(value: unknown): number {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) && n > 0 ? Math.min(n, 999) : 0;
}

const KICKSTART_RECAP_BODY = 'Log one meal today and watch your day add up.';

/**
 * trial_recap copy (CONVERSION_SPRINT_SPEC §7.1). Pure. Reads only data.variant ('active' |
 * 'kickstart'), data.dayNumber, data.mealsLogged and data.workoutsCompleted, all as whole counts.
 *   active     "Your first {n} days of Pro" / "{meals} meals logged and {workouts} workouts done. See your recap."
 *              (a part that is zero is dropped)
 *   kickstart  "Day {n} of your Pro trial" / "Log one meal today and watch your day add up."
 * The cron sends nothing for the renewal_off variant. With no usable day number the title names
 * no number; with nothing logged the body is the kickstart one, so no line is ever untrue.
 */
export function trialRecapPushCopy(data: NotificationData): NotificationContent {
  const n = pushCount(data.dayNumber);
  const meals = pushCount(data.mealsLogged);
  const workouts = pushCount(data.workoutsCompleted);
  if (data.variant === 'kickstart' || (meals === 0 && workouts === 0)) {
    return { title: n > 0 ? `Day ${n} of your Pro trial` : 'Your Pro trial', body: KICKSTART_RECAP_BODY, category: 'journey' };
  }
  const parts: string[] = [];
  if (meals > 0) parts.push(`${meals} ${meals === 1 ? 'meal' : 'meals'} logged`);
  if (workouts > 0) parts.push(`${workouts} ${workouts === 1 ? 'workout' : 'workouts'} done`);
  return {
    title: n > 1 ? `Your first ${n} days of Pro` : n === 1 ? 'Your first day of Pro' : 'Your Pro trial so far',
    body: `${parts.join(' and ')}. See your recap.`,
    category: 'journey',
  };
}

/**
 * A plan day name that may be repeated in the trial_comeback push. The name is the person's own
 * label, so anything in it that could read as a price, a percent, a deadline or an offer drops the
 * name (the push then says "Pick up where you left off.").
 */
const COMEBACK_DAY_NAME_BLOCKED =
  /[%\p{Sc}]|\b(offers?|discount(ed|s)?|deals?|sale|prices?|percent|pct|deadline|expir(es?|ing|y)|until|ends|ending|limited|hurry|last chance|today only|(hours?|days?) left)\b|\d[.,]\d{2}(?!\d)/iu;

/**
 * trial_comeback copy (CONVERSION_SPRINT_SPEC §7.2). Pure. "Your plan is saved" /
 * "Pick up {nextDayName} where you left off." (no day: "Pick up where you left off.").
 * No price, percent, deadline or the word "offer": the only input read is data.nextDayName.
 */
export function trialComebackPushCopy(data: NotificationData): NotificationContent {
  const raw = typeof data.nextDayName === 'string' ? stripEmoji(data.nextDayName) : '';
  const day = COMEBACK_DAY_NAME_BLOCKED.test(raw) ? null : raw;
  return { title: TRIAL_ENDED_TITLE, body: trialEndedBodyCopy(day), category: 'journey' };
}

/** Copy built per user by a service (data.title / data.body), emoji stripped, with a fallback. */
function prebuilt(data: NotificationData, title: string, body: string, category: NotificationCategory): NotificationContent {
  return {
    title: stripEmoji(String(data.title || title)) || title,
    body: stripEmoji(String(data.body || body)) || body,
    category,
  };
}

/** " and 2 other circles" for a cross-circle coalesced push; "" otherwise. */
function otherCirclesSuffix(data: NotificationData): string {
  const n = Math.max(0, Math.floor(Number(data.otherCircleCount) || 0));
  if (n === 0) return '';
  return ` and ${n} other circle${n === 1 ? '' : 's'}`;
}

// ============================================================================
// SUPPRESSION CHAINS
// Pairs of notification types that shouldn't fire together.
// If the "blocker" was sent recently, suppress the "blocked" type.
// ============================================================================

const SUPPRESSION_CHAINS: Array<{ blocker: NotificationType; blocked: NotificationType; windowMinutes: number }> = [
  // One evening nudge, not two: the dinner reminder already carries the streak.
  { blocker: 'meal_reminder_dinner', blocked: 'momentum_at_risk', windowMinutes: 120 },
  // One morning push: the Day-1 push already asks for breakfast (or something better).
  { blocker: 'day1_morning', blocked: 'meal_reminder_breakfast', windowMinutes: 180 },
  // Don't send momentum_at_risk if the user just got a milestone-flavoured nudge.
  { blocker: 'near_milestone', blocked: 'momentum_at_risk', windowMinutes: 120 },
  { blocker: 'milestone_achieved', blocked: 'momentum_at_risk', windowMinutes: 120 },
  // Don't spam dormant messages back-to-back.
  { blocker: 'dormant_7d', blocked: 'dormant_14d', windowMinutes: 1440 * 6 },
  { blocker: 'dormant_14d', blocked: 'dormant_30d', windowMinutes: 1440 * 14 },
  // Don't send challenge_ending right after halfway.
  { blocker: 'challenge_halfway', blocked: 'challenge_ending_tomorrow', windowMinutes: 1440 },
];

/**
 * Per-type minimum spacing between DELIVERED pushes of the same type to one user
 * (suppression_reason 'type_interval'). momentum_at_risk: at most once per 3 days
 * (70 h, so the same evening slot three days later still qualifies).
 */
export const TYPE_MIN_INTERVAL_HOURS: Partial<Record<NotificationType, number>> = {
  momentum_at_risk: 70,
  leaderboard_overtaken: 20,
  health_sync_update: 20,
  // One D+1 push per lapse (the job also dedupes per missed day).
  dont_miss_twice: 44,
  streak_save_offer: 44,
};

// Frequency cap: at most this many *nudges* per user per local day. Anything
// in CAP_EXEMPT_TYPES neither counts toward it nor is blocked by it, so the
// effective ceiling on a busy day is 3 nudges + lunch + dinner reminders +
// outcomes the user must not miss.
export const MAX_NOTIFICATIONS_PER_DAY = 3;

// Chat notifications are real-time conversation traffic: they ride the chat
// wire shape (data-only on Android, alert + thread-id on iOS) — see PushService.
const CHAT_NOTIFICATION_TYPES: NotificationType[] = [
  'chat_message',
  'chat_mention',
  'chat_rally',
  'chat_reaction',
  'chat_cheer',
];

/**
 * The `type` the apps see. A cheer rides the chat_mention wire type that every
 * shipped client already renders as a chat conversation (plus subtype=cheer).
 */
export const WIRE_TYPE: Partial<Record<NotificationType, { type: NotificationType; subtype: string }>> = {
  chat_cheer: { type: 'chat_mention', subtype: 'cheer' },
};

/**
 * Chat "alert once" window: a chat_message to a user for a circle that already
 * got a chat push in the last CHAT_QUIET_WINDOW_MINUTES is delivered quietly.
 */
export const CHAT_QUIET_WINDOW_MINUTES = 2;

// ============================================================================
// DUPLICATE + BURST GUARDS (docs/PUSH_NOTIFICATIONS.md §3–§4)
// ============================================================================

/** A delivered push with the same (user, dedupeKey) inside this window blocks a resend. */
export const DEDUPE_WINDOW_HOURS = 24;
/** Identical (type, title, body) to the same user inside this window is a duplicate. */
export const IDENTICAL_CONTENT_WINDOW_MINUTES = 10;
/** Burst control: at most BURST_LIMIT social/celebration pushes per BURST_WINDOW_MINUTES. */
export const BURST_WINDOW_MINUTES = 2;
export const BURST_LIMIT = 3;
/**
 * Ambient social / celebration traffic subject to burst control. Direct
 * @mentions, outcomes (rewards, streak loss) and reminders are never dropped
 * for a burst.
 */
export const BURST_TYPES: ReadonlySet<NotificationType> = new Set<NotificationType>([
  'chat_message',
  'chat_rally',
  'chat_reaction',
  'circle_daily_summary',
  'circle_streak_milestone',
  'perfect_day',
  'circle_boost_threshold',
  'friend_joined_circle',
]);

/** APNs rejects an `apns-collapse-id` over 64 bytes. */
export const APNS_COLLAPSE_ID_MAX_BYTES = 64;

/**
 * The `apns-collapse-id` / Android `tag` for a dedupe key: the key itself when
 * it is short printable ASCII, else a stable 64-char sha256 hex digest. Pure.
 */
export function collapseIdFor(dedupeKey: string | null | undefined): string | undefined {
  if (!dedupeKey) return undefined;
  if (/^[\x21-\x7e]+$/.test(dedupeKey) && dedupeKey.length <= APNS_COLLAPSE_ID_MAX_BYTES) {
    return dedupeKey;
  }
  return createHash('sha256').update(dedupeKey).digest('hex').slice(0, APNS_COLLAPSE_ID_MAX_BYTES);
}

/**
 * Notification-centre grouping (APNs `thread-id`; also `groupKey` in FCM data):
 * one thread per circle for chat, one per category for everything else. Pure.
 */
export function threadIdFor(type: NotificationType, category: string, data: NotificationData): string {
  if (CHAT_NOTIFICATION_TYPES.includes(type)) return data.circleId ? String(data.circleId) : '';
  return `fitcircle.${category}`;
}

/**
 * In-process half of the duplicate guard. Concurrent fan-outs inside one
 * request (or one warm serverless instance) all read an empty notification_log
 * before any of them has logged, so the DB check alone cannot stop them: the
 * first send claims the key here and every concurrent / later send with the
 * same key is a duplicate. The notification_log query is the cross-instance
 * backstop. Bounded and TTL'd; process-local by design.
 */
class InProcessSendGuard {
  private readonly claims = new Map<string, number>(); // key -> expiresAt
  private readonly bursts = new Map<string, number[]>(); // userId -> reservation times
  private readonly chatPushes = new Map<string, number>(); // user:circle -> last chat push at

  claim(key: string, ttlMs: number, now: number): boolean {
    const expiresAt = this.claims.get(key);
    if (expiresAt !== undefined && expiresAt > now) return false;
    this.claims.set(key, now + ttlMs);
    if (this.claims.size > 10_000) this.prune(now);
    return true;
  }

  release(key: string): void {
    this.claims.delete(key);
  }

  burstCount(userId: string, windowMs: number, now: number): number {
    const times = (this.bursts.get(userId) ?? []).filter((t) => t > now - windowMs);
    this.bursts.set(userId, times);
    return times.length;
  }

  reserveBurst(userId: string, now: number): void {
    this.bursts.set(userId, [...(this.bursts.get(userId) ?? []), now]);
  }

  releaseBurst(userId: string, at: number): void {
    const times = this.bursts.get(userId) ?? [];
    const i = times.indexOf(at);
    if (i >= 0) times.splice(i, 1);
  }

  lastChatPush(userId: string, circleId: string): number | undefined {
    return this.chatPushes.get(`${userId}:${circleId}`);
  }

  /** Mark a chat push in flight; returns the previous value so a non-delivery can restore it. */
  markChatPush(userId: string, circleId: string, now: number): number | undefined {
    const key = `${userId}:${circleId}`;
    const previous = this.chatPushes.get(key);
    this.chatPushes.set(key, now);
    if (this.chatPushes.size > 10_000) {
      for (const [k, at] of this.chatPushes) if (now - at > 60 * 60 * 1000) this.chatPushes.delete(k);
    }
    return previous;
  }

  restoreChatPush(userId: string, circleId: string, previous: number | undefined): void {
    const key = `${userId}:${circleId}`;
    if (previous === undefined) this.chatPushes.delete(key);
    else this.chatPushes.set(key, previous);
  }

  reset(): void {
    this.claims.clear();
    this.bursts.clear();
    this.chatPushes.clear();
  }

  private prune(now: number): void {
    for (const [k, exp] of this.claims) if (exp <= now) this.claims.delete(k);
    for (const [u, times] of this.bursts) if (times.every((t) => t <= now - 60 * 60 * 1000)) this.bursts.delete(u);
  }
}

const sendGuard = new InProcessSendGuard();

// Cap-exempt: chat (conversation traffic), the meal-slot reminders (decided
// 2026-09-13: "3 + meal reminders" — they never COUNT toward the cap, but since
// ACTIVATION_JOURNEY_SPEC §4 they are skipped once the cap is reached, see
// CAP_RESPECTING_EXEMPT_TYPES), and outcomes that report something
// that already happened to the user's streak or challenge — those must never
// be dropped in favour of a nudge sent earlier the same day.
export const CAP_EXEMPT_TYPES: ReadonlySet<NotificationType> = new Set<NotificationType>([
  ...CHAT_NOTIFICATION_TYPES,
  'meal_reminder_breakfast',
  'meal_reminder_lunch',
  'meal_reminder_snack',
  'meal_reminder_dinner',
  'streak_lost',
  'shield_applied',
  // 1.1.5: replaces the cap-exempt night streak_lost (one per lapse, a streak about to be lost for good).
  'streak_save_offer',
  // 1.1.5: a celebration the user earned (only when the app did not show it in-app).
  'milestone_achieved',
  'challenge_completed',
  // Referral outcomes: a reward the user earned must never lose to a nudge.
  'referral_friend_joined',
  'referral_reward_earned',
  'referral_reward_banked',
  'referral_lifetime',
  'referral_invitee_welcome',
  // A friend's explicit, rate-limited nudge (≤3 ever, 48h apart) — never dropped for a system nudge.
  'referral_nudge',
  // Sent once per referral, the day the friend is one check-in from their reward.
  'referral_progress',
  // Something a friend did for you / your crew is in — never dropped for a nudge.
  'circle_streak_saved',
  'circle_kickoff',
  // Once per circle: a result the member earned.
  'circle_wrapup',
  // Once per round: the group is going again.
  'circle_round_started',
  // Once per quiet-pod move: keeps active members connected.
  'squad_rebalanced',
  // Replaces the per-circle chat_message summaries (which were chat, hence exempt).
  'circle_daily_summary',
  // Transactional trust message about money (ONBOARDING_V2 §3.2): never capped.
  'trial_ending_reminder',
  // Same for free Pro ending / ended (one each per Pro period; quiet hours + dedupe still apply).
  'pro_expiring_reminder',
  'pro_expired',
]);

export function isCapExempt(type: NotificationType): boolean {
  return CAP_EXEMPT_TYPES.has(type);
}

/** Meal-slot reminder types (MealReminderService). */
/**
 * `data.route` on meal reminders: open the meal logger straight into the camera.
 * Additive — shipped apps route by `screen` (food_log) and ignore / drop
 * unknown keys (Android's ALLOWED_DATA_KEYS allowlist).
 */
export const MEAL_REMINDER_ROUTE = 'log_meal_camera';

export const MEAL_REMINDER_TYPES: ReadonlySet<NotificationType> = new Set<NotificationType>([
  'meal_reminder_breakfast',
  'meal_reminder_lunch',
  'meal_reminder_snack',
  'meal_reminder_dinner',
]);

/**
 * Exempt from COUNTING toward the daily cap, but still skipped once the cap
 * is reached (ACTIVATION_JOURNEY_SPEC §4: "skip … if the per-day push cap is hit").
 */
export const CAP_RESPECTING_EXEMPT_TYPES: ReadonlySet<NotificationType> = MEAL_REMINDER_TYPES;

/** Does the daily cap block this type (when reached)? */
export function isCapChecked(type: NotificationType): boolean {
  return !isCapExempt(type) || CAP_RESPECTING_EXEMPT_TYPES.has(type);
}

/** Start of the current day in an IANA timezone, as a UTC instant. */
export function startOfLocalDay(timeZone: string, now: Date = new Date()): Date {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(now);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  // Intl may render midnight as "24" with hour12:false; wrap it.
  const secondsIntoDay = (get('hour') % 24) * 3600 + get('minute') * 60 + get('second');
  return new Date(now.getTime() - secondsIntoDay * 1000);
}

/** Pure quiet-hours test; start/end are "HH:MM" (or "HH:MM:SS" from Postgres TIME). */
export function isWithinQuietWindow(currentMinutes: number, start: string, end: string): boolean {
  const [sh, sm] = start.split(':').map(Number);
  const [eh, em] = end.split(':').map(Number);
  const startMinutes = sh * 60 + sm;
  const endMinutes = eh * 60 + em;
  if (startMinutes === endMinutes) return false;
  return startMinutes < endMinutes
    ? currentMinutes >= startMinutes && currentMinutes < endMinutes
    : currentMinutes >= startMinutes || currentMinutes < endMinutes;
}

// ============================================================================
// SERVICE
// ============================================================================

export class NotificationOrchestrator {
  /**
   * Main entry point: determine content, check suppression rules, log, and send.
   */
  static async send(
    userId: string,
    type: NotificationType,
    data: NotificationData = {}
  ): Promise<{ sent: boolean; reason?: string; deferUntil?: string }> {
    const template = NOTIFICATION_TEMPLATES[type];
    if (!template) {
      console.error(`[NotificationOrchestrator] Unknown notification type: ${type}`);
      return { sent: false, reason: 'unknown_type' };
    }

    const content = template(data);
    const now = Date.now();
    // Lifecycle + real-vs-test audience (lib/notifications/audience.ts). Loaded first
    // so every log row of this send knows whether it is a test account (Push Sent
    // metrics skip those). Null = unknown → no audience gating (fail open).
    const audience = await UserAudienceService.forUser(userId);
    // The notification_log id of the ONE row this send writes, known up front so
    // the delivered payload can carry it (data.notification_id → open tracking).
    // The row itself is still written after the send, so the duplicate guard
    // (which counts delivered rows) is unchanged.
    const notificationId = randomUUID();
    const dedupeKey = typeof data.dedupeKey === 'string' && data.dedupeKey ? data.dedupeKey : undefined;

    // 0. Duplicate guard (docs/PUSH_NOTIFICATIONS.md §3). In-process claims
    //    first (race-safe for concurrent fan-outs), notification_log second
    //    (cross-instance backstop). A claim is held for the window once the push
    //    is delivered and released on any non-delivery so a later attempt can go.
    const claimKeys: string[] = [];
    const contentKey = `c:${userId}:${type}:${content.title}\u0000${content.body}`;
    if (!sendGuard.claim(contentKey, IDENTICAL_CONTENT_WINDOW_MINUTES * 60_000, now)) {
      await this.logNotification(notificationId, userId, type, content, data, true, 'duplicate');
      return { sent: false, reason: 'duplicate' };
    }
    claimKeys.push(contentKey);
    if (dedupeKey) {
      const keyKey = `k:${userId}:${dedupeKey}`;
      if (!sendGuard.claim(keyKey, DEDUPE_WINDOW_HOURS * 3_600_000, now)) {
        sendGuard.release(contentKey);
        await this.logNotification(notificationId, userId, type, content, data, true, 'duplicate');
        return { sent: false, reason: 'duplicate' };
      }
      claimKeys.push(keyKey);
    }

    let burstReservation: number | null = null;
    let delivered = false;
    const chatCircleId = CHAT_NOTIFICATION_TYPES.includes(type) && data.circleId ? String(data.circleId) : null;
    let chatMark: { previous: number | undefined } | null = null;
    try {
      if (await this.isDuplicate(userId, type, content, dedupeKey)) {
        await this.logNotification(notificationId, userId, type, content, data, true, 'duplicate');
        return { sent: false, reason: 'duplicate' };
      }

      // 0b. Audience (docs/PUSH_NOTIFICATIONS.md §8): test accounts get no
      //     non-transactional pushes; dormant users only transactional ones;
      //     lapsed users no daily habit nudges; win-back only while lapsed.
      const blocked = audience ? audienceSuppression(type, audience) : null;
      if (blocked) {
        await this.logNotification(notificationId, userId, type, content, data, true, blocked);
        return { sent: false, reason: blocked };
      }

      // 0c. Per-type spacing (TYPE_MIN_INTERVAL_HOURS), e.g. momentum_at_risk once per 3 days.
      const minInterval = TYPE_MIN_INTERVAL_HOURS[type];
      if (minInterval && (await this.hasSent(userId, type, { withinHours: minInterval }))) {
        await this.logNotification(notificationId, userId, type, content, data, true, 'type_interval');
        return { sent: false, reason: 'type_interval' };
      }

      // 1. Check if user has this category enabled
      const isEnabled = await NotificationPreferencesService.isTypeEnabled(userId, type);
      if (!isEnabled) {
        await this.logNotification(notificationId, userId, type, content, data, true, 'category_disabled');
        return { sent: false, reason: 'category_disabled' };
      }

      // The user's local zone for the cap's "today" and quiet hours (lib/notifications/user-timezone.ts).
      const timing = await this.timingFor(userId);

      // 2. Check frequency cap (see CAP_EXEMPT_TYPES / CAP_RESPECTING_EXEMPT_TYPES)
      if (isCapChecked(type)) {
        const capResult = await this.checkFrequencyCap(userId, timing.timezone);
        if (!capResult.allowed) {
          await this.logNotification(notificationId, userId, type, content, data, true, 'frequency_cap');
          return { sent: false, reason: 'frequency_cap' };
        }
      }

      // 3. Check quiet hours. Deferrable nudges are HELD until quiet hours end
      //    (lib/notifications/quiet-hours-deferral.ts) instead of being dropped.
      const quietResult = await this.checkQuietHours(userId, timing);
      if (quietResult.inQuietHours) {
        if (isDeferrable(type) && data.deferredRelease !== true && timing.prefs?.quiet_hours_end) {
          const plan = planDeferral(type, new Date(now), timing.timezone, timing.prefs.quiet_hours_end);
          if (plan && (await this.deferralEnabled(userId))) {
            await this.logNotification(notificationId, userId, type, content, { ...data, ...plan, timezone: timing.timezone }, true, DEFERRED_REASON);
            return { sent: false, reason: 'deferred', deferUntil: plan.deferUntil };
          }
        }
        await this.logNotification(notificationId, userId, type, content, data, true, 'quiet_hours');
        return { sent: false, reason: 'quiet_hours' };
      }

      // 4. Check suppression chains
      const suppressionResult = await this.checkSuppression(userId, type);
      if (suppressionResult.suppressed) {
        await this.logNotification(
          notificationId,
          userId,
          type,
          content,
          data,
          true,
          `suppressed_by_${suppressionResult.blockerType}`
        );
        return { sent: false, reason: `suppressed_by_${suppressionResult.blockerType}` };
      }

      // 4b. Burst control: the 4th+ ambient social/celebration push inside
      //     2 minutes is dropped (the in-app timeline still has everything).
      //     A member's own chat message in a burst still goes to devices that
      //     declared chat_quiet (quietly — 4c); other devices keep the drop
      //     (PushService.forDevice decides per token).
      let burstFollowUp = false;
      if (BURST_TYPES.has(type)) {
        const conversation = type === 'chat_message' && data.conversation === true;
        if (await this.isBurst(userId, now)) {
          if (!conversation) {
            await this.logNotification(notificationId, userId, type, content, data, true, 'burst');
            return { sent: false, reason: 'burst' };
          }
          burstFollowUp = true;
          data = { ...data, burstFollowUp: true }; // recorded in notification_log.data
        }
        sendGuard.reserveBurst(userId, now);
        burstReservation = now;
      }

      // 4c. Chat "alert once" per (user, circle) + the unread badge.
      if (chatCircleId) {
        if (type === 'chat_message') {
          data = { ...data, quiet: await this.isChatFollowUp(userId, chatCircleId, now) };
        }
        if (typeof data.badge !== 'number') {
          const badge = (await ChatInboxService.unreadTotals([userId])).get(userId);
          if (typeof badge === 'number') data = { ...data, badge };
        }
        chatMark = { previous: sendGuard.markChatPush(userId, chatCircleId, now) };
      }

      // The base notification is the legacy (non-quiet) one; chat_quiet devices
      // get the quiet variant / burst delivery from PushService.forDevice.
      const notification = await this.buildPushNotification(userId, type, { ...data, quiet: false }, content, dedupeKey, notificationId);
      const requiredFeature = REQUIRED_CLIENT_FEATURE[type];
      if (requiredFeature) notification.requiredClientFeature = requiredFeature;
      if (type === 'chat_message' && chatCircleId) {
        notification.chatDelivery = { quiet: data.quiet === true, burstFollowUp };
      }
      const report: PushSendReport = { activeTokens: -1, platforms: [] };
      const sentCount = await PushService.sendPush(userId, notification, report);
      const platforms = report.platforms;

      // 6. Log the notification — truthfully. With no registered device (or
      //    no FCM credentials) nothing was delivered, and a "sent" log row
      //    would both mislead and count against the daily frequency cap.
      if (sentCount > 0) {
        delivered = true;
        await this.logNotification(notificationId, userId, type, content, data, false, undefined, { outcome: 'sent', platforms });
        console.log(
          `[NotificationOrchestrator] Sent "${type}" to user ${userId} (${sentCount} devices)`
        );
        return { sent: true };
      }
      // A burst follow-up with no chat_quiet device is the old drop, as before.
      const reason = burstFollowUp ? 'burst' : 'no_delivery';
      // Push Sent outcome: no_token (no active device), failed (devices, none
      // accepted it) or suppressed (a burst follow-up no device takes).
      const outcome: PushSentOutcome = burstFollowUp ? 'suppressed' : report.activeTokens === 0 ? 'no_token' : 'failed';
      await this.logNotification(notificationId, userId, type, content, data, true, reason, { outcome, platforms });
      return { sent: false, reason };
    } finally {
      if (!delivered) {
        for (const key of claimKeys) sendGuard.release(key);
        if (burstReservation !== null) sendGuard.releaseBurst(userId, burstReservation);
        if (chatMark && chatCircleId) sendGuard.restoreChatPush(userId, chatCircleId, chatMark.previous);
      }
    }
  }

  /** Test hook: forget the in-process duplicate / burst state. */
  static resetInProcessGuards(): void {
    sendGuard.reset();
    UserAudienceService.resetCache();
  }

  /**
   * notification_log backstop for the duplicate guard: a delivered row with the
   * same dedupeKey in 24 h, or identical (type, title, body) in 10 min. Fails
   * open (a DB hiccup must not silence every push). Works without migration
   * 109's index — that only makes the dedupeKey lookup cheap.
   */
  static async isDuplicate(
    userId: string,
    type: NotificationType,
    content: { title: string; body: string },
    dedupeKey?: string
  ): Promise<boolean> {
    const supabaseAdmin = createAdminSupabase();
    try {
      if (dedupeKey) {
        const since = new Date(Date.now() - DEDUPE_WINDOW_HOURS * 3_600_000).toISOString();
        const { count, error } = await supabaseAdmin
          .from('notification_log')
          .select('id', { count: 'exact', head: true })
          .eq('user_id', userId)
          .eq('data->>dedupeKey', dedupeKey)
          .eq('suppressed', false)
          .gte('sent_at', since);
        if (error) console.error('[NotificationOrchestrator.isDuplicate] dedupeKey:', error);
        else if ((count || 0) > 0) return true;
      }
      const since = new Date(Date.now() - IDENTICAL_CONTENT_WINDOW_MINUTES * 60_000).toISOString();
      const { count, error } = await supabaseAdmin
        .from('notification_log')
        .select('id', { count: 'exact', head: true })
        .eq('user_id', userId)
        .eq('notification_type', type)
        .eq('title', content.title)
        .eq('body', content.body)
        .eq('suppressed', false)
        .gte('sent_at', since);
      if (error) {
        console.error('[NotificationOrchestrator.isDuplicate] content:', error);
        return false;
      }
      return (count || 0) > 0;
    } catch (err) {
      console.error('[NotificationOrchestrator.isDuplicate] failed open:', err);
      return false;
    }
  }

  /**
   * More than BURST_LIMIT burst-type pushes delivered (DB) or in flight
   * (in-process reservations) in the last BURST_WINDOW_MINUTES. The larger of
   * the two counts is used so rows this instance already logged are not
   * double-counted. Fails open.
   */
  static async isBurst(userId: string, now: number = Date.now()): Promise<boolean> {
    const windowMs = BURST_WINDOW_MINUTES * 60_000;
    const local = sendGuard.burstCount(userId, windowMs, now);
    if (local >= BURST_LIMIT) return true;
    try {
      const { count, error } = await createAdminSupabase()
        .from('notification_log')
        .select('id', { count: 'exact', head: true })
        .eq('user_id', userId)
        .eq('suppressed', false)
        .in('notification_type', [...BURST_TYPES])
        .gte('sent_at', new Date(now - windowMs).toISOString());
      if (error) {
        console.error('[NotificationOrchestrator.isBurst] Error:', error);
        return false;
      }
      return Math.max(local, count || 0) >= BURST_LIMIT;
    } catch {
      return false;
    }
  }

  /**
   * Did this user get a chat push for this circle inside the quiet window?
   * In-process marker first (sends racing in one instance), notification_log
   * second (durable, cross-instance). Fails open to "alert".
   */
  static async isChatFollowUp(userId: string, circleId: string, now: number = Date.now()): Promise<boolean> {
    const windowMs = CHAT_QUIET_WINDOW_MINUTES * 60_000;
    const local = sendGuard.lastChatPush(userId, circleId);
    if (local !== undefined && now - local < windowMs) return true;
    try {
      const { count, error } = await createAdminSupabase()
        .from('notification_log')
        .select('id', { count: 'exact', head: true })
        .eq('user_id', userId)
        .eq('suppressed', false)
        .in('notification_type', CHAT_NOTIFICATION_TYPES)
        .eq('data->>circleId', circleId)
        .gte('sent_at', new Date(now - windowMs).toISOString());
      if (error) {
        console.error('[NotificationOrchestrator.isChatFollowUp] Error:', error);
        return false;
      }
      return (count || 0) > 0;
    } catch {
      return false;
    }
  }

  /** The wire-level PushNotification for a send that passed every guard. */
  private static async buildPushNotification(
    userId: string,
    type: NotificationType,
    data: NotificationData,
    content: NotificationContent,
    dedupeKey: string | undefined,
    notificationId?: string
  ): Promise<PushNotification> {
    const isChatType = CHAT_NOTIFICATION_TYPES.includes(type);
    // All data values must be strings (FCM v1 requirement); absent keys are omitted.
    const wire = WIRE_TYPE[type];
    const pushData: Record<string, string> = {
      type: wire?.type ?? type,
      category: content.category,
      screen: screenFor(type, data),
    };
    if (data.circleId) pushData.circleId = String(data.circleId);
    if (data.challengeId) pushData.challengeId = String(data.challengeId);
    if (data.messageId) pushData.messageId = String(data.messageId);
    const fixedDeepLink = FIXED_DEEP_LINK[type];
    if (fixedDeepLink !== undefined) {
      if (fixedDeepLink) pushData.deepLink = fixedDeepLink;
    } else if (data.deepLink) pushData.deepLink = data.deepLink;
    if (data.campaignSlug) pushData.campaignSlug = String(data.campaignSlug);
    // Meal-slot reminders: the slot, so 1.1.0 opens the logger preselected (older apps ignore it).
    if ((MEAL_REMINDER_TYPES.has(type) || type === 'first_meal_nudge') && typeof data.mealType === 'string') pushData.mealType = data.mealType;
    // Meal reminders: open the camera logger (clients that know `route`); `screen` stays the fallback.
    if (MEAL_REMINDER_TYPES.has(type) || type === 'winback_day3' || type === 'first_meal_nudge') pushData.route = MEAL_REMINDER_ROUTE;
    // 1.1.5 streak pushes: a per-send route from the allowlist + their data keys (ENGAGEMENT_115_SPEC §5.2, §5.4).
    const routes = ROUTE_OVERRIDE_TYPES[type];
    if (routes && typeof data.route === 'string' && routes.has(data.route)) pushData.route = data.route;
    for (const key of STREAK_PUSH_DATA_KEYS[type] ?? []) {
      const v = data[key];
      if (v !== undefined && v !== null && v !== '') pushData[key] = String(v);
    }
    // The notification_log row id, so a tap can be reported back (POST /api/mobile/notifications/opened).
    if (notificationId) pushData.notification_id = notificationId;
    // Fitzy chat context (the tip the push came from); clients render it as plain text.
    if (content.category === 'coach' && data.fitzyTip) {
      pushData.fitzyTip = [...String(data.fitzyTip)].slice(0, FITZY_TIP_DATA_MAX).join('');
    }

    if (isChatType) {
      // Chat wire contract: circleName + preview always; senderName except rallies.
      if (data.circleName) pushData.circleName = String(data.circleName);
      const senderName = data.senderName ?? data.friendName;
      if (senderName && type !== 'chat_rally') pushData.senderName = String(senderName);
      const preview = data.preview ?? data.body;
      if (preview) pushData.preview = String(preview);
      // Communication Notification sender (iOS service extension). Rallies have none.
      if (type !== 'chat_rally') {
        if (data.senderId) pushData.senderId = String(data.senderId);
        if (isHttpsUrl(data.senderAvatarUrl)) pushData.senderAvatarUrl = data.senderAvatarUrl;
      }
      if (wire) pushData.subtype = wire.subtype;
      if (data.quiet === true) pushData.quiet = 'true';
      if (typeof data.badge === 'number') pushData.unreadTotal = String(data.badge);
    }
    if (isHttpsUrl(data.imageUrl)) pushData.image_url = data.imageUrl;

    // Grouping / replace-instead-of-stack (docs/PUSH_NOTIFICATIONS.md §5).
    const threadId = threadIdFor(type, content.category, data);
    const collapseId = collapseIdFor(dedupeKey);
    if (collapseId) {
      // Data-only Android chat pushes are rendered by the app: give it the keys.
      pushData.dedupeKey = collapseId;
      pushData.groupKey = threadId || `fitcircle.${content.category}`;
    }

    // iOS rich presentation: category / mutable-content / interruption level /
    // relevance, plus the circle card for the Circle Ring content extension.
    const presentation = presentationFor(type, data);
    const custom: Record<string, unknown> = {};
    if (CIRCLE_CARD_TYPES.has(type) && data.circleId) {
      const card = await this.circleCardFor(String(data.circleId), userId, data.circleName);
      if (card && byteLength(card) + byteLength(pushData) <= APNS_PAYLOAD_BUDGET_BYTES) {
        custom.fc = card;
      }
    }

    return {
      title: content.title,
      body: content.body,
      data: pushData,
      // Chat pushes ride the data-only Android / alert+thread-id iOS shape.
      ...(isChatType ? { chat: { threadId } } : { threadId }),
      ...(collapseId ? { collapseId } : {}),
      ...(content.category === 'coach' ? { androidChannelId: ANDROID_COACH_CHANNEL_ID } : {}),
      ...(isChatType && data.quiet === true ? { silent: true } : {}),
      ...(isChatType && typeof data.badge === 'number' ? { badge: data.badge } : {}),
      apns: {
        category: presentation.category,
        mutableContent: presentation.mutableContent,
        interruptionLevel: presentation.interruptionLevel,
        relevanceScore: presentation.relevanceScore,
        ...(isChatType && data.circleName ? { summaryArg: String(data.circleName) } : {}),
        ...(Object.keys(custom).length ? { custom } : {}),
      },
    };
  }

  /**
   * Check if user has exceeded the daily frequency cap.
   * Chat notifications don't count toward the cap (a busy chat would otherwise
   * starve every other notification type for the rest of the day).
   */
  static async checkFrequencyCap(
    userId: string,
    timezone?: string
  ): Promise<{ allowed: boolean; count: number }> {
    const supabaseAdmin = createAdminSupabase();

    // "Per day" means the user's day, not the server's.
    const tz = timezone ?? (await this.timingFor(userId)).timezone;
    let startOfDay: Date;
    try {
      startOfDay = startOfLocalDay(tz);
    } catch {
      startOfDay = startOfLocalDay('America/New_York');
    }

    const { count, error } = await supabaseAdmin
      .from('notification_log')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', userId)
      .eq('suppressed', false)
      .not('notification_type', 'in', `(${[...CAP_EXEMPT_TYPES].join(',')})`)
      .gte('sent_at', startOfDay.toISOString());

    if (error) {
      console.error('[NotificationOrchestrator.checkFrequencyCap] Error:', error);
      // Allow on error to avoid blocking notifications
      return { allowed: true, count: 0 };
    }

    const currentCount = count || 0;
    return {
      allowed: currentCount < MAX_NOTIFICATIONS_PER_DAY,
      count: currentCount,
    };
  }

  /**
   * Check if it's currently quiet hours for the user.
   */
  static async checkQuietHours(
    userId: string,
    timing?: NotificationTiming
  ): Promise<{ inQuietHours: boolean }> {
    const t = timing ?? (await this.timingFor(userId));
    const prefs = t.prefs;
    if (!prefs?.quiet_hours_start || !prefs.quiet_hours_end) {
      return { inQuietHours: false };
    }
    // The user's local clock (their real zone, not the New York preference default).
    const currentMinutes = localClockIn(new Date(), t.timezone).minutes;
    return {
      inQuietHours: isWithinQuietWindow(currentMinutes, prefs.quiet_hours_start, prefs.quiet_hours_end),
    };
  }

  /**
   * Preferences + the zone this user's pushes are timed in. The profile's
   * device zone is read only when the preference zone is still the default.
   */
  static async timingFor(userId: string): Promise<NotificationTiming> {
    const prefs = await NotificationPreferencesService.getPreferences(userId);
    let profileTimezone: string | null = null;
    if (!prefs?.quiet_hours_timezone || prefs.quiet_hours_timezone === 'America/New_York') {
      try {
        const { data } = await createAdminSupabase().from('profiles').select('timezone').eq('id', userId).maybeSingle();
        profileTimezone = ((data as { timezone?: string | null } | null)?.timezone ?? null) || null;
      } catch {
        profileTimezone = null; // fail soft: the preference zone
      }
    }
    let timezone = resolveNotificationTimezone({ quietHoursTimezone: prefs?.quiet_hours_timezone, profileTimezone });
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: timezone });
    } catch {
      timezone = 'America/New_York';
    }
    return { prefs, timezone };
  }

  /** Remote config `quiet_hours_deferral` (default on). Fails open to on. */
  static async deferralEnabled(userId: string): Promise<boolean> {
    try {
      const { RemoteConfigService } = await import('../remote-config/service');
      return (await RemoteConfigService.enumValue('quiet_hours_deferral', { userId })) !== 'off';
    } catch {
      return true;
    }
  }

  /**
   * Idempotency guard for time-based generators: was `type` already delivered
   * to this user within the window (optionally for the same entity)? Crons can
   * run twice, and late retry passes exist; this is what keeps a user from
   * getting the same nudge twice.
   */
  static async hasSent(
    userId: string,
    type: NotificationType,
    opts: { withinHours: number; entityKey?: 'circleId' | 'challengeId'; entityId?: string }
  ): Promise<boolean> {
    const supabaseAdmin = createAdminSupabase();
    const since = new Date(Date.now() - opts.withinHours * 60 * 60 * 1000).toISOString();
    let query = supabaseAdmin
      .from('notification_log')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', userId)
      .eq('notification_type', type)
      .eq('suppressed', false)
      .gte('sent_at', since);
    if (opts.entityKey && opts.entityId) {
      query = query.eq(`data->>${opts.entityKey}`, opts.entityId);
    }
    const { count, error } = await query;
    if (error) {
      console.error('[NotificationOrchestrator.hasSent] Error:', error);
      return false; // fail open: a duplicate beats a silent miss
    }
    return (count || 0) > 0;
  }

  /**
   * Check suppression chains — don't send a notification if a related one was recently sent.
   */
  static async checkSuppression(
    userId: string,
    type: NotificationType
  ): Promise<{ suppressed: boolean; blockerType?: string }> {
    const applicableChains = SUPPRESSION_CHAINS.filter((chain) => chain.blocked === type);
    if (applicableChains.length === 0) {
      return { suppressed: false };
    }

    const supabaseAdmin = createAdminSupabase();

    for (const chain of applicableChains) {
      const windowStart = new Date(Date.now() - chain.windowMinutes * 60 * 1000);

      const { count, error } = await supabaseAdmin
        .from('notification_log')
        .select('id', { count: 'exact', head: true })
        .eq('user_id', userId)
        .eq('notification_type', chain.blocker)
        .eq('suppressed', false)
        .gte('sent_at', windowStart.toISOString());

      if (error) {
        console.error('[NotificationOrchestrator.checkSuppression] Error:', error);
        continue;
      }

      if ((count || 0) > 0) {
        return { suppressed: true, blockerType: chain.blocker };
      }
    }

    return { suppressed: false };
  }

  /**
   * The recipient's view of today's circle ring (member initials + check-in
   * states), or null — a missing card only costs the extension its ring, so
   * this never fails the send.
   */
  static async circleCardFor(
    circleId: string,
    recipientId: string,
    circleName?: string | null
  ): Promise<CircleCard | null> {
    try {
      const { CircleStreakService } = await import('./circle-streak-service');
      const view = await CircleStreakService.getStreak(circleId, recipientId);
      return buildCircleCard(view, recipientId, circleName);
    } catch (err: any) {
      console.warn('[NotificationOrchestrator.circleCardFor] skipped:', circleId, err?.message);
      return null;
    }
  }

  /**
   * Generate notification content from type and data.
   */
  static getNotificationContent(
    type: NotificationType,
    data: NotificationData = {}
  ): NotificationContent | null {
    const template = NOTIFICATION_TEMPLATES[type];
    if (!template) return null;
    return template(data);
  }

  // --------------------------------------------------------------------------
  // PRIVATE
  // --------------------------------------------------------------------------

  /**
   * Write the send's notification_log row (with the id generated in send()) and
   * queue its `Push Sent` Amplitude event (docs/PUSH_NOTIFICATIONS.md §7).
   * Outcome defaults to sent / suppressed from the `suppressed` flag.
   */
  private static async logNotification(
    notificationId: string,
    userId: string,
    type: NotificationType,
    content: NotificationContent,
    data: NotificationData,
    suppressed: boolean,
    suppressionReason?: string,
    delivery?: { outcome: PushSentOutcome; platforms?: readonly string[] }
  ): Promise<void> {
    const supabaseAdmin = createAdminSupabase();

    // Internal / test / robot accounts: the row is kept (with the verdict in
    // data.testUser) but no `Push Sent` event, so push metrics are real users only.
    const testReason = UserAudienceService.cachedTestReason(userId);
    if (testReason) data = { ...data, testUser: testReason };
    else recordPushSent({
      notificationId,
      userId,
      notificationType: type,
      notificationCategory: content.category,
      outcome: delivery?.outcome ?? (suppressed ? 'suppressed' : 'sent'),
      suppressionReason,
      pushPlatform: pushPlatformFor(delivery?.platforms),
    });

    const entry: NotificationLogEntry = {
      id: notificationId,
      user_id: userId,
      notification_type: type,
      notification_category: content.category,
      title: content.title,
      body: content.body,
      data: data as Record<string, any>,
      suppressed,
      suppression_reason: suppressionReason,
    };

    const { error } = await supabaseAdmin
      .from('notification_log')
      .insert(entry);

    if (error) {
      console.error('[NotificationOrchestrator.logNotification] Error:', error);
    }
  }
}
