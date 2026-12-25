'use client';

import { CalendarCheck, Crown, TrendingUp, type LucideIcon } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useState } from 'react';

import { Button } from '@/components/ui/button';
import { GlassCard, ToneDisc } from '@/components/ui/ios';
import { useComebackOffer } from '@/hooks/useComebackOffer';
import { useEntitlements } from '@/hooks/useEntitlements';
import { useWebOffer } from '@/hooks/useWebOffer';
import { AnalyticsEvents } from '@/lib/analytics';
import { useTrackOnce } from '@/lib/analytics/react';
import { comebackOfferEnded, type ComebackOffer, type ComebackOfferVariant } from '@/lib/api/offers-client';

/**
 * The comeback offer's door on the web dashboard (docs/CONVERSION_SPRINT_SPEC.md §4.8).
 *
 * Shown only while `useComebackOffer()` holds a live offer AND the web quote (`useWebOffer()`) has
 * `exitSave`, i.e. the server would sell the offer price to this person right now. Title and body
 * are the Home card's (§4.7). The banner carries no price, no percent, no deadline and no
 * countdown: those are shown on /upgrade from the live Stripe prices. It does not start the
 * offer's window either; the first view is the offer screen on /upgrade.
 */

/** Spec §4.7 copy table (the same strings as lib/promos/conversion-promos.ts TRIAL_COMEBACK_COPY). */
export const COMEBACK_BANNER_COPY = {
  eyebrow: 'WELCOME BACK',
  button: 'See my offer',
  savedPlan: {
    title: (week: number, plan: string) => `Week ${week} of ${plan} is ready`,
    titleFallback: (week: number) => `Your Week ${week} plan is ready`,
    body: (day: string) => `Pick up ${day} where you left off.`,
    bodyFallback: 'Pick up where you left off.',
  },
  trialActivity: {
    title: 'Your progress is still here',
    body: (parts: readonly string[]) => `In your trial: ${parts.join(' · ')}.`,
    meals: (n: number) => `${n} ${n === 1 ? 'meal' : 'meals'} logged`,
    workouts: (n: number) => `${n} ${n === 1 ? 'workout' : 'workouts'} done`,
  },
  generic: {
    title: 'Pick up where you left off',
    body: 'Pro is ready when you are.',
  },
} as const;

export const COMEBACK_BANNER_HREF = '/upgrade?source=trial_comeback';

/** The card's text limits (lib/promos/creative.ts TEXT_LIMITS). */
const TITLE_LIMIT = 44;
const BODY_LIMIT = 120;
/** The longest day name the card repeats (lib/promos/conversion-promos.ts TRIAL_COMEBACK_DAY_NAME_MAX). */
const DAY_NAME_MAX = 40;

export interface ComebackBannerCopy {
  /** The copy that is shown. An offer whose facts cannot be shown reads as `generic`. */
  variant: ComebackOfferVariant;
  title: string;
  body: string;
}

/** A stored label as plain text: control and markup characters out, whitespace collapsed. */
function plainLabel(value: unknown): string {
  if (typeof value !== 'string') return '';
  return (
    value
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u001f\u007f<>[\]`]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
  );
}

const positiveInt = (value: unknown): number | null => (typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 ? value : null);

const GENERIC: ComebackBannerCopy = { variant: 'generic', title: COMEBACK_BANNER_COPY.generic.title, body: COMEBACK_BANNER_COPY.generic.body };

/**
 * Title and body for one offer, by the rules of the Home card (§4.7):
 *  - saved_plan: "Week {n} of {planName} is ready"; longer than the title limit: "Your Week {n} plan
 *    is ready". Body "Pick up {nextDayName} where you left off."; no day, or a day name longer than
 *    40 characters: "Pick up where you left off."
 *  - trial_activity: "In your trial: {meals} meals logged · {workouts} workouts done." A count that
 *    is zero or missing is left out.
 *  - anything else, or facts that cannot be shown: the generic text.
 */
export function comebackBannerCopy(offer: Pick<ComebackOffer, 'variant' | 'hero'>): ComebackBannerCopy {
  const hero = offer.hero;
  if (offer.variant === 'saved_plan' && hero?.kind === 'saved_plan') {
    const week = positiveInt(hero.weekNumber);
    if (week !== null) {
      const c = COMEBACK_BANNER_COPY.savedPlan;
      const plan = plainLabel(hero.planName);
      const day = plainLabel(hero.nextDayName);
      const named = plan ? c.title(week, plan) : '';
      const title = named && named.length <= TITLE_LIMIT ? named : c.titleFallback(week);
      const withDay = day && day.length <= DAY_NAME_MAX ? c.body(day) : '';
      const body = withDay && withDay.length <= BODY_LIMIT ? withDay : c.bodyFallback;
      if (title.length <= TITLE_LIMIT) return { variant: 'saved_plan', title, body };
    }
  }
  if (offer.variant === 'trial_activity' && hero?.kind === 'trial_activity') {
    const c = COMEBACK_BANNER_COPY.trialActivity;
    const meals = positiveInt(hero.mealsLogged);
    const workouts = positiveInt(hero.workoutsCompleted);
    const parts = [meals !== null ? c.meals(meals) : null, workouts !== null ? c.workouts(workouts) : null].filter((p): p is string => p !== null);
    const body = parts.length > 0 ? c.body(parts) : '';
    if (body && body.length <= BODY_LIMIT) return { variant: 'trial_activity', title: c.title, body };
  }
  return GENERIC;
}

const ICONS: Record<ComebackOfferVariant, LucideIcon> = { saved_plan: CalendarCheck, trial_activity: TrendingUp, generic: Crown };

const HOUR_MS = 3_600_000;
/** setTimeout cannot wait longer than this. */
const MAX_TIMER_MS = 2_147_000_000;
/** A timer may fire a fraction early; the check after it must already see the end. */
const TIMER_MARGIN_MS = 100;

export function ComebackOfferBanner({ className }: { className?: string }) {
  const { entitlements, isPro } = useEntitlements();
  const { offer, serverNow } = useComebackOffer();
  // The offer can end while the page is open: re-render at its end, judged on the server's clock.
  const [, setEndTick] = useState(0);
  const endsAt = offer ? (offer.status === 'open' ? offer.expiresAt : offer.openBy) : null;
  useEffect(() => {
    const now = serverNow();
    const wait = endsAt && now !== null ? Date.parse(endsAt) - now : Number.NaN;
    if (!(wait > 0)) return undefined;
    const id = window.setTimeout(() => setEndTick((t) => t + 1), Math.min(wait + TIMER_MARGIN_MS, MAX_TIMER_MS));
    return () => window.clearTimeout(id);
  }, [endsAt, serverNow]);
  const nowOnServer = serverNow();
  const ended = offer !== null && nowOnServer !== null && comebackOfferEnded(offer, nowOnServer);
  const live = offer !== null && !ended && !offer.platformHold && entitlements?.subscriptionsEnabled === true && !isPro;
  // The quote is asked only once there is an offer to show; its `exitSave` is the second lock.
  const { offer: quote } = useWebOffer(live);
  const visible = live && quote?.exitSave !== undefined;

  const copy = offer ? comebackBannerCopy(offer) : GENERIC;
  // Counts, booleans and enums only. No percent and no trial flag: the banner shows neither.
  const expiresMs = offer?.expiresAt ? Date.parse(offer.expiresAt) : Number.NaN;
  const nowMs = visible ? serverNow() : null;
  const hoursLeft = nowMs !== null && Number.isFinite(expiresMs) ? Math.max(0, Math.floor((expiresMs - nowMs) / HOUR_MS)) : undefined;
  useTrackOnce(
    visible ? AnalyticsEvents.comebackOfferViewed({ variant: copy.variant, surface: 'dashboard_banner', deadline_shown: false, hours_left: hoursLeft }) : null,
    visible,
    offer?.id ?? ''
  );

  if (!visible || !offer) return null;

  return (
    <GlassCard as="div" className={className} data-testid="comeback-offer-banner" data-variant={copy.variant}>
      <div className="flex items-start gap-3">
        <ToneDisc icon={ICONS[copy.variant]} tone="purple" />
        <div className="min-w-0 flex-1">
          <p className="text-caption font-semibold uppercase tracking-wide text-brand-purple">{COMEBACK_BANNER_COPY.eyebrow}</p>
          {/* The plan name and the trial counts are the person's own: kept out of session replay (spec §1.3). */}
          <div className="amp-block">
            <h2 className="mt-0.5 text-headline text-white">{copy.title}</h2>
            <p className="mt-0.5 text-subhead text-fg-secondary">{copy.body}</p>
          </div>
          <Button asChild size="sm" className="mt-3">
            <Link href={COMEBACK_BANNER_HREF}>{COMEBACK_BANNER_COPY.button}</Link>
          </Button>
        </div>
      </div>
    </GlassCard>
  );
}
