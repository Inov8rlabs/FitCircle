'use client';

import { Crown, X } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useMemo, useState } from 'react';

import { Button } from '@/components/ui/button';
import { GlassCard, ToneDisc } from '@/components/ui/ios';
import { useEntitlements, type KeepProWindow } from '@/hooks/useEntitlements';
import { useWebOffer } from '@/hooks/useWebOffer';
import { AnalyticsEvents, analytics } from '@/lib/analytics';
import { useTrackOnce } from '@/lib/analytics/react';
import type { EntitlementsResponse } from '@/lib/types/body-composition';
import { useAuthStore } from '@/stores/auth-store';

import { webQuoteTrialDays } from './UpgradePrompt';

/**
 * "Keep Pro" in the last hours of a rewarded Pro pass, at the top of the web dashboard
 * (docs/CONVERSION_SPRINT_SPEC.md §8.3, §8.4).
 *
 *  - Shown only when the server sent `proPass.keepPro` and the server's clock (the device clock
 *    corrected by `serverTime`) is at or after `showFrom` and before the pass ends. No `keepPro`
 *    (the lead time is 0, the master switch is off, Pro comes from a subscription) means no banner.
 *  - The trial sentence appears only when the web quote confirms a trial on the plan /upgrade
 *    pre-selects. Unknown or none: the sentence without a trial. No price is shown here.
 *  - The button opens the paywall with source `pass_keep_pro`. It never starts a purchase.
 *  - A dismissal is stored in localStorage as the pass's `expiresAt`, under a key with the user id:
 *    it lasts for this pass only, survives a reload, and a renewed pass (a new `expiresAt`) can show
 *    the banner again. It is removed when that person signs out.
 */

export const KEEP_PRO_COPY = {
  title: (time: string) => `Your Pro pass ends at ${time}`,
  bodyTrial: (trialDays: number) => `Keep Pro with a ${trialDays}-day free trial. Price and terms are on the next screen.`,
  body: 'Keep Pro after your pass ends.',
  button: 'Keep Pro',
  dismiss: 'Dismiss',
} as const;

export const KEEP_PRO_HREF = '/upgrade?source=pass_keep_pro';
const SURFACE = 'web_dashboard' as const;

// --- the pass window ---------------------------------------------------------------

export interface KeepProPass {
  showFromMs: number;
  expiresMs: number;
  /** The pass's end as an ISO string: what a dismissal is keyed to. */
  expiresAt: string;
  /** The server's clock when the entitlements were read. */
  serverTime: string;
}

/**
 * The pass the banner is about, or null when there is none to show: no `keepPro`, a pass that is
 * not active or has no readable end, subscriptions switched off, or Pro that comes from a store or
 * Stripe subscription.
 */
export function keepProPassOf(entitlements: EntitlementsResponse | null | undefined, keepPro: KeepProWindow | null | undefined): KeepProPass | null {
  if (!entitlements || !keepPro) return null;
  if (entitlements.subscriptionsEnabled !== true) return null;
  if (entitlements.subscription?.source === 'store') return null;
  const pass = entitlements.proPass;
  if (!pass || pass.active !== true || typeof pass.expiresAt !== 'string') return null;
  const expiresMs = Date.parse(pass.expiresAt);
  const showFromMs = Date.parse(keepPro.showFrom);
  if (!Number.isFinite(expiresMs) || !Number.isFinite(showFromMs) || !Number.isFinite(Date.parse(keepPro.serverTime))) return null;
  if (showFromMs >= expiresMs) return null;
  return { showFromMs, expiresMs, expiresAt: new Date(expiresMs).toISOString(), serverTime: keepPro.serverTime };
}

// --- the server's clock --------------------------------------------------------------

/** One reading of the server's clock, and the device's monotonic clock when it was first seen. */
let clock: { serverTime: string; serverMs: number; at: number } | null = null;

/** Server time now (epoch ms): `serverTime` plus the time since it arrived. A wrong device clock does not matter. */
export function keepProServerNow(serverTime: string): number {
  if (!clock || clock.serverTime !== serverTime) clock = { serverTime, serverMs: Date.parse(serverTime), at: performance.now() };
  return clock.serverMs + (performance.now() - clock.at);
}

// --- the dismissal ---------------------------------------------------------------------

export function keepProDismissalKey(userId: string): string {
  return `fc_keep_pro_dismissed_${userId.toLowerCase()}`;
}

/** The `expiresAt` of the pass this person dismissed the banner for, or null. */
export function readKeepProDismissal(userId: string): string | null {
  try {
    return window.localStorage.getItem(keepProDismissalKey(userId));
  } catch {
    return null; // private mode or blocked storage
  }
}

function writeKeepProDismissal(userId: string, expiresAt: string): void {
  try {
    window.localStorage.setItem(keepProDismissalKey(userId), expiresAt);
  } catch {
    // The banner still closes for this pass on this page (the state below is keyed to the pass).
  }
}

function clearKeepProDismissal(userId: string): void {
  try {
    window.localStorage.removeItem(keepProDismissalKey(userId));
  } catch {
    // nothing to clear
  }
}

let watchingSignOut = false;

/**
 * Removes a person's dismissal when they sign out or another account signs in (spec §13). One
 * listener for the page, started the first time a banner mounts.
 */
function watchSignOut(): void {
  if (watchingSignOut || typeof useAuthStore.subscribe !== 'function' || typeof useAuthStore.getState !== 'function') return;
  watchingSignOut = true;
  let last = useAuthStore.getState().user?.id ?? null;
  useAuthStore.subscribe((state) => {
    const id = state.user?.id ?? null;
    if (last !== null && id !== last) clearKeepProDismissal(last);
    last = id;
  });
}

/** Tests only: back to the state of a fresh page load (the sign-out listener stays; it is harmless). */
export function resetKeepProBannerForTests(): void {
  clock = null;
}

// --- the banner --------------------------------------------------------------------------

/** setTimeout cannot wait longer than this. */
const MAX_TIMER_MS = 2_147_000_000;

export function KeepProBanner({ className }: { className?: string }) {
  const { entitlements, keepPro } = useEntitlements();
  const userId = useAuthStore((s) => s.user?.id ?? null);
  const pass = keepProPassOf(entitlements, keepPro);
  const passKey = pass?.expiresAt ?? null;
  const showFromMs = pass?.showFromMs ?? null;
  const expiresMs = pass?.expiresMs ?? null;
  const serverTime = pass?.serverTime ?? null;

  // Re-render when the window opens and when the pass ends.
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (showFromMs === null || expiresMs === null || serverTime === null) return undefined;
    const now = keepProServerNow(serverTime);
    const next = now < showFromMs ? showFromMs : now < expiresMs ? expiresMs : null;
    if (next === null) return undefined;
    const id = window.setTimeout(() => setTick((t) => t + 1), Math.min(next - now, MAX_TIMER_MS));
    return () => window.clearTimeout(id);
  }, [showFromMs, expiresMs, serverTime, tick]);

  useEffect(() => {
    watchSignOut();
  }, []);

  // Keyed to the pass, never a plain flag: a new pass (another `expiresAt`) is not dismissed.
  const [dismissedFor, setDismissedFor] = useState<string | null>(null);
  const storedFor = useMemo(() => (userId && passKey ? readKeepProDismissal(userId) : null), [userId, passKey]);
  const dismissed = passKey !== null && (storedFor === passKey || dismissedFor === passKey);

  const now = pass ? keepProServerNow(pass.serverTime) : null;
  const inWindow = pass !== null && now !== null && now >= pass.showFromMs && now < pass.expiresMs;
  const visible = inWindow && !dismissed && userId !== null;

  // Trial wording from the web quote only. Until it answers, and when it has none: no trial sentence.
  const { offer } = useWebOffer(visible);
  const trialDays = webQuoteTrialDays(offer);
  /** Whole minutes until the pass ends, on the server's clock. */
  const minutesLeft = () => (pass ? Math.max(0, Math.floor((pass.expiresMs - keepProServerNow(pass.serverTime)) / 60_000)) : 0);

  // Once per pass, after the quote answered, so `trial_offered` says what the banner shows.
  const viewedReady = visible && offer !== null;
  useTrackOnce(
    viewedReady ? AnalyticsEvents.keepProBannerViewed({ surface: SURFACE, minutes_left: minutesLeft(), trial_offered: trialDays > 0 }) : null,
    viewedReady,
    passKey ?? ''
  );

  if (!visible || !pass || !userId) return null;

  const time = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(new Date(pass.expiresMs));
  const dismiss = () => {
    writeKeepProDismissal(userId, pass.expiresAt);
    setDismissedFor(pass.expiresAt);
    analytics.track(AnalyticsEvents.keepProBannerDismissed({ surface: SURFACE }));
  };

  return (
    <GlassCard as="div" className={className} data-testid="keep-pro-banner">
      <div className="flex items-start gap-3">
        <ToneDisc icon={Crown} tone="yellow" />
        <div className="min-w-0 flex-1">
          <h2 className="text-headline text-white">{KEEP_PRO_COPY.title(time)}</h2>
          <p className="mt-0.5 text-subhead text-fg-secondary">{trialDays > 0 ? KEEP_PRO_COPY.bodyTrial(trialDays) : KEEP_PRO_COPY.body}</p>
          <Button asChild size="sm" className="mt-3">
            <Link
              href={KEEP_PRO_HREF}
              onClick={() => analytics.track(AnalyticsEvents.keepProBannerTapped({ surface: SURFACE, minutes_left: minutesLeft() }))}
            >
              {KEEP_PRO_COPY.button}
            </Link>
          </Button>
        </div>
        <button
          type="button"
          aria-label={KEEP_PRO_COPY.dismiss}
          onClick={dismiss}
          className="-mr-2 -mt-2 flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-fg-tertiary hover:bg-white/10 hover:text-white"
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>
    </GlassCard>
  );
}
