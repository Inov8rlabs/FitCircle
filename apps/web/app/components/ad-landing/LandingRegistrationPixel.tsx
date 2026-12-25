'use client';

import { useEffect } from 'react';

import { loadOpenAiPixel, measureRegistration, newEventId, openAiPixelId, revokeOpenAiPixel, shouldLoadOpenAiPixel } from '@/lib/ad-landing/openai-pixel';
import { takeSignupHandoff } from '@/lib/ad-landing/signup-handoff';
import { CONSENT_CHANGED_EVENT, readMarketingConsent, type ConsentChoice } from '@/lib/analytics';

/**
 * On /welcome/app and, in the web funnel, on /start/ready: reports OpenAI's
 * `registration_completed` once, for a web sign-up that started on an ad landing page's
 * "Start free" button, while marketing consent is granted.
 *
 * The one-shot note is written by the sign-up form (signup-handoff.ts) and removed here whether or
 * not anything is sent, so a reload never reports twice, and a funnel sign-up that was reported on
 * /start/ready is not reported again when the person later reaches /welcome/app. Both pages have
 * no form field and are left by full-page navigation, so the pixel never sees a form (see
 * signup-handoff.ts). Withdrawing marketing consent here stops the pixel at once.
 */
export function LandingRegistrationPixel() {
  useEffect(() => {
    const page = takeSignupHandoff();
    let loaded = false;
    if (page && readMarketingConsent()) {
      const pixelId = openAiPixelId();
      if (shouldLoadOpenAiPixel(pixelId, true) && loadOpenAiPixel(pixelId)) {
        loaded = measureRegistration(newEventId());
      }
    }
    if (!loaded) return;
    const onConsent = (event: Event) => {
      const choice = (event as CustomEvent<ConsentChoice>).detail;
      if (choice && !choice.marketing) revokeOpenAiPixel();
    };
    window.addEventListener(CONSENT_CHANGED_EVENT, onConsent);
    return () => window.removeEventListener(CONSENT_CHANGED_EVENT, onConsent);
  }, []);
  return null;
}
