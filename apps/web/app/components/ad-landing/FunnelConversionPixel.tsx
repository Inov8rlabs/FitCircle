'use client';

import { useEffect, useRef } from 'react';

import {
  loadOpenAiPixel,
  measureCheckoutConversion,
  newEventId,
  openAiPixelId,
  openAiTrialEvent,
  revokeOpenAiPixel,
  shouldLoadOpenAiPixel,
} from '@/lib/ad-landing/openai-pixel';
import { CONSENT_CHANGED_EVENT, readMarketingConsent, type ConsentChoice } from '@/lib/analytics';

/** localStorage key prefix of the "already reported" marker (one per checkout session). */
export const FUNNEL_CONVERSION_MARKER_PREFIX = 'fc_funnel_conv_';

/** A short, stable digest of the session id, so the marker does not keep the Stripe id itself. */
function digest(value: string): string {
  let a = 0x811c9dc5;
  let b = 5381;
  for (let i = 0; i < value.length; i += 1) {
    const c = value.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193) >>> 0;
    b = (Math.imul(b, 33) + c) >>> 0;
  }
  return `${a.toString(36)}${b.toString(36)}${value.length.toString(36)}`;
}

export function funnelConversionMarkerKey(sessionId: string): string {
  return `${FUNNEL_CONVERSION_MARKER_PREFIX}${digest(sessionId)}`;
}

/**
 * Sets the marker for this checkout session. True only when it was not set before and could be
 * stored: without storage "once per session" cannot be kept, so nothing is reported.
 */
function claimOnce(sessionId: string): boolean {
  try {
    const key = funnelConversionMarkerKey(sessionId);
    if (window.localStorage.getItem(key) !== null) return false;
    window.localStorage.setItem(key, '1');
    return window.localStorage.getItem(key) === '1';
  } catch {
    return false;
  }
}

/**
 * On /start/done: reports the configured OpenAI event once per checkout session, when the status
 * route says the checkout started a trial or a plan (docs/CONVERSION_SPRINT_SPEC.md §5.9).
 *
 * Same consent and loading rules as LandingRegistrationPixel. All of these must hold, in this
 * order, before any OpenAI script is requested:
 *   1. `state` is `trial_started` or `active` (from GET /api/billing/checkout/status only),
 *   2. the checkout session is known,
 *   3. an event name is configured in NEXT_PUBLIC_OPENAI_TRIAL_EVENT (unset is the default: the
 *      pixel script is then not loaded on this page at all),
 *   4. the visitor allowed marketing cookies, and a pixel id is configured,
 *   5. this session has not been reported from this browser (localStorage marker).
 * The call carries the event name and a fresh event id: no amount, no plan, no email, no Stripe
 * id. The page has no form field and is left by full page loads. Withdrawing marketing consent
 * here stops the pixel at once.
 */
export function FunnelConversionPixel({ sessionId, state }: { sessionId: string | null; state: string | null }) {
  /** The pixel was loaded by this component on this page. */
  const loaded = useRef(false);

  useEffect(() => {
    if (state !== 'trial_started' && state !== 'active') return;
    if (!sessionId) return;
    const eventName = openAiTrialEvent();
    if (!eventName) return;
    if (!readMarketingConsent()) return;
    const pixelId = openAiPixelId();
    if (!shouldLoadOpenAiPixel(pixelId, true)) return;
    if (!claimOnce(sessionId)) return;
    if (!loadOpenAiPixel(pixelId)) return;
    loaded.current = true;
    measureCheckoutConversion(eventName, newEventId());
  }, [sessionId, state]);

  useEffect(() => {
    const onConsent = (event: Event) => {
      const choice = (event as CustomEvent<ConsentChoice>).detail;
      if (loaded.current && choice && !choice.marketing) revokeOpenAiPixel();
    };
    window.addEventListener(CONSENT_CHANGED_EVENT, onConsent);
    return () => window.removeEventListener(CONSENT_CHANGED_EVENT, onConsent);
  }, []);

  return null;
}
