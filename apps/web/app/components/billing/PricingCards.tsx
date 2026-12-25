'use client';

import { motion } from 'framer-motion';
import { Check, Sparkles } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';

import { AnalyticsEvents, analytics, toErrorKind, type Plan } from '@/lib/analytics';
import { rememberCheckout, webProductId, type WebCheckoutFlow } from '@/lib/analytics/checkout';
import { webClientTimezone } from '@/lib/api/web-client-headers';
import type { WebOfferDto } from '@/lib/billing/offer-dto';
import { formatMinor, formatZero } from '@/lib/config/pricing';
import { TIER_LIMITS } from '@/lib/config/tier-limits';
import { trialDayAdjective } from '@/lib/config/trial';
import { DEFAULT_SHIELD_RULES_DTO, shieldPlanLine, type ShieldRulesLike } from '@/lib/streaks/shield-copy';

const PRICE_CHANGED_FALLBACK = 'Prices were updated. Reload this page to continue.';

/**
 * After a successful answer the browser is on its way to Stripe. The button stays busy for that
 * time, so a second click cannot open a second Checkout Session. If the page is still here after
 * this long (the navigation was stopped), the button works again.
 */
export const CHECKOUT_REDIRECT_GRACE_MS = 10_000;

/**
 * The trial CTA: "Start free trial — $0 today, then {price}/month after your 7-day trial. Cancel anytime."
 * `price` is the plan's live price (what the first charge after the trial will be), `zero` is
 * "nothing" in the same currency, and `trialDays` is what the server says this checkout carries.
 */
export function trialCtaCopy(params: { interval: 'month' | 'year'; price: string; zero: string; trialDays: number }): { label: string; detail: string } {
  const { interval, price, zero, trialDays } = params;
  return {
    label: 'Start free trial',
    detail: `${zero} today, then ${price}/${interval} after your ${trialDayAdjective(trialDays)} trial. Cancel anytime.`,
  };
}

/**
 * The plan rows and the checkout button of the web paywall.
 *
 * Everything shown comes from `offer` (GET /api/billing/offer): the amounts are the live Stripe
 * Prices Checkout will charge, the trial days are what a checkout started now would carry, the
 * pre-selected plan is the server's `defaultPlan`, and the struck-through "if paid monthly"
 * comparison appears only when the server sent `anchor`. No price lives in this file. Render it
 * only once the offer has arrived, so the pre-selected plan never flickers.
 *
 * Checkout echoes what was shown (`expect`); if the server's quote differs it answers
 * 409 PRICE_CHANGED, and this component shows the message and asks for a fresh offer.
 *
 * One checkout request at a time: the button is busy from the click until the request fails, or,
 * after a successful answer, until the page is left (see CHECKOUT_REDIRECT_GRACE_MS; a return from
 * Stripe through the browser's back-forward cache frees it at once).
 *
 * `flow` (docs/CONVERSION_SPRINT_SPEC.md §5.6) names a checkout that is not the plain /upgrade
 * one. It is kept with the checkout context for the return pages; the server decides the flow of
 * the Stripe session by itself, so the request is the same. `keep_pro` is a rewarded-pass holder
 * buying a plan: the server sells them monthly and annual only, so the lifetime card is not drawn.
 */
export function PricingCards({
  source = 'pricing_page',
  offer,
  onRefetch,
  onCheckoutStart,
  onCheckoutEnd,
  flow,
}: {
  source?: string;
  offer: WebOfferDto;
  /** Read the offer again (after PRICE_CHANGED, or from "Try again"). */
  onRefetch?: () => void;
  /** A checkout request is about to be sent / has been answered (the page's exit-offer rules read this). */
  onCheckoutStart?: () => void;
  onCheckoutEnd?: () => void;
  /** The flow this page sells in, when it is not the plain /upgrade one. */
  flow?: WebCheckoutFlow | undefined;
}) {
  // null until the person picks a plan: until then the server's `defaultPlan` is the selection, also
  // when the first answer was "unavailable" and the plans only arrived with a later read.
  const [picked, setPicked] = useState<Plan | null>(null);
  const [busy, setBusy] = useState(false);
  // The same fact as `busy`, readable in the same tick (two clicks can arrive before a re-render).
  const busyRef = useRef(false);
  const redirectTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const release = useCallback(() => {
    if (redirectTimer.current !== null) clearTimeout(redirectTimer.current);
    redirectTimer.current = null;
    busyRef.current = false;
    setBusy(false);
  }, []);
  useEffect(() => {
    // Back from Stripe through the back-forward cache: the page is shown again exactly as it was left.
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) release();
    };
    window.addEventListener('pageshow', onPageShow);
    return () => {
      window.removeEventListener('pageshow', onPageShow);
      if (redirectTimer.current !== null) clearTimeout(redirectTimer.current);
    };
  }, [release]);

  const { plans, currency, anchor } = offer;
  // No plans, or a currency this browser cannot print: show no figure rather than a wrong one.
  if (!plans || !currency || !formatMinor(plans.annual.amount, currency) || !formatMinor(plans.monthly.amount, currency)) {
    return (
      <div className="rounded-xl border border-glass bg-surface-raised/50 p-5 text-center" role="status" data-testid="pricing-unavailable">
        <p className="text-subhead text-fg-secondary">Pricing is unavailable right now. Please try again in a moment.</p>
        {onRefetch && (
          <button
            type="button"
            onClick={onRefetch}
            className="mt-3 min-h-11 rounded-xl border border-glass px-4 text-subhead font-semibold text-white transition hover:border-white/20"
          >
            Try again
          </button>
        )}
      </div>
    );
  }

  // Lifetime is offered only when the server quotes it, and never to a pass holder keeping Pro
  // (the server refuses that checkout).
  const lifetime = flow === 'keep_pro' ? undefined : plans.lifetime;
  // A plan that is no longer offered (lifetime after a refetch) falls back to the server default.
  const selected: Plan = picked === null || (picked === 'lifetime' && !lifetime) ? offer.defaultPlan : picked;
  const money = (amount: number) => formatMinor(amount, currency);
  const annualPrice = money(plans.annual.amount);
  const monthlyPrice = money(plans.monthly.amount);

  const selectPlan = (plan: Plan) => {
    setPicked(plan);
    analytics.track(AnalyticsEvents.paywallPlanSelected({ source, plan, product_id: webProductId(plan) }));
  };

  const startCheckout = async () => {
    const plan = selected;
    const quoted = plan === 'lifetime' ? lifetime : plans[plan];
    if (!quoted || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    let leaving = false;
    onCheckoutStart?.();
    const product_id = webProductId(plan);
    analytics.track(AnalyticsEvents.purchaseStarted({ source, plan, product_id, store: 'stripe' }));
    try {
      const timeZone = webClientTimezone();
      const res = await fetch('/api/billing/checkout', {
        method: 'POST',
        // The time zone lets Stripe's page write the trial end date in the person's own zone.
        headers: { 'Content-Type': 'application/json', ...(timeZone ? { 'x-client-timezone': timeZone } : {}) },
        // `expect` = exactly what this page showed for the plan; the server refuses anything else.
        body: JSON.stringify({ plan, expect: { amount: quoted.amount, currency, trialDays: quoted.trialDays } }),
      });
      const body = await res.json();
      if (res.status === 409) {
        analytics.track(
          AnalyticsEvents.purchaseFailed({ source, plan, product_id, store: 'stripe', error_kind: 'validation' })
        );
        if (body?.error === 'PRICE_CHANGED') {
          // The price or trial on this page is stale: say so and show what the server offers now.
          toast.info(body?.message ?? PRICE_CHANGED_FALLBACK);
          onRefetch?.();
          return;
        }
        toast.info(body?.message ?? 'You already have FitCircle Pro.');
        return;
      }
      if (!res.ok || !body?.url) {
        analytics.track(
          AnalyticsEvents.purchaseFailed({
            source,
            plan,
            product_id,
            store: 'stripe',
            error_kind: toErrorKind(null, res.ok ? 500 : res.status),
          })
        );
        toast.error('Could not start checkout — please try again.');
        return;
      }
      // The Stripe return pages read this back to report Completed / Cancelled with the source.
      rememberCheckout({ plan, source, ...(flow ? { flow } : {}) });
      window.location.assign(body.url);
      leaving = true;
    } catch (error) {
      analytics.track(
        AnalyticsEvents.purchaseFailed({ source, plan, product_id, store: 'stripe', error_kind: toErrorKind(error) })
      );
      toast.error('Could not start checkout — please try again.');
    } finally {
      onCheckoutEnd?.();
      // On the way to Stripe the button stays busy; anything else frees it now.
      if (leaving) redirectTimer.current = setTimeout(release, CHECKOUT_REDIRECT_GRACE_MS);
      else release();
    }
  };

  const selectedTrialDays = selected === 'lifetime' ? 0 : plans[selected].trialDays;
  const trialCta =
    selected !== 'lifetime' && selectedTrialDays > 0
      ? trialCtaCopy({
          interval: selected === 'annual' ? 'year' : 'month',
          price: selected === 'annual' ? annualPrice : monthlyPrice,
          zero: formatZero(currency),
          trialDays: selectedTrialDays,
        })
      : null;

  const planCard = (
    plan: Plan,
    title: string,
    price: React.ReactNode,
    caption: string,
    badges: Array<{ label: string; quiet?: boolean }> = []
  ) => {
    const isSelected = selected === plan;
    return (
      <button
        type="button"
        onClick={() => selectPlan(plan)}
        aria-pressed={isSelected}
        data-testid={`plan-${plan}`}
        className={`relative flex w-full items-center gap-3 rounded-xl border-2 p-4 text-left transition duration-200 ease-ios ${
          isSelected
            ? 'border-brand-purple bg-brand-purple/10 shadow-glow'
            : 'border-glass bg-surface-raised/50 hover:border-white/20'
        }`}
      >
        {/* iOS radio: filled check disc when selected, ring when not */}
        <span
          aria-hidden
          className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full ${
            isSelected ? 'bg-brand-purple text-white' : 'border-2 border-white/25'
          }`}
        >
          {isSelected && <Check className="h-3.5 w-3.5" strokeWidth={3} />}
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-center gap-2">
            <span className="text-headline text-white">{title}</span>
            {badges.map((badge) => (
              <span
                key={badge.label}
                className={
                  badge.quiet
                    ? 'rounded-full border border-brand-purple/60 px-2 py-0.5 text-[11px] font-bold tracking-wide text-brand-purple'
                    : 'rounded-full bg-gradient-brand px-2 py-0.5 text-[11px] font-bold tracking-wide text-white'
                }
              >
                {badge.label}
              </span>
            ))}
          </span>
          <span className="mt-0.5 block text-footnote text-fg-secondary">{caption}</span>
        </span>
        <span className="shrink-0 text-right text-headline text-white">{price}</span>
      </button>
    );
  };

  // "Best value" is a comparison, so it is computed: only when a month of annual really costs less than monthly.
  const annualBadges = [
    ...(plans.annual.perMonthAmount < plans.monthly.amount ? [{ label: 'BEST VALUE' }] : []),
    ...(anchor ? [{ label: `Save ${anchor.percent}%`, quiet: true }] : []),
  ];
  const monthlyForYear = anchor ? money(anchor.referenceAmount) : null;

  return (
    <div className="space-y-3">
      {planCard(
        'annual',
        'Annual',
        <span className="block font-bold tabular-nums">
          {anchor && monthlyForYear && (
            <>
              {/* A comparison with paying monthly, labelled as such: never a former price. */}
              <span aria-hidden="true" className="block text-footnote font-medium text-fg-tertiary" data-testid="annual-anchor">
                <s>{monthlyForYear}</s> if paid monthly
              </span>
              <span className="sr-only" data-testid="annual-anchor-spoken">
                Paying monthly for a year costs {monthlyForYear}. Annual plan: {annualPrice} a year. You save {anchor.percent} percent.
              </span>
            </>
          )}
          {annualPrice}
          <span className="text-footnote font-medium text-fg-secondary">/yr</span>
        </span>,
        plans.annual.launchDiscount
          ? `A launch discount is applied at checkout. Renews at ${annualPrice}/yr.`
          : `${money(plans.annual.perMonthAmount)}/mo, billed yearly. Renews automatically; cancel any time to stop the next renewal.`,
        annualBadges
      )}
      {planCard(
        'monthly',
        'Monthly',
        <span className="block font-bold tabular-nums">
          {monthlyPrice}
          <span className="text-footnote font-medium text-fg-secondary">/mo</span>
        </span>,
        'Billed monthly. Renews automatically; cancel any time to stop the next renewal.'
      )}
      {/* No "limited" badge and no launch-window sentence: no server enforces an end date (spec §8.6). */}
      {lifetime &&
        planCard(
          'lifetime',
          'Lifetime',
          <span className="block font-bold tabular-nums">{money(lifetime.amount)}</span>,
          'One-time payment, Pro forever.'
        )}
      <p className="text-center text-caption text-fg-tertiary" data-testid="pricing-currency">
        Prices in {currency.toUpperCase()}.
      </p>

      <motion.button
        whileTap={{ scale: 0.98 }}
        type="button"
        disabled={busy}
        onClick={startCheckout}
        data-testid="checkout-button"
        className="min-h-14 w-full rounded-xl bg-gradient-brand px-4 py-2.5 text-headline text-white shadow-glow transition hover:brightness-110 disabled:opacity-60"
      >
        {busy ? (
          'Opening checkout…'
        ) : selected === 'lifetime' ? (
          'Get Pro forever'
        ) : trialCta ? (
          <>
            <span className="block">{trialCta.label} —</span>{' '}
            <span className="block text-footnote font-medium text-white/90" data-testid="trial-cta-detail">
              {trialCta.detail}
            </span>
          </>
        ) : (
          'Continue to checkout'
        )}
      </motion.button>
      {trialCta && (
        <p className="text-center text-footnote text-fg-secondary" data-testid="trial-terms">
          Cancel anytime before the trial ends and you won&apos;t be charged.
        </p>
      )}
      <p className="text-center text-caption leading-relaxed text-fg-tertiary">
        Subscriptions renew automatically. Cancel any time in Settings → Billing to stop the next
        renewal; you keep Pro until the end of the period you&apos;ve paid for. No refunds for partial
        periods.{' '}
        <a href="/terms" className="underline">Terms</a> ·{' '}
        <a href="/privacy" className="underline">Privacy</a>
      </p>
    </div>
  );
}

/** Free vs Pro comparison rows (MONETIZATION-PLAN gating matrix). */
/**
 * Free numbers are remote config: pass the viewer's resolved limits (entitlements) when known;
 * otherwise the code defaults are shown.
 */
export function PlanComparison({
  foodAiTotal = TIER_LIMITS.free.foodAiAnalysesTotal,
  fitzyPerDay = TIER_LIMITS.free.fitzyMessagesPerDay,
  shieldRules,
}: {
  foodAiTotal?: number | null;
  fitzyPerDay?: number | null;
  /** Server `shield_rules` when the page has them; otherwise the code defaults. */
  shieldRules?: ShieldRulesLike | null;
} = {}) {
  const food = foodAiTotal ?? TIER_LIMITS.free.foodAiAnalysesTotal;
  const fitzy = fitzyPerDay ?? TIER_LIMITS.free.fitzyMessagesPerDay;
  const rows: Array<[string, string, string]> = [
    ['AI food logging', `${food} AI analyses total, then manual logging`, 'Fair-use limits'],
    ['Fitzy AI coach', fitzy > 0 ? `${fitzy} messages/day` : 'Daily focus (chat is Pro)', 'Unlimited chat (fair use) + weekly plan'],
    ['Body composition', 'Logging', 'Photo scan, trends, coach'],
    ['History & analytics', 'Last 14 days', 'Full history'],
    ['Circles', 'Join unlimited · create 2', 'Create unlimited'],
    ['Streak shields', shieldPlanLine(shieldRules ?? DEFAULT_SHIELD_RULES_DTO), 'Unlimited'],
    ['Ads', 'Shown', 'Ad-free'],
    ['Style', '—', 'Pro badge + custom share themes'],
  ];
  return (
    <div className="overflow-hidden rounded-xl border border-glass bg-surface-raised/50" data-testid="plan-comparison">
      <div>
        <div className="grid grid-cols-[1.4fr_1fr_1fr] gap-x-2 border-b border-white/[0.06] px-4 py-3 text-footnote font-semibold uppercase tracking-wide text-fg-tertiary">
          <span>Feature</span>
          <span>Free</span>
          <span className="flex items-center gap-1 text-brand-purple">
            <Sparkles className="h-3 w-3" /> Pro
          </span>
        </div>
        <div className="divide-y divide-white/[0.06] text-subhead">
          {rows.map(([feature, free, pro]) => (
            <div key={feature} className="grid grid-cols-[1.4fr_1fr_1fr] gap-x-2 px-4 py-2.5">
              <span className="font-medium text-white">{feature}</span>
              <span className="text-fg-secondary">{free}</span>
              <span className="flex items-start gap-1 text-white">
                <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-brand-purple" />
                {pro}
              </span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
