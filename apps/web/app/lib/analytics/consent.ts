/**
 * Reads the analytics choice stored by CookieConsentBanner / privacy settings
 * in the `fc_consent` cookie: `{ essential, analytics, marketing }`.
 */
export const CONSENT_COOKIE = 'fc_consent';

/**
 * Window event the consent banner and privacy settings dispatch after saving a
 * choice (`detail` = the saved `{ essential, analytics, marketing }`), so code
 * already on the page (e.g. the ad landing pixel) can start or stop at once.
 */
export const CONSENT_CHANGED_EVENT = 'fc:consent-changed';

export interface ConsentChoice {
  essential: boolean;
  analytics: boolean;
  marketing: boolean;
}

function readConsentCookie(cookieString?: string): Record<string, unknown> | null {
  const source = cookieString ?? (typeof document !== 'undefined' ? document.cookie : '');
  if (!source) return null;
  const entry = source
    .split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${CONSENT_COOKIE}=`));
  if (!entry) return null;
  try {
    const parsed: unknown = JSON.parse(decodeURIComponent(entry.slice(CONSENT_COOKIE.length + 1)));
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function readAnalyticsConsent(cookieString?: string): boolean {
  return readConsentCookie(cookieString)?.analytics === true;
}

/** Marketing cookies (ad pixels, ad click ids). Off unless the visitor opted in. */
export function readMarketingConsent(cookieString?: string): boolean {
  return readConsentCookie(cookieString)?.marketing === true;
}

/** Tells listeners on this page that the stored choice changed. Browser only; never throws. */
export function announceConsentChange(choice: ConsentChoice): void {
  if (typeof window === 'undefined') return;
  try {
    window.dispatchEvent(new CustomEvent<ConsentChoice>(CONSENT_CHANGED_EVENT, { detail: choice }));
  } catch {
    // Old browsers without CustomEvent: the next page load reads the cookie instead.
  }
}
