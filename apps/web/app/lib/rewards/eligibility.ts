/**
 * Rewarded offer eligibility + copy (docs/REWARDED_PRO_SPEC.md §1, §3.1, §3.6, §3.7, §4). Pure:
 * the service gathers the facts, these functions decide.
 */
import type {
  FitzyRewardedDetail,
  OfferView,
  RewardedCardProps,
  RewardedConfig,
  RewardedOffer,
  RewardedOption,
  RewardPayload,
  UnavailableReason,
} from './types';

export interface OfferFacts {
  /** Where Pro comes from now (pro-state.proSourceOf). */
  proSource: 'store' | 'granted' | 'rewarded' | null;
  /** Whole days since profiles.created_at (null = unknown → window treated as open). */
  daysSinceSignup: number | null;
  /** Claims today (user local day) per offer that are granted or awaiting verification. */
  usedToday: Partial<Record<RewardedOffer, number>>;
  /** Shield claims in the last 7 days (granted or awaiting verification). */
  shieldsThisWeek: number;
  /** The Fitzy free-tier gate is live (free messages are metered). false → a Fitzy unlock is pointless. */
  fitzyMetered: boolean;
  /** Free shield bank room (max balance − available); null = not loaded (treated as room). */
  shieldRoom: number | null;
  /** reward_claims is readable (migration 140 applied). */
  storeAvailable: boolean;
}

export interface OfferDecision {
  offer: RewardedOffer;
  available: boolean;
  reason?: UnavailableReason;
  remaining: number;
}

export function rewardFor(offer: RewardedOffer, cfg: RewardedConfig): RewardPayload {
  if (offer === 'pro_pass') return { type: 'pro_pass', hours: cfg.proPassHours };
  if (offer === 'fitzy_messages') return { type: 'fitzy_messages', count: cfg.fitzyMessages };
  return { type: 'streak_shield', count: 1 };
}

/** Placements that sell the subscription: the Pro pass there always keeps the signup window. */
export const PAYWALL_PLACEMENTS: readonly string[] = ['onboarding_paywall', 'paywall'];

/**
 * Whether the pro_pass signup window (rewarded_pro_pass_window_days) applies at `placement`.
 * rewarded_feed_offer = pro_pass lifts it everywhere but the paywalls (feed card, Keep Pro chip,
 * the GET /rewards offer list, pass-ending push). null placement = not a paywall.
 */
export function passWindowApplies(cfg: RewardedConfig, placement: string | null | undefined): boolean {
  return cfg.feedOffer !== 'pro_pass' || (placement != null && PAYWALL_PLACEMENTS.includes(placement));
}

export function decideOffer(offer: RewardedOffer, cfg: RewardedConfig, f: OfferFacts, placement?: string | null): OfferDecision {
  const no = (reason: UnavailableReason, remaining = 0): OfferDecision => ({ offer, available: false, reason, remaining });
  if (!cfg.enabled || !f.storeAvailable) return no('disabled');
  if (offer === 'pro_pass') {
    // A running pass can be extended ("Keep Pro"); any other Pro can't take a pass.
    if (f.proSource === 'store' || f.proSource === 'granted') return no('has_pro');
    if (cfg.proPassMaxPerDay <= 0) return no('disabled');
    if (passWindowApplies(cfg, placement) && f.daysSinceSignup !== null && f.daysSinceSignup >= cfg.proPassWindowDays) return no('window_closed');
    const remaining = Math.max(0, cfg.proPassMaxPerDay - (f.usedToday.pro_pass ?? 0));
    return remaining > 0 ? { offer, available: true, remaining } : no('daily_cap');
  }
  if (offer === 'fitzy_messages') {
    if (f.proSource !== null) return no('has_pro');
    if (!f.fitzyMetered || cfg.fitzyMaxPerDay <= 0) return no('disabled');
    const remaining = Math.max(0, cfg.fitzyMaxPerDay - (f.usedToday.fitzy_messages ?? 0));
    return remaining > 0 ? { offer, available: true, remaining } : no('daily_cap');
  }
  // streak_shield: Pro users already have unlimited shields.
  if (cfg.shieldMaxPerWeek <= 0) return no('disabled');
  if (f.proSource !== null) return no('has_pro');
  const weekly = Math.max(0, cfg.shieldMaxPerWeek - f.shieldsThisWeek);
  // A full bank is a cap too (the shield would be dropped): reported as weekly_cap.
  const remaining = f.shieldRoom === null ? weekly : Math.min(weekly, Math.max(0, f.shieldRoom));
  return remaining > 0 ? { offer, available: true, remaining } : no('weekly_cap');
}

/** "24 hours" / "1 hour". */
export function hoursLabel(hours: number): string {
  return hours === 1 ? '1 hour' : `${hours} hours`;
}

export function offerTitle(offer: RewardedOffer, cfg: RewardedConfig): string {
  if (offer === 'pro_pass') return `Pro free for ${hoursLabel(cfg.proPassHours)}`;
  if (offer === 'fitzy_messages') return `${cfg.fitzyMessages} more Fitzy messages`;
  return 'A free streak shield';
}

export const WATCH_CTA = 'Watch a video';

/**
 * What a Pro pass unlocks, for the celebratory feed card. Real Pro features only.
 * Scans are never called "unlimited" (founder rule, ENGAGEMENT_115_SPEC §13.5; Pro has a fair-use
 * ceiling): the wording is "scan every meal" (docs/CONVERSION_SPRINT_SPEC.md §8.6).
 */
export const PRO_PASS_PERKS: string[] = ['Scan every meal with AI', 'Weekly plans from Fitzy', 'No ads'];

export function offerView(d: OfferDecision, cfg: RewardedConfig): OfferView {
  return {
    offer: d.offer,
    available: d.available,
    reward: rewardFor(d.offer, cfg),
    title: offerTitle(d.offer, cfg),
    cta: WATCH_CTA,
    remainingToday: d.remaining,
    ...(d.available ? {} : { reason: d.reason }),
  };
}

/**
 * Paywall skip (spec §3.7): `onboarding_paywall_skip_allowed`, but always true when rewarded
 * ads are off or the video option is unavailable (never trap a user with no way forward).
 */
export function skipAllowed(cfg: RewardedConfig, proPassAvailable: boolean): boolean {
  if (!cfg.enabled || !proPassAvailable) return true;
  return cfg.skipAllowed;
}

export function rewardedOption(d: OfferDecision, cfg: RewardedConfig): RewardedOption {
  return {
    offer: 'pro_pass',
    hours: cfg.proPassHours,
    available: d.available,
    cta: `Watch a video — Pro free for ${hoursLabel(cfg.proPassHours)}`,
    ...(d.available ? {} : { reason: d.reason }),
  };
}

export function fitzyRewardedDetail(d: OfferDecision, cfg: RewardedConfig): FitzyRewardedDetail | null {
  if (d.offer !== 'fitzy_messages' || !d.available) return null;
  return {
    offer: 'fitzy_messages',
    count: cfg.fitzyMessages,
    available: true,
    cta: `Watch a video for ${cfg.fitzyMessages} more messages`,
  };
}

/**
 * The home feed card (spec §4): a pass when available (inside the signup window, or for every
 * free user with rewarded_feed_offer = pro_pass), else a Fitzy unlock, else a shield. Null when nothing is available (or the user is Pro / on a pass: the chip replaces it).
 */
export function feedCardProps(decisions: OfferDecision[], cfg: RewardedConfig, proSource: OfferFacts['proSource']): RewardedCardProps | null {
  if (!cfg.enabled || proSource !== null) return null;
  const pick = (['pro_pass', 'fitzy_messages', 'streak_shield'] as const).map((o) => decisions.find((d) => d.offer === o)).find((d) => d?.available);
  if (!pick) return null;
  const reward = rewardFor(pick.offer, cfg);
  if (pick.offer === 'pro_pass') {
    const day = cfg.proPassHours === 24;
    return {
      offer: 'pro_pass',
      title: day ? 'Get Pro free for today' : `Get Pro free for ${hoursLabel(cfg.proPassHours)}`,
      // Older clients draw only title / body / cta.
      body: `Watch one short video to scan every meal with AI, get weekly plans from Fitzy and remove ads for ${hoursLabel(cfg.proPassHours)}.`,
      cta: 'Unlock Pro free',
      reward,
      style: 'celebrate',
      eyebrow: day ? 'FREE PRO DAY' : 'FREE PRO PASS',
      // Real Pro features only (food_ai_unlimited, Fitzy weekly plan by tier, ads_removed).
      perks: PRO_PASS_PERKS,
      note: 'One short video · no purchase needed',
    };
  }
  if (pick.offer === 'fitzy_messages') {
    return {
      offer: 'fitzy_messages',
      title: `${cfg.fitzyMessages} more Fitzy messages`,
      body: `Watch a short video to keep chatting with Fitzy today.`,
      cta: 'Watch video',
      reward,
    };
  }
  return {
    offer: 'streak_shield',
    title: 'A free streak shield',
    body: 'Watch a short video to bank a shield that protects your streak on a missed day.',
    cta: 'Watch video',
    reward,
  };
}

/** Whole days between signup and now (floor), null when unknown. */
export function daysSince(createdAt: string | null | undefined, now: Date): number | null {
  if (!createdAt) return null;
  const t = Date.parse(createdAt);
  if (Number.isNaN(t)) return null;
  return Math.max(0, Math.floor((now.getTime() - t) / 86_400_000));
}

/** New pass end: max(now, current rewarded expiry) + hours. */
export function extendedExpiry(now: Date, currentExpiry: string | null | undefined, ms: number): string {
  const cur = currentExpiry ? Date.parse(currentExpiry) : NaN;
  const base = Number.isNaN(cur) ? now.getTime() : Math.max(now.getTime(), cur);
  return new Date(base + ms).toISOString();
}
