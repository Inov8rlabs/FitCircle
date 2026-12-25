'use client';

import { useEffect, useRef } from 'react';

import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import {
  useComebackOfferModal,
  type ComebackModalStatus,
  type ComebackOfferModalParams,
  type ComebackShowing,
  type ExitSaveShowing,
} from '@/hooks/useExitSaveOffer';
import type { ComebackOffer } from '@/lib/api/offers-client';
import { formatMinor, formatZero } from '@/lib/config/pricing';

/**
 * Wording of the comeback offer in the modal (docs/CONVERSION_SPRINT_SPEC.md §4.5 copy tables, as
 * used on the web by §4.8). No figure lives here: prices, the percent and the trial length come
 * from the web quote, the date from the offer.
 */
export const COMEBACK_MODAL_COPY = {
  savedPlan: {
    title: (week: number) => `Your Week ${week} plan is waiting`,
    subtitle: (day: string) => `Pick up ${day} where you left off.`,
    subtitleFallback: 'Pick up where you left off.',
  },
  trialActivity: {
    title: 'Welcome back',
    subtitle: (parts: readonly string[]) => `In your trial: ${parts.join(' · ')}.`,
    meals: (n: number) => `${n} ${n === 1 ? 'meal' : 'meals'} logged`,
    workouts: (n: number) => `${n} ${n === 1 ? 'workout' : 'workouts'} done`,
  },
  generic: { title: 'Welcome back', subtitle: 'Pro is ready when you are.' },
  deadline: (when: string) => `This price is available to you until ${when}.`,
  close: 'Not now',
  seeAllPlans: 'See all plans',
  ended: { title: 'This offer has ended', body: 'You can still go Pro at the standard price.' },
  unavailable: 'This offer is not available on this device right now.',
} as const;

/** The longest day name the subtitle repeats (the Home card's rule, lib/promos/conversion-promos.ts). */
const DAY_NAME_MAX = 40;

/** A stored label as plain text: control characters out, whitespace collapsed. */
function plainLabel(value: unknown): string {
  if (typeof value !== 'string') return '';
  return (
    value
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u001f\u007f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
  );
}

const positiveInt = (value: unknown): number | null => (typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 ? value : null);

/**
 * Title and hero line for one offer (spec §4.5): the saved plan's week and next day, the person's
 * own counts from the trial (a count of zero is left out), or the generic greeting. Facts that
 * cannot be shown read as generic; nothing is filled in here.
 */
export function comebackModalCopy(offer: Pick<ComebackOffer, 'variant' | 'hero'>): { title: string; subtitle: string } {
  const hero = offer.hero;
  if (offer.variant === 'saved_plan' && hero?.kind === 'saved_plan') {
    const week = positiveInt(hero.weekNumber);
    if (week !== null) {
      const c = COMEBACK_MODAL_COPY.savedPlan;
      const day = plainLabel(hero.nextDayName);
      return { title: c.title(week), subtitle: day && day.length <= DAY_NAME_MAX ? c.subtitle(day) : c.subtitleFallback };
    }
  }
  if (offer.variant === 'trial_activity' && hero?.kind === 'trial_activity') {
    const c = COMEBACK_MODAL_COPY.trialActivity;
    const meals = positiveInt(hero.mealsLogged);
    const workouts = positiveInt(hero.workoutsCompleted);
    const parts = [meals !== null ? c.meals(meals) : null, workouts !== null ? c.workouts(workouts) : null].filter((p): p is string => p !== null);
    if (parts.length > 0) return { title: c.title, subtitle: c.subtitle(parts) };
  }
  return COMEBACK_MODAL_COPY.generic;
}

/**
 * "{weekday}, {month} {day} at {time}" in the browser's own time zone, for the deadline sentence.
 * English names, like the sentence around them. Null when the date cannot be written.
 */
export function comebackDeadlineWhen(deadline: Date): string | null {
  if (!Number.isFinite(deadline.getTime())) return null;
  try {
    const day = new Intl.DateTimeFormat('en-US', { weekday: 'long', month: 'long', day: 'numeric' }).format(deadline);
    const time = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit' }).format(deadline);
    // Newer runtimes put a narrow no-break space before AM/PM; a plain space reads the same.
    return `${day} at ${time}`.replace(/[\u202f\u00a0]/g, ' ');
  } catch {
    return null;
  }
}

/**
 * The exit-save offer on /upgrade: a lower annual price, shown once when the person cancels the
 * annual Stripe checkout or (desktop) moves to leave the page.
 *
 * Honesty rules (docs/PAYWALL_DEFAULT_PLAN.md §6):
 *  - every figure comes from the offer payload (live Stripe Prices); nothing is typed in here;
 *  - the struck-through figure is the annual plan's price on the page behind this modal, and is
 *    labelled as such;
 *  - the billed yearly amount is the largest figure, the per-month figure is smaller and says
 *    "billed yearly";
 *  - trial words appear only when the server says this checkout carries a trial;
 *  - the offer can return after the cooldown, so nothing says it is the only chance.
 *
 * Mounted only while an offer is showing. Esc, the backdrop and the close button all equal the
 * secondary button.
 *
 * Timed mode (docs/CONVERSION_SPRINT_SPEC.md §4.8): a showing that carries `timed` is the person's
 * comeback offer. The price card, the button and the disclosure are the same; the title and the
 * line under it come from the offer (their saved plan or their trial counts, kept out of session
 * replay), the secondary button is "Not now", and a "See all plans" link leads to the normal plan
 * list. The sentence "This price is available to you until ..." is drawn only when the showing
 * carries a deadline, which the server allows per person. An offer that has ended or is not
 * available shows no figure at all, and one button to the normal plans.
 */
export function ExitSaveModal({
  showing,
  claiming,
  onClaim,
  onDismiss,
  onSeeAllPlans,
}: {
  showing: ExitSaveShowing | ComebackShowing | null;
  claiming: boolean;
  onClaim: () => void;
  onDismiss: () => void;
  /** Timed mode: "See all plans". Defaults to `onDismiss` (the plan list is the page behind the modal). */
  onSeeAllPlans?: () => void;
}) {
  const titleRef = useRef<HTMLHeadingElement>(null);
  const timed = showing && 'timed' in showing ? showing.timed : null;
  const timedState = timed?.state ?? null;
  const lastTimedState = useRef(timedState);
  useEffect(() => {
    // The offer ended or became unavailable while the modal was open: the new title is read first.
    if (lastTimedState.current !== null && timedState !== null && lastTimedState.current !== timedState) titleRef.current?.focus();
    lastTimedState.current = timedState;
  }, [timedState]);
  if (!showing) return null;

  const seeAllPlans = onSeeAllPlans ?? onDismiss;
  // Timed mode, after the offer: no price, no percent, one way on.
  if (timed && timed.state !== 'offer') {
    const ended = timed.state === 'ended';
    return (
      <Dialog
        open
        onOpenChange={(open) => {
          if (!open) onDismiss();
        }}
      >
        <DialogContent
          aria-modal="true"
          data-testid="exit-save-modal"
          data-comeback-state={timed.state}
          {...(ended ? {} : { 'aria-describedby': undefined })}
          className="max-h-[90vh] w-[calc(100%-2rem)] max-w-md gap-3 overflow-y-auto rounded-2xl border-glass"
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            titleRef.current?.focus();
          }}
        >
          <DialogTitle ref={titleRef} tabIndex={-1} className="pr-8 text-title2 text-white outline-none" data-testid="exit-save-title">
            {ended ? COMEBACK_MODAL_COPY.ended.title : COMEBACK_MODAL_COPY.unavailable}
          </DialogTitle>
          {ended && (
            <DialogDescription className="text-subhead text-fg-secondary" data-testid="exit-save-subtitle">
              {COMEBACK_MODAL_COPY.ended.body}
            </DialogDescription>
          )}
          <button
            type="button"
            onClick={seeAllPlans}
            data-testid="exit-save-see-plans"
            className="min-h-12 w-full rounded-xl bg-gradient-brand px-4 py-2.5 text-headline text-white shadow-glow transition hover:brightness-110"
          >
            {COMEBACK_MODAL_COPY.seeAllPlans}
          </button>
        </DialogContent>
      </Dialog>
    );
  }

  const { exitSave, currency } = showing;
  const trigger = 'trigger' in showing ? showing.trigger : null;
  const hero = timed ? comebackModalCopy(timed.offer) : null;
  const deadlineWhen = timed?.deadline ? comebackDeadlineWhen(timed.deadline) : null;
  const offerPrice = formatMinor(exitSave.amount, currency);
  const referencePrice = formatMinor(exitSave.referenceAmount, currency);
  const saved = formatMinor(exitSave.savedAmount, currency);
  const perMonth = formatMinor(exitSave.perMonthAmount, currency);
  const days = exitSave.trialDays;
  const trial = days > 0;
  const afterCancel = trigger === 'checkout_cancelled';

  const primaryLabel = trial ? `Start ${days}-day free trial` : `Get Pro for ${offerPrice}/year`;
  const primaryDetail = trial
    ? `${formatZero(currency)} today, then ${offerPrice}/year after your ${days}-day trial.`
    : `${offerPrice} due today`;
  const disclosure = trial
    ? `${days}-day free trial, then ${offerPrice}/year. Renews automatically every year at ${offerPrice} until you cancel. Cancel anytime in Settings → Billing; cancel before the trial ends and you won't be charged.`
    : `${offerPrice}/year, charged today. Renews automatically every year at ${offerPrice} until you cancel. Cancel anytime in Settings → Billing.`;

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onDismiss();
      }}
    >
      <DialogContent
        aria-modal="true"
        data-testid="exit-save-modal"
        {...(timed ? { 'data-comeback-state': timed.state } : {})}
        className="max-h-[90vh] w-[calc(100%-2rem)] max-w-md gap-3 overflow-y-auto rounded-2xl border-glass"
        onOpenAutoFocus={(event) => {
          // Focus lands on the title, so the offer is read before any button.
          event.preventDefault();
          titleRef.current?.focus();
        }}
      >
        <p className="flex">
          <span
            aria-hidden="true"
            data-testid="exit-save-pill"
            className="rounded-full bg-gradient-brand px-2.5 py-1 text-[11px] font-bold tracking-wide text-white"
          >
            SPECIAL OFFER · SAVE {exitSave.percent}%
          </span>
          <span className="sr-only">Special offer. Save {exitSave.percent} percent compared with the annual plan.</span>
        </p>

        {/* Timed mode: the plan's week and day and the trial counts are the person's own, kept out of session replay (spec §1.3). */}
        <DialogTitle
          ref={titleRef}
          tabIndex={-1}
          className={`pr-8 text-title2 text-white outline-none${hero ? ' amp-block' : ''}`}
          data-testid="exit-save-title"
        >
          {hero ? hero.title : afterCancel ? 'A lower annual price' : 'Before you go'}
        </DialogTitle>
        <DialogDescription className={`text-headline text-white${hero ? ' amp-block' : ''}`} data-testid="exit-save-subtitle">
          {hero ? hero.subtitle : <>FitCircle Pro for {offerPrice}/year.</>}
        </DialogDescription>
        {hero && (
          <p className="text-subhead text-white" data-testid="exit-save-offer-line">
            FitCircle Pro for {offerPrice}/year.
          </p>
        )}
        <p className="text-footnote text-fg-secondary">Scan every meal, Fitzy as your AI coach, weekly plans and no ads.</p>

        <div className="rounded-xl border border-glass bg-surface-raised/50 p-4" data-testid="exit-save-card">
          <div aria-hidden="true" className="space-y-2">
            <p className="flex items-baseline justify-between gap-3 text-subhead text-fg-secondary">
              <span>Annual plan</span>
              <s className="tabular-nums" data-testid="exit-save-reference">
                {referencePrice}/year
              </s>
            </p>
            <p className="flex items-baseline justify-between gap-3 text-white">
              <span className="text-headline">This offer</span>
              <span className="text-title1 font-bold tabular-nums" data-testid="exit-save-price">
                {offerPrice}
                <span className="text-footnote font-medium text-fg-secondary">/year</span>
              </span>
            </p>
            <p className="text-footnote font-semibold text-brand-purple" data-testid="exit-save-saving">
              You save {saved} a year
            </p>
          </div>
          <p className="sr-only">
            Annual plan: {referencePrice} a year. This offer: {offerPrice} a year. You save {saved} a year.
          </p>
          <p className="mt-1 text-footnote text-fg-secondary">
            <span aria-hidden="true" data-testid="exit-save-per-month">
              {perMonth}/mo, billed yearly
            </span>
            <span className="sr-only">
              {perMonth} a month, billed yearly as {offerPrice}.
            </span>
          </p>
        </div>

        {deadlineWhen && (
          <p className="text-footnote font-medium text-white" data-testid="exit-save-deadline">
            {COMEBACK_MODAL_COPY.deadline(deadlineWhen)}
          </p>
        )}

        <p className="text-caption leading-relaxed text-fg-secondary" data-testid="exit-save-disclosure">
          {disclosure}
        </p>

        {timed?.notice && (
          <p role="alert" className="text-footnote font-medium text-brand-orange" data-testid="exit-save-notice">
            {timed.notice}
          </p>
        )}

        <button
          type="button"
          disabled={claiming}
          onClick={onClaim}
          data-testid="exit-save-claim"
          className="min-h-14 w-full rounded-xl bg-gradient-brand px-4 py-2.5 text-headline text-white shadow-glow transition hover:brightness-110 disabled:opacity-60"
        >
          {claiming ? (
            'Opening checkout…'
          ) : (
            <>
              <span className="block">{primaryLabel}</span>{' '}
              <span className="block text-footnote font-medium text-white/90" data-testid="exit-save-claim-detail">
                {primaryDetail}
              </span>
            </>
          )}
        </button>
        <button
          type="button"
          disabled={claiming}
          onClick={onDismiss}
          data-testid="exit-save-dismiss"
          className="min-h-11 w-full rounded-xl px-4 py-2 text-subhead font-semibold text-fg-secondary transition hover:text-white disabled:opacity-60"
        >
          {timed ? COMEBACK_MODAL_COPY.close : afterCancel ? 'Back to plans' : 'No thanks'}
        </button>

        <p className="text-center text-caption text-fg-tertiary">
          {timed && (
            <>
              <button type="button" disabled={claiming} onClick={seeAllPlans} data-testid="exit-save-see-plans" className="underline disabled:opacity-60">
                {COMEBACK_MODAL_COPY.seeAllPlans}
              </button>{' '}
              ·{' '}
            </>
          )}
          <a href="/terms" className="underline">
            Terms
          </a>{' '}
          ·{' '}
          <a href="/privacy" className="underline">
            Privacy
          </a>
        </p>
      </DialogContent>
    </Dialog>
  );
}

/**
 * The comeback offer on /upgrade (docs/CONVERSION_SPRINT_SPEC.md §4.8): the modal above in timed
 * mode, driven by `useComebackOfferModal`. Render it only on a page that was opened for the offer
 * (`?source=trial_comeback`, or the cancel return of the offer's own checkout); it asks the server
 * for the person's offer. `onStatus` tells the page where the offer stands, so the pricing build's
 * exit-save modal stays closed while this one is being decided and after it was shown.
 */
export function ComebackOfferModal({ onStatus, ...params }: ComebackOfferModalParams & { onStatus?: (status: ComebackModalStatus) => void }) {
  const modal = useComebackOfferModal(params);
  const { status } = modal;
  useEffect(() => {
    onStatus?.(status);
  }, [status, onStatus]);
  return <ExitSaveModal showing={modal.showing} claiming={modal.claiming} onClaim={modal.claim} onDismiss={modal.dismiss} onSeeAllPlans={modal.seeAllPlans} />;
}
