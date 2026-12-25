'use client';

/**
 * /upgrade — the FitCircle Pro pricing page (web paywall).
 * Everything about price comes from GET /api/billing/offer (live Stripe Prices, the trial this
 * person would get, the pre-selected plan); checkout runs through Stripe (POST /api/billing/checkout);
 * entitlement lands via RevenueCat → backend webhook → profiles.
 *
 * Exit-save offer (docs/PAYWALL_DEFAULT_PLAN.md §6): shown only when the offer payload carries
 * `exitSave`, after a cancelled Stripe checkout of the annual plan or (desktop) on exit intent,
 * at most once per page load and once per cooldown. No payload key, no offer.
 *
 * Conversion sprint (docs/CONVERSION_SPRINT_SPEC.md), each part only when the server says so:
 *  - §8.2: with `clientConfig.conversion.triggerHeroes`, a headline for the gate the person came from.
 *  - §6.2: with `clientConfig.conversion.fitzyTile`, the "Tell Fitzy what changed" feature entry.
 *  - §4.8: opened for the comeback offer (`?source=trial_comeback`), the exit-save modal opens in
 *    timed mode for the person's own offer, and the exit-save triggers above stay quiet.
 *  - §8.2 and §8.3: opened from the Keep Pro banner (`?source=pass_keep_pro`), a person whose Pro
 *    comes only from the rewarded pass sees the plans instead of "You're already Pro".
 */

import { motion } from 'framer-motion';
import { BanIcon, Crown, Dumbbell, LineChart, MessageCircle, Sparkles, Users } from 'lucide-react';
import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';

import { ComebackOfferModal, ExitSaveModal } from '@/components/billing/ExitSaveModal';
import { PricingCards, PlanComparison } from '@/components/billing/PricingCards';
import { ProBadge } from '@/components/billing/ProBadge';
import { Navbar } from '@/components/layout/navbar';
import { GlassCard, Screen, ToneDisc, type Tone } from '@/components/ui/ios';
import { useEntitlements } from '@/hooks/useEntitlements';
import { useExitSaveOffer, type CheckoutActivity, type ComebackModalStatus } from '@/hooks/useExitSaveOffer';
import { useWebOffer } from '@/hooks/useWebOffer';
import { AnalyticsEvents, analytics } from '@/lib/analytics';
import { paywallSource, takeCheckout, webProductId } from '@/lib/analytics/checkout';
import { useTrackOnce } from '@/lib/analytics/react';
import { wave0Client } from '@/lib/api/wave0-client';
import type { UserCommitmentView } from '@/lib/onboarding/blueprint';
import { useAuthStore } from '@/stores/auth-store';

interface ProFeature {
  icon: typeof Sparkles;
  tone: Tone;
  title: string;
  body: string;
}

/**
 * iOS paywall feature list (PaywallView): what Pro adds, matching PlanComparison.
 * Scans are metered by a fair-use ceiling, so the entry says "Scan every meal" (spec §8.6).
 */
const PRO_FEATURES: ProFeature[] = [
  { icon: Dumbbell, tone: 'green', title: 'Guided workouts & progression', body: '1,200+ exercises, looping form demos, equipment-adapted plans and auto-progression.' },
  { icon: Sparkles, tone: 'purple', title: 'Scan every meal', body: 'Photo and voice logging plus Fitzy coach (fair-use limits apply).' },
  { icon: LineChart, tone: 'cyan', title: 'Your full history', body: 'Trends and progress beyond the free 14-day window.' },
  { icon: Users, tone: 'orange', title: 'Unlimited circles & no ads', body: 'Create unlimited circles in an ad-free FitCircle.' },
];

/** Spec §6.2: listed only while the server sends `clientConfig.conversion.fitzyTile: true`. */
const TELL_FITZY_FEATURE: ProFeature = {
  icon: MessageCircle,
  tone: 'purple',
  title: 'Tell Fitzy what changed',
  body: 'Type "hotel gym, only dumbbells, 3 days this week" and Fitzy rebuilds your plan.',
};

/**
 * Spec §8.2, web headline map: the gate the person came from names the headline. Both Fitzy gates
 * share one (which of the two a free person meets depends on live config). Used only while the
 * server sends `clientConfig.conversion.triggerHeroes: true`.
 */
const SOURCE_HEADLINES: Readonly<Record<string, string>> = {
  food_scan_limit: 'Scan every meal',
  food_ai: 'Scan every meal',
  fitzy_send: 'Ask Fitzy anything',
  fitzy_weekly_limit: 'Ask Fitzy anything',
};
/** Said only to a person who holds a rewarded pass now. */
const KEEP_PRO_HEADLINE = 'Keep Pro after your pass ends';
/** The comeback offer's greeting (spec §4.5), once the person's offer was shown on this page. */
const COMEBACK_HEADLINE = 'Welcome back';

const COMEBACK_SOURCE = 'trial_comeback';
const KEEP_PRO_SOURCE = 'pass_keep_pro';

export default function UpgradePage() {
  const { entitlements, isPro, isLoading, refresh: refreshEntitlements, conversion, keepPro } = useEntitlements();
  // Prices, trial and the pre-selected plan: one read, and the page shows only what it returns.
  const { offer, refetch } = useWebOffer();
  const userId = useAuthStore((s) => s.user?.id ?? null);
  // ?source=<placement> names the entry point (landing, streak_shield, ...).
  // Read from window (not useSearchParams) so the page needs no Suspense boundary.
  const [source, setSource] = useState<string | null>(null);
  const [commitment, setCommitment] = useState<UserCommitmentView | null>(null);
  // `plan=` of a ?checkout=cancelled return, kept because the query is stripped right away.
  // undefined = not read yet; null = this page load is not a cancel return.
  const [cancelledPlan, setCancelledPlan] = useState<string | null | undefined>(undefined);
  const checkout = useRef<CheckoutActivity>({ started: false, inFlight: false });
  // Was this page opened for the comeback offer (spec §4.8)? null = the URL is not read yet.
  const [comebackEntry, setComebackEntry] = useState<boolean | null>(null);
  const [comebackStatus, setComebackStatus] = useState<ComebackModalStatus>('pending');
  const wave0Enabled = entitlements?.clientConfig?.wave0Q5 !== false;

  // Keep Pro (spec §8.2, §8.3): Pro that comes only from the rewarded pass is not "already Pro" on
  // the page the Keep Pro banner opens. The server decides: it sends `proPass.keepPro` only for
  // pass-only Pro and only while the feature is on. Referral and complimentary Pro never match.
  const keepProSale = source === KEEP_PRO_SOURCE && isPro && entitlements?.subscription?.source === 'rewarded_pass' && keepPro != null;
  const alreadyPro = isPro && !keepProSale;
  // Trial-first (TRIAL_FIRST_SPEC §7): the trial headline only when checkout would carry it.
  // Monthly and annual carry the same trial; a Pro member is never promised one.
  const trialDays = alreadyPro ? 0 : (offer?.plans?.monthly.trialDays ?? 0);

  useEffect(() => {
    if (!wave0Enabled) return;
    wave0Client
      .getCommitment()
      .then((res) => setCommitment(res.commitment))
      .catch(() => {});
  }, [wave0Enabled]);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    let resolved = paywallSource(params.get('source'));
    let comeback = resolved === COMEBACK_SOURCE;
    let cancelled: string | null = null;
    if (params.get('checkout') === 'cancelled') {
      // Stripe cancel_url → /upgrade?checkout=cancelled&plan=<plan>. Captured before the strip below.
      cancelled = params.get('plan');
      const context = takeCheckout(cancelled);
      if (context) {
        resolved = context.source;
        // Back from the comeback offer's own checkout: the offer is shown again. A cancelled
        // checkout of a plan from the list is a normal cancel return, whatever page started it.
        comeback = context.flow === 'comeback';
        analytics.track(
          AnalyticsEvents.purchaseCancelled({
            source: context.source,
            store: 'stripe',
            plan: context.plan,
            // `annual_save` (the exit-save offer) reports plan annual with its own product id.
            product_id: webProductId(context.webPlan),
          })
        );
      }
      params.delete('checkout');
      params.delete('plan');
      const query = params.toString();
      window.history.replaceState(null, '', `${window.location.pathname}${query ? `?${query}` : ''}`);
    }
    setSource(resolved);
    // First read wins (a second run of this effect finds the query already stripped).
    setCancelledPlan((previous) => (previous === undefined ? cancelled : previous));
    setComebackEntry((previous) => (previous === null ? comeback : previous));
  }, []);

  const pricingVisible = !isLoading && entitlements?.subscriptionsEnabled === true && source !== null;
  // Server switches, read as sent: absent means off, and nothing is filled in here.
  const fitzyTile = conversion?.fitzyTile === true;
  const triggerHeroes = conversion?.triggerHeroes === true;
  useTrackOnce(source ? AnalyticsEvents.pricingViewed({ source }) : null, pricingVisible);
  useTrackOnce(
    // `fitzy_tile_shown` only when the server answered about the tile at all.
    source ? AnalyticsEvents.paywallViewed({ source, ...(conversion ? { fitzy_tile_shown: fitzyTile } : {}) }) : null,
    pricingVisible && !alreadyPro
  );

  const exitOffer = useExitSaveOffer({
    offer,
    userId,
    source,
    eligible: pricingVisible && !isPro && userId !== null,
    cancelledPlan,
    checkout,
    refetch,
    // Seam S16: the comeback offer shows the same price in the same modal. While it is being
    // decided, and once it was shown, the exit-save triggers stay quiet on this page.
    blocked: comebackEntry === true && comebackStatus !== 'none',
  });
  const onAlreadyPro = useCallback(() => {
    void refreshEntitlements();
  }, [refreshEntitlements]);

  const features = fitzyTile ? [...PRO_FEATURES, TELL_FITZY_FEATURE] : PRO_FEATURES;
  const selling = !alreadyPro;
  // Spec §8.2 and §4.8. Without the switch (or for a source with no entry) this is null and the
  // headline is today's.
  const sourceHeadline =
    comebackEntry === true && comebackStatus === 'shown' && !isPro
      ? COMEBACK_HEADLINE
      : triggerHeroes && selling && source !== null
        ? keepProSale
          ? KEEP_PRO_HEADLINE
          : (SOURCE_HEADLINES[source] ?? null)
        : null;

  // Master feature flag: the subscription surface is invisible until enabled.
  if (!isLoading && entitlements?.subscriptionsEnabled !== true) {
    return (
      <div className="min-h-screen bg-canvas bg-hero-glow">
        <Navbar />
        <Screen className="py-16 text-center">
          <ToneDisc icon={Crown} tone="yellow" size="lg" className="mx-auto" />
          <h1 className="mt-4 text-title2 text-white">FitCircle Pro is coming soon</h1>
          <p className="mt-2 text-subhead text-fg-secondary">
            Everything in FitCircle is free right now. Enjoy!
          </p>
        </Screen>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-canvas bg-hero-glow">
      <Navbar />
      <Screen className="space-y-6">
        <motion.header
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          className="pt-2 text-center"
          data-testid="paywall-header"
        >
          <p className="inline-flex items-center gap-1.5 text-footnote font-bold uppercase tracking-[0.18em] text-brand-orange">
            <Crown className="h-4 w-4" aria-hidden /> FitCircle Pro
          </p>
          <h1 className="mt-2 text-title1 text-white sm:text-large-title" data-testid="paywall-headline">
            {sourceHeadline !== null
              ? sourceHeadline
              : wave0Enabled && selling && (source === 'workout_start' || source === 'workout_plan_save' || source === 'workouts_teaser')
                ? trialDays > 0
                  ? `Start guided workouts free for ${trialDays} days`
                  : 'Start training with FitCircle Pro'
                : wave0Enabled && selling && commitment?.status === 'active'
                  ? trialDays > 0
                    ? `Start your ${commitment.durationDays}-day plan free for ${trialDays} days`
                    : `Lock in your ${commitment.durationDays}-day plan with Pro`
                  : trialDays > 0 && selling
                    ? `Try Pro free for ${trialDays} days`
                    : 'Unlock FitCircle Pro'}
          </h1>
          {trialDays > 0 && selling && (
            <p className="mt-1 text-headline text-brand-purple" data-testid="paywall-cancel-anytime">
              Cancel anytime
            </p>
          )}
          <p className="mx-auto mt-2 max-w-md text-subhead text-fg-secondary">
            AI food logging and Fitzy coaching (fair-use limits apply), your full history, and an
            ad-free FitCircle, while your circles stay free for everyone.
          </p>
        </motion.header>

        <GlassCard as="div" className="space-y-4" data-testid="paywall-features">
          {features.map((f) => (
            <div key={f.title} className="flex items-start gap-3">
              <ToneDisc icon={f.icon} tone={f.tone} size="md" />
              <div className="min-w-0">
                <p className="text-headline text-white">{f.title}</p>
                <p className="text-footnote text-fg-secondary">{f.body}</p>
              </div>
            </div>
          ))}
        </GlassCard>

        {!isLoading && alreadyPro ? (
          <GlassCard as="div" className="border-brand-yellow/30 bg-brand-yellow/10">
            <p className="flex items-center gap-2 text-headline text-white">
              You&apos;re already Pro <ProBadge />
            </p>
            <p className="mt-1 text-subhead text-fg-secondary">
              Manage your plan in{' '}
              <Link href="/settings/billing" className="font-semibold text-brand-purple hover:underline">
                Settings → Billing
              </Link>
              .
            </p>
          </GlassCard>
        ) : offer ? (
          <PricingCards
            source={source ?? 'pricing_page'}
            offer={offer}
            onRefetch={() => void refetch()}
            onCheckoutStart={() => {
              checkout.current.started = true;
              checkout.current.inFlight = true;
            }}
            onCheckoutEnd={() => {
              checkout.current.inFlight = false;
            }}
            // A pass holder buying a plan: the server sells monthly and annual only (spec §5.6).
            flow={keepProSale ? 'keep_pro' : undefined}
          />
        ) : (
          // The plans appear only once the offer has arrived, so the pre-selected plan never flickers.
          <div className="h-40 animate-pulse rounded-xl border border-glass bg-surface-raised/50" role="status" aria-label="Loading plans" data-testid="pricing-loading" />
        )}

        <section>
          <h2 className="mb-2 px-4 text-footnote font-semibold uppercase tracking-wide text-fg-tertiary">Free vs Pro</h2>
          <PlanComparison foodAiTotal={entitlements?.limits?.foodAiAnalysesTotal} fitzyPerDay={entitlements?.limits?.fitzyMessagesPerDay} />
        </section>
      </Screen>
      <ExitSaveModal showing={exitOffer.showing} claiming={exitOffer.claiming} onClaim={exitOffer.claim} onDismiss={exitOffer.dismiss} />
      {/* Mounted only on a page opened for the offer: it is what asks the server for the offer. */}
      {comebackEntry === true && (
        <ComebackOfferModal
          offer={offer}
          userId={userId}
          source={source}
          eligible={isLoading ? null : entitlements?.subscriptionsEnabled === true && !isPro}
          checkout={checkout}
          refetch={refetch}
          onAlreadyPro={onAlreadyPro}
          onStatus={setComebackStatus}
        />
      )}
    </div>
  );
}
