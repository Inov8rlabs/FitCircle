/**
 * Comeback offer state, read-only (docs/CONVERSION_SPRINT_SPEC.md §4.2, §4.9, §3.3).
 *
 * A LEAF module: it imports the admin database client and nothing else. In particular nothing from
 * lib/paywall and nothing from lib/conversion/offers, because both of those read it:
 *  - the pricing resolver (lib/paywall/exit-save.ts) and GET /api/mobile/paywall/config force
 *    `exitSave` to null while `inComebackLockout` is true (seam S1);
 *  - EntitlementService decides `clientConfig.conversion.trialComeback` from `readComebackState`;
 *  - the offers service builds on the same reader.
 *
 * Table: conversion_offers (migration 153). Columns read: id, status, variant, expires_at,
 * deadline_shown_at, lockout_until.
 *
 * Fail-soft, never throws:
 *  - the table (or one of its columns) does not exist yet: "no offer, no lockout", one log line per
 *    process;
 *  - any other failed read: "no offer, no lockout", logged every time. For the lockout that means
 *    the pricing behaviour applies unchanged (§4.2).
 */
import { createAdminSupabase } from '@/lib/supabase-admin';

/** The only offer kind in this build (conversion_offers.kind CHECK). */
export const COMEBACK_OFFER_KIND = 'trial_comeback';

/**
 * A row whose deadline sentence was shown is locked out for at least this many days after an
 * unredeemed expiry, whatever `trial_comeback_lockout_days` says at that moment (§4.6).
 */
export const DEADLINE_SHOWN_MIN_LOCKOUT_DAYS = 90;

/** How many of the person's rows one read looks at (newest ended trial first; one row per ended trial). */
const MAX_ROWS = 20;

const DAY_MS = 24 * 60 * 60 * 1000;

export interface ComebackOpenOffer {
  id: string;
  /** conversion_offers.variant: 'saved_plan' | 'trial_activity' | 'generic'. */
  variant: string;
  /** When the window closes. Never extended, on any device. */
  expiresAt: string;
  /** `deadline_shown_at` is set: the person was shown an "available until" date, so the offer outlives the master switch (§4.9). */
  deadlineShown: boolean;
}

export interface ComebackState {
  /** The person's offer with status `open` whose `expires_at` is still ahead, else null. */
  openOffer: ComebackOpenOffer | null;
  /** The latest lockout end still ahead (ISO), else null. While set, the exit-save price is not offered. */
  lockoutUntil: string | null;
}

const NONE: ComebackState = Object.freeze({ openOffer: null, lockoutUntil: null });

interface OfferRow {
  id: string;
  status: string | null;
  variant: string | null;
  expires_at: string | null;
  deadline_shown_at: string | null;
  lockout_until: string | null;
}

/** 42P01 / PGRST205: the table is missing. 42703 / PGRST204: a column is. Either way migration 153 is not (fully) applied. */
const SCHEMA_MISSING_CODES = new Set(['42P01', 'PGRST205', '42703', 'PGRST204']);

let missingLogged = false;

/** Test hook: forget that the missing-table line was logged. */
export function resetComebackStateLog(): void {
  missingLogged = false;
}

const ms = (iso: string | null | undefined): number | null => {
  if (typeof iso !== 'string' || !iso) return null;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : t;
};

/**
 * The end of the lockout after an unredeemed expiry of an opened offer: `expires_at` plus
 * `lockoutDays`, and at least 90 days when the deadline sentence was shown, even if the key was
 * lowered since. Null when the offer was never opened, or when no day of lockout applies.
 * The offers service stores exactly this value when it persists the expiry (offers/rules.ts).
 */
export function lockoutUntilFor(row: Pick<OfferRow, 'expires_at' | 'deadline_shown_at'>, lockoutDays: number): string | null {
  const expires = ms(row.expires_at);
  if (expires === null) return null;
  const configured = Number.isFinite(lockoutDays) ? Math.max(0, Math.floor(lockoutDays)) : 0;
  const days = row.deadline_shown_at ? Math.max(configured, DEADLINE_SHOWN_MIN_LOCKOUT_DAYS) : configured;
  return days > 0 ? new Date(expires + days * DAY_MS).toISOString() : null;
}

/**
 * Pure: what the person's rows say at `now`. Exported for tests and for the offers service.
 * `lockoutDays` is the person's resolved `trial_comeback_lockout_days`; a caller that uses the
 * lockout must pass it (0 = no lockout). This module reads no config itself.
 */
export function comebackStateFrom(rows: readonly OfferRow[], now: Date = new Date(), lockoutDays = 0): ComebackState {
  const nowMs = now.getTime();
  let openOffer: ComebackOpenOffer | null = null;
  let lockoutMs: number | null = null;
  const lock = (until: number) => {
    if (until > nowMs && (lockoutMs === null || until > lockoutMs)) lockoutMs = until;
  };
  for (const row of rows) {
    const stored = ms(row.lockout_until);
    if (stored !== null) lock(stored);
    if (row.status !== 'open') continue;
    const expires = ms(row.expires_at);
    if (expires === null) continue;
    if (expires > nowMs) {
      // At most one row is open at a time; if two ever are, keep the one that closes last.
      if (!openOffer || expires > Date.parse(openOffer.expiresAt)) {
        openOffer = {
          id: row.id,
          variant: typeof row.variant === 'string' ? row.variant : 'generic',
          expiresAt: new Date(expires).toISOString(),
          deadlineShown: ms(row.deadline_shown_at) !== null,
        };
      }
    } else {
      // The window has closed but `expired` is not written yet (expiry is computed on every read).
      // The price must not come back in that gap, so the lockout that will be stored holds already.
      const until = ms(lockoutUntilFor(row, lockoutDays));
      if (until !== null) lock(until);
    }
  }
  return { openOffer, lockoutUntil: lockoutMs === null ? null : new Date(lockoutMs).toISOString() };
}

/**
 * The person's open offer and lockout, or "no offer, no lockout" when nothing is known.
 * `lockoutDays`: see `comebackStateFrom`. One read; never throws.
 */
export async function readComebackState(userId: string | null | undefined, now: Date = new Date(), lockoutDays = 0): Promise<ComebackState> {
  if (!userId) return NONE;
  try {
    const { data, error } = await createAdminSupabase()
      .from('conversion_offers')
      .select('id, status, variant, expires_at, deadline_shown_at, lockout_until')
      .eq('user_id', userId)
      .eq('kind', COMEBACK_OFFER_KIND)
      .order('anchor_at', { ascending: false })
      .limit(MAX_ROWS);
    if (error) {
      if (SCHEMA_MISSING_CODES.has((error as { code?: string }).code ?? '')) {
        if (!missingLogged) {
          missingLogged = true;
          console.warn('[conversion] conversion_offers is not available (migration 153 not applied): no comeback offers, no lockout');
        }
      } else {
        console.error('[conversion] comeback state read failed; treating as no offer, no lockout:', error.message ?? error);
      }
      return NONE;
    }
    return comebackStateFrom((data ?? []) as OfferRow[], now, lockoutDays);
  } catch (e: unknown) {
    console.error('[conversion] comeback state read failed; treating as no offer, no lockout:', e instanceof Error ? e.message : String(e));
    return NONE;
  }
}

/**
 * True while an unredeemed, expired comeback offer keeps the exit-save price away from this person
 * (`lockout_until > now`), from the moment its window closes, whether or not that was stored yet.
 * `lockoutDays` is the person's resolved `trial_comeback_lockout_days`.
 * False for a signed-out caller and whenever the read fails (logged).
 */
export async function inComebackLockout(userId: string | null | undefined, now: Date, lockoutDays: number): Promise<boolean> {
  return (await readComebackState(userId, now, lockoutDays)).lockoutUntil !== null;
}
