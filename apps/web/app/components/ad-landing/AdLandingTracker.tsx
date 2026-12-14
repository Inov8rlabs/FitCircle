'use client';

import { useEffect, useRef } from 'react';

import { CHATGPT_CAMPAIGNS, type AdLandingPage } from '@/lib/ad-landing/campaigns';
import { landingContext, landingEventProps } from '@/lib/ad-landing/context';
import { loadOpenAiPixel, measurePageView, openAiPixelId, revokeOpenAiPixel, shouldLoadOpenAiPixel } from '@/lib/ad-landing/openai-pixel';
import { captureOppref, clearStoredOppref } from '@/lib/ad-landing/oppref';
import {
  AnalyticsEvents,
  analytics,
  CONSENT_CHANGED_EVENT,
  readMarketingConsent,
  type ConsentChoice,
} from '@/lib/analytics';

/**
 * Per page view, on an ad landing page:
 * - Ad Landing Viewed to our analytics (Amplitude; analytics consent, as everywhere on the site).
 * - With marketing consent: keep `oppref` for 7 days, load the OpenAI pixel (only when
 *   NEXT_PUBLIC_OPENAI_ADS_PIXEL_ID is set) and send page_viewed.
 * A consent choice made on this page (cookie banner) applies at once; nothing is sent before it.
 */
export function AdLandingTracker({ page, pageName }: { page: AdLandingPage; pageName: string }) {
  const viewSent = useRef(false);
  const marketingStarted = useRef(false);

  useEffect(() => {
    const campaign = CHATGPT_CAMPAIGNS[page];
    const pixelId = openAiPixelId();

    const sendView = () => {
      if (viewSent.current || !analytics.hasConsent) return;
      viewSent.current = true;
      const ctx = landingContext(window.location.search, navigator.userAgent, navigator.maxTouchPoints);
      analytics.track(AnalyticsEvents.adLandingViewed(landingEventProps(campaign, ctx)));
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
    if (readMarketingConsent()) startMarketing();

    const onConsent = (event: Event) => {
      const choice = (event as CustomEvent<ConsentChoice>).detail;
      if (!choice) return;
      if (choice.analytics) sendView();
      if (choice.marketing) startMarketing();
      else stopMarketing();
    };
    window.addEventListener(CONSENT_CHANGED_EVENT, onConsent);
    return () => window.removeEventListener(CONSENT_CHANGED_EVENT, onConsent);
  }, [page, pageName]);

  return null;
}
