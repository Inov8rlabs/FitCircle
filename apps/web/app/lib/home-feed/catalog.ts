/**
 * Card catalog v1 (docs/HOME_FEED_SPEC.md §3–4): every card type the server
 * knows, its current version, and static metadata the guardrails use.
 */
import type { CardType } from './types';

/**
 * - `chrome`: structural (offline banner, header) — pinned by guardrails.
 * - `promo`: asks the user for something (join, invite, pay) — spaced out.
 * - `ad`: the native ad slot — kept out of the first 3 positions.
 * - `utility`: everything else.
 */
export type CardKind = 'chrome' | 'promo' | 'ad' | 'utility';

export interface CatalogEntry {
  type: CardType;
  version: number;
  kind: CardKind;
  /** Default dismissibility on the clients (informational; not sent unless a rule overrides). */
  dismissible: boolean;
}

const entry = (type: CardType, kind: CardKind, dismissible = false, version = 1): CatalogEntry => ({
  type,
  version,
  kind,
  dismissible,
});

/** §4 default order — also the clients' built-in fallback. `missing_days` added 2026-10-22 (Android). */
export const DEFAULT_ORDER: readonly CardType[] = [
  'offline_banner',
  'header',
  'health_sync_banner',
  'campaign',
  'hydration',
  'referral',
  'pro_upsell',
  'streak_warning',
  'missing_days',
  'daily_goals',
  'fitzy_focus',
  'progress',
  'vitals',
  'body_comp',
  'past_date_log',
  'native_ad',
  'charts',
] as const;

export const CATALOG: Readonly<Record<string, CatalogEntry>> = Object.freeze({
  offline_banner: entry('offline_banner', 'chrome'),
  header: entry('header', 'chrome'),
  health_sync_banner: entry('health_sync_banner', 'utility', true),
  /**
   * Unread circle chat (docs/CHAT_NAV_NOTIFICATIONS_CHEERS.md §4). Only for
   * clients that declare circle_chat@1; dropped when the server knows nothing
   * is unread; props carry the chat to open. Not in DEFAULT_ORDER (that is the
   * shipped clients' fallback): placed right after `after` via EXTRA_CARDS.
   */
  circle_chat: entry('circle_chat', 'utility', true),
  campaign: entry('campaign', 'promo', true),
  hydration: entry('hydration', 'utility'),
  referral: entry('referral', 'promo', true),
  pro_upsell: entry('pro_upsell', 'promo', true),
  streak_warning: entry('streak_warning', 'utility'),
  /** "You have unlogged days" prompt (Android today; iOS doesn't declare it yet). */
  missing_days: entry('missing_days', 'utility', true),
  daily_goals: entry('daily_goals', 'utility'),
  fitzy_focus: entry('fitzy_focus', 'utility'),
  progress: entry('progress', 'utility'),
  vitals: entry('vitals', 'utility'),
  body_comp: entry('body_comp', 'utility'),
  past_date_log: entry('past_date_log', 'utility'),
  native_ad: entry('native_ad', 'ad'),
  charts: entry('charts', 'utility'),
  /**
   * "Complete your profile" carousel (docs/PROFILE_COMPLETION_CARD_SPEC.md).
   * Only for clients that declare profile_completion@1; only when onboarding
   * is complete, a question remains and it isn't snoozed. Props = completion
   * status. Placed "midway" (just below `vitals`) via EXTRA_CARDS; guardrail
   * G10 keeps it out of the first 3.
   */
  profile_completion: entry('profile_completion', 'utility', true),
  /**
   * Server-driven promo card (docs/PROMO_CARD_SPEC.md): creative + actions
   * inline, id `promo:<key>`. Never in DEFAULT_ORDER — only the promo engine
   * adds it, and only for clients that declare promo@1.
   */
  promo: entry('promo', 'promo', true),
  /**
   * "Watch a short video → Pro for today" (docs/REWARDED_PRO_SPEC.md §4). Only for clients
   * that declare rewarded_offer@1, free users with an available offer (props from the
   * context). Placed right under header/campaign, above hydration, via EXTRA_CARDS.
   * Utility kind: the user's own unlock, not marketing density (G2/G3/G7/G8 don't count it).
   */
  rewarded_offer: entry('rewarded_offer', 'utility', true),
  /**
   * Today's workout (docs/WORKOUTS_SPEC.md §3.12.8). Only for clients that declare
   * workout_today@1; props from the workouts Today (§3.6); shown for workout / in_progress /
   * no_plan (no_plan at most once per 7 days after a dismissal). Placed right under
   * header/campaign, before hydration, via EXTRA_CARDS. Utility kind (not promo density).
   * Kill switch HOME_FEED_WORKOUT_CARD=false.
   */
  workout_today: entry('workout_today', 'utility', true),
  /**
   * Workouts teaser (docs/WORKOUTS_SPEC.md §10.5, 1.2.0 Pro gate). Only for clients that declare
   * workouts_teaser@1 (cards= or X-Client-Features), non-Pro users (workouts_access.state free /
   * trial_ended / pass_ended / lapsed) while the workouts_training gate is closed; variants
   * `intro` | `plan_saved` (card.variant + props.variant). Dismiss = hidden for
   * workouts_teaser_cooldown_days (7). Kill switch: remote config workouts_teaser_enabled.
   * Placed right under `progress` via EXTRA_CARDS. Utility kind like rewarded_offer: a product
   * door, kept out of the promo density caps (G2/G3/G7/G8) so it is not silently dropped
   * behind pro_upsell / referral / campaign.
   */
  workouts_teaser: entry('workouts_teaser', 'utility', true),
  /**
   * 5-Minute Save anti-quitter card (docs/WAVE0_Q5_SPRINT_SPEC.md §5). Only for clients
   * declaring quick_save@1. Shown on slip-risk days (missed yesterday or evening unlogged).
   * Utility kind: never competes with promo density caps.
   */
  quick_save: entry('quick_save', 'utility', true),
  /**
   * Auto-matched 21-day Starter Squad card (docs/WAVE0_Q5_SPRINT_SPEC.md §4.5). Only for
   * clients declaring starter_squad@1, solo users (0 circles) within first 21 days.
   * Utility kind: product onboarding door.
   */
  starter_squad: entry('starter_squad', 'utility', true),
});

/**
 * Catalog cards outside DEFAULT_ORDER that the server adds for clients that
 * declare them, slotted just below `after` in the default scoring.
 */
export const EXTRA_CARDS: ReadonlyArray<{ type: CardType; after: CardType }> = [
  { type: 'circle_chat', after: 'health_sync_banner' },
  { type: 'quick_save', after: 'header' },
  { type: 'profile_completion', after: 'vitals' },
  { type: 'rewarded_offer', after: 'campaign' },
  { type: 'workout_today', after: 'campaign' },
  { type: 'starter_squad', after: 'campaign' },
  { type: 'workouts_teaser', after: 'progress' },
];

/**
 * Promo cards that are utility, not marketing (ACTIVATION_JOURNEY_SPEC §3):
 * exempt from the promo density guardrails, and pinned to position ≤ 2.
 * Must match the `kind: 'utility'` system promos (lib/promos/system-promos.ts).
 */
export const UTILITY_PROMO_IDS: ReadonlySet<string> = new Set(['promo:first_meal', 'promo:synced_while_away', 'promo:trial_recap']);

/** Promo-category card (guardrails): promo-kind catalog types, except utility promos. */
export function isPromoCard(c: { id: string; type: CardType }): boolean {
  if (c.type === 'promo') return !UTILITY_PROMO_IDS.has(c.id);
  return isPromo(c.type);
}

export const PROMO_TYPES: ReadonlySet<CardType> = new Set(
  Object.values(CATALOG)
    .filter((e) => e.kind === 'promo')
    .map((e) => e.type)
);

/** The layout_key of the static default (no rules, kill switch, fallback). */
export const DEFAULT_LAYOUT_KEY = 'default-v1';

/** How long a client may reuse this response before refetching. */
export const FEED_TTL_SECONDS = 900;

/** Card type names: lowercase snake_case, ≤ 40 chars (also what `cards=` accepts). */
export const CARD_TYPE_PATTERN = /^[a-z][a-z0-9_]{0,39}$/;

/** What a rule may reference: a card type, or one promo card by id (`promo:<key>`). */
export const CARD_REF_PATTERN = /^(?:[a-z][a-z0-9_]{0,39}|promo:[a-z0-9_]{3,60})$/;

/** Does a rule's card reference (type or id) select this card? */
export function cardMatchesRef(c: { id: string; type: CardType }, ref: string): boolean {
  return c.type === ref || c.id === ref;
}

export function catalogEntry(type: CardType): CatalogEntry | undefined {
  return Object.prototype.hasOwnProperty.call(CATALOG, type) ? CATALOG[type] : undefined;
}

export function isPromo(type: CardType): boolean {
  return PROMO_TYPES.has(type);
}

/** Position of a type in the default order (unknown/future types sort after charts). */
export function defaultIndex(type: CardType): number {
  const i = DEFAULT_ORDER.indexOf(type);
  return i === -1 ? DEFAULT_ORDER.length : i;
}

/** Stable instance id: the type, or `campaign:<slug>` for a specific campaign. */
export function cardId(type: CardType, props?: Record<string, unknown>): string {
  if (type === 'campaign' && typeof props?.slug === 'string' && props.slug) return `campaign:${props.slug}`;
  return type;
}
