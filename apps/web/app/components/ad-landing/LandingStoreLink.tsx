'use client';

import { track as trackVercelEvent } from '@vercel/analytics';

import { CHATGPT_CAMPAIGNS, storeHref, type AdLandingPage } from '@/lib/ad-landing/campaigns';
import { landingContext, landingEventProps } from '@/lib/ad-landing/context';
import { measureStoreTap, newEventId } from '@/lib/ad-landing/openai-pixel';
import { AnalyticsEvents, analytics, readMarketingConsent } from '@/lib/analytics';

import { useAnalyticsConsent } from './useAnalyticsConsent';

/** Vercel Web Analytics custom event name for a store-button tap on an ad landing page. */
export const VERCEL_STORE_TAP_EVENT = 'Store Tap';

/**
 * A plain store link (a full navigation, so iOS opens the App Store app inside the tap) that
 * reports the tap first:
 * - Store Tap to Vercel Web Analytics, cookie-free and aggregate, on every click whatever the
 *   consent choice, as before: `{campaign, store, placement}` (the page's own campaign token, which
 *   the page path already implies; no identifier, no query value). Only **with analytics consent**
 *   does it also carry `tagged` (whether the visit's UTMs matched the ChatGPT ad's).
 * - Ad Landing Store Clicked to our analytics (Amplitude; analytics consent; categories only).
 * - For the App Store with marketing consent, the OpenAI pixel's conversion event.
 * `tagged` is the server's decision for this request (the visit's UTMs, isChatgptTaggedVisit).
 *
 * Which link: `href` is the untagged fallback the server rendered (no campaign token). The campaign
 * link (storeHref: App Store `pt` + `ct`, Play `utm_source=chatgpt`) is attribution, so the anchor's
 * href is the campaign link only for a tagged visit while analytics consent is granted
 * (useAnalyticsConsent), and it reverts as soon as consent is withdrawn. Click / tap, Enter,
 * middle-click, context menu, pointer down, focus and drag each re-check consent first and correct the
 * href before the browser reads it (see docs/CHATGPT_ADS_IOS_MEASUREMENT.md §2 for what was tested). A
 * tap before the page's script has run uses the untagged fallback.
 */
export function LandingStoreLink({
  page,
  tagged,
  store,
  placement,
  href,
  className,
  children,
  testId,
}: {
  page: AdLandingPage;
  tagged: boolean;
  store: 'app_store' | 'play_store';
  placement: string;
  href: string;
  className?: string;
  children: React.ReactNode;
  testId?: string;
}) {
  const { granted, refresh } = useAnalyticsConsent();
  const linkFor = (useCampaign: boolean) => (useCampaign ? storeHref(CHATGPT_CAMPAIGNS[page], store, true) : href);
  const shown = linkFor(tagged && granted);

  // Consent may have changed since the last render (another tab, a cookie that expired): re-read it
  // and set the href the browser is about to use, synchronously, before its default action.
  const correctHref = (e: React.SyntheticEvent<HTMLAnchorElement>) => {
    e.currentTarget.setAttribute('href', linkFor(tagged && refresh()));
  };

  const onClick = (e: React.MouseEvent<HTMLAnchorElement>) => {
    const consent = refresh();
    e.currentTarget.setAttribute('href', linkFor(tagged && consent));
    const campaign = CHATGPT_CAMPAIGNS[page];
    const ctx = landingContext(window.location.search, navigator.userAgent, navigator.maxTouchPoints);
    const { campaign: ct, landing_page, ...rest } = landingEventProps(campaign, ctx);
    // Without analytics consent: exactly the original Store Tap. `tagged` is campaign measurement.
    trackVercelEvent(VERCEL_STORE_TAP_EVENT, consent ? { campaign: ct, store, placement, tagged } : { campaign: ct, store, placement });
    analytics.track(AnalyticsEvents.adLandingStoreClicked({ campaign: ct, landing_page, store, placement, ...rest, chatgpt_tagged: tagged }));
    // The pixel is only on the page with marketing consent; measureStoreTap is a no-op otherwise.
    if (store === 'app_store' && readMarketingConsent()) measureStoreTap(newEventId());
  };

  return (
    <a
      href={shown}
      onClick={onClick}
      onAuxClick={correctHref}
      onContextMenu={correctHref}
      onPointerDown={correctHref}
      onFocus={correctHref}
      onDragStart={correctHref}
      className={className}
      data-testid={testId ?? `lp-store-${store}-${placement}`}
      data-store={store}
      data-chatgpt-tagged={tagged ? 'true' : 'false'}
    >
      {children}
    </a>
  );
}
