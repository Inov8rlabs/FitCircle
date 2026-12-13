/**
 * Workouts access state (docs/WORKOUTS_SPEC.md §10.4; WORKOUTS_PRO_GATE_CONTRACT §2). PURE.
 *
 * Maps the subscription / trial / pass data we already store to one of
 *   pro | trial | pass | free | trial_ended | pass_ended | lapsed
 * (the `workouts_access.state` of GET /api/mobile/entitlements, the teaser card variant, the
 * trial-ended push and the "started while Pro" rule of the session gate).
 *
 * Inputs (all existing data, no new columns):
 *  - profiles: subscription_tier / status / platform / product_id / expires_at (the RevenueCat /
 *    Stripe / promotional cache), trial_started_at / trial_ends_at / trial_converted_at (migration 112).
 *  - reward_claims: the latest granted `pro_pass` end (`reward->>'expiresAt'`). The pass downgrade
 *    clears subscription_platform/product, so an ended pass is only visible there.
 *  - complimentary_grants: the latest ended (expired or revoked) referral / complimentary grant.
 *
 * Mapping (first match wins):
 *  1. Pro now (`effectiveTier` = premium; an ended video pass is free immediately):
 *       rewarded_pass pin running            → pass   (pass_ends_at = subscription_expires_at)
 *       store / web subscription 'trialing'  → trial  (trial_days_left = ceil(days to trial_ends_at))
 *       anything else (paid store or web subscription, complimentary / referral grant,
 *       circle-round winner days, legacy premium) → pro
 *  2. Not Pro: every ended Pro period we can see, the LATEST one decides:
 *       store trial that ended unpaid        → trial_ended (ended_at = trial_ends_at)
 *       paid store / web subscription ended  → lapsed      (ended_at = subscription_expires_at)
 *         "paid" = trial_converted_at set, or a store platform with no trial, or the period
 *         ran > 2 days past trial_ends_at (a renewal happened)
 *       video pass ended (reward_claims)     → pass_ended  (ended_at = the pass end)
 *       referral / complimentary grant or winner days ended → lapsed (ended_at = expiry / revocation)
 *     none of these                          → free (never had a trial, pass, subscription or grant)
 */
import { effectiveTier, proSourceOf, type ProfileSubscriptionFields } from '@/lib/rewards/pro-state';
import { REWARDED_PASS_PRODUCT } from '@/lib/rewards/types';

import { WORKOUTS_ENDED_STATES, type WorkoutsAccessState } from './types';

const DAY = 86_400_000;
const STORE_PLATFORMS = new Set(['app_store', 'play_store', 'stripe']);
/** A subscription period running this far past the trial end means a paid renewal happened. */
const PAID_AFTER_TRIAL_MS = 2 * DAY;

export interface AccessProfile extends ProfileSubscriptionFields {
  subscription_will_renew?: boolean | null;
  trial_started_at?: string | null;
  trial_ends_at?: string | null;
  trial_converted_at?: string | null;
}

/** A complimentary_grants row (subset). */
export interface AccessGrant {
  expires_at: string | null;
  revoked_at: string | null;
}

export interface AccessFacts {
  profile: AccessProfile | null;
  /** Ends of granted `pro_pass` rewards (reward_claims.reward->>'expiresAt'), any order. */
  passEnds?: ReadonlyArray<string | null>;
  /** Ends of granted `winner_pro` rewards. */
  winnerEnds?: ReadonlyArray<string | null>;
  /** complimentary_grants rows (referral weeks, admin grants). */
  grants?: ReadonlyArray<AccessGrant>;
}

export interface AccessStateResult {
  state: WorkoutsAccessState;
  /** trial_ended | pass_ended | lapsed: when Pro ended (null = unknown end). */
  endedAt: string | null;
  /** pass: when the running pass ends. */
  passEndsAt: string | null;
  /** trial: when the running trial ends. */
  trialEndsAt: string | null;
  /** trial: whole days left, rounded up (0 on the last hours). */
  trialDaysLeft: number | null;
}

const ms = (iso: string | null | undefined): number | null => {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : t;
};
const iso = (t: number | null) => (t === null ? null : new Date(t).toISOString());

const result = (state: WorkoutsAccessState, extra: Partial<AccessStateResult> = {}): AccessStateResult => ({
  state,
  endedAt: null,
  passEndsAt: null,
  trialEndsAt: null,
  trialDaysLeft: null,
  ...extra,
});

/** Latest past instant of a list (≤ now), or null. */
function latestPast(values: ReadonlyArray<string | null | undefined>, now: number): number | null {
  let best: number | null = null;
  for (const v of values) {
    const t = ms(v);
    if (t !== null && t <= now && (best === null || t > best)) best = t;
  }
  return best;
}

export function accessStateOf(facts: AccessFacts, now: Date = new Date()): AccessStateResult {
  const p = facts.profile;
  const t = now.getTime();

  if (p && effectiveTier(p, now) === 'premium') {
    const source = proSourceOf(p, now);
    if (source === 'rewarded' && p.subscription_product_id === REWARDED_PASS_PRODUCT) {
      return result('pass', { passEndsAt: iso(ms(p.subscription_expires_at)) });
    }
    if (source === 'store' && p.subscription_status === 'trialing') {
      const end = ms(p.trial_ends_at) ?? ms(p.subscription_expires_at);
      return result('trial', {
        trialEndsAt: iso(end),
        trialDaysLeft: end === null ? null : Math.max(0, Math.ceil((end - t) / DAY)),
      });
    }
    return result('pro');
  }

  // Not Pro: collect every ended Pro period and keep the latest.
  const ended: Array<{ state: WorkoutsAccessState; at: number | null }> = [];
  if (p) {
    const store = !!p.subscription_platform && STORE_PLATFORMS.has(p.subscription_platform);
    const exp = ms(p.subscription_expires_at);
    const trialEnd = ms(p.trial_ends_at);
    const paid = !!p.trial_converted_at || (store && !p.trial_started_at) || (store && trialEnd !== null && exp !== null && exp - trialEnd > PAID_AFTER_TRIAL_MS);
    if (paid && (store || p.trial_converted_at)) {
      // A store period that ended (or was refunded/cancelled before its end: we only know it ended).
      ended.push({ state: 'lapsed', at: exp !== null && exp <= t ? exp : null });
    } else if (p.trial_started_at) {
      // Not Pro now, so the trial is over. Cut short (cancelled / refunded before its planned end):
      // the period end when it is already past, else unknown.
      let end = trialEnd ?? (store ? exp : null);
      if (end !== null && end > t) end = exp !== null && exp <= t ? exp : null;
      ended.push({ state: 'trial_ended', at: end });
    }
  }
  const pass = latestPast(facts.passEnds ?? [], t);
  if (pass !== null) ended.push({ state: 'pass_ended', at: pass });
  const winner = latestPast(facts.winnerEnds ?? [], t);
  if (winner !== null) ended.push({ state: 'lapsed', at: winner });
  const grantEnd = latestPast(
    (facts.grants ?? []).map((g) => {
      const revoked = ms(g.revoked_at);
      const expires = ms(g.expires_at);
      if (revoked !== null) return iso(expires !== null ? Math.min(revoked, expires) : revoked);
      return g.expires_at;
    }),
    t
  );
  if (grantEnd !== null) ended.push({ state: 'lapsed', at: grantEnd });

  if (ended.length === 0) return result('free');
  // Latest end wins; an unknown end (null) only wins when nothing else is known.
  const best = ended.reduce((a, b) => ((b.at ?? -Infinity) > (a.at ?? -Infinity) ? b : a));
  return result(best.state, { endedAt: iso(best.at) });
}

export const isEndedState = (s: WorkoutsAccessState): boolean => WORKOUTS_ENDED_STATES.includes(s);

/** Clock skew tolerated when a client says a session started before Pro ended. */
export const STARTED_WHILE_PRO_SKEW_MS = 15 * 60_000;

/**
 * A NEW session row may be created for a non-Pro caller only when the client started it while
 * the caller still had Pro (offline start / outbox replay after the trial or pass ended):
 * `startedAt` ≤ ended_at (+ 15 min skew), and not in the future. Pure.
 */
export function startedWhilePro(startedAt: string | null | undefined, access: Pick<AccessStateResult, 'state' | 'endedAt'>, now: Date = new Date()): boolean {
  if (!isEndedState(access.state)) return false;
  const started = ms(startedAt);
  const end = ms(access.endedAt);
  if (started === null || end === null) return false;
  if (started > now.getTime() + STARTED_WHILE_PRO_SKEW_MS) return false;
  return started <= end + STARTED_WHILE_PRO_SKEW_MS;
}

/**
 * `ended_sheet_seen`: the sheet announces the end recorded at `ended_at`; seen when the user
 * acknowledged an end at or after it. Nothing to announce (not an ended state, or the gate is
 * open) → true.
 */
export function endedSheetSeen(state: WorkoutsAccessState, endedAt: string | null, seenFor: string | null, gateLocked: boolean): boolean {
  if (!gateLocked || !isEndedState(state)) return true;
  const seen = ms(seenFor);
  if (seen === null) return false;
  const end = ms(endedAt);
  return end === null ? true : seen >= end;
}
