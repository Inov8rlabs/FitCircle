'use client';

import { track as trackVercelEvent } from '@vercel/analytics';
import { useEffect, useRef } from 'react';

import { CHATGPT_CAMPAIGNS, type AdLandingPage } from '@/lib/ad-landing/campaigns';
import { landingContext, landingEventProps } from '@/lib/ad-landing/context';
import { loadOpenAiPixel, measurePageView, openAiPixelId, revokeOpenAiPixel, shouldLoadOpenAiPixel } from '@/lib/ad-landing/openai-pixel';
import { captureOppref, clearStoredOppref } from '@/lib/ad-landing/oppref';
import { markAdLandingTab } from '@/lib/analytics/landing-privacy';
import {
  AnalyticsEvents,
  analytics,
  CONSENT_CHANGED_EVENT,
  readMarketingConsent,
  type ConsentChoice,
} from '@/lib/analytics';

/** Vercel Web Analytics custom event: one per landing page view, cookie-free and aggregate. */
export const VERCEL_LANDING_VIEW_EVENT = 'Ad Landing View';

/**
 * Runs `send` once Vercel Web Analytics has set up its queue (`window.va`). Our effect runs before
 * the root layout's <Analytics /> effect, and `track()` before that is silently dropped. When
 * `window.va` exists, <Analytics /> has already queued our beforeSend, so the event's URL is
 * stripped too. Gives up after ~5 s (Analytics not mounted). Returns a cancel function.
 */
export function whenVercelAnalyticsReady(send: () => void, tries = 50, everyMs = 100): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let left = tries;
  const attempt = () => {
    if (typeof (window as { va?: unknown }).va === 'function') {
      send();
      return;
    }
    if (left-- <= 0) return;
    timer = setTimeout(attempt, everyMs);
  };
  attempt();
  return () => clearTimeout(timer);
}

/**
 * Per page view, on an ad landing page:
 * - Marks the tab as landing-derived (sessionStorage flag, no identifier) so the analytics SDKs
 *   collect no URL query, referrer or click id for the rest of the tab (landing-privacy.ts).
 * - Ad Landing View to Vercel Web Analytics (cookie-free, aggregate) **only with analytics consent**,
 *   like Amplitude: only the page's campaign token and whether the visit was ChatGPT-tagged (a tagged
 *   landing visit, not a verified ad click: links get shared and pages reloaded). No query values,
 *   no identifier. Consent is checked when the event is scheduled and again when it is sent, so a
 *   withdrawal in between sends nothing. (Store Tap is unchanged: LandingStoreLink.)
 * - Ad Landing Viewed to our analytics (Amplitude; analytics consent, as everywhere on the site;
 *   UTMs only as categories, `tagged` = the server's decision that chose the store links).
 * - With marketing consent: keep `oppref` for 7 days, load the OpenAI pixel (only when
 *   NEXT_PUBLIC_OPENAI_ADS_PIXEL_ID is set) and send page_viewed.
 * A consent choice made on this page (cookie banner) applies at once; nothing is sent before it.
 */
export function AdLandingTracker({ page, pageName, tagged }: { page: AdLandingPage; pageName: string; tagged: boolean }) {
  const viewSent = useRef(false);
  const vercelViewSent = useRef(false);
  const marketingStarted = useRef(false);

  useEffect(() => {
    markAdLandingTab();
    const campaign = CHATGPT_CAMPAIGNS[page];
    let cancelVercelView = () => {};
    const sendVercelView = () => {
      if (vercelViewSent.current || !analytics.hasConsent) return;
      cancelVercelView();
      cancelVercelView = whenVercelAnalyticsReady(() => {
        if (vercelViewSent.current || !analytics.hasConsent) return; // consent withdrawn while waiting
        vercelViewSent.current = true;
        trackVercelEvent(VERCEL_LANDING_VIEW_EVENT, { campaign: campaign.ct, tagged });
      });
    };
    const pixelId = openAiPixelId();

    const sendView = () => {
      if (viewSent.current || !analytics.hasConsent) return;
      viewSent.current = true;
      const ctx = landingContext(window.location.search, navigator.userAgent, navigator.maxTouchPoints);
      analytics.track(AnalyticsEvents.adLandingViewed({ ...landingEventProps(campaign, ctx), chatgpt_tagged: tagged }));
    };

    const startMarketing = () => {
      if (marketingStarted.current) return;
      marketingStarted.current = true;
      captureOppref({ search: window.location.search, marketingConsent: true });
      if (shouldLoadOpenAiPixel(pixelId, true) && loadOpenAiPixel(pixelId)) {
        measurePageView({ id: campaign.ct, name: pageName });
      }
    };

    const stopMarketing = () => {
      revokeOpenAiPixel();
      clearStoredOppref();
      marketingStarted.current = false;
    };

    sendView();
    sendVercelView();
    if (readMarketingConsent()) startMarketing();

    const onConsent = (event: Event) => {
      const choice = (event as CustomEvent<ConsentChoice>).detail;
      if (!choice) return;
      if (choice.analytics) {
        sendView();
        sendVercelView();
      } else {
        cancelVercelView();
      }
      if (choice.marketing) startMarketing();
      else stopMarketing();
    };
    window.addEventListener(CONSENT_CHANGED_EVENT, onConsent);
    return () => {
      cancelVercelView();
      window.removeEventListener(CONSENT_CHANGED_EVENT, onConsent);
    };
  }, [page, pageName, tagged]);

  return null;
}
