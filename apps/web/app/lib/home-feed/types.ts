/**
 * Server-driven home feed — shared types (docs/HOME_FEED_SPEC.md).
 *
 * Everything in lib/home-feed is pure (no I/O) except context.ts, which only
 * runs the injected loaders. DB access lives in services/home-feed-service.ts.
 */

/** Response schema versions this server can produce (X-Feed-Schema). */
export const SUPPORTED_FEED_SCHEMAS = [1] as const;
export type FeedSchema = (typeof SUPPORTED_FEED_SCHEMAS)[number];

export type AppPlatform = 'ios' | 'android' | 'web';

import type { CompletionView } from '../profile-completion/model';
import type { QuickSaveCardProps } from '../quick-save/types';
import type { RewardedCardProps } from '../rewards/types';
import type { StarterSquadCardProps } from '../squads/types';
import type { WorkoutTodayCardProps, WorkoutsTeaserCardProps } from '../workouts/types';

/** A card type string. Known v1 types live in catalog.ts; rules may name future types. */
export type CardType = string;

export type CardSection = 'top' | 'main';

/** One card in the response (spec §2). */
export interface FeedCard {
  id: string;
  type: CardType;
  version: number;
  variant?: string;
  props?: Record<string, unknown>;
  dismissible?: boolean;
  section?: CardSection;
}

export interface FeedExperiment {
  key: string;
  arm: string;
}

/** GET /api/mobile/home-feed 200 body (schema 1). */
export interface HomeFeedResponse {
  schema: FeedSchema;
  decision_id: string;
  generated_at: string;
  ttl_seconds: number;
  layout_key: string;
  experiment: FeedExperiment | null;
  cards: FeedCard[];
}

/** What the client said it can render: type → highest version it supports. */
export type ClientCardSupport = Map<CardType, number>;

/** An eligible card before ranking. */
export interface Candidate {
  id: string;
  type: CardType;
  version: number;
  props?: Record<string, unknown>;
  variant?: string;
  /** Score override (promo cards): otherwise the default-order score of `type`. */
  baseScore?: number;
  /** Sent as `dismissible` when set (v1 cards leave it unset; profile_completion sends true per its spec). */
  dismissible?: boolean;
}

/** A ranked card: candidate + score + per-decision annotations. */
export interface ScoredCard extends Candidate {
  score: number;
  /** Total boost applied by rules (tie-break: more boost wins a tied score). */
  boost: number;
}

/**
 * Everything the rankers and audience filters may look at. Tri-state fields:
 * `null` means "unknown" (the loader failed or timed out) — eligibility hints
 * never drop a card on an unknown, and audience filters never match one.
 */
/** Unread circle chat summary for the circle_chat card (from ChatInboxService). */
export interface ChatUnreadHint {
  /** Non-muted unread across all circles; 0 = known nothing to show. */
  total_unread: number;
  circles_with_unread: number;
  /** The chat to open (= /chats default_circle_id) and its newest message. */
  circle_id: string | null;
  circle_name: string | null;
  unread_count: number;
  sender_display_name: string | null;
  preview: string | null;
}

export interface FeedContext {
  userId: string;
  now: Date;
  platform: AppPlatform | null;
  appVersion: string | null;
  appBuild: number | null;
  timezone: string;
  /** Local calendar day (YYYY-MM-DD) in `timezone`. */
  localDate: string;
  /** 0–23 local hour in `timezone`. */
  localHour: number;
  /** 0 = Sunday … 6 = Saturday, local. */
  localWeekday: number;
  daysSinceSignup: number | null;
  isPro: boolean | null;
  subscriptionsEnabled: boolean | null;
  hasCircle: boolean | null;
  circleCount: number | null;
  /** null = unknown; { present:false } = known: no campaign for this viewer. */
  campaign: { present: boolean; slug: string | null; phase: string | null } | null;
  referralProgramEnabled: boolean | null;
  checkedInToday: boolean | null;
  /** No check-in today and local hour ≥ 18 (false when unknown). */
  streakAtRisk: boolean;
  waterLoggedToday: boolean | null;
  /** Hint only: the client still enforces ads eligibility (flag + consent + non-premium). */
  adsEligible: boolean | null;
  /** Unread chat; only loaded for clients that declare circle_chat. undefined/null = unknown. */
  chatUnread?: ChatUnreadHint | null;
  /** Profile completion; only loaded for clients that declare profile_completion. undefined/null = unknown. */
  profileCompletion?: ProfileCompletionFeedHint | null;
  /** Rewarded offer card props (REWARDED_PRO_SPEC §4); only loaded for rewarded_offer@1 clients. null = no offer / unknown. */
  rewardedOffer?: RewardedCardProps | null;
  /** workout_today card props (WORKOUTS_SPEC §3.12.8); only loaded for workout_today@1 clients. null = no card / unknown. */
  workoutToday?: WorkoutTodayCardProps | null;
  /** workouts_teaser card props (WORKOUTS_SPEC §10.5); only loaded for workouts_teaser@1 clients. null = no card / unknown. */
  workoutsTeaser?: WorkoutsTeaserCardProps | null;
  /** quick_save card props (WAVE0_Q5_SPRINT_SPEC §5); only loaded for quick_save@1 clients. null = no card / unknown. */
  quickSave?: QuickSaveCardProps | null;
  /** starter_squad card props (WAVE0_Q5_SPRINT_SPEC §4); only loaded for starter_squad@1 clients. null = no card / unknown. */
  starterSquad?: StarterSquadCardProps | null;
}

/** The profile_completion card's inputs (docs/PROFILE_COMPLETION_CARD_SPEC.md). */
export interface ProfileCompletionFeedHint {
  onboardingCompleted: boolean;
  /** Dismissed within the last 7 days (dismiss = snooze). */
  snoozed: boolean;
  /** The card props. */
  view: CompletionView;
}
