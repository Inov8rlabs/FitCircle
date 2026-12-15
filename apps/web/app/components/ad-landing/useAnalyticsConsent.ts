'use client';

import { useCallback, useEffect, useState } from 'react';

import { analytics, CONSENT_CHANGED_EVENT, readAnalyticsConsent } from '@/lib/analytics';

/**
 * Analytics consent right now, conservatively: the analytics facade (this page's state) AND the
 * stored consent cookie must both say granted. The cookie catches a withdrawal made in another tab
 * or on another page this tab came back to (back/forward cache), which this page's facade has not
 * seen.
 */
export function analyticsConsentNow(): boolean {
  try {
    return analytics.hasConsent && readAnalyticsConsent();
  } catch {
    return false;
  }
}

/**
 * Whether analytics consent is granted, for rendering, plus `refresh()` to re-read it at the moment
 * of use. `false` on the server and in the first client render (so hydration matches the untagged
 * server markup); then re-read after mount, on every choice from the cookie banner (which updates
 * the facade before announcing), and whenever the page is shown or focused again.
 */
export function useAnalyticsConsent(): { granted: boolean; refresh: () => boolean } {
  const [granted, setGranted] = useState(false);
  const refresh = useCallback(() => {
    const now = analyticsConsentNow();
    setGranted(now);
    return now;
  }, []);
  useEffect(() => {
    refresh();
    const onVisible = () => {
      if (document.visibilityState === 'visible') refresh();
    };
    window.addEventListener(CONSENT_CHANGED_EVENT, refresh);
    window.addEventListener('focus', refresh);
    window.addEventListener('pageshow', refresh);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.removeEventListener(CONSENT_CHANGED_EVENT, refresh);
      window.removeEventListener('focus', refresh);
      window.removeEventListener('pageshow', refresh);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [refresh]);
  return { granted, refresh };
}
