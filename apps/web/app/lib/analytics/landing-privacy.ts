/**
 * Ad landing privacy for the analytics SDKs' *automatic* collection (docs/CHATGPT_ADS_IOS_MEASUREMENT.md).
 *
 * Our own landing events send only fixed categories (lib/ad-landing/context.ts). The SDKs add more
 * on their own: Amplitude's page views carry the full page URL with its query
 * ("[Amplitude] Page Location") plus every UTM / click-id / referrer key its campaign parser finds,
 * and its attribution writes the same keys as user properties and keeps the last campaign in its
 * own storage; Vercel Web Analytics records the page URL. On a page load that came through an ad
 * landing page none of that may leave the browser or be stored, because ad URLs carry untrusted
 * values (UTMs, OpenAI's oppref click id) and the browser keeps the ad's referrer even after the
 * visitor moves on to other pages of the site.
 *
 * "Landing-derived" = the current page is an ad landing page, or this tab has loaded one (a
 * sessionStorage flag, set before any consent: it holds no identifier, only lets the SDKs collect
 * less, and dies with the tab). For such page loads:
 * - Amplitude starts without attribution (nothing parsed or stored) and without Session Replay;
 * - every Amplitude event passes scrubAdLandingEvent (page URL → origin + path; URL-derived keys
 *   removed from event and user properties; an $identify left empty is dropped);
 * - Vercel Web Analytics gets the URL without query or hash (vercelBeforeSend).
 * Other traffic is untouched.
 */
import { AD_LANDING_PATHS } from '@/lib/ad-landing/campaigns';

/**
 * Every key Amplitude's campaign parser can add (BASE_CAMPAIGN in @amplitude/analytics-core 2.x:
 * utm_*, referrer, referring_domain and click ids) plus OpenAI's click id and the fbc/fbp pair.
 */
export const URL_DERIVED_KEYS: readonly string[] = [
  'utm_campaign',
  'utm_content',
  'utm_id',
  'utm_medium',
  'utm_source',
  'utm_term',
  'referrer',
  'referring_domain',
  'dclid',
  'gbraid',
  'gclid',
  'fbclid',
  'ko_click_id',
  'li_fat_id',
  'msclkid',
  'rdt_cid',
  'ttclid',
  'twclid',
  'wbraid',
  'oppref',
];
const URL_DERIVED = new Set([...URL_DERIVED_KEYS, ...URL_DERIVED_KEYS.map((k) => `initial_${k}`)]);
/** Amplitude page-view properties that hold a URL. */
const PAGE_URL_KEYS = ['[Amplitude] Page Location', '[Amplitude] Page URL'] as const;

/** sessionStorage key: this tab has loaded an ad landing page. */
export const AD_LANDING_TAB_FLAG = 'fc_lp_tab';

export function isAdLandingPath(pathname: string | null | undefined): boolean {
  if (!pathname) return false;
  const p = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
  return AD_LANDING_PATHS.includes(p);
}

function sessionStore(): Storage | null {
  try {
    // The global (= window.sessionStorage in a browser).
    return typeof sessionStorage !== 'undefined' ? sessionStorage : null;
  } catch {
    return null; // storage blocked: fall back to the current path only
  }
}

/** Called by every ad landing page as it loads (before any consent choice). */
export function markAdLandingTab(): void {
  try {
    sessionStore()?.setItem(AD_LANDING_TAB_FLAG, '1');
  } catch {
    /* storage full or blocked */
  }
}

/** The current page load is landing-derived (see the file comment). */
export function isLandingDerivedPageLoad(pathname: string | null | undefined = typeof location !== 'undefined' ? location.pathname : null): boolean {
  if (isAdLandingPath(pathname)) return true;
  try {
    return sessionStore()?.getItem(AD_LANDING_TAB_FLAG) === '1';
  } catch {
    return false;
  }
}

export interface ScrubbableEvent {
  event_type?: string;
  event_properties?: Record<string, unknown>;
  user_properties?: Record<string, unknown>;
}

function withoutUrlDerived(props: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(props)) if (!URL_DERIVED.has(k)) out[k] = v;
  return out;
}

/** "https://host/path?q#h" → "https://host/path"; anything unparsable → the fallback. */
export function stripQuery(url: string, fallback: string): string {
  try {
    const u = new URL(url);
    return `${u.origin}${u.pathname}`;
  } catch {
    return fallback;
  }
}

/**
 * Removes everything URL-derived from one Amplitude event. Returns null for an $identify that has
 * nothing left (Amplitude drops a null from an enrichment plugin). `page` = origin + path to report.
 */
export function scrubAdLandingEvent<T extends ScrubbableEvent>(event: T, page: { origin: string; pathname: string }): T | null {
  const out: T = { ...event };
  const pageUrl = `${page.origin}${page.pathname}`;
  if (event.event_properties) {
    const props = withoutUrlDerived(event.event_properties);
    for (const k of PAGE_URL_KEYS) if (typeof props[k] === 'string') props[k] = stripQuery(props[k] as string, pageUrl);
    out.event_properties = props;
  }
  if (event.user_properties) {
    const ops: Record<string, unknown> = {};
    for (const [op, value] of Object.entries(event.user_properties)) {
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        const kept = withoutUrlDerived(value as Record<string, unknown>);
        if (Object.keys(kept).length) ops[op] = kept;
      } else if (!URL_DERIVED.has(op)) {
        ops[op] = value;
      }
    }
    out.user_properties = ops;
    if (event.event_type === '$identify' && Object.keys(ops).length === 0) return null;
  }
  return out;
}

/** Vercel Web Analytics `beforeSend`: landing-derived page loads report the URL without query or hash. */
export function vercelBeforeSend<E extends { url: string }>(event: E): E {
  if (!isLandingDerivedPageLoad()) return event;
  return { ...event, url: stripQuery(event.url, typeof location !== 'undefined' ? `${location.origin}${location.pathname}` : '') };
}
