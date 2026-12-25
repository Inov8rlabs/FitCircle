'use client';

import { ScanLine } from 'lucide-react';

import { useEntitlements } from '@/hooks/useEntitlements';
import { AnalyticsEvents, type FoodScanMeterViewedSurface } from '@/lib/analytics';
import { useTrackOnce } from '@/lib/analytics/react';
import type { FoodScanAllowance } from '@/lib/usage/allowance';
import { cn } from '@/lib/utils';

/**
 * The free-scan meter on the web (docs/CONVERSION_SPRINT_SPEC.md §8.1).
 *
 * Every number comes from `allowances.foodScans` in the shared entitlements store, which is
 * replaced by the `allowance` of each food parse response (`applyFoodScanAllowance`). Nothing is
 * counted here, and no total is a literal.
 *
 * Switch: `clientConfig.conversion.scanMeterSurfaces === 'all'`. Anything else (absent, 'legacy',
 * a master switch that is off) means no meter, no stop before the upload and no limit prompt.
 */

/** The copy table of docs/ENGAGEMENT_115_SPEC.md §2.4, word for word (iOS FoodScanCopy, Android FoodScanCopy). */
export const FOOD_SCAN_METER_COPY = {
  starterLeft: (remaining: number, total: number) => `${remaining} of ${total} free scans left`,
  lastStarter: (daily: number) => `Last starter scan. After this you get ${daily} free scans a day.`,
  lastFree: 'Last free scan',
  dailyLeft: (remaining: number, limit: number) => `${remaining} of ${limit} free scans today · resets at midnight`,
  lastToday: 'Last free scan today · resets at midnight',
  noneLeftToday: 'No free scans left today · resets at midnight',
  noneLeft: 'No free scans left',
} as const;

/** The modes that have a meter. `unlimited` and `legacy` have none. */
export type MeteredScanMode = 'starter' | 'daily' | 'exhausted';

export interface FoodScanMeterModel {
  mode: MeteredScanMode;
  /** Free scans left right now. Never negative. */
  remaining: number;
  /** The line to show. */
  text: string;
}

function wholeOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : null;
}

/**
 * The meter for one allowance, or null when there is nothing true to show:
 *  - no allowance, or mode `unlimited` / `legacy` (spec §8.5);
 *  - a count the server did not send;
 *  - a total the server did not send (the line would need an invented number);
 *  - a daily allowance whose reset time has passed (the count belongs to yesterday; the next
 *    entitlements read brings today's).
 */
export function foodScanMeterOf(allowance: FoodScanAllowance | null | undefined, nowMs: number = Date.now()): FoodScanMeterModel | null {
  if (!allowance || typeof allowance !== 'object') return null;
  const mode = allowance.mode;
  if (mode !== 'starter' && mode !== 'daily' && mode !== 'exhausted') return null;

  if (mode === 'exhausted') return { mode, remaining: 0, text: FOOD_SCAN_METER_COPY.noneLeft };

  const remaining = wholeOrNull(allowance.remaining);
  if (remaining === null) return null;

  if (mode === 'daily') {
    const resetsAt = typeof allowance.resetsAt === 'string' ? Date.parse(allowance.resetsAt) : Number.NaN;
    if (Number.isFinite(resetsAt) && resetsAt <= nowMs) return null;
    if (remaining === 0) return { mode, remaining, text: FOOD_SCAN_METER_COPY.noneLeftToday };
    if (remaining === 1) return { mode, remaining, text: FOOD_SCAN_METER_COPY.lastToday };
    const limit = wholeOrNull(allowance.dailyLimit);
    if (limit === null || limit < remaining) return null;
    return { mode, remaining, text: FOOD_SCAN_METER_COPY.dailyLeft(remaining, limit) };
  }

  // starter. The server answers `exhausted` or `daily` once the starter scans are used, never
  // `starter` with 0 left; if it ever does, the line makes no promise about a reset.
  if (remaining === 0) return { mode, remaining, text: FOOD_SCAN_METER_COPY.noneLeft };
  if (remaining === 1) {
    const daily = wholeOrNull(allowance.dailyLimit);
    return { mode, remaining, text: daily !== null && daily > 0 ? FOOD_SCAN_METER_COPY.lastStarter(daily) : FOOD_SCAN_METER_COPY.lastFree };
  }
  const total = wholeOrNull(allowance.starterTotal);
  if (total === null || total < remaining) return null;
  return { mode, remaining, text: FOOD_SCAN_METER_COPY.starterLeft(remaining, total) };
}

export interface FoodScanGate {
  /** `scanMeterSurfaces === 'all'` for this person: the meter, the stop before the upload and the limit prompt are on. */
  on: boolean;
  /** What the meter shows; null = no meter. */
  meter: FoodScanMeterModel | null;
  /** No free scan is left: a scan started now would be refused, so nothing is sent. */
  blocked: boolean;
  /**
   * `blocked`, judged at the moment of the call. A tap asks this: on a page left open past the daily
   * reset the last render still says "none left today", and the tap must not be stopped by it.
   */
  blockedNow: () => boolean;
  /** Reads the entitlements again. Called after a stopped scan: the person may have upgraded elsewhere. */
  recheck: () => void;
}

/** A stopped tap re-reads the entitlements at most this often. */
const RECHECK_GAP_MS = 5000;
let lastRecheckAt = Number.NEGATIVE_INFINITY;

/** Tests only. */
export function resetFoodScanGateForTests(): void {
  lastRecheckAt = Number.NEGATIVE_INFINITY;
}

/** The person's free-scan state, from the shared entitlements store. */
export function useFoodScanGate(): FoodScanGate {
  const { entitlements, conversion, refresh } = useEntitlements();
  const on = conversion?.scanMeterSurfaces === 'all';
  const allowance = entitlements?.allowances?.foodScans;
  const meter = on ? foodScanMeterOf(allowance) : null;
  const blockedNow = () => (on ? foodScanMeterOf(allowance)?.remaining === 0 : false);
  const recheck = () => {
    const now = performance.now();
    if (now - lastRecheckAt < RECHECK_GAP_MS) return;
    lastRecheckAt = now;
    void refresh();
  };
  return { on, meter, blocked: meter !== null && meter.remaining === 0, blockedNow, recheck };
}

/**
 * One meter line. Renders nothing for Pro, for the legacy and unlimited modes, and while the
 * switch is not 'all'.
 */
export function FoodScanMeter({ surface, className }: { surface: FoodScanMeterViewedSurface; className?: string }) {
  const { meter } = useFoodScanGate();
  // Counts and enums only. Fires again when the line changes (after a scan).
  useTrackOnce(
    meter
      ? AnalyticsEvents.foodScanMeterViewed({ mode: meter.mode, remaining: meter.remaining, is_last: meter.remaining === 1, surface })
      : null,
    meter !== null,
    meter ? `${meter.mode}:${meter.remaining}` : ''
  );
  if (!meter) return null;

  return (
    <p
      className={cn('flex items-center gap-1.5 text-footnote', meter.remaining <= 1 ? 'text-brand-yellow' : 'text-fg-secondary', className)}
      data-testid="food-scan-meter"
      data-mode={meter.mode}
      data-remaining={meter.remaining}
    >
      <ScanLine className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <span>{meter.text}</span>
    </p>
  );
}
