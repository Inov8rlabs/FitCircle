'use client';

import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react';
import { toast } from 'sonner';

import { useComebackOffer } from '@/hooks/useComebackOffer';
import { AnalyticsEvents, analytics, toErrorKind, type PaywallExitTrigger } from '@/lib/analytics';
import { rememberCheckout, webProductId } from '@/lib/analytics/checkout';
import { comebackOfferDeadline, offersClient, type ComebackOffer } from '@/lib/api/offers-client';
import { webClientTimezone } from '@/lib/api/web-client-headers';
import { claimExitSaveShowing, exitSaveCooldownKey } from '@/lib/billing/exit-save-cooldown';
import type { WebExitSaveOffer, WebOfferDto } from '@/lib/billing/offer-dto';

/** The two ways the web can show the exit-save offer. */
export type WebExitSaveTrigger = Extract<PaywallExitTrigger, 'checkout_cancelled' | 'exit_intent'>;

/** Checkout activity of this page load, shared with the plan cards. */
export interface CheckoutActivity {
  /** A checkout request was started at some point in this page load. */
  started: boolean;
  /** A checkout request is waiting for its answer right now. */
  inFlight: boolean;
}

/** One showing of the offer. Everything on it is fixed at the moment it is shown. */
export interface ExitSaveShowing {
  trigger: WebExitSaveTrigger;
  exitSave: WebExitSaveOffer;
  currency: string;
}

type ExitOfferEvent = Parameters<typeof AnalyticsEvents.paywallExitOfferViewed>[0];

const EXIT_INTENT_MIN_VISIBLE_MS = 5000;
const DESKTOP_POINTER = '(hover: hover) and (pointer: fine)';
/**
 * Shown when a claim fails with no message from the server (network error, time limit, 5xx).
 * Unlike the plan cards' toast it does not say "please try again": the showing was recorded when the
 * modal opened, so this offer does not come back before the cooldown has passed, and a message that
 * invites another try at it would not be true for this person.
 */
export const EXIT_SAVE_CHECKOUT_ERROR = 'Could not start checkout for this offer.';
/**
 * How long a claim may wait for the checkout answer. While it waits the modal cannot be closed (so
 * one showing never reports both Claimed and Dismissed); after this long it is closed through the
 * failure path, so nobody is held in the modal by a request that never answers.
 */
export const EXIT_SAVE_CLAIM_TIMEOUT_MS = 20_000;

/**
 * The exit-save offer on /upgrade (docs/PAYWALL_DEFAULT_PLAN.md §6).
 *
 * Shows the offer at most once per page load, and only when the server put `exitSave` in the offer
 * payload. Without that key nothing happens here at all: no listener, no storage read or write, no
 * event, no modal. Two triggers:
 *  - `checkout_cancelled` (any browser): the page was opened by Stripe's cancel return of the
 *    ANNUAL plan (`cancelledPlan === 'annual'`) and the payload says `triggerOnCancel`.
 *  - `exit_intent` (desktop pointer only): the pointer leaves through the top of the page at least
 *    five seconds after the plans appeared, with the tab visible and no checkout started.
 * Both respect the per-browser cooldown, which is written before the offer is drawn.
 *
 * A claim that gets no answer within EXIT_SAVE_CLAIM_TIMEOUT_MS is abandoned like any failed claim
 * (modal closed, message, Purchase Failed, fresh offer); an answer that arrives later is ignored.
 *
 * `blocked` (CONVERSION_SPRINT_SPEC §4.8, seam S16): the page was opened for the comeback offer,
 * which shows the same price in the same modal. While it is still being decided, and for the rest
 * of the page load once it was shown, this offer stays closed: neither trigger shows it, nothing
 * is read from or written to storage, and no event is sent.
 *
 * Analytics go through the consent-aware facade and carry only the tracking-plan properties.
 */
export function useExitSaveOffer(params: {
  /** null until the offer payload has arrived. */
  offer: WebOfferDto | null;
  /** The signed-in user id; unknown = never show. */
  userId: string | null | undefined;
  /** The page's paywall source; null until read from the URL. */
  source: string | null;
  /** Signed in, entitlements loaded, not Pro and the plans are on screen. */
  eligible: boolean;
  /** `plan=` of a `?checkout=cancelled` return, captured before the query was stripped. undefined = not read yet. */
  cancelledPlan: string | null | undefined;
  checkout: MutableRefObject<CheckoutActivity>;
  refetch: () => Promise<unknown>;
  /** The comeback offer has this page (pending, or shown): never show. Default false. */
  blocked?: boolean;
}): { showing: ExitSaveShowing | null; claiming: boolean; claim: () => void; dismiss: () => void } {
  const { offer, userId, source, eligible, cancelledPlan, checkout, refetch, blocked = false } = params;
  const [showing, setShowing] = useState<ExitSaveShowing | null>(null);
  const [shown, setShown] = useState(false);
  const [claiming, setClaiming] = useState(false);
  // What is on screen now, with the event properties fixed when it was shown.
  const current = useRef<{ showing: ExitSaveShowing; event: ExitOfferEvent } | null>(null);
  const shownRef = useRef(false);
  const claimingRef = useRef(false);
  const cancelHandled = useRef(false);
  const plansVisibleAt = useRef<number | null>(null);
  const claimTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // A claim still waiting when the page goes away must not act on a page that is gone.
  useEffect(
    () => () => {
      if (claimTimer.current !== null) clearTimeout(claimTimer.current);
    },
    []
  );

  const exitSave = offer?.exitSave ?? null;
  const currency = offer?.currency ?? null;
  const plansVisible = eligible && Boolean(offer?.plans);

  const present = useCallback(
    (trigger: WebExitSaveTrigger): boolean => {
      if (!exitSave || !currency || !plansVisible || !userId || !source) return false;
      if (blocked || checkout.current.inFlight || shownRef.current) return false;
      if (trigger === 'checkout_cancelled' && !exitSave.triggerOnCancel) return false;
      // Cooldown: read, check and record before anything is drawn. A showing that cannot be recorded does not happen.
      if (!claimExitSaveShowing(userId, exitSave.cooldownDays)) return false;
      shownRef.current = true;
      const trial = exitSave.trialDays > 0;
      const event: ExitOfferEvent = {
        source,
        trigger,
        exit_offering_id: webProductId('annual_save'),
        discount_percent: exitSave.percent,
        is_hard: false,
        primary_offering_id: webProductId('annual'),
        trial_eligible: trial,
        ...(trial ? { trial_days_offered: exitSave.trialDays } : {}),
      };
      const next: ExitSaveShowing = { trigger, exitSave, currency };
      current.current = { showing: next, event };
      setShown(true);
      setShowing(next);
      analytics.track(AnalyticsEvents.paywallExitOfferViewed(event));
      return true;
    },
    [exitSave, currency, plansVisible, userId, source, checkout, blocked]
  );
  const presentRef = useRef(present);
  useEffect(() => {
    presentRef.current = present;
  }, [present]);

  useEffect(() => {
    if (plansVisible && plansVisibleAt.current === null) plansVisibleAt.current = Date.now();
  }, [plansVisible]);

  // Trigger 1: back from a cancelled Stripe checkout of the annual plan. Decided once, as soon as
  // the offer payload and the person's state are known. Any other plan never opens the offer.
  useEffect(() => {
    if (cancelHandled.current || cancelledPlan === undefined) return;
    if (cancelledPlan !== 'annual') {
      cancelHandled.current = true;
      return;
    }
    if (!offer) return;
    // "Pricing unavailable" (a failed or timed-out read) is not an answer about the offer: keep the
    // decision open, so the offer that arrives with "Try again" can still open it.
    if (!offer.plans) return;
    if (!offer.exitSave) {
      cancelHandled.current = true;
      return;
    }
    if (!plansVisible || !userId) return;
    cancelHandled.current = true;
    present('checkout_cancelled');
  }, [cancelledPlan, offer, plansVisible, userId, present]);

  // Trigger 2: exit intent, desktop pointers only. The listener exists only while an offer could be shown.
  const hasExitSave = exitSave !== null;
  useEffect(() => {
    if (!hasExitSave || !plansVisible || shown) return;
    if (typeof window.matchMedia !== 'function' || !window.matchMedia(DESKTOP_POINTER).matches) return;
    const root = document.documentElement;
    const onMouseOut = (event: MouseEvent) => {
      if (event.relatedTarget !== null || event.clientY > 0) return;
      const since = plansVisibleAt.current;
      if (since === null || Date.now() - since < EXIT_INTENT_MIN_VISIBLE_MS) return;
      if (document.visibilityState !== 'visible' || checkout.current.started) return;
      presentRef.current('exit_intent');
    };
    root.addEventListener('mouseout', onMouseOut);
    return () => root.removeEventListener('mouseout', onMouseOut);
  }, [hasExitSave, plansVisible, shown, checkout]);

  const dismiss = useCallback(() => {
    const open = current.current;
    if (!open || claimingRef.current) return;
    current.current = null;
    analytics.track(AnalyticsEvents.paywallExitOfferDismissed(open.event));
    setShowing(null);
  }, []);

  const claim = useCallback(() => {
    const open = current.current;
    if (!open || claimingRef.current) return;
    claimingRef.current = true;
    setClaiming(true);
    const { exitSave: plan, currency: planCurrency } = open.showing;
    const purchase = { source: open.event.source, plan: 'annual' as const, product_id: webProductId('annual_save'), store: 'stripe' as const };
    analytics.track(AnalyticsEvents.paywallExitOfferClaimed(open.event));
    analytics.track(AnalyticsEvents.purchaseStarted(purchase));
    checkout.current.started = true;
    checkout.current.inFlight = true;

    const close = () => {
      current.current = null;
      setShowing(null);
    };
    // A refused or failed claim is not a dismissal: close, say why, and show what the server offers now.
    const fail = (errorKind: ReturnType<typeof toErrorKind>, message?: unknown) => {
      analytics.track(AnalyticsEvents.purchaseFailed({ ...purchase, error_kind: errorKind }));
      close();
      if (typeof message === 'string' && message) toast.info(message);
      else toast.error(EXIT_SAVE_CHECKOUT_ERROR);
      void refetch();
    };

    // Exactly one outcome per claim: the answer, an error, or the time limit, whichever comes first.
    let settled = false;
    const settle = () => {
      settled = true;
      if (claimTimer.current !== null) clearTimeout(claimTimer.current);
      claimTimer.current = null;
      checkout.current.inFlight = false;
      claimingRef.current = false;
      setClaiming(false);
    };
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    claimTimer.current = setTimeout(() => {
      if (settled) return;
      // No answer in time: stop waiting and give the page back. Reported as a network failure (the
      // person cancelled nothing).
      fail('network');
      settle();
      controller?.abort();
    }, EXIT_SAVE_CLAIM_TIMEOUT_MS);

    void (async () => {
      try {
        const timezone = webClientTimezone();
        const res = await fetch('/api/billing/checkout', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...(timezone ? { 'x-client-timezone': timezone } : {}) },
          body: JSON.stringify({ plan: 'annual_save', expect: { amount: plan.amount, currency: planCurrency, trialDays: plan.trialDays } }),
          ...(controller ? { signal: controller.signal } : {}),
        });
        const body = (await res.json().catch(() => null)) as { url?: unknown; message?: unknown } | null;
        // An answer after the time limit is not followed: the modal is closed and the failure reported.
        if (settled) return;
        const url = typeof body?.url === 'string' ? body.url : '';
        if (!res.ok || !url) {
          fail(res.status === 409 ? 'validation' : toErrorKind(null, res.ok ? 500 : res.status), body?.message);
          return;
        }
        // The Stripe return pages read this back to report Completed / Cancelled with the source.
        rememberCheckout({ plan: 'annual_save', source: open.event.source });
        window.location.assign(url);
        close();
      } catch (error) {
        if (!settled) fail(toErrorKind(error));
      } finally {
        if (!settled) settle();
      }
    })();
  }, [checkout, refetch]);

  return { showing, claiming, claim, dismiss };
}

// ---------------------------------------------------------------------------------------------
// The comeback offer in the same modal: "timed mode" (docs/CONVERSION_SPRINT_SPEC.md §4.8)
// ---------------------------------------------------------------------------------------------

/** What the modal shows in timed mode. */
export type ComebackModalState = 'offer' | 'ended' | 'unavailable';

/** One showing of the comeback offer. The figures are fixed at the moment it is shown. */
export interface ComebackShowing {
  timed: {
    /** `offer`: the price card. `ended` and `unavailable`: no figure, one button to the normal plans. */
    state: ComebackModalState;
    /** The offer as the server answered the first view: its variant and hero choose the wording. */
    offer: ComebackOffer;
    /** The date the "available until" sentence may name (the server sent `deadlineCopy` and `expiresAt`), or null. */
    deadline: Date | null;
    /** Shown above the button after a claim that could not be completed; null otherwise. */
    notice: string | null;
  };
  exitSave: WebExitSaveOffer;
  currency: string;
}

/**
 * Where the comeback offer stands on this page load.
 *  - `pending`: not decided yet (the offer, the web quote or the first-view call is on its way).
 *  - `none`: no comeback offer is shown here; this is the normal pricing page.
 *  - `shown`: the modal was shown, in any state. It does not open a second time on this page.
 */
export type ComebackModalStatus = 'pending' | 'none' | 'shown';

/** Spec §4.5 "Claim failed": the claim or the checkout request got no usable answer. */
export const COMEBACK_CLAIM_FAILED = 'Check your connection and try again.';

const COMEBACK_SURFACE = 'upgrade_page' as const;
const HOUR_MS = 3_600_000;
/** setTimeout cannot wait longer than this. */
const MAX_TIMER_MS = 2_147_000_000;

/**
 * Seam S16: the comeback offer shows the exit-save price, so the pricing build's browser cooldown
 * gets "shown now", whatever it held. Their modal then stays closed for the cooldown, on this page
 * load and on later ones. Same key and value format as lib/billing/exit-save-cooldown.ts (epoch
 * milliseconds under the lower-cased user id). If storage is blocked their own claim fails too.
 */
function recordExitSaveShowing(userId: string, nowMs: number = Date.now()): void {
  try {
    window.localStorage.setItem(exitSaveCooldownKey(userId), String(Math.floor(nowMs)));
  } catch {
    // private mode or blocked storage
  }
}

export interface ComebackOfferModalParams {
  /** The web quote (GET /api/billing/offer); null until it has arrived. Every figure comes from it. */
  offer: WebOfferDto | null;
  /** The signed-in user id; unknown = wait. */
  userId: string | null | undefined;
  /** The page's paywall source (`trial_comeback`); null until read from the URL. */
  source: string | null;
  /** The subscription surface is on and the person is not Pro. null = entitlements not loaded yet. */
  eligible: boolean | null;
  checkout: MutableRefObject<CheckoutActivity>;
  refetch: () => Promise<unknown>;
  /** The server answered that this person has Pro now: the page reads the entitlements again. */
  onAlreadyPro?: () => void;
}

/**
 * The comeback offer on /upgrade?source=trial_comeback (docs/CONVERSION_SPRINT_SPEC.md §4.8): the
 * exit-save modal in timed mode, opened by the person's offer instead of by an exit trigger.
 *
 * It opens at most once per page load, and only when all of these hold: the person is signed in and
 * not Pro; `useComebackOffer()` holds a live offer that is not on hold for the web; the web quote
 * has `exitSave` (no key, no offer: the page is then the normal pricing page); and the server
 * accepted the first view (`open`, which starts the offer's window). Every figure in the modal is
 * the quote's; the offer itself carries none.
 *
 *  - First view: `open`, then the `viewed` report, then Comeback Offer Viewed. The pricing build's
 *    browser cooldown is marked, so their exit-save modal does not follow (seam S16).
 *  - Button: the offer's `claim` (3 s limit), then POST /api/billing/checkout with plan `annual_save`, the
 *    figures the modal showed (`expect`) and the offer id. 410 from either call switches the modal
 *    to "This offer has ended"; 403 to "not available"; no answer or a 5xx leaves it open with
 *    "Check your connection and try again." and no redirect.
 *  - The window closing while the modal is open switches it to the ended state. The time left is
 *    measured from the server's clock at the first view, never from the device's date.
 *
 * Mount it only on a page opened for the offer: the hook underneath asks the server for the offer.
 */
export function useComebackOfferModal(params: ComebackOfferModalParams): {
  showing: ComebackShowing | null;
  claiming: boolean;
  status: ComebackModalStatus;
  claim: () => void;
  /** "Not now", Esc, the backdrop and the close button. */
  dismiss: () => void;
  /** "See all plans": closes the offer; the plan list is the page behind it. */
  seeAllPlans: () => void;
} {
  const { offer: quote, userId, source, eligible, checkout, refetch, onAlreadyPro } = params;
  const { offer: live, loading: offerLoading, open: openOffer, report } = useComebackOffer();
  const [showing, setShowing] = useState<ComebackShowing | null>(null);
  const [status, setStatus] = useState<ComebackModalStatus>('pending');
  const [claiming, setClaiming] = useState(false);

  // What is on screen now, and the source its events carry.
  const current = useRef<{ showing: ComebackShowing; source: string } | null>(null);
  const decided = useRef(false);
  const opening = useRef(false);
  const claimingRef = useRef(false);
  const alive = useRef(true);
  // The offer's window ran out (on the server's clock) while a claim was waiting for its answer.
  const windowOver = useRef(false);
  const expiryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const claimTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Answers arrive after the render that asked: they act through the newest callbacks.
  const latest = useRef({ refetch, onAlreadyPro, report });
  useEffect(() => {
    latest.current = { refetch, onAlreadyPro, report };
  });
  useEffect(() => {
    alive.current = true;
    return () => {
      // A call still waiting when the page goes away must not act on a page that is gone.
      alive.current = false;
      if (expiryTimer.current !== null) clearTimeout(expiryTimer.current);
      if (claimTimer.current !== null) clearTimeout(claimTimer.current);
    };
  }, []);

  const clearExpiry = useCallback(() => {
    if (expiryTimer.current !== null) clearTimeout(expiryTimer.current);
    expiryTimer.current = null;
  }, []);

  const patch = useCallback((change: Partial<ComebackShowing['timed']>) => {
    const open = current.current;
    if (!open) return;
    const next: ComebackShowing = { ...open.showing, timed: { ...open.showing.timed, ...change } };
    open.showing = next;
    setShowing(next);
  }, []);

  /** The offer can no longer be bought here: no figure stays on screen, and the page behind shows what the server offers now. */
  const toState = useCallback(
    (state: 'ended' | 'unavailable') => {
      if (!current.current) return;
      clearExpiry();
      patch({ state, deadline: null, notice: null });
      void latest.current.refetch();
    },
    [clearExpiry, patch]
  );

  const closeQuietly = useCallback(() => {
    clearExpiry();
    current.current = null;
    setShowing(null);
  }, [clearExpiry]);

  const present = useCallback(
    (state: ComebackModalState, offer: ComebackOffer, exitSave: WebExitSaveOffer, currency: string, serverNow: string | null) => {
      if (!source || decided.current) return;
      decided.current = true;
      // Only a date that can be written counts: the sentence and `deadline_shown` always agree.
      const named = state === 'offer' ? comebackOfferDeadline(offer) : null;
      const deadline = named !== null && Number.isFinite(named.getTime()) ? named : null;
      const next: ComebackShowing = { timed: { state, offer, deadline, notice: null }, exitSave, currency };
      current.current = { showing: next, source };
      setShowing(next);
      setStatus('shown');
      if (state !== 'offer') {
        // No price was shown, so nothing is recorded as a showing.
        void latest.current.refetch();
        return;
      }
      if (userId) recordExitSaveShowing(userId);
      // Time left on the server's clock: the end of the window minus the server's "now" of this answer.
      const leftMs = (offer.expiresAt ? Date.parse(offer.expiresAt) : Number.NaN) - (serverNow ? Date.parse(serverNow) : Number.NaN);
      void latest.current.report({ event: 'viewed', surface: COMEBACK_SURFACE });
      analytics.track(
        AnalyticsEvents.comebackOfferViewed({
          variant: offer.variant,
          surface: COMEBACK_SURFACE,
          deadline_shown: deadline !== null,
          percent_off: exitSave.percent,
          ...(Number.isFinite(leftMs) ? { hours_left: Math.max(0, Math.floor(leftMs / HOUR_MS)) } : {}),
          trial_offered: exitSave.trialDays > 0,
        })
      );
      if (Number.isFinite(leftMs)) {
        expiryTimer.current = setTimeout(
          () => {
            expiryTimer.current = null;
            if (current.current?.showing.timed.state !== 'offer') return;
            // During a claim the server's answer decides (it refuses an ended offer with 410); a
            // claim that ends without one finds the window closed.
            if (claimingRef.current) windowOver.current = true;
            else toState('ended');
          },
          Math.min(Math.max(leftMs, 0), MAX_TIMER_MS)
        );
      }
    },
    [source, userId, toState]
  );

  // The decision, made once the person's state, the offer and the web quote are known.
  useEffect(() => {
    if (decided.current || opening.current) return;
    if (eligible === null || source === null) return; // entitlements or the URL are not read yet
    const none = () => {
      decided.current = true;
      setStatus('none');
    };
    if (!eligible) {
      none();
      return;
    }
    if (!userId || offerLoading) return;
    if (!live || live.platformHold) {
      none();
      return;
    }
    // "Pricing unavailable" (a failed read) is not an answer about the offer: "Try again" may bring it.
    if (!quote || !quote.plans || !quote.currency) return;
    if (checkout.current.started) {
      none();
      return;
    }
    const exitSave = quote.exitSave;
    const currency = quote.currency;
    if (!exitSave) {
      // The server would not sell the offer price here right now. Nothing is shown in its place.
      // Reported with a reason that holds nothing back: the next visit asks again.
      void report({ event: 'unavailable', reason: 'store_unavailable', surface: COMEBACK_SURFACE });
      analytics.track(AnalyticsEvents.comebackOfferUnavailable({ reason: 'store_unavailable' }));
      none();
      return;
    }
    opening.current = true;
    void openOffer(COMEBACK_SURFACE).then((res) => {
      opening.current = false;
      if (!alive.current) return;
      if (res.ok) {
        present('offer', res.data.offer, exitSave, currency, res.data.serverNow);
      } else if (res.reason === 'expired') {
        present('ended', live, exitSave, currency, null);
      } else if (res.reason === 'unavailable') {
        present('unavailable', live, exitSave, currency, null);
      } else if (res.reason === 'already_pro') {
        none();
        latest.current.onAlreadyPro?.();
      } else if (res.reason === 'not_found') {
        none();
      }
      // No answer, or one that is not the contract: the window was not started and nothing is
      // shown. The decision stays open; the next read of the offer (on return to the tab) asks again.
    });
  }, [eligible, source, userId, offerLoading, live, quote, checkout, report, openOffer, present]);

  const close = useCallback(
    (asked: 'not_now' | 'see_all_plans') => {
      const open = current.current;
      if (!open || claimingRef.current) return;
      const { state, offer } = open.showing.timed;
      closeQuietly();
      analytics.track(
        AnalyticsEvents.comebackOfferDismissed({
          variant: offer.variant,
          surface: COMEBACK_SURFACE,
          reason: state === 'ended' ? 'expired' : state === 'unavailable' ? 'unavailable' : asked,
        })
      );
      // The server keeps dismissals of a live offer; a report about an ended one would be refused.
      if (state === 'offer') void latest.current.report({ event: 'dismissed', surface: COMEBACK_SURFACE });
    },
    [closeQuietly]
  );
  const dismiss = useCallback(() => close('not_now'), [close]);
  const seeAllPlans = useCallback(() => close('see_all_plans'), [close]);

  const claim = useCallback(() => {
    const open = current.current;
    if (!open || claimingRef.current || open.showing.timed.state !== 'offer') return;
    claimingRef.current = true;
    setClaiming(true);
    patch({ notice: null });
    checkout.current.inFlight = true;
    const { exitSave: plan, currency: planCurrency } = open.showing;
    const { offer } = open.showing.timed;
    const purchase = { source: open.source, plan: 'annual' as const, product_id: webProductId('annual_save'), store: 'stripe' as const };

    // Exactly one outcome per claim: an answer, an error, or the time limit, whichever comes first.
    let settled = false;
    const settle = () => {
      settled = true;
      if (claimTimer.current !== null) clearTimeout(claimTimer.current);
      claimTimer.current = null;
      checkout.current.inFlight = false;
      claimingRef.current = false;
      setClaiming(false);
    };

    /** The request got no usable answer: the offer stays on screen to try again, unless its window closed meanwhile. */
    const stay = (notice: string) => {
      if (windowOver.current) toState('ended');
      else patch({ notice });
    };

    void (async () => {
      // 1. The claim, right before the redirect, for the offer that is on screen (the same call the
      // hook's `claim` makes; asked by id, so the server answers even if a later read of the list
      // brought nothing). The client never throws and has its own 3 s limit.
      const claimed = await offersClient.claim(offer.id);
      if (!alive.current) return;
      if (!claimed.ok) {
        settle();
        if (claimed.reason === 'expired' || claimed.reason === 'not_found') toState('ended');
        else if (claimed.reason === 'unavailable') toState('unavailable');
        else if (claimed.reason === 'already_pro') {
          closeQuietly();
          latest.current.onAlreadyPro?.();
        } else stay(COMEBACK_CLAIM_FAILED); // no answer or a 5xx: no checkout is started
        return;
      }
      analytics.track(AnalyticsEvents.comebackOfferClaimed({ variant: offer.variant, surface: COMEBACK_SURFACE, trial_offered: plan.trialDays > 0 }));
      analytics.track(AnalyticsEvents.purchaseStarted(purchase));
      checkout.current.started = true;

      // 2. Checkout for the offer price, with the offer id. The server sells it only while the offer is open.
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      claimTimer.current = setTimeout(() => {
        if (settled) return;
        analytics.track(AnalyticsEvents.purchaseFailed({ ...purchase, error_kind: 'network' }));
        settle();
        stay(COMEBACK_CLAIM_FAILED);
        controller?.abort();
      }, EXIT_SAVE_CLAIM_TIMEOUT_MS);
      try {
        const timezone = webClientTimezone();
        const res = await fetch('/api/billing/checkout', {
          method: 'POST',
          // The time zone lets Stripe's page write the trial end date in the person's own zone.
          headers: { 'Content-Type': 'application/json', ...(timezone ? { 'x-client-timezone': timezone } : {}) },
          body: JSON.stringify({
            plan: 'annual_save',
            expect: { amount: plan.amount, currency: planCurrency, trialDays: plan.trialDays },
            offerId: offer.id,
          }),
          ...(controller ? { signal: controller.signal } : {}),
        });
        const body = (await res.json().catch(() => null)) as { url?: unknown; error?: unknown; message?: unknown } | null;
        // An answer after the time limit is not followed.
        if (settled || !alive.current) return;
        const url = typeof body?.url === 'string' ? body.url : '';
        if (res.ok && url) {
          // The Stripe return pages read this back to report Completed / Cancelled with the source.
          rememberCheckout({ plan: 'annual_save', source: open.source, flow: 'comeback' });
          window.location.assign(url);
          closeQuietly();
          return;
        }
        const status = res.ok ? 500 : res.status;
        const message = typeof body?.message === 'string' && body.message ? body.message : null;
        analytics.track(AnalyticsEvents.purchaseFailed({ ...purchase, error_kind: status === 409 ? 'validation' : toErrorKind(null, status) }));
        if (status === 410) toState('ended');
        else if (status === 403) toState('unavailable');
        else if (status >= 500) {
          // The offer is still the person's: the modal stays, with the server's own words when it sent any.
          stay(message ?? COMEBACK_CLAIM_FAILED);
        } else {
          // 409 (the price changed, or the person is subscribed already) and any other refusal:
          // the figures on screen are not what the server would charge. Close and show what it offers now.
          closeQuietly();
          if (message) toast.info(message);
          else toast.error(EXIT_SAVE_CHECKOUT_ERROR);
          void latest.current.refetch();
          if (status === 409 && body?.error !== 'PRICE_CHANGED' && body?.error !== 'CHECKOUT_PROCESSING') latest.current.onAlreadyPro?.();
        }
      } catch (error) {
        if (!settled && alive.current) {
          analytics.track(AnalyticsEvents.purchaseFailed({ ...purchase, error_kind: toErrorKind(error) }));
          stay(COMEBACK_CLAIM_FAILED);
        }
      } finally {
        if (!settled) settle();
      }
    })();
  }, [checkout, patch, toState, closeQuietly]);

  return { showing, claiming, status, claim, dismiss, seeAllPlans };
}
