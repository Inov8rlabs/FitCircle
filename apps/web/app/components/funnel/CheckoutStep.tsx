'use client';

import { Check, Loader2 } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';

import { useEntitlements } from '@/hooks/useEntitlements';
import { useWebOffer } from '@/hooks/useWebOffer';
import { AnalyticsEvents, analytics } from '@/lib/analytics';
import { webClientTimezone } from '@/lib/api/web-client-headers';
import { checkoutDisclosure } from '@/lib/billing/disclosure';
import type { WebOfferDto, WebPlanOffer } from '@/lib/billing/offer-dto';
import { formatMinor } from '@/lib/config/pricing';
import {
  CHECKOUT_CARD_NOTE,
  CHECKOUT_FAILED,
  CHECKOUT_FREE_CTA,
  CHECKOUT_PAY_CTA_NO_TRIAL,
  CHECKOUT_PLANS_UNAVAILABLE,
  CHECKOUT_PRICE_CHANGED_FALLBACK,
  CHECKOUT_PROCESSING_FALLBACK,
  CHECKOUT_TITLE,
  trialCta,
} from '@/lib/funnel/copy';
import { FUNNEL_CHECKOUT_PATH, welcomeAppHref } from '@/lib/funnel/links';
import { cn } from '@/lib/utils';

import { FUNNEL_PRIMARY, FUNNEL_SECONDARY, FunnelMessage, FunnelShell, FunnelTitle } from './FunnelShell';
import { isAlreadyPro, useFunnelStepViewed, useHealthDataConsent } from './hooks';

type PaidPlan = 'annual' | 'monthly';

/**
 * After a successful answer the browser is on its way to Stripe. The button stays busy for that
 * time, so a second click cannot open a second Checkout Session; if the page is still here after
 * this long (the navigation was stopped), the button works again.
 */
export const CHECKOUT_REDIRECT_GRACE_MS = 10_000;

interface Quote extends WebPlanOffer {
  interval: 'month' | 'year';
  /** The amount as money, from the live price. */
  price: string;
}

/** The two plans the funnel sells, readable only when both amounts can be printed. Never lifetime. */
function quotesOf(offer: WebOfferDto | null): { currency: string; annual: Quote; monthly: Quote; launchDiscount: boolean } | null {
  if (!offer?.plans || !offer.currency) return null;
  const { annual, monthly } = offer.plans;
  const annualPrice = formatMinor(annual.amount, offer.currency);
  const monthlyPrice = formatMinor(monthly.amount, offer.currency);
  if (!annualPrice || !monthlyPrice) return null;
  return {
    currency: offer.currency,
    annual: { amount: annual.amount, interval: 'year', trialDays: annual.trialDays, price: annualPrice },
    monthly: { amount: monthly.amount, interval: 'month', trialDays: monthly.trialDays, price: monthlyPrice },
    launchDiscount: annual.launchDiscount === true,
  };
}

/**
 * /start/checkout: the plan choice (docs/CONVERSION_SPRINT_SPEC.md §5.5).
 *
 * - The free path is on the page in every state, as a full-width button of the same size as the
 *   pay button. "Free account, no card needed" on the ad pages stays true because of it.
 * - The paid step shows only when the server allows it (`paidStepAllowed`: both web billing
 *   switches on, the country offered, no region gate; lib/funnel/server.ts) AND the live offer has
 *   plans. Otherwise: the free path and "Plans are not available here right now."
 * - Every figure comes from GET /api/billing/offer (useWebOffer): the live Stripe Prices Checkout
 *   will charge and the trial days a checkout started now would carry. Annual is pre-selected,
 *   then monthly. No lifetime, no badge, no struck price. Trial wording and the trial button
 *   appear only when the selected plan's quote has `trialDays` above 0.
 * - The disclosure above the pay button is written by lib/billing/disclosure.ts, the same function
 *   that writes Stripe's page. Its date is in the browser's time zone and is recomputed when the
 *   tab regains focus. If it cannot be written truthfully there is no pay button.
 * - Checkout echoes what was shown (`expect`). 409 PRICE_CHANGED: the offer is read again and the
 *   route's message is shown.
 * - Already Pro: nothing to sell, on to /welcome/app. A rewarded-pass holder may check out.
 */
export function CheckoutStep({ paidStepAllowed }: { paidStepAllowed: boolean }) {
  const { entitlements, isLoading: entitlementsLoading } = useEntitlements();
  const { offer, refetch } = useWebOffer(paidStepAllowed);
  const consent = useHealthDataConsent();
  const welcomeHref = welcomeAppHref(consent.granted);
  const [picked, setPicked] = useState<PaidPlan | null>(null);
  const [now, setNow] = useState(() => new Date());
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  // The same fact as `busy`, readable in the same tick (two clicks can arrive before a re-render).
  const busyRef = useRef(false);
  const redirectTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const leftForWelcome = useRef(false);

  const alreadyPro = !entitlementsLoading && isAlreadyPro(entitlements);
  useEffect(() => {
    // Once, and only when the consent read has finished, so the link carries the right `next`.
    if (!alreadyPro || !consent.settled || leftForWelcome.current) return;
    leftForWelcome.current = true;
    window.location.replace(welcomeHref);
  }, [alreadyPro, consent.settled, welcomeHref]);

  const release = useCallback(() => {
    if (redirectTimer.current !== null) clearTimeout(redirectTimer.current);
    redirectTimer.current = null;
    busyRef.current = false;
    setBusy(false);
  }, []);

  useEffect(() => {
    // The disclosure names a date: keep it today's when the tab comes back.
    const refresh = () => {
      if (document.visibilityState !== 'hidden') setNow(new Date());
    };
    // Back from Stripe through the back-forward cache: the page is shown again exactly as it was left.
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) release();
      refresh();
    };
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('pageshow', onPageShow);
    return () => {
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('pageshow', onPageShow);
      if (redirectTimer.current !== null) clearTimeout(redirectTimer.current);
    };
  }, [release]);

  useFunnelStepViewed(entitlementsLoading || alreadyPro ? null : 'checkout');

  const quotes = paidStepAllowed ? quotesOf(offer) : null;
  const selected: PaidPlan = picked ?? 'annual';
  const quote = quotes ? quotes[selected] : null;
  const disclosure =
    quotes && quote
      ? checkoutDisclosure({
          amount: quote.amount,
          currency: quotes.currency,
          interval: quote.interval,
          trialDays: quote.trialDays,
          // Funnel sessions take no promotion code, so the amount is stated; with the launch coupon
          // attached the pricing caption stands in for the amount sentence.
          form: selected === 'annual' && quotes.launchDiscount ? 'launch_discount' : 'full',
          now,
          timeZone: webClientTimezone(),
        })
      : null;
  const trialOffered = !!quote && quote.trialDays > 0;
  const loadingOffer = paidStepAllowed && offer === null;
  const unavailable = !loadingOffer && (!quotes || !disclosure);

  const chosen = (choice: PaidPlan | 'free') =>
    analytics.track(
      AnalyticsEvents.webFunnelPlanChosen({
        choice,
        trial_offered: trialOffered,
        ...(trialOffered && quote ? { trial_days: quote.trialDays } : {}),
      })
    );

  const pay = async () => {
    if (busyRef.current || !quotes || !quote || !disclosure) return;
    busyRef.current = true;
    setBusy(true);
    setMessage(null);
    let leaving = false;
    chosen(selected);
    try {
      const timeZone = webClientTimezone();
      const res = await fetch('/api/billing/checkout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(timeZone ? { 'x-client-timezone': timeZone } : {}) },
        // `expect` = exactly what this page showed for the plan; the server refuses anything else.
        body: JSON.stringify({
          plan: selected,
          expect: { amount: quote.amount, currency: quotes.currency, trialDays: quote.trialDays },
          returnTo: 'funnel',
        }),
      });
      const body = (await res.json().catch(() => null)) as { url?: unknown; error?: unknown; message?: unknown } | null;
      const routeMessage = typeof body?.message === 'string' && body.message ? body.message : null;
      if (res.status === 409 && body?.error === 'PRICE_CHANGED') {
        // The price or trial on this page is stale: say so and show what the server offers now.
        setMessage(routeMessage ?? CHECKOUT_PRICE_CHANGED_FALLBACK);
        void refetch();
        return;
      }
      if (res.status === 409 && body?.error === 'CHECKOUT_PROCESSING') {
        // An earlier checkout of this person is paid and not confirmed yet: no second one.
        setMessage(routeMessage ?? CHECKOUT_PROCESSING_FALLBACK);
        return;
      }
      if (res.status === 409) {
        // Already subscribed (another tab, another device): nothing to sell.
        window.location.replace(welcomeHref);
        leaving = true;
        return;
      }
      if (res.status === 401) {
        window.location.assign(`/login?returnUrl=${encodeURIComponent(FUNNEL_CHECKOUT_PATH)}`);
        leaving = true;
        return;
      }
      if (!res.ok || typeof body?.url !== 'string' || !body.url) {
        setMessage(res.status === 503 && routeMessage ? routeMessage : CHECKOUT_FAILED);
        return;
      }
      window.location.assign(body.url);
      leaving = true;
    } catch {
      setMessage(CHECKOUT_FAILED);
    } finally {
      // On the way out the button stays busy; anything else frees it now.
      if (leaving) redirectTimer.current = setTimeout(release, CHECKOUT_REDIRECT_GRACE_MS);
      else release();
    }
  };

  const planRow = (plan: PaidPlan, title: string, q: Quote) => {
    const isSelected = selected === plan;
    return (
      <button
        type="button"
        onClick={() => {
          setPicked(plan);
          setMessage(null);
        }}
        aria-pressed={isSelected}
        data-testid={`funnel-plan-${plan}`}
        className={cn(
          'flex w-full items-center gap-3 rounded-xl border-2 p-4 text-left transition duration-200 ease-ios',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/60',
          isSelected ? 'border-brand-purple bg-brand-purple/10 shadow-glow' : 'border-hairline bg-surface-raised/50 hover:border-white/20'
        )}
      >
        <span
          aria-hidden
          className={cn('flex h-6 w-6 shrink-0 items-center justify-center rounded-full', isSelected ? 'bg-brand-purple text-white' : 'border-2 border-white/25')}
        >
          {isSelected && <Check className="h-4 w-4" strokeWidth={3} />}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-headline text-white">{title}</span>
          {q.trialDays > 0 && (
            <span className="mt-0.5 block text-subhead text-fg-secondary" data-testid={`funnel-plan-${plan}-trial`}>
              {q.trialDays}-day free trial
            </span>
          )}
        </span>
        <span className="shrink-0 text-right">
          <span className="block text-headline text-white" data-testid={`funnel-plan-${plan}-price`}>
            {q.price}
          </span>
          <span className="block text-footnote text-fg-secondary">every {q.interval}</span>
        </span>
      </button>
    );
  };

  return (
    <FunnelShell testId="funnel-checkout">
      <FunnelTitle testId="checkout-title">{CHECKOUT_TITLE}</FunnelTitle>

      {loadingOffer && (
        <div className="mb-6 flex justify-center" role="status" aria-label="Loading plans">
          <Loader2 className="h-7 w-7 animate-spin text-brand-purple" aria-hidden />
        </div>
      )}

      {quotes && quote && disclosure && (
        <section className="mb-6" data-testid="funnel-paid-step">
          <div className="flex flex-col gap-3">
            {planRow('annual', 'Annual', quotes.annual)}
            {planRow('monthly', 'Monthly', quotes.monthly)}
          </div>
          <p className="mt-4 text-subhead text-fg-secondary" data-testid="funnel-disclosure" data-form={disclosure.form}>
            {disclosure.text}
          </p>
          <button type="button" onClick={pay} disabled={busy} className={`${FUNNEL_PRIMARY} mt-4`} data-testid="funnel-pay">
            {busy && <Loader2 className="h-5 w-5 animate-spin" aria-hidden />}
            {trialOffered ? trialCta(quote.trialDays) : CHECKOUT_PAY_CTA_NO_TRIAL}
          </button>
          <p className="mt-3 text-footnote text-fg-secondary" data-testid="funnel-card-note">
            {CHECKOUT_CARD_NOTE}{' '}
            <a href="/terms" target="_blank" rel="noreferrer" className="font-semibold text-white underline-offset-4 hover:underline">
              Terms
            </a>{' '}
            and{' '}
            <a href="/privacy" target="_blank" rel="noreferrer" className="font-semibold text-white underline-offset-4 hover:underline">
              Privacy Policy
            </a>
            .
          </p>
        </section>
      )}

      {unavailable && (
        <FunnelMessage tone="note" testId="funnel-plans-unavailable">
          {CHECKOUT_PLANS_UNAVAILABLE}
        </FunnelMessage>
      )}
      {message && <FunnelMessage testId="funnel-checkout-message">{message}</FunnelMessage>}

      {/* The free path: on the page in every state, the same size as the pay button. */}
      <a href={welcomeHref} onClick={() => chosen('free')} className={`${FUNNEL_SECONDARY} mt-4`} data-testid="funnel-free">
        {CHECKOUT_FREE_CTA}
      </a>
    </FunnelShell>
  );
}
