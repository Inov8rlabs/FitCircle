'use client';

import { track as trackVercelEvent } from '@vercel/analytics';

import { CHATGPT_CAMPAIGNS, type AdLandingPage } from '@/lib/ad-landing/campaigns';
import { writeSignupHandoff } from '@/lib/ad-landing/signup-handoff';
import { readMarketingConsent } from '@/lib/analytics';

import { analyticsConsentNow } from './useAnalyticsConsent';

/** Vercel Web Analytics custom event: a web account was created after an ad landing page's "Start free". */
export const VERCEL_LANDING_SIGNUP_EVENT = 'Landing Signup';

/**
 * Right after a successful web sign-up that started on an ad landing page (`/register?lp=…`):
 *  - with marketing consent, leaves the one-shot note that lets /welcome/app report OpenAI's
 *    registration_completed (the pixel is never loaded on the sign-up form itself);
 *  - with analytics consent, counts it in Vercel Web Analytics as Landing Signup `{campaign, tagged}`
 *    (`tagged`: the landing visit had ChatGPT UTMs; not proof of an ad click).
 * Without either consent nothing is stored or sent. Returns what it did (for tests).
 */
export function reportLandingSignup(page: AdLandingPage, tagged: boolean): { handoff: boolean; counted: boolean } {
  const handoff = writeSignupHandoff(page, { marketingConsent: readMarketingConsent() });
  let counted = false;
  if (analyticsConsentNow()) {
    trackVercelEvent(VERCEL_LANDING_SIGNUP_EVENT, { campaign: CHATGPT_CAMPAIGNS[page].ct, tagged });
    counted = true;
  }
  return { handoff, counted };
}
