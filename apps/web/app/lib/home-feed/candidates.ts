/**
 * Eligibility (spec §5 candidates.ts): which catalog cards apply to this
 * request, filtered by what the client can render (`cards=` query).
 *
 * Eligibility hints only drop a card when the context KNOWS it has nothing to
 * show (e.g. campaign lookup succeeded and found none). Unknown → keep: the
 * clients self-gate every card anyway, so an extra slot just collapses.
 */
import { CARD_TYPE_PATTERN, CATALOG, DEFAULT_ORDER, EXTRA_CARDS, cardId } from './catalog';
import { SLOT_POINTS, baseScore } from './rankers/default-ranker';
import type { Candidate, CardType, ClientCardSupport, FeedContext } from './types';

/** Hard cap on parsed `cards=` entries (a typo can't make the server do unbounded work). */
const MAX_CLIENT_CARDS = 64;

/**
 * Parse `cards=header@1,campaign@1,...` → type → max version.
 * Lenient: whitespace trimmed, `type` without `@n` = version 1, malformed
 * tokens ignored, duplicates keep the highest version.
 */
export function parseClientCards(raw: string | null | undefined): ClientCardSupport {
  const support: ClientCardSupport = new Map();
  if (!raw) return support;
  for (const token of raw.split(',').slice(0, MAX_CLIENT_CARDS)) {
    const t = token.trim();
    if (!t) continue;
    const [type, versionPart, ...rest] = t.split('@');
    if (rest.length > 0 || !CARD_TYPE_PATTERN.test(type)) continue;
    let version = 1;
    if (versionPart !== undefined) {
      if (!/^\d{1,4}$/.test(versionPart)) continue;
      version = Number(versionPart);
    }
    if (version < 1) continue;
    support.set(type, Math.max(support.get(type) ?? 0, version));
  }
  return support;
}

/**
 * Cards a client may declare through X-Client-Features instead of (or as well as) `cards=`
 * (WORKOUTS_PRO_GATE_CONTRACT §2: `workouts_teaser@1`). Only these types are read from the header.
 */
export const FEATURE_DECLARED_CARDS: ReadonlySet<CardType> = new Set(['workouts_teaser', 'quick_save', 'starter_squad']);

/** `support` plus the FEATURE_DECLARED_CARDS found in X-Client-Features (same `type@version` tokens). New map. */
export function withFeatureDeclaredCards(support: ClientCardSupport, featuresHeader: string | null | undefined): ClientCardSupport {
  const out: ClientCardSupport = new Map(support);
  for (const [type, version] of parseClientCards(featuresHeader)) {
    if (FEATURE_DECLARED_CARDS.has(type)) out.set(type, Math.max(out.get(type) ?? 0, version));
  }
  return out;
}

/** Can the client render `type` at server version `version`? (type match + version ≤ client version) */
export function clientSupports(support: ClientCardSupport, type: CardType, version: number): boolean {
  const max = support.get(type);
  return max !== undefined && version <= max;
}

export interface CandidateSet {
  /** Client-renderable cards the hints consider eligible, in default order. */
  eligible: Candidate[];
  /** Client-renderable catalog cards dropped by a hint (a rule `show` can restore them). */
  suppressed: Candidate[];
  /** Why each suppressed card is out (card id → hint reason / `replaced` / `superseded_by_<type>`). */
  reasons?: Record<string, string>;
}

/**
 * One upsell at a time (WORKOUTS_SPEC §10.5, owner 2026-12-11), by priority: Pro lifecycle promo card >
 * workouts_teaser > promo:fitzy_recommendations / promo:pro_value / pro_upsell. A card that steps aside
 * is suppressed like a promo-replaced legacy type (reason `superseded_by_<winner>`), so a rule `show`
 * can still restore it. rewarded_offer (the user's own unlock, not an upsell) is never superseded.
 *
 * CARD_SUPERSEDES: while the winner is in the feed (eligible), the losers step aside. The promo@1
 * losers (TEASER_SUPERSEDED_PROMO_KEYS) and the lifecycle step (LIFECYCLE_SUPERSEDED_CARD_TYPES,
 * reason `superseded_by_lifecycle`) are applied in HomeFeedService.selectPromosFor.
 */
export const CARD_SUPERSEDES: ReadonlyArray<{ winner: CardType; losers: readonly CardType[] }> = [{ winner: 'workouts_teaser', losers: ['pro_upsell'] }];
/** Promo keys (promo@1) that step aside while workouts_teaser is in the feed (and no lifecycle card outranks it). */
export const TEASER_SUPERSEDED_PROMO_KEYS: ReadonlySet<string> = new Set(['pro_value', 'fitzy_recommendations']);
/** Catalog cards that step aside while a Pro lifecycle promo card is in the feed (reason `superseded_by_lifecycle`). */
export const LIFECYCLE_SUPERSEDED_CARD_TYPES: readonly CardType[] = ['workouts_teaser'];

/**
 * The comeback offer card `promo:trial_comeback` (docs/CONVERSION_SPRINT_SPEC.md §4.7) is the one
 * paywall card of a lapsed trialist while it is a candidate. Priority: Pro lifecycle promo card >
 * trial_comeback > workouts_teaser > the evergreen upsells. Applied in HomeFeedService.selectPromosFor.
 */
export const COMEBACK_PROMO_KEY = 'trial_comeback';
/** Promo keys (promo@1) that step aside while the comeback card is a candidate. */
export const COMEBACK_SUPERSEDED_PROMO_KEYS: ReadonlySet<string> = new Set(['pro_value', 'fitzy_recommendations']);
/** Why those promos and the legacy `pro_upsell` card are out. */
export const COMEBACK_SUPERSEDED_REASON = 'superseded_by_trial_comeback';
/** Why the `plan_saved` Workouts teaser is out: both cards say "your plan is saved", and the offer is the better door. */
export const COMEBACK_TEASER_REASON = 'comeback_offer_live';

/**
 * Catalog cards that step aside while the comeback card is a candidate (type → reason), for
 * `buildCandidates({ superseded })`:
 *  - `pro_upsell`, always;
 *  - `workouts_teaser` only in its `plan_saved` variant. The supersede tables above are keyed by
 *    card type, so this variant rule needs the context; the `intro` teaser is not affected.
 */
export function comebackSupersededTypes(ctx: Pick<FeedContext, 'workoutsTeaser'> | null): Map<CardType, string> {
  const out = new Map<CardType, string>([['pro_upsell', COMEBACK_SUPERSEDED_REASON]]);
  if (ctx?.workoutsTeaser?.variant === 'plan_saved') out.set('workouts_teaser', COMEBACK_TEASER_REASON);
  return out;
}

/** Why a card is hinted ineligible, or null when it is eligible. */
export function ineligibleReason(type: CardType, ctx: FeedContext | null): string | null {
  // Needs its props (the questions left): without context there is nothing to render.
  if (!ctx) {
    return type === 'profile_completion' ||
      type === 'rewarded_offer' ||
      type === 'workout_today' ||
      type === 'workouts_teaser' ||
      type === 'quick_save' ||
      type === 'starter_squad'
      ? 'no_context'
      : null;
  }
  switch (type) {
    case 'campaign':
      return ctx.campaign?.present === false ? 'no_campaign' : null;
    case 'referral':
      return ctx.referralProgramEnabled === false ? 'referrals_off' : null;
    case 'pro_upsell':
      if (ctx.isPro === true) return 'already_pro';
      return ctx.subscriptionsEnabled === false ? 'subscriptions_off' : null;
    case 'native_ad':
      return ctx.isPro === true || ctx.adsEligible === false ? 'ads_ineligible' : null;
    case 'profile_completion': {
      // Unknown (loader failed / timed out) → dropped: the card has nothing to ask without props.
      const pc = ctx.profileCompletion;
      if (!pc) return 'profile_completion_unknown';
      if (!pc.onboardingCompleted) return 'onboarding_incomplete';
      if (pc.view.remaining.length === 0) return 'profile_complete';
      return pc.snoozed ? 'profile_completion_snoozed' : null;
    }
    case 'rewarded_offer':
      // Props come from the context; none = no offer (Pro, pass running, caps, switched off, unknown).
      return ctx.rewardedOffer ? null : 'no_rewarded_offer';
    case 'workout_today':
      // Props come from the workouts Today; none = nothing due / snoozed door / switched off / unknown.
      return ctx.workoutToday ? null : 'no_workout_today';
    case 'workouts_teaser':
      // Props from the access state; none = Pro / trial / pass / gate open / dismissed / switched off / unknown.
      return ctx.workoutsTeaser ? null : 'no_workouts_teaser';
    case 'quick_save':
      return ctx.quickSave ? null : 'no_quick_save';
    case 'starter_squad':
      return ctx.starterSquad ? null : 'no_starter_squad';
    case 'circle_chat':
      if (ctx.hasCircle === false) return 'no_circle';
      return ctx.chatUnread && ctx.chatUnread.total_unread === 0 ? 'no_unread_chat' : null;
    default:
      return null;
  }
}

function candidateFor(type: CardType, ctx: FeedContext | null): Candidate {
  const version = CATALOG[type].version;
  if (type === 'campaign' && ctx?.campaign?.slug) {
    const props = { slug: ctx.campaign.slug };
    return { id: cardId(type, props), type, version, props };
  }
  // Props only when the unread lookup answered; without them the client uses its own /chats data.
  if (type === 'circle_chat' && ctx?.chatUnread && ctx.chatUnread.circle_id) {
    const u = ctx.chatUnread;
    const props = {
      circle_id: u.circle_id,
      circle_name: u.circle_name,
      unread_count: u.unread_count,
      total_unread: u.total_unread,
      circles_with_unread: u.circles_with_unread,
      sender_display_name: u.sender_display_name,
      preview: u.preview,
    };
    return { id: cardId(type), type, version, props };
  }
  if (type === 'profile_completion' && ctx?.profileCompletion) {
    const v = ctx.profileCompletion.view;
    const props = { percent: v.percent, answered: v.answered, total: v.total, remaining: v.remaining, units: v.units, hints: v.hints, goal: v.goal };
    return { id: cardId(type), type, version, props, dismissible: true };
  }
  if (type === 'workout_today' && ctx?.workoutToday) {
    return { id: cardId(type), type, version, props: { ...ctx.workoutToday }, dismissible: true };
  }
  if (type === 'workouts_teaser' && ctx?.workoutsTeaser) {
    // variant on the card too: Home Feed Card events and decisions carry it (intro | plan_saved).
    return { id: cardId(type), type, version, variant: ctx.workoutsTeaser.variant, props: { ...ctx.workoutsTeaser }, dismissible: true };
  }
  if (type === 'quick_save' && ctx?.quickSave) {
    return { id: cardId(type), type, version, variant: ctx.quickSave.reason, props: { ...ctx.quickSave }, dismissible: true };
  }
  if (type === 'starter_squad' && ctx?.starterSquad) {
    return { id: cardId(type), type, version, variant: ctx.starterSquad.track, props: { ...ctx.starterSquad }, dismissible: true };
  }
  if (type === 'rewarded_offer' && ctx?.rewardedOffer) {
    // Dismiss = hidden until the next local day (client-side).
    return { id: cardId(type), type, version, props: { ...ctx.rewardedOffer }, dismissible: true };
  }
  return { id: cardId(type), type, version };
}

/**
 * Catalog cards ∩ client support, split by the context hints. `ctx = null`
 * (kill switch / no context) → every client-supported card is eligible.
 */
export function buildCandidates(
  ctx: FeedContext | null,
  support: ClientCardSupport,
  opts: {
    /** Legacy types a promo replaces for this client (e.g. pro_upsell → pro_value): suppressed, a rule `show` can restore. */
    replaced?: ReadonlySet<CardType>;
    /** Types a promo outranks (type → reason, e.g. workouts_teaser → superseded_by_lifecycle): suppressed, a rule `show` can restore. */
    superseded?: ReadonlyMap<CardType, string>;
    /** Extra eligible cards from the promo engine (already client-checked). */
    promos?: readonly Candidate[];
  } = {}
): CandidateSet {
  const all: Candidate[] = [];
  for (const type of DEFAULT_ORDER) {
    if (clientSupports(support, type, CATALOG[type].version)) all.push(candidateFor(type, ctx));
  }
  for (const extra of EXTRA_CARDS) {
    if (!clientSupports(support, extra.type, CATALOG[extra.type].version)) continue;
    all.push({ ...candidateFor(extra.type, ctx), baseScore: baseScore(extra.after) - SLOT_POINTS / 2 });
  }
  const reasons: Record<string, string> = {};
  for (const c of all) {
    const reason = ineligibleReason(c.type, ctx) ?? (opts.replaced?.has(c.type) ? 'replaced' : null) ?? (ctx ? (opts.superseded?.get(c.type) ?? null) : null);
    if (reason) reasons[c.id] = reason;
  }
  // Only with a context: without one (kill switch) every client-supported card stays eligible. A winner that
  // is itself out (e.g. the teaser under a lifecycle card) supersedes nothing.
  if (ctx) {
    for (const { winner, losers } of CARD_SUPERSEDES) {
      if (!all.some((c) => c.type === winner && !reasons[c.id])) continue;
      for (const c of all) if (losers.includes(c.type) && !reasons[c.id]) reasons[c.id] = `superseded_by_${winner}`;
    }
  }
  const eligible: Candidate[] = [];
  const suppressed: Candidate[] = [];
  for (const c of all) (reasons[c.id] ? suppressed : eligible).push(c);
  for (const p of opts.promos ?? []) {
    if (clientSupports(support, p.type, p.version)) eligible.push(p);
  }
  return { eligible, suppressed, reasons };
}
