/**
 * Paid-ad landing pages (ChatGPT ads test, docs/CHATGPT_ADS_IOS_MEASUREMENT.md): one page per ad
 * theme. A visit whose UTMs match the page's ChatGPT ad (see isChatgptTaggedVisit) gets the App
 * Store Connect campaign link, so App Analytics can count that campaign; every other visit gets the
 * untagged App Store link, so organic or shared traffic is never credited to the ad. The page path
 * alone never implies ChatGPT.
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
  /**
   * App Store Connect campaign token (`ct`; App Store Connect allows up to 30 characters). Also the
   * `utm_campaign` the ad's tracking parameters must carry for a visit to count as tagged.
   */
  ct: string;
  /**
   * Other `utm_campaign` values the page's live ad sends that mean this same campaign. Exact,
   * case-sensitive matches only; analytics records them as the canonical `ct`, and a tagged visit
   * still gets the `ct` campaign link. Each value may belong to one page only.
   */
  utmCampaignAliases?: readonly string[];
  /** Whether the page may be indexed and listed in the sitemap. */
  live: boolean;
}

export const CHATGPT_CAMPAIGNS: Readonly<Record<AdLandingPage, AdCampaign>> = {
  new_year: { page: 'new_year', path: '/new-year', ct: 'chatgpt_newyear', live: true },
  // /food-log is the signed-in web food log, so the landing page lives next to it. App Store token as
  // generated in App Store Connect on Dec 15 (links before then used ct=chatgpt_foodlog). The Photo
  // ad's tracking template, as synced from the OpenAI API on Dec 16 (campaign and ad-group level; the
  // ad inherits it), sets utm_campaign=chatgpt_foodlog. Real clicks' query strings were not observed.
  food_log: { page: 'food_log', path: '/photo-food-log', ct: 'chatgpt_photofoodlog', utmCampaignAliases: ['chatgpt_foodlog'], live: true },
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

/** Google Play listing; the install referrer carries utm_source=chatgpt + the campaign. Tagged visits only. */
export function campaignPlayStoreUrl(ct: string): string {
  return playStoreUrl({ utm: { utm_source: CHATGPT_UTM_SOURCE, utm_medium: CHATGPT_UTM_MEDIUM, utm_campaign: ct } });
}

/**
 * The tracking parameters the ChatGPT ads carry (OpenAI Ads Manager → campaign → tracking
 * parameters), as confirmed on the New Year campaign: utm_source=chatgpt, utm_medium=cpc,
 * utm_campaign=<the page's campaign token>, plus utm_content (ignored here).
 */
export const CHATGPT_UTM_SOURCE = 'chatgpt';
export const CHATGPT_UTM_MEDIUM = 'cpc';

/** Our own ChatGPT campaign tokens: the only utm_campaign classes recorded (aliases map onto them). */
export const CHATGPT_CAMPAIGN_TOKENS = Object.values(CHATGPT_CAMPAIGNS).map((c) => c.ct);

/** Every accepted utm_campaign value → its page's canonical token (each `ct` plus its exact aliases). */
export const UTM_CAMPAIGN_CANONICAL: ReadonlyMap<string, string> = new Map(
  Object.values(CHATGPT_CAMPAIGNS).flatMap((c) => [c.ct, ...(c.utmCampaignAliases ?? [])].map((v) => [v, c.ct] as const))
);

export type UtmSourceClass = 'chatgpt' | 'other' | 'none';
export type UtmMediumClass = 'cpc' | 'other' | 'none';
export type UtmCampaignClass = 'chatgpt_newyear' | 'chatgpt_photofoodlog' | 'chatgpt_workouts' | 'other' | 'none';

/**
 * The landing URL's UTMs as fixed categories. Query values are untrusted (a link can carry an email
 * address, a user id or any other string), so no raw value is ever kept or sent: an exact match with
 * an allow-listed value maps to that value (a campaign alias to its page's canonical token), any other
 * present value to `other`, an absent or empty one to `none`. utm_content and utm_term are ignored.
 */
export interface LandingUtmClasses {
  utm_source_class: UtmSourceClass;
  utm_medium_class: UtmMediumClass;
  utm_campaign_class: UtmCampaignClass;
}

export type LandingSearch = URLSearchParams | string | Record<string, string | string[] | undefined>;

/** First value of a query key, trimmed; null when absent or blank. */
function firstParam(search: LandingSearch, key: string): string | null {
  let v: string | null | undefined;
  if (typeof search === 'string') v = new URLSearchParams(search).get(key);
  else if (search instanceof URLSearchParams) v = search.get(key);
  else {
    const raw = search[key];
    v = Array.isArray(raw) ? raw[0] : raw;
  }
  const t = typeof v === 'string' ? v.trim() : '';
  return t ? t : null;
}

function classify<T extends string>(value: string | null, allowed: readonly T[]): T | 'other' | 'none' {
  if (value === null) return 'none';
  return (allowed as readonly string[]).includes(value) ? (value as T) : 'other';
}

export function classifyLandingUtm(search: LandingSearch): LandingUtmClasses {
  return {
    utm_source_class: classify(firstParam(search, 'utm_source'), [CHATGPT_UTM_SOURCE] as const),
    utm_medium_class: classify(firstParam(search, 'utm_medium'), [CHATGPT_UTM_MEDIUM] as const),
    utm_campaign_class: classifyCampaign(firstParam(search, 'utm_campaign')),
  };
}

function classifyCampaign(value: string | null): UtmCampaignClass {
  if (value === null) return 'none';
  return (UTM_CAMPAIGN_CANONICAL.get(value) as UtmCampaignClass | undefined) ?? 'other';
}

/**
 * A "ChatGPT-tagged landing visit": the URL carries exactly utm_source=chatgpt, utm_medium=cpc and
 * utm_campaign=<this page's campaign token or one of its aliases> (case-sensitive, surrounding spaces
 * ignored, the first value wins when a key repeats). It is NOT a verified ad click: tagged links can be shared or
 * revisited, and Ads Manager counts clicks separately. Absent, malformed, partial or other-campaign
 * UTMs are untagged, and so is the page path alone.
 */
export function isChatgptTaggedVisit(campaign: Pick<AdCampaign, 'ct'>, utm: LandingUtmClasses): boolean {
  return utm.utm_source_class === 'chatgpt' && utm.utm_medium_class === 'cpc' && utm.utm_campaign_class === campaign.ct;
}

/** The App Store listing with no campaign token: what untagged visits get. */
export function untaggedAppStoreUrl(): string {
  return `https://apps.apple.com/app/id${APP_STORE_ID}`;
}

export interface LandingLinks {
  /** isChatgptTaggedVisit for this request. */
  tagged: boolean;
  appStore: string;
  play: string;
}

/**
 * Store links for one landing request **if they may be used** (`storeHref` decides that per tap).
 * Tagged: the App Store Connect campaign link (provider token permitting) and the Play link with the
 * ChatGPT UTMs. Untagged: the plain App Store listing and the site's default Play link.
 * Campaign links are attribution, so the page server-renders the untagged ones and switches to these
 * only while analytics consent is granted (LandingStoreLink). The Smart App Banner is never tagged:
 * Safari reads it once at load, and the server render must be untagged.
 */
export function landingLinks(campaign: AdCampaign, search: LandingSearch, pt: string | null = providerToken()): LandingLinks {
  const tagged = isChatgptTaggedVisit(campaign, classifyLandingUtm(search));
  if (!tagged) return { tagged, appStore: untaggedAppStoreUrl(), play: playStoreUrl() };
  return { tagged, appStore: campaignAppStoreUrl(campaign.ct, pt), play: campaignPlayStoreUrl(campaign.ct) };
}

export type LandingStore = 'app_store' | 'play_store';

/**
 * The one store link a landing page may use right now. The campaign link (App Store `pt` + `ct`,
 * Play `utm_source=chatgpt`) is attribution: only for a ChatGPT-tagged visit **while analytics
 * consent is granted**. Every other case, and the server render, get the untagged link.
 */
export function storeHref(campaign: Pick<AdCampaign, 'ct'>, store: LandingStore, useCampaign: boolean, pt: string | null = providerToken()): string {
  if (!useCampaign) return store === 'app_store' ? untaggedAppStoreUrl() : playStoreUrl();
  return store === 'app_store' ? campaignAppStoreUrl(campaign.ct, pt) : campaignPlayStoreUrl(campaign.ct);
}

