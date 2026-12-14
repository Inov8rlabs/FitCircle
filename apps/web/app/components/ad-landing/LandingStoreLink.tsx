'use client';

import { track as trackVercelEvent } from '@vercel/analytics';

import { CHATGPT_CAMPAIGNS, type AdLandingPage } from '@/lib/ad-landing/campaigns';
import { landingContext, landingEventProps } from '@/lib/ad-landing/context';
import { measureStoreTap, newEventId } from '@/lib/ad-landing/openai-pixel';
import { AnalyticsEvents, analytics, readMarketingConsent } from '@/lib/analytics';

/** Vercel Web Analytics custom event name for a store-button tap on an ad landing page. */
export const VERCEL_STORE_TAP_EVENT = 'Store Tap';

/**
 * A plain store link (a full navigation, so iOS opens the App Store app inside the tap) that
 * reports the tap first:
 * - Store Tap to Vercel Web Analytics: cookie-free and aggregate (campaign, store, placement only,
 *   no identifiers), so every tap is counted whatever the visitor chose in the cookie banner.
 * - Ad Landing Store Clicked to our analytics (Amplitude; analytics consent).
 * - For the App Store with marketing consent, the OpenAI pixel's conversion event.
 */
export function LandingStoreLink({
  page,
  store,
  placement,
  href,
  className,
  children,
  testId,
}: {
  page: AdLandingPage;
  store: 'app_store' | 'play_store';
  placement: string;
  href: string;
  className?: string;
  children: React.ReactNode;
  testId?: string;
}) {
  const onClick = () => {
    const campaign = CHATGPT_CAMPAIGNS[page];
    const ctx = landingContext(window.location.search, navigator.userAgent, navigator.maxTouchPoints);
    const { campaign: ct, landing_page, ...rest } = landingEventProps(campaign, ctx);
    trackVercelEvent(VERCEL_STORE_TAP_EVENT, { campaign: ct, store, placement });
    analytics.track(AnalyticsEvents.adLandingStoreClicked({ campaign: ct, landing_page, store, placement, ...rest }));
    // The pixel is only on the page with marketing consent; measureStoreTap is a no-op otherwise.
    if (store === 'app_store' && readMarketingConsent()) measureStoreTap(newEventId());
  };

  return (
    <a href={href} onClick={onClick} className={className} data-testid={testId ?? `lp-store-${store}-${placement}`} data-store={store}>
      {children}
    </a>
  );
}
