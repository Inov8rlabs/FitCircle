/**
 * What our own analytics (Amplitude, analytics consent only) records about an ad landing visit:
 * the page's campaign token, whether the visit was ChatGPT-tagged, the UTMs as fixed categories
 * (classifyLandingUtm), whether a ChatGPT click id was present, and the device class. No raw query
 * value is ever sent (not the click id, not any UTM value), nor the user agent, referrer or URL, and
 * nothing here identifies a person or links visits across pages, sites or apps.
 */
import { detectPlatform, type DevicePlatform } from '@/lib/app-links';

import { classifyLandingUtm, isChatgptTaggedVisit, type AdCampaign, type LandingUtmClasses } from './campaigns';
import { readOpprefFromSearch } from './oppref';

export interface LandingContext {
  utm: LandingUtmClasses;
  hasOppref: boolean;
  device: DevicePlatform;
}

export function landingContext(search: string, userAgent: string | null | undefined, maxTouchPoints?: number): LandingContext {
  return {
    utm: classifyLandingUtm(search),
    hasOppref: readOpprefFromSearch(search) !== null,
    device: detectPlatform(userAgent, { maxTouchPoints }),
  };
}

/** Shared properties of Ad Landing Viewed / Ad Landing Store Clicked. */
export function landingEventProps(campaign: AdCampaign, ctx: LandingContext) {
  return {
    campaign: campaign.ct,
    landing_page: campaign.page,
    chatgpt_tagged: isChatgptTaggedVisit(campaign, ctx.utm),
    device_platform: ctx.device,
    has_oppref: ctx.hasOppref,
    ...ctx.utm,
  };
}
