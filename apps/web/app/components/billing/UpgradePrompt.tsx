'use client';

import { Sparkles } from 'lucide-react';
import Link from 'next/link';

import { useEntitlements } from '@/hooks/useEntitlements';
import { useWebOffer } from '@/hooks/useWebOffer';
import { AnalyticsEvents, analytics } from '@/lib/analytics';
import { useTrackOnce } from '@/lib/analytics/react';
import type { WebOfferDto } from '@/lib/billing/offer-dto';

/**
 * Free-trial days the web quote (GET /api/billing/offer) confirms for this person on the plan
 * /upgrade pre-selects. 0 while the quote is not known, when pricing is unavailable, and when that
 * plan carries no trial. Trial wording on a signed-in web surface comes from this number only
 * (docs/CONVERSION_SPRINT_SPEC.md §1.2, §8.4): never from a server sentence or a constant.
 */
export function webQuoteTrialDays(offer: WebOfferDto | null | undefined): number {
  const days = offer?.plans ? offer.plans[offer.defaultPlan]?.trialDays : 0;
  return typeof days === 'number' && Number.isInteger(days) && days > 0 ? days : 0;
}

/** "Start 7-day free trial": only ever built from `webQuoteTrialDays`. */
export const startTrialLabel = (trialDays: number): string => `Start ${trialDays}-day free trial`;

/**
 * Reusable contextual paywall prompt — render wherever an API response comes
 * back with error.code === 'UPGRADE_REQUIRED' (details: {feature, used, limit})
 * or meta.clamped === true (history soft-gate).
 * Renders nothing while the subscriptions master flag is off.
 *
 * `message` must make no trial promise. The button says "Start {n}-day free trial" only when the
 * web quote confirms a trial for this person; otherwise it says "Go Pro".
 */
export function UpgradePrompt({
  message,
  compact = false,
  source = 'upgrade_prompt',
  paywallSource = 'pro_card',
}: {
  message: string;
  compact?: boolean;
  /** Card placement for Pro Card Shown/Tapped. */
  source?: string;
  /** `source` the paywall is opened with (/upgrade?source=...). */
  paywallSource?: string;
}) {
  const { entitlements } = useEntitlements();
  const visible = entitlements?.subscriptionsEnabled === true;
  const { offer } = useWebOffer(visible);
  const trialDays = webQuoteTrialDays(offer);
  useTrackOnce(AnalyticsEvents.proCardShown({ source }), visible);
  if (!visible) return null;

  return (
    <div
      className={`flex flex-wrap items-center gap-3 rounded-xl border border-purple-500/40 bg-purple-500/10 ${
        compact ? 'px-3 py-2' : 'px-4 py-3'
      }`}
      data-testid="upgrade-prompt"
    >
      <Sparkles className="h-5 w-5 shrink-0 text-purple-400" aria-hidden="true" />
      <p className="min-w-0 flex-1 basis-40 text-sm">{message}</p>
      <Link
        href={`/upgrade?source=${encodeURIComponent(paywallSource)}`}
        onClick={() => analytics.track(AnalyticsEvents.proCardTapped({ source }))}
        className="shrink-0 rounded-lg bg-purple-500 px-3 py-1.5 text-sm font-semibold text-white hover:bg-purple-600"
      >
        {trialDays > 0 ? startTrialLabel(trialDays) : 'Go Pro'}
      </Link>
    </div>
  );
}
