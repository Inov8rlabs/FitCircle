'use client';

import { useEffect, useState } from 'react';

import { AnalyticsEvents, analytics, type WebFunnelStepViewedStep } from '@/lib/analytics';
import { consentClient } from '@/lib/api/consent-client';
import { readFunnelDraft } from '@/lib/funnel/answers';
import { welcomeAppHref } from '@/lib/funnel/links';
import type { EntitlementsResponse } from '@/lib/types/body-composition';

/**
 * Web Funnel Step Viewed, once per step shown (docs/CONVERSION_SPRINT_SPEC.md §10). Properties:
 * the step, the landing page key the visit began on, and whether that visit was tagged. Nothing
 * else: no answer, no query value. analytics.track is a no-op without analytics consent.
 */
export function useFunnelStepViewed(step: WebFunnelStepViewedStep | null): void {
  useEffect(() => {
    if (!step) return;
    const { landing, tagged } = readFunnelDraft();
    analytics.track(AnalyticsEvents.webFunnelStepViewed({ step, tagged, ...(landing ? { landing } : {}) }));
  }, [step]);
}

export interface HealthDataConsent {
  /** True only when the server said a health-data consent is recorded for the signed-in person. */
  granted: boolean;
  /** The read has finished (with an answer or a failure). Until then `granted` is false. */
  settled: boolean;
}

/**
 * Whether a health-data consent is recorded for the signed-in person, read fresh from the server.
 * Not known (still loading, or the read failed) counts as not recorded.
 */
export function useHealthDataConsent(): HealthDataConsent {
  const [state, setState] = useState<HealthDataConsent>({ granted: false, settled: false });
  useEffect(() => {
    let alive = true;
    consentClient
      .get({ fresh: true })
      .then((snapshot) => {
        if (alive) setState({ granted: snapshot.health_data?.granted === true, settled: true });
      })
      .catch(() => {
        if (alive) setState({ granted: false, settled: true });
      });
    return () => {
      alive = false;
    };
  }, []);
  return state;
}

/**
 * The link to /welcome/app with the `next` rule of §5.1: /dashboard only once the server says a
 * health-data consent is recorded, /onboarding until then and whenever that is not known.
 */
export function useWelcomeAppHref(): string {
  return welcomeAppHref(useHealthDataConsent().granted);
}

/**
 * Already Pro, in the sense that the funnel has nothing to sell: a paid or granted Pro tier.
 * Pro that comes only from a rewarded pass does not count: its holder may still check out
 * (POST /api/billing/checkout allows monthly and annual for them).
 */
export function isAlreadyPro(entitlements: EntitlementsResponse | null | undefined): boolean {
  return entitlements?.tier === 'premium' && entitlements.subscription?.source !== 'rewarded_pass';
}
