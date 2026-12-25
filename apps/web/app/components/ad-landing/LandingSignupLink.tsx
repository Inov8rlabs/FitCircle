'use client';

import { track as trackVercelEvent } from '@vercel/analytics';

import { CHATGPT_CAMPAIGNS, type AdLandingPage } from '@/lib/ad-landing/campaigns';
import { landingContext, landingEventProps } from '@/lib/ad-landing/context';
import { signupHref } from '@/lib/ad-landing/signup-handoff';
import { AnalyticsEvents, analytics } from '@/lib/analytics';

import { analyticsConsentNow } from './useAnalyticsConsent';

/** Vercel Web Analytics custom event name for a "Start free" tap on an ad landing page. */
export const VERCEL_SIGNUP_TAP_EVENT = 'Signup Tap';

/**
 * "Start free" on an ad landing page: a plain link to `/register?lp=<page>[&lpt=1]` (the page key and
 * whether the visit was ChatGPT-tagged; no query value from the ad is carried over). A full-page navigation on purpose: the OpenAI pixel that
 * may be running on the landing page must not come along to the sign-up form (signup-handoff.ts).
 *
 * `funnel` (docs/CONVERSION_SPRINT_SPEC.md §5.1): the server resolved remote-config key `web_funnel`
 * on, so the same plain link opens the quiz at `/start?lp=<page>[&lpt=1]`. Left out or false, the
 * link is exactly as before; this component never decides it on its own.
 *
 * The tap is measured only with analytics consent (this is new campaign measurement, so unlike the
 * long-standing Store Tap it is gated): Signup Tap to Vercel Web Analytics `{campaign, placement,
 * tagged}` and Ad Landing Signup Clicked to our analytics (categories only). Without consent the link
 * still works and nothing is sent.
 */
export function LandingSignupLink({
  page,
  tagged,
  placement,
  className,
  children,
  testId,
  funnel = false,
}: {
  page: AdLandingPage;
  tagged: boolean;
  placement: string;
  className?: string;
  children: React.ReactNode;
  testId?: string;
  /** The web funnel is on (resolved on the server): link to the quiz instead of the sign-up form. */
  funnel?: boolean;
}) {
  const onClick = () => {
    if (!analyticsConsentNow()) return;
    const campaign = CHATGPT_CAMPAIGNS[page];
    const ctx = landingContext(window.location.search, navigator.userAgent, navigator.maxTouchPoints);
    const { campaign: ct, landing_page, ...rest } = landingEventProps(campaign, ctx);
    trackVercelEvent(VERCEL_SIGNUP_TAP_EVENT, { campaign: ct, placement, tagged });
    analytics.track(AnalyticsEvents.adLandingSignupClicked({ campaign: ct, landing_page, placement, ...rest, chatgpt_tagged: tagged }));
  };

  return (
    <a href={signupHref(page, tagged, { funnel })} onClick={onClick} className={className} data-testid={testId ?? `lp-signup-${placement}`} data-placement={placement}>
      {children}
    </a>
  );
}
