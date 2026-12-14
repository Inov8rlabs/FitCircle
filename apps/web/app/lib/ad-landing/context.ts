/**
 * What our own analytics records about an ad landing visit: campaign, UTM, whether a ChatGPT
 * click id was present, and the device class. No personal data (the click id itself, the user
 * agent and the full URL are never sent).
 */
import { detectPlatform, parseGetAppParams, type DevicePlatform, type Utm } from '@/lib/app-links';

import type { AdCampaign } from './campaigns';
import { readOpprefFromSearch } from './oppref';

export interface LandingContext {
  utm: Utm;
  hasOppref: boolean;
  device: DevicePlatform;
}

export function landingContext(search: string, userAgent: string | null | undefined, maxTouchPoints?: number): LandingContext {
  return {
    // Same allow-list and sanitising as /get: utm_* only, [A-Za-z0-9_.-]{1,64}.
    utm: parseGetAppParams(new URLSearchParams(search)).utm ?? {},
    hasOppref: readOpprefFromSearch(search) !== null,
    device: detectPlatform(userAgent, { maxTouchPoints }),
  };
}

/** Shared properties of Ad Landing Viewed / Ad Landing Store Clicked. */
export function landingEventProps(campaign: AdCampaign, ctx: LandingContext) {
  return {
    campaign: campaign.ct,
    landing_page: campaign.page,
    device_platform: ctx.device,
    has_oppref: ctx.hasOppref,
    ...ctx.utm,
  };
}
