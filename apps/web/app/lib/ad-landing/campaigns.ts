/**
 * Paid-ad landing pages (ChatGPT ads test, docs in the PR): one page per ad theme, each sending
 * iPhone visitors to the App Store through an App Store Connect campaign link so App Analytics
 * counts page views, installs and proceeds per campaign.
 *
 * Pure (no React, no Next imports): used by the pages, the sitemap and the tests.
 */
import { APP_STORE_ID, playStoreUrl } from '@/lib/app-links';

/**
 * Flip to `true` once iOS 1.2.0 (guided workouts) is live on the App Store. Until then /workouts
 * renders but is `noindex`, left out of the sitemap and linked from nowhere.
 */
export const WORKOUTS_LANDING_LIVE = false;

/**
 * App Store Connect provider token (`pt`, App Store Connect → Apps → App Analytics →
 * Acquisition → Campaigns → "Generate a campaign link"). It is public (every campaign link
 * carries it) but it is not exposed by the App Store Connect API, so it could not be filled in
 * automatically. Set it here or in NEXT_PUBLIC_ASC_PROVIDER_TOKEN (which also adds it to the
 * home page and /get links). Without it, App Analytics does not attribute the campaign.
 */
export const ASC_PROVIDER_TOKEN: string | null = null;

export type AdLandingPage = 'new_year' | 'food_log' | 'workouts';

export interface AdCampaign {
  page: AdLandingPage;
  path: `/${string}`;
  /** App Store Connect campaign token (`ct`; App Store Connect allows up to 30 characters). */
  ct: string;
  /** Whether the page may be indexed and listed in the sitemap. */
  live: boolean;
}

export const CHATGPT_CAMPAIGNS: Readonly<Record<AdLandingPage, AdCampaign>> = {
  new_year: { page: 'new_year', path: '/new-year', ct: 'chatgpt_newyear', live: true },
  // /food-log is the signed-in web food log, so the landing page lives next to it.
  food_log: { page: 'food_log', path: '/photo-food-log', ct: 'chatgpt_foodlog', live: true },
  workouts: { page: 'workouts', path: '/workouts', ct: 'chatgpt_workouts', live: WORKOUTS_LANDING_LIVE },
};

export const AD_LANDING_PATHS: readonly string[] = Object.values(CHATGPT_CAMPAIGNS).map((c) => c.path);

const TOKEN_RE = /^[A-Za-z0-9_.-]{1,40}$/;
/** Campaign tokens we generate: App Store Connect allows ≤ 30 characters; we stay URL-safe. */
const CT_RE = /^[A-Za-z0-9_.-]{1,30}$/;

function clean(value: string | null | undefined): string | null {
  const v = value?.trim();
  return v && TOKEN_RE.test(v) ? v : null;
}

/** `pt` to use: NEXT_PUBLIC_ASC_PROVIDER_TOKEN, else the constant above, else none. */
export function providerToken(envValue: string | null | undefined = process.env.NEXT_PUBLIC_ASC_PROVIDER_TOKEN): string | null {
  return clean(envValue) ?? clean(ASC_PROVIDER_TOKEN);
}

/**
 * App Store Connect campaign link:
 *   https://apps.apple.com/app/apple-store/id6811432467?pt=<provider token>&ct=<campaign>&mt=8
 * Without a provider token `pt` is left out (the link still opens the listing; App Analytics just
 * can't attribute it). Throws on a malformed campaign token: these are constants, so a bad one is
 * a coding mistake that must fail the build, not a silently broken ad.
 */
export function campaignAppStoreUrl(ct: string, pt: string | null = providerToken()): string {
  if (!CT_RE.test(ct)) throw new Error(`Invalid App Store campaign token: ${ct}`);
  const qs = new URLSearchParams();
  const token = clean(pt);
  if (token) qs.set('pt', token);
  qs.set('ct', ct);
  qs.set('mt', '8');
  return `https://apps.apple.com/app/apple-store/id${APP_STORE_ID}?${qs.toString()}`;
}

/** Google Play listing; the install referrer carries utm_source=chatgpt + the campaign. */
export function campaignPlayStoreUrl(ct: string): string {
  return playStoreUrl({ utm: { utm_source: 'chatgpt', utm_medium: 'cpc', utm_campaign: ct } });
}

/**
 * Smart App Banner content (Safari on iPhone). Apple: "add your campaign token and provider token
 * when implementing a Smart App Banner", via `affiliate-data`, so installs through the banner count
 * toward the same campaign. Without a provider token there is nothing to attribute, so plain app-id.
 */
export function smartBannerContent(ct: string, pt: string | null = providerToken()): string {
  const token = clean(pt);
  return token ? `app-id=${APP_STORE_ID}, affiliate-data=pt=${token}&ct=${ct}` : `app-id=${APP_STORE_ID}`;
}
