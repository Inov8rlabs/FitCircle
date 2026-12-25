'use client';

import { CircleAlert, CircleCheck, Clock, Loader2, type LucideIcon } from 'lucide-react';
import { useEffect, useState } from 'react';

import { FunnelConversionPixel } from '@/components/ad-landing/FunnelConversionPixel';
import { useEntitlements } from '@/hooks/useEntitlements';
import { AnalyticsEvents, analytics, type WebFunnelCheckoutReturnedState } from '@/lib/analytics';
import { webClientTimezone } from '@/lib/api/web-client-headers';
import { CHECKOUT_FREE_CTA } from '@/lib/funnel/copy';
import { BILLING_SETTINGS_PATH, checkoutSessionId, FUNNEL_CHECKOUT_PATH, FUNNEL_DONE_PATH } from '@/lib/funnel/links';
import {
  DONE_CONFIRMING,
  DONE_FAILED,
  DONE_GET_APP,
  DONE_STILL_PROCESSING,
  DONE_TRY_AGAIN,
  doneCopy,
  isCompleted,
  readCheckoutStatus,
  type CheckoutStatus,
  type DoneCopy,
} from '@/lib/funnel/status';

import { FUNNEL_PRIMARY, FUNNEL_SECONDARY, FunnelShell } from './FunnelShell';
import { useFunnelStepViewed, useWelcomeAppHref } from './hooks';

/** The status route and the entitlements are asked this many times, this far apart (§5.7). */
export const DONE_POLL_ATTEMPTS = 15;
export const DONE_POLL_INTERVAL_MS = 2000;
/** With no session id, `none` is believed after this many answers. */
export const DONE_NONE_ATTEMPTS = 5;

/** sessionStorage: the checkout session this tab returned with (so a reload still knows it). */
export const DONE_SESSION_KEY = 'fc_funnel_session';
/** sessionStorage prefix: Web Funnel Checkout Returned was sent for this session. */
const RETURNED_MARKER_PREFIX = 'fc_funnel_returned_';

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * The checkout session Stripe returned with. It is taken out of the address bar at once and kept
 * for this tab only: the OpenAI pixel may run on this page (FunnelConversionPixel), and a pixel
 * reads the page address. Null when the page was opened without one.
 */
function takeSessionId(): string | null {
  const fromUrl = checkoutSessionId(new URLSearchParams(window.location.search).get('session_id'));
  if (fromUrl) {
    try {
      window.sessionStorage.setItem(DONE_SESSION_KEY, fromUrl);
    } catch {
      // storage blocked: the id lives in this page's state only
    }
    try {
      window.history.replaceState(null, '', FUNNEL_DONE_PATH);
    } catch {
      // the address stays as it was
    }
    return fromUrl;
  }
  try {
    return checkoutSessionId(window.sessionStorage.getItem(DONE_SESSION_KEY));
  } catch {
    return null;
  }
}

/** The status route's answer; `gone` = there is no such checkout for this account. */
async function readStatus(sessionId: string | null): Promise<CheckoutStatus | 'gone' | null> {
  const query = sessionId ? `session_id=${encodeURIComponent(sessionId)}` : 'latest=1';
  try {
    const res = await fetch(`/api/billing/checkout/status?${query}`, { cache: 'no-store', credentials: 'include' });
    if (res.status === 404 || res.status === 400) return 'gone';
    if (!res.ok) return null;
    return readCheckoutStatus(await res.json());
  } catch {
    return null;
  }
}

/** Sends Web Funnel Checkout Returned once per checkout session (the first state the page settles on). */
function reportReturned(sessionId: string | null, state: WebFunnelCheckoutReturnedState): void {
  const key = `${RETURNED_MARKER_PREFIX}${sessionId ? sessionId.slice(-12) : 'latest'}`;
  try {
    if (window.sessionStorage.getItem(key) !== null) return;
    window.sessionStorage.setItem(key, '1');
  } catch {
    // storage blocked: report (a reload may then report again)
  }
  analytics.track(AnalyticsEvents.webFunnelCheckoutReturned({ state }));
}

/**
 * /start/done: what became of the checkout (docs/CONVERSION_SPRINT_SPEC.md §5.7).
 *
 * The only source is GET /api/billing/checkout/status, asked up to 15 times, 2 s apart, together
 * with /api/entitlements (so the rest of the web sees Pro as soon as it is there). The page shows
 * exactly one of the route's strict states:
 *   trial_started / active  the checkout completed (the webhook stored it); amounts and dates are
 *                           the route's, and a field it left out is never replaced
 *   failed                  Stripe says the session expired or was never paid: "You were not charged"
 *   processing              anything else; after the last attempt the page says it is still confirming
 * No form field, and every link is a plain <a> (a full page load): FunnelConversionPixel may run here.
 */
export function DoneStep() {
  const { refresh } = useEntitlements();
  const welcomeHref = useWelcomeAppHref();
  /** undefined until the address has been read. */
  const [sessionId, setSessionId] = useState<string | null | undefined>(undefined);
  const [status, setStatus] = useState<CheckoutStatus | null>(null);
  const [slow, setSlow] = useState(false);

  useEffect(() => {
    setSessionId(takeSessionId());
  }, []);

  useEffect(() => {
    if (sessionId === undefined) return;
    let cancelled = false;
    const poll = async () => {
      let settled: CheckoutStatus | null = null;
      let premium = false;
      for (let attempt = 0; attempt < DONE_POLL_ATTEMPTS && !cancelled; attempt += 1) {
        if (attempt > 0) await sleep(DONE_POLL_INTERVAL_MS);
        if (cancelled) return;
        if (!settled) {
          const next = await readStatus(sessionId);
          if (cancelled) return;
          // Without a session id `none` may only mean that the webhook is late: ask a few more
          // times before the plan choice is shown to someone who may have paid.
          if (next !== 'gone' && next?.state === 'none' && attempt < DONE_NONE_ATTEMPTS - 1) continue;
          if (next === 'gone' || next?.state === 'none') {
            // No checkout of this account to report on: back to the plan choice.
            window.location.replace(FUNNEL_CHECKOUT_PATH);
            return;
          }
          if (next && next.state !== 'processing') {
            settled = next;
            setStatus(next);
            if (next.state === 'trial_started' || next.state === 'active' || next.state === 'failed') reportReturned(sessionId, next.state);
          }
        }
        if (settled?.state === 'failed') return;
        if (!premium) {
          const entitlements = await refresh();
          premium = entitlements?.tier === 'premium';
        }
        if (settled && premium) return;
      }
      if (cancelled || settled) return;
      await sleep(DONE_POLL_INTERVAL_MS);
      if (cancelled) return;
      setSlow(true);
      reportReturned(sessionId, 'processing');
    };
    void poll();
    return () => {
      cancelled = true;
    };
  }, [sessionId, refresh]);

  useFunnelStepViewed(sessionId === undefined ? null : 'done');

  const completed = isCompleted(status);
  const failed = status?.state === 'failed';
  let copy: DoneCopy = slow ? DONE_STILL_PROCESSING : DONE_CONFIRMING;
  let Icon: LucideIcon = slow ? Clock : Loader2;
  let tone = 'bg-brand-purple/15 text-brand-purple';
  if (isCompleted(status)) {
    copy = doneCopy(status, { timeZone: webClientTimezone() });
    Icon = CircleCheck;
    tone = 'bg-brand-green/20 text-brand-green';
  } else if (failed) {
    copy = DONE_FAILED;
    Icon = CircleAlert;
    tone = 'bg-brand-orange/15 text-brand-orange';
  }
  const confirming = !completed && !failed && !slow;
  const view = isCompleted(status) ? status.state : failed ? 'failed' : slow ? 'processing' : 'confirming';

  return (
    <FunnelShell testId="funnel-done">
      <FunnelConversionPixel sessionId={sessionId ?? null} state={status?.state ?? null} />
      <div className="flex flex-col items-center text-center" data-testid="done-view" data-state={view}>
        <span className={`flex h-16 w-16 items-center justify-center rounded-full ${tone}`}>
          <Icon className={`h-9 w-9 ${confirming ? 'animate-spin' : ''}`} aria-hidden />
        </span>
        <h1 className="mt-5 text-title1 text-white" data-testid="done-title" aria-live="polite">
          {copy.title}
        </h1>
        {/* Amounts and dates of the person's own plan: kept out of session replay. */}
        <p className="amp-block mt-2 text-body text-fg-secondary" data-testid="done-body">
          {copy.body}
        </p>

        {failed ? (
          <div className="mt-8 grid w-full gap-3">
            {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- a full page load on purpose: the pixel may run here */}
            <a href={FUNNEL_CHECKOUT_PATH} className={FUNNEL_PRIMARY} data-testid="done-try-again">
              {DONE_TRY_AGAIN}
            </a>
            <a href={welcomeHref} className={FUNNEL_SECONDARY} data-testid="done-free">
              {CHECKOUT_FREE_CTA}
            </a>
          </div>
        ) : (
          !confirming && (
            <div className="mt-8 w-full">
              <a href={welcomeHref} className={FUNNEL_PRIMARY} data-testid="done-get-app">
                {DONE_GET_APP}
              </a>
              {completed && (
                <p className="mt-4 text-subhead">
                  {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- a full page load on purpose: the pixel may run here */}
                  <a href={BILLING_SETTINGS_PATH} className="font-semibold text-fg-secondary underline-offset-4 hover:text-white hover:underline" data-testid="done-billing">
                    Billing settings
                  </a>
                </p>
              )}
            </div>
          )
        )}
      </div>
    </FunnelShell>
  );
}
