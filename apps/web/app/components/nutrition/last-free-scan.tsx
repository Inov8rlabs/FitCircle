'use client';

import { ScanLine } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';

import { useEntitlements } from '@/hooks/useEntitlements';
import { AnalyticsEvents, analytics } from '@/lib/analytics';
import type { FoodScanAllowance } from '@/lib/usage/allowance';
import { cn } from '@/lib/utils';
import { useAuthStore } from '@/stores/auth-store';

/**
 * "That was your last free scan" on the web (docs/CONVERSION_SPRINT_SPEC.md §8.2): an inline card
 * under the macros of the meal that was just analysed. The web has no automatic paywall.
 *
 * Decided from the `mode` of the `allowance` on a successful parse response, never from
 * `starterRemaining`:
 *
 *   exhausted                  "That was your last free scan"        once ever
 *   daily with remaining 0     "That was your last free scan today"  at most once in 7 days
 *   daily with scans left      nothing (also right after the starter scans ran out)
 *   starter, unlimited, legacy, no allowance: nothing
 *
 * Switch: `clientConfig.conversion.triggerHeroes === true`. The caps live in localStorage, keyed by
 * user id. They are caps, not dismissals, so sign-out does not clear them.
 */

export type LastFreeScanMoment = 'exhausted' | 'daily';

export const LAST_FREE_SCAN_COPY = {
  exhausted: 'That was your last free scan',
  daily: 'That was your last free scan today',
  button: 'Scan every meal with Pro',
} as const;

/** `source` the paywall is opened with from this card (spec §8.2, new context). */
export const LAST_FREE_SCAN_SOURCE = 'food_scan_last';

/** The daily form shows at most once in this many days. */
export const LAST_FREE_SCAN_DAILY_GAP_DAYS = 7;
const DAY_MS = 86_400_000;

/** Pure: which moment, if any, the allowance of a successful parse response is. */
export function lastFreeScanMomentOf(allowance: FoodScanAllowance | null | undefined): LastFreeScanMoment | null {
  if (!allowance || typeof allowance !== 'object') return null;
  if (allowance.mode === 'exhausted') return 'exhausted';
  if (allowance.mode === 'daily' && allowance.remaining === 0) return 'daily';
  return null;
}

export function lastFreeScanKey(moment: LastFreeScanMoment, userId: string): string {
  const id = userId.toLowerCase();
  return moment === 'exhausted' ? `fc_last_free_scan_shown_${id}` : `fc_last_free_scan_today_at_${id}`;
}

/** Pure: does the stored value (null = never shown) allow this moment now? */
export function lastFreeScanAllows(moment: LastFreeScanMoment, stored: string | null, nowMs: number): boolean {
  if (!Number.isFinite(nowMs)) return false;
  if (stored === null) return true;
  if (moment === 'exhausted') return false; // once ever
  if (!/^\d{1,15}$/.test(stored)) return false;
  const shownAt = Number(stored);
  if (nowMs < shownAt) return false; // the clock moved back
  return nowMs - shownAt >= LAST_FREE_SCAN_DAILY_GAP_DAYS * DAY_MS;
}

/**
 * Checks the cap and, when it allows, records this showing, before anything is drawn. True only
 * when the showing was written: one that cannot be recorded cannot be capped, so it does not happen
 * (no user id, private mode, blocked storage).
 */
export function claimLastFreeScan(moment: LastFreeScanMoment, userId: string | null | undefined, nowMs: number = Date.now()): boolean {
  if (!userId) return false;
  try {
    const key = lastFreeScanKey(moment, userId);
    if (!lastFreeScanAllows(moment, window.localStorage.getItem(key), nowMs)) return false;
    window.localStorage.setItem(key, String(Math.floor(nowMs)));
    return true;
  } catch {
    return false;
  }
}

/**
 * The inline card. Mount it with the allowance of the parse response that produced the result on
 * screen; it decides once per result whether the moment may show. Blocked from session replay
 * (`amp-block`, spec §1.3): it sits on a meal's result.
 */
export function LastFreeScanPrompt({ allowance, className }: { allowance: FoodScanAllowance | null | undefined; className?: string }) {
  const { entitlements, conversion } = useEntitlements();
  const userId = useAuthStore((s) => s.user?.id ?? null);
  const moment = lastFreeScanMomentOf(allowance);
  const allowed = moment !== null && userId !== null && conversion?.triggerHeroes === true && entitlements?.subscriptionsEnabled === true;

  const [shown, setShown] = useState<LastFreeScanMoment | null>(null);
  /** The (user, moment) this card already asked the cap about: one decision per result. */
  const decided = useRef<string | null>(null);

  useEffect(() => {
    if (!allowed || moment === null || userId === null) return;
    const key = `${userId}:${moment}`;
    if (decided.current === key) return;
    decided.current = key;
    if (!claimLastFreeScan(moment, userId)) return;
    setShown(moment);
    analytics.track(AnalyticsEvents.lastFreeScanPromptViewed({ mode: moment, surface: 'inline' }));
  }, [allowed, moment, userId]);

  // The switch went off, or the person signed out: nothing stays on screen.
  if (!allowed || shown === null || shown !== moment) return null;

  return (
    <div
      className={cn('amp-block flex flex-wrap items-center gap-3 rounded-xl border border-brand-purple/40 bg-brand-purple/10 px-3 py-2.5', className)}
      data-testid="last-free-scan-prompt"
      data-mode={shown}
    >
      <ScanLine className="h-5 w-5 shrink-0 text-brand-purple" aria-hidden="true" />
      <p className="min-w-0 flex-1 basis-40 text-subhead font-semibold text-fg-primary">{LAST_FREE_SCAN_COPY[shown]}</p>
      <Link
        href={`/upgrade?source=${LAST_FREE_SCAN_SOURCE}`}
        className="shrink-0 rounded-lg bg-gradient-brand px-3 py-1.5 text-footnote font-semibold text-white shadow-glow hover:opacity-95"
      >
        {LAST_FREE_SCAN_COPY.button}
      </Link>
    </div>
  );
}
