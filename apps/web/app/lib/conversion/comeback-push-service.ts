/**
 * Comeback cron (docs/CONVERSION_SPRINT_SPEC.md §7.2, §4.4): GET /api/cron/trial-comeback, hourly at :27.
 *
 * Each run does two things:
 *  1. persists every passed offer window (ConversionOfferService.sweepExpired, which reconciles the
 *     person's stored purchases before it writes `expired`, so a purchase is never overwritten);
 *  2. sends the `trial_comeback` push, "Your plan is saved", to lapsed trialists with a saved plan.
 *
 * The push:
 *  - When: from 10:00 local on the day after the trial ended, that day only (the slot of the legacy
 *    `workouts_trial_ended` push).
 *  - Who: people with at least one active push device that declared `conversion@1`, for whom
 *    `trial_comeback_push` is `saved_plan`, who meet §4.1 (ConversionOfferService.evaluate) with
 *    variant `saved_plan`, and whose offer the offers service serves on the ended trial's store now.
 *    Everyone without a capable device is counted (`skipped_no_capable_device`) and nothing else
 *    happens for them: no offer row, no orchestrator call, no log row, no Push Sent event.
 *  - Rows: the cron creates the offer row for the people it will push to, as soon as the trial has
 *    ended (hours before the slot), so the legacy cron at :22 can see it. Everyone else gets their
 *    row at the first fetch.
 *  - Once per ended trial: `conversion_offers.push_sent_at` is stamped before the send (only the
 *    stamping run sends) and the orchestrator dedupes on `trial_comeback:{anchor_at}`. A send that
 *    reached nobody gives the stamp back, so a later run of the same day can try again.
 *  - One post-trial push per person: `coversTrialEnd` tells the legacy `workouts_trial_ended` service
 *    to stand down for exactly that ended trial, and this cron stands down when the legacy push
 *    already went out for it.
 *  - Suppression pair: no comeback push within 24 h of a `winback_*` push (the win-back ladder does
 *    the reverse).
 *
 * The push carries no price, percent or deadline and never the word "offer" (copy in
 * NotificationOrchestrator.trialComebackPushCopy). Nothing here grants anything.
 *
 * `dryRun` returns the same decisions and writes nothing.
 */
import { CONVERSION_CLIENT_FEATURE } from '@/lib/conversion/client-feature';
import { ConversionFlags } from '@/lib/conversion/flags';
import { effectiveStatus, isLiveStatus, msOf } from '@/lib/conversion/offers/rules';
import { ConversionOfferService, type OfferEvaluateContext, type SweepResult } from '@/lib/conversion/offers/service';
import { COMEBACK_OFFER_KIND, OFFER_COLUMNS, type OfferRow } from '@/lib/conversion/offers/types';
import { WINBACK_TYPES } from '@/lib/notifications/audience';
import { earlierPushAttempts } from '@/lib/notifications/push-attempts';
import { NotificationOrchestrator } from '@/lib/services/notification-orchestrator';
import { isValidTimezone } from '@/lib/streaks/streak-calculator';
import { createAdminSupabase } from '@/lib/supabase-admin';
import { addDays, localDateOf } from '@/lib/workouts/engine/dates';
import { isSchemaMissingError, workoutsEnabled } from '@/lib/workouts/http';
import { WorkoutAccessService } from '@/lib/workouts/services/access-service';
import { localParts } from '@/lib/workouts/services/sessions-common';
import { WORKOUTS_DEFAULT_TIMEZONE } from '@/lib/workouts/types';

export const COMEBACK_PUSH_TYPE = 'trial_comeback' as const;
/** The only variant that is pushed in this build (`trial_comeback_push = saved_plan`). */
export const COMEBACK_PUSH_VARIANT = 'saved_plan' as const;
/** The legacy post-trial push this one replaces for conversion@1 devices. */
const LEGACY_TRIAL_ENDED_PUSH_TYPE = 'workouts_trial_ended';
/** First local hour the push may go out on the day after the trial ended (same as the legacy push). */
export const COMEBACK_PUSH_SEND_FROM_HOUR = 10;
/** Trials that ended this far back are still looked at (the latest time zones plus a missed run). */
export const COMEBACK_PUSH_LOOKBACK_MS = 3 * 86_400_000;
/** No comeback push this soon after a win-back push, and the reverse (§7.2). */
export const COMEBACK_WINBACK_SUPPRESSION_MS = 24 * 3_600_000;

const CANDIDATE_LIMIT = 5000;
const TOKEN_CHUNK = 150;

type Db = ReturnType<typeof createAdminSupabase>;
type Row = Record<string, unknown>;

/** One push per ended trial. */
const dedupeKeyOf = (row: Pick<OfferRow, 'anchor_at'>): string => `${COMEBACK_PUSH_TYPE}:${row.anchor_at}`;

/** Where `now` stands against the push slot of a trial that ended at `endedAt`. Pure. */
export type ComebackPushSlot = 'too_early' | 'now' | 'too_late';

export function comebackPushSlot(endedAt: string, timezone: string | null | undefined, now: Date): ComebackPushSlot {
  const tz = isValidTimezone(timezone) ? timezone : WORKOUTS_DEFAULT_TIMEZONE;
  const dayAfter = addDays(localDateOf(endedAt, tz), 1);
  const local = localParts(now, tz);
  if (local.date < dayAfter || (local.date === dayAfter && local.hour < COMEBACK_PUSH_SEND_FROM_HOUR)) return 'too_early';
  if (local.date > dayAfter) return 'too_late';
  return 'now';
}

/** What the run decided for one lapsed trialist. No health detail, no free text. */
export interface ComebackPushDecision {
  userId: string;
  slot: ComebackPushSlot;
  /** The outcome key counted in `outcomes`. */
  outcome: string;
  /** The offer row the decision is about, when there is one. */
  offerId?: string;
  /** This run created the offer row (a dry run: it would have). */
  created?: boolean;
}

export interface ComebackPushRunResult {
  dryRun: boolean;
  /** Expiries persisted by this run; null for a one-person run, or when the sweep failed (`sweepFailed`). */
  sweep: SweepResult | null;
  sweepFailed: boolean;
  /** People whose trial ended inside the lookback window. */
  candidates: number;
  /** Offer rows created by this run (a dry run: that would be created). */
  created: number;
  sent: number;
  /** Lapsed trialists with no active device that declared conversion@1: nothing was done for them. */
  skipped_no_capable_device: number;
  outcomes: Record<string, number>;
  decisions: ComebackPushDecision[];
}

interface Candidate {
  id: string;
  timezone: string | null;
  endedAt: string;
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String((error as { message?: unknown } | null)?.message ?? error));

const chunks = <T>(list: readonly T[], size: number): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
};

/**
 * The people among `userIds` who can receive a conversion@1-only push: at least one ACTIVE
 * `push_tokens` row whose `client_features` holds the exact token (the test PushService.forDevice
 * applies per device). For the comeback cron and the trial recap cron (§7.1): checked BEFORE the
 * orchestrator is called, because a push that reaches no capable device is logged as failed and
 * its dedupe claim is released, on every hourly run of the slot. Throws when the read fails.
 */
export async function usersWithConversionDevice(userIds: readonly string[], db: Db = createAdminSupabase()): Promise<Set<string>> {
  const capable = new Set<string>();
  for (const part of chunks([...new Set(userIds)], TOKEN_CHUNK)) {
    const { data, error } = await db.from('push_tokens').select('user_id, client_features').in('user_id', part).eq('is_active', true);
    if (error) throw new Error(`push_tokens read failed: ${message(error)}`);
    for (const row of (data ?? []) as Row[]) {
      const features = row.client_features;
      if (Array.isArray(features) && features.includes(CONVERSION_CLIENT_FEATURE)) capable.add(String(row.user_id));
    }
  }
  return capable;
}

/** The person's offer rows; null when the table does not exist (migration 153 not applied). */
async function readOfferRows(db: Db, userId: string): Promise<OfferRow[] | null> {
  const { data, error } = await db.from('conversion_offers').select(OFFER_COLUMNS).eq('user_id', userId).eq('kind', COMEBACK_OFFER_KIND);
  if (error) {
    if (isSchemaMissingError(error)) return null;
    throw new Error(`conversion_offers read failed: ${message(error)}`);
  }
  return (data ?? []) as unknown as OfferRow[];
}

const rowForAnchor = (rows: readonly OfferRow[], anchorMs: number | null): OfferRow | null =>
  anchorMs === null ? null : (rows.find((r) => msOf(r.anchor_at) === anchorMs) ?? null);

/** Would GET /api/mobile/offers serve exactly this row on the ended trial's store right now? Reads only. */
async function servedNow(userId: string, row: OfferRow, ctx: OfferEvaluateContext, now: Date): Promise<boolean> {
  const { offers } = await ConversionOfferService.list(userId, { platform: ctx.platform, appVersion: ctx.appVersion, country: ctx.country, now, peek: true });
  const offer = offers[0];
  return !!offer && offer.id === row.id && offer.platformHold !== true;
}

const flagsFor = (userId: string, ctx: OfferEvaluateContext) =>
  ConversionFlags.resolve({ userId, platform: ctx.platform, appVersion: ctx.appVersion, country: ctx.country });

export class ComebackPushService {
  /** People whose trial (`profiles.trial_ends_at`) ended inside the lookback window. */
  static async candidates(now: Date, userId?: string): Promise<Candidate[]> {
    const db = createAdminSupabase();
    const since = new Date(now.getTime() - COMEBACK_PUSH_LOOKBACK_MS).toISOString();
    let query = db.from('profiles').select('id, timezone, trial_ends_at').gte('trial_ends_at', since).lte('trial_ends_at', now.toISOString());
    if (userId) query = query.eq('id', userId);
    const { data, error } = await query.limit(CANDIDATE_LIMIT);
    if (error) throw new Error(`profiles read failed: ${message(error)}`);
    return ((data ?? []) as Row[]).flatMap((r) => {
      const endedAt = r.trial_ends_at;
      if (typeof endedAt !== 'string' || msOf(endedAt) === null) return [];
      return [{ id: String(r.id), timezone: typeof r.timezone === 'string' ? r.timezone : null, endedAt }];
    });
  }

  /**
   * One post-trial push per person (§7.2), asked by the legacy `workouts_trial_ended` service for a
   * TRIAL-ended episode: does that ended trial belong to the comeback push?
   *
   * True only when an offer row exists whose `anchor_at` is exactly `endedAt`, and either its push
   * already went out, or it can go out: the row's variant is `saved_plan`, an active device
   * declares conversion@1, `trial_comeback_push` is on for the person, and the offers service
   * serves the offer on the trial's store now (so this cron will send it).
   *
   * Offer rows are permanent, so a row for another ended trial, or for a pass, never matches.
   * Anything that cannot be read answers false: the legacy push then goes out as it always did.
   */
  static async coversTrialEnd(userId: string, endedAt: string, opts: { now?: Date } = {}): Promise<boolean> {
    const now = opts.now ?? new Date();
    try {
      const db = createAdminSupabase();
      const row = rowForAnchor((await readOfferRows(db, userId)) ?? [], msOf(endedAt));
      if (!row) return false;
      if (row.push_sent_at) return true;
      if (row.variant !== COMEBACK_PUSH_VARIANT) return false;
      if (!(await usersWithConversionDevice([userId], db)).has(userId)) return false;
      const ctx = await ConversionOfferService.outsideRequestContext(userId, { now });
      if ((await flagsFor(userId, ctx)).trialComebackPush !== COMEBACK_PUSH_VARIANT) return false;
      return await servedNow(userId, row, ctx, now);
    } catch (error: unknown) {
      console.warn('[trial-comeback] could not tell whether the comeback push covers an ended trial; the legacy push is unchanged:', message(error));
      return false;
    }
  }

  /**
   * Delivered pushes that silence this one: a `winback_*` push in the last 24 h, or the legacy
   * trial-ended push for this same ended trial.
   */
  private static async silencedBy(db: Db, userId: string, anchorMs: number, now: Date): Promise<'recent_winback' | 'legacy_push_sent' | null> {
    const since = new Date(now.getTime() - COMEBACK_PUSH_LOOKBACK_MS).toISOString();
    const { data, error } = await db
      .from('notification_log')
      .select('notification_type, data, sent_at')
      .eq('user_id', userId)
      .in('notification_type', [...WINBACK_TYPES, LEGACY_TRIAL_ENDED_PUSH_TYPE])
      .eq('suppressed', false)
      .gte('sent_at', since);
    if (error) throw new Error(`notification_log read failed: ${message(error)}`);
    let winback = false;
    for (const row of (data ?? []) as Row[]) {
      if (row.notification_type === LEGACY_TRIAL_ENDED_PUSH_TYPE) {
        const endedAt = (row.data as { endedAt?: unknown } | null)?.endedAt;
        if (typeof endedAt === 'string' && msOf(endedAt) === anchorMs) return 'legacy_push_sent';
        continue;
      }
      const sentMs = msOf(typeof row.sent_at === 'string' ? row.sent_at : null);
      if (sentMs !== null && now.getTime() - sentMs < COMEBACK_WINBACK_SUPPRESSION_MS) winback = true;
    }
    return winback ? 'recent_winback' : null;
  }

  /** Gives back a stamp whose send reached nobody, so a later run of the slot can try again. */
  private static async releaseStamp(db: Db, offerId: string, now: Date): Promise<boolean> {
    const { error } = await db.from('conversion_offers').update({ push_sent_at: null, updated_at: now.toISOString() }).eq('id', offerId);
    if (error) {
      console.error('[trial-comeback] could not give back the push stamp of an undelivered push; it will not be retried:', message(error));
      return false;
    }
    return true;
  }

  static async run(opts: { now?: Date; userId?: string; dryRun?: boolean } = {}): Promise<ComebackPushRunResult> {
    const now = opts.now ?? new Date();
    const dryRun = opts.dryRun === true;
    const result: ComebackPushRunResult = {
      dryRun,
      sweep: null,
      sweepFailed: false,
      candidates: 0,
      created: 0,
      sent: 0,
      skipped_no_capable_device: 0,
      outcomes: {},
      decisions: [],
    };
    const decide = (d: ComebackPushDecision) => {
      result.outcomes[d.outcome] = (result.outcomes[d.outcome] ?? 0) + 1;
      result.decisions.push(d);
    };

    // 1. Expiries, each after the purchase reconcile of §4.4 (inside sweepExpired). A one-person
    //    run (?userId=) is a look at that person and leaves everyone else's rows alone.
    if (!opts.userId) {
      try {
        result.sweep = await ConversionOfferService.sweepExpired({ now, dryRun });
      } catch (error: unknown) {
        result.sweepFailed = true;
        console.error('[trial-comeback] expiry sweep failed:', message(error));
      }
    }

    // 2. The push.
    const all = await this.candidates(now, opts.userId);
    result.candidates = all.length;
    const inWindow: Array<Candidate & { slot: ComebackPushSlot }> = [];
    for (const c of all) {
      const slot = comebackPushSlot(c.endedAt, c.timezone, now);
      // Past the slot: no push, and their row comes with their next fetch.
      if (slot === 'too_late') decide({ userId: c.id, slot, outcome: 'too_late' });
      else inWindow.push({ ...c, slot });
    }
    if (inWindow.length === 0) return result;

    const db = createAdminSupabase();
    const capable = await usersWithConversionDevice(inWindow.map((c) => c.id), db);

    for (const c of inWindow) {
      if (!capable.has(c.id)) {
        result.skipped_no_capable_device += 1;
        decide({ userId: c.id, slot: c.slot, outcome: 'skipped_no_capable_device' });
        continue;
      }
      try {
        decide(await this.decideOne(db, c, now, dryRun, result));
      } catch (error: unknown) {
        console.warn('[trial-comeback] one person failed:', message(error));
        decide({ userId: c.id, slot: c.slot, outcome: 'error' });
      }
    }
    return result;
  }

  private static async decideOne(
    db: Db,
    c: Candidate & { slot: ComebackPushSlot },
    now: Date,
    dryRun: boolean,
    result: ComebackPushRunResult
  ): Promise<ComebackPushDecision> {
    const base = { userId: c.id, slot: c.slot };
    const ctx = await ConversionOfferService.outsideRequestContext(c.id, { now });
    const flags = await flagsFor(c.id, ctx);
    // `off` whenever trial_comeback (or the master) is off: nothing new is created or pushed.
    if (flags.trialComebackPush !== COMEBACK_PUSH_VARIANT) return { ...base, outcome: 'push_off' };

    const rows = await readOfferRows(db, c.id);
    if (rows === null) return { ...base, outcome: 'offers_unavailable' };
    const anchorMs = msOf(ctx.profile?.trial_ends_at);
    let row = rowForAnchor(rows, anchorMs);
    let created = false;

    if (!row) {
      // §4.1, all six rules, for the ended trial's store.
      const eligibility = await ConversionOfferService.evaluate(c.id, { ...ctx, flags, rows });
      if (!eligibility.eligible) return { ...base, outcome: eligibility.reason };
      // Rows are created here only for the people this cron pushes to.
      if (eligibility.variant !== COMEBACK_PUSH_VARIANT) return { ...base, outcome: 'variant_not_saved_plan' };
      if (!dryRun) {
        row = (await ConversionOfferService.create(c.id, { ...ctx, flags, createdVia: 'cron' })).row;
        if (!row) return { ...base, outcome: 'not_created' };
      }
      created = true;
      result.created += 1;
    }

    // `row` is null only in a dry run that would have created it.
    const about = { ...base, ...(row ? { offerId: row.id } : {}), ...(created ? { created } : {}) };
    if (row) {
      if (row.variant !== COMEBACK_PUSH_VARIANT) return { ...about, outcome: 'variant_not_saved_plan' };
      if (row.push_sent_at) return { ...about, outcome: 'already_sent' };
      if (!isLiveStatus(row.status) || effectiveStatus(row, now) === 'expired') return { ...about, outcome: 'offer_closed' };
    }
    // The row exists hours before the slot so the legacy cron can see it; the push waits.
    if (c.slot !== 'now') return { ...about, outcome: 'too_early' };

    // The push opens the offer: send it only while the offers service serves it (not Pro now, the
    // switches and the pricing discount allow it, no lockout, no platform hold).
    if (row && !(await servedNow(c.id, row, ctx, now))) return { ...about, outcome: 'offer_not_served' };
    const silenced = anchorMs === null ? null : await this.silencedBy(db, c.id, anchorMs, now);
    if (silenced) return { ...about, outcome: silenced };

    // "Your plan is saved" must be true now, and the day named is today's next day.
    if (!workoutsEnabled()) return { ...about, outcome: 'no_plan' };
    const tz = isValidTimezone(c.timezone) ? c.timezone : WORKOUTS_DEFAULT_TIMEZONE;
    const plan = await WorkoutAccessService.planSnapshot(c.id, localParts(now, tz).date);
    if (!plan.has_plan) return { ...about, outcome: 'no_plan' };

    // An earlier run may have been refused for good (the person switched the category off), or have
    // reached nobody often enough. Without this check every hour would log one more suppression.
    if (row && anchorMs !== null) {
      const earlier = await earlierPushAttempts(db, { userId: c.id, type: COMEBACK_PUSH_TYPE, dedupeKey: dedupeKeyOf(row), since: new Date(anchorMs) });
      if (earlier !== 'none') return { ...about, outcome: earlier };
    }

    if (dryRun || !row) return { ...about, outcome: 'would_send' };

    // Once per ended trial: only the run that stamps the row sends.
    if (!(await ConversionOfferService.markPushSent(row.id, { now }))) return { ...about, outcome: 'already_sent' };
    let sent: { sent: boolean; reason?: string };
    try {
      sent = await NotificationOrchestrator.send(c.id, COMEBACK_PUSH_TYPE, {
        dedupeKey: dedupeKeyOf(row),
        offerId: row.id,
        variant: COMEBACK_PUSH_VARIANT,
        nextDayName: plan.next_day_name ?? '',
      });
    } catch (error: unknown) {
      await this.releaseStamp(db, row.id, now);
      throw error;
    }
    if (sent.sent) {
      result.sent += 1;
      return { ...about, outcome: 'sent' };
    }
    // `duplicate`: a delivered push with this key exists, so the stamp is true and stays.
    if (sent.reason !== 'duplicate') await this.releaseStamp(db, row.id, now);
    return { ...about, outcome: sent.reason ?? 'not_sent' };
  }
}
