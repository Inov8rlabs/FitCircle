'use client';

/**
 * "Something changed" on the web Workouts hub (docs/WORKOUTS_SPEC.md §3.13, §8.10): the person tells
 * Fitzy what is different (a new gym, new equipment, fewer days) and gets their plan rebuilt for it.
 *
 * Three steps in one dialog: compose → working → result. Nothing is saved until the person chooses
 * "Use this plan"; that also saves the listed `profile_changes` to their training profile.
 *
 * `useFitzyPlanUpdate` holds the flow in the hub, so a request that is still running (it can take a
 * minute or two) and a plan that is waiting for an answer both survive closing the dialog.
 *
 * Privacy: the message and what changed never go to analytics. The one event sent carries only the
 * outcome and a count.
 */
import { AlertTriangle, Lock, Settings2, Sparkles } from 'lucide-react';
import Link from 'next/link';
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { toast } from 'sonner';

import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { useAiConsent } from '@/hooks/useAiConsent';
import { AnalyticsEvents, analytics, type WorkoutFitzyPlanRequestedOutcome } from '@/lib/analytics';
import { WorkoutApiError, WorkoutPremiumError, workoutsClient } from '@/lib/api/workouts-client';
import { FITZY_REQUEST_MAX_CHARS, type FitzyPlanResponse, type Plan, type PlanDraftExercise, type WorkoutPaywall } from '@/lib/workouts/types';

import { prefersReducedMotion } from './motion';

/** Quick starts: each fills the message box and leaves it editable. */
export const FITZY_UPDATE_QUICK_STARTS = [
  'I joined a gym',
  'I got new equipment',
  'I can train fewer days',
  'I need shorter sessions',
  'I train at home now',
] as const;

/** The counter appears once the message is this close to the limit. */
const COUNTER_FROM = FITZY_REQUEST_MAX_CHARS - 100;

const PRIVACY_SETTINGS_PATH = '/settings/privacy';

export const FITZY_UPDATE_COPY = {
  consent: 'Fitzy needs AI features turned on before it can rebuild your plan. You can turn them on in your privacy settings.',
  profile: 'Fitzy needs your training days and session length first. Add them to your training profile, then tell Fitzy again.',
  limit: "You've reached today's limit for new Fitzy plans. Try again tomorrow.",
  unavailable: "Fitzy couldn't rebuild your plan right now. Try again in a bit.",
  network: "We couldn't reach FitCircle. Check your connection and try again.",
  timeout: 'Rebuilding took longer than expected, so we stopped waiting. Try again in a bit.',
  signedOut: "You've been signed out. Sign in again, then tell Fitzy what's changed.",
  invalid: `Fitzy couldn't read that message. Keep it to ${FITZY_REQUEST_MAX_CHARS} characters or fewer and try again.`,
  acceptFailed: "We couldn't save this plan. Try again in a moment.",
  acceptGone: "This plan is no longer waiting for an answer. Choose Not now, then tell Fitzy again if you'd still like a new one.",
  acceptStale: 'This plan no longer fits your training profile. Choose Not now, then tell Fitzy again for a fresh one.',
  readyToast: 'Your new plan from Fitzy is ready to review.',
} as const;

type SubmitFailureKind = 'consent' | 'profile' | 'limit' | 'unavailable' | 'network' | 'timeout' | 'signedOut' | 'invalid';

export interface FitzySubmitFailure {
  kind: SubmitFailureKind;
  message: string;
}

export interface FitzyAcceptFailure {
  message: string;
  /** A Pro gate stopped the save (for example the saved-plan limit): offer the hub's paywall. */
  premium: boolean;
  paywall: WorkoutPaywall | null;
}

const submitFailure = (kind: SubmitFailureKind): FitzySubmitFailure => ({ kind, message: FITZY_UPDATE_COPY[kind] });

/**
 * Why the rebuild did not come back. An answer the server could not use (including a message Fitzy
 * could not read, which arrives as 503 AI_UNAVAILABLE) is "couldn't rebuild", never "nothing changed".
 */
export function submitFailureOf(err: unknown): FitzySubmitFailure {
  if (!(err instanceof WorkoutApiError)) return submitFailure('unavailable');
  if (err.code === 'AI_CONSENT_REQUIRED') return submitFailure('consent');
  if (err.detailCode === 'PROFILE_REQUIRED') return submitFailure('profile');
  if (err.status === 429 || err.code === 'RATE_LIMITED') return submitFailure('limit');
  if (err.code === 'NETWORK_ERROR') return submitFailure('network');
  if (err.code === 'TIMEOUT') return submitFailure('timeout');
  if (err.status === 401) return submitFailure('signedOut');
  if (err.status === 400) return submitFailure('invalid');
  return submitFailure('unavailable');
}

export function acceptFailureOf(err: unknown): FitzyAcceptFailure {
  if (err instanceof WorkoutPremiumError) {
    return { message: err.message || 'Saving this plan is part of FitCircle Pro.', premium: true, paywall: err.paywall ?? null };
  }
  const plain = (message: string): FitzyAcceptFailure => ({ message, premium: false, paywall: null });
  if (err instanceof WorkoutApiError) {
    if (err.code === 'NETWORK_ERROR' || err.code === 'TIMEOUT') return plain(FITZY_UPDATE_COPY.network);
    if (err.code === 'PROPOSAL_NOT_PENDING') return plain(FITZY_UPDATE_COPY.acceptGone);
    if (err.code === 'PLAN_INVALID' || err.code === 'PLAN_CHANGED') return plain(FITZY_UPDATE_COPY.acceptStale);
  }
  return plain(FITZY_UPDATE_COPY.acceptFailed);
}

/** "3 × 8–12" with a spoken form, from whatever the preview holds. No made-up numbers. */
export function exerciseTarget(ex: Pick<PlanDraftExercise, 'target_sets' | 'rep_min' | 'rep_max' | 'target_seconds'>): { text: string; spoken: string } | null {
  const sets = ex.target_sets;
  if (!sets || sets < 1) return null;
  const setWord = sets === 1 ? 'set' : 'sets';
  const lo = ex.rep_min ?? ex.rep_max;
  const hi = ex.rep_max ?? ex.rep_min;
  if (lo && hi) {
    return lo === hi
      ? { text: `${sets} × ${lo}`, spoken: `${sets} ${setWord} of ${lo} reps` }
      : { text: `${sets} × ${lo}–${hi}`, spoken: `${sets} ${setWord} of ${lo} to ${hi} reps` };
  }
  if (ex.target_seconds) return { text: `${sets} × ${ex.target_seconds}s`, spoken: `${sets} ${setWord} of ${ex.target_seconds} seconds` };
  return { text: `${sets} ${setWord}`, spoken: `${sets} ${setWord}` };
}

// ============================================================================
// Flow (lives in the hub)
// ============================================================================

export type FitzyPlanUpdatePhase = 'compose' | 'working' | 'result';

export interface FitzyPlanUpdateCallbacks {
  /** A Pro gate answered: the hub opens its paywall modal (with the server's paywall when there is one). */
  onPaywall: (paywall: WorkoutPaywall | null) => void;
  /** The training profile is missing days or session length: the hub opens its training-profile dialog. */
  onProfileRequired: () => void;
  /** The plan was saved and is active: the hub shows its success feedback and reloads its data. */
  onAccepted: (plan: Plan) => void;
}

export interface FitzyPlanUpdateFlow {
  open: boolean;
  phase: FitzyPlanUpdatePhase;
  draft: string;
  result: FitzyPlanResponse | null;
  submitError: FitzySubmitFailure | null;
  acceptError: FitzyAcceptFailure | null;
  accepting: boolean;
  /** The AI consent prompt (rendered by the dialog). */
  consentDialog: ReactNode;
  openDialog: () => void;
  closeDialog: () => void;
  setDraft: (text: string) => void;
  submit: () => Promise<void>;
  accept: () => Promise<void>;
  decline: () => void;
  showPaywall: (paywall: WorkoutPaywall | null) => void;
}

export function useFitzyPlanUpdate(callbacks: FitzyPlanUpdateCallbacks): FitzyPlanUpdateFlow {
  const { ensure: ensureAiConsent, invalidate: invalidateAiConsent, dialog: consentDialog } = useAiConsent();
  const [open, setOpen] = useState(false);
  const [phase, setPhase] = useState<FitzyPlanUpdatePhase>('compose');
  const [draft, setDraftState] = useState('');
  const [result, setResult] = useState<FitzyPlanResponse | null>(null);
  const [submitError, setSubmitError] = useState<FitzySubmitFailure | null>(null);
  const [acceptError, setAcceptError] = useState<FitzyAcceptFailure | null>(null);
  const [accepting, setAccepting] = useState(false);

  // The hub passes fresh closures every render; the request outlives many renders.
  const latest = useRef(callbacks);
  const openRef = useRef(open);
  useEffect(() => {
    latest.current = callbacks;
    openRef.current = open;
  });

  // Guards against a second submit / accept before React has re-rendered the disabled button.
  const submitting = useRef(false);
  const deciding = useRef(false);

  const setDraft = useCallback((text: string) => {
    setDraftState(text);
    setSubmitError(null);
  }, []);

  const reset = useCallback(() => {
    setPhase('compose');
    setDraftState('');
    setResult(null);
    setSubmitError(null);
    setAcceptError(null);
  }, []);

  const submit = useCallback(async () => {
    const message = draft.trim();
    if (!message || message.length > FITZY_REQUEST_MAX_CHARS || submitting.current) return;
    submitting.current = true;
    // Only the outcome and a count: never the message or what changed.
    const track = (outcome: WorkoutFitzyPlanRequestedOutcome, profileChanges?: number) =>
      analytics.track(AnalyticsEvents.workoutFitzyPlanRequested({ has_request: true, mode: 'update', outcome, profile_changes: profileChanges }));
    try {
      setSubmitError(null);
      // The web asks for AI consent before any AI request (docs/PRIVACY_COMPLIANCE_SPEC.md §4).
      if (!(await ensureAiConsent())) {
        setSubmitError(submitFailure('consent'));
        return;
      }
      setPhase('working');
      let response: FitzyPlanResponse;
      try {
        response = await workoutsClient.fitzyPlanUpdate(message);
        if (!response?.proposal?.id) throw new Error('No plan in the answer');
      } catch (err) {
        setPhase('compose');
        if (err instanceof WorkoutPremiumError) {
          track('paywall');
          setOpen(false);
          latest.current.onPaywall(err.paywall ?? null);
          return;
        }
        track('error');
        const failure = submitFailureOf(err);
        setSubmitError(failure);
        if (failure.kind === 'consent') invalidateAiConsent();
        if (failure.kind === 'profile') {
          setOpen(false);
          toast.message(failure.message);
          latest.current.onProfileRequired();
        } else if (!openRef.current) {
          toast.error(failure.message);
        }
        return;
      }
      track(response.fallback ? 'fallback' : 'proposal', response.proposal.profile_changes?.length ?? 0);
      setResult(response);
      setAcceptError(null);
      setPhase('result');
      if (!openRef.current) toast.success(FITZY_UPDATE_COPY.readyToast);
    } finally {
      submitting.current = false;
    }
  }, [draft, ensureAiConsent, invalidateAiConsent]);

  const accept = useCallback(async () => {
    if (!result || deciding.current) return;
    deciding.current = true;
    setAccepting(true);
    setAcceptError(null);
    try {
      const saved = await workoutsClient.acceptProposal(result.proposal.id, { activate: true });
      reset();
      setOpen(false);
      latest.current.onAccepted(saved.plan);
    } catch (err) {
      // The suggestion is still pending on the server: keep it on screen.
      setAcceptError(acceptFailureOf(err));
    } finally {
      deciding.current = false;
      setAccepting(false);
    }
  }, [reset, result]);

  const decline = useCallback(() => {
    if (!result || deciding.current) return;
    const id = result.proposal.id;
    reset();
    setOpen(false);
    // Declining changes nothing. If this call fails the suggestion simply expires on its own.
    void workoutsClient.declineProposal(id, 'not_now').catch(() => {});
  }, [reset, result]);

  const openDialog = useCallback(() => setOpen(true), []);
  const closeDialog = useCallback(() => setOpen(false), []);
  const showPaywall = useCallback((paywall: WorkoutPaywall | null) => {
    setOpen(false);
    latest.current.onPaywall(paywall);
  }, []);

  return {
    open,
    phase,
    draft,
    result,
    submitError,
    acceptError,
    accepting,
    consentDialog,
    openDialog,
    closeDialog,
    setDraft,
    submit,
    accept,
    decline,
    showPaywall,
  };
}

// ============================================================================
// Entry point (plan view)
// ============================================================================

const CARD_COPY: Record<FitzyPlanUpdatePhase, { title: string; subtitle: string; cta: string }> = {
  compose: {
    title: 'Something changed?',
    subtitle: 'New gym, new equipment or a different schedule? Tell Fitzy and it will rebuild your plan.',
    cta: 'Tell Fitzy',
  },
  working: {
    title: 'Fitzy is rebuilding your plan',
    subtitle: 'This can take a minute. Your new plan will show up here when it is ready.',
    cta: 'See progress',
  },
  result: {
    title: 'Your new plan is ready',
    subtitle: 'Take a look. Nothing changes until you choose to use it.',
    cta: 'Review plan',
  },
};

const FOCUS_RING = 'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#A78BFA]';

export function FitzyPlanUpdateCard({
  phase,
  locked,
  onOpen,
}: {
  phase: FitzyPlanUpdatePhase;
  /** Free account: the button shows a lock and the hub opens its paywall. */
  locked: boolean;
  onOpen: () => void;
}) {
  const copy = CARD_COPY[phase];
  const titleId = useId();
  return (
    <section
      aria-labelledby={titleId}
      data-testid="fitzy-plan-update-card"
      className="mt-4 flex flex-col gap-3 rounded-2xl border border-[#8B5CF6]/25 bg-[#1A2036] p-4 sm:flex-row sm:items-center sm:justify-between sm:gap-4"
    >
      <div className="flex min-w-0 items-start gap-3">
        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[#1A1640] text-[#A78BFA]">
          <Sparkles className="h-5 w-5" aria-hidden />
        </div>
        <div className="min-w-0">
          <h4 id={titleId} className="text-sm font-semibold text-[#F5F7FF]">
            {copy.title}
          </h4>
          <p className="mt-0.5 text-xs leading-relaxed text-[#AEB6CC]">{copy.subtitle}</p>
        </div>
      </div>
      <button
        type="button"
        onClick={onOpen}
        className={`flex h-11 shrink-0 items-center justify-center gap-2 rounded-2xl border border-[#8B5CF6]/60 bg-[#1A1640] px-5 text-sm font-semibold text-white transition hover:bg-[#241D57] ${FOCUS_RING}`}
      >
        {locked && <Lock className="h-4 w-4" aria-hidden />}
        <span>{copy.cta}</span>
      </button>
    </section>
  );
}

// ============================================================================
// Dialog
// ============================================================================

const PRIMARY_BUTTON = `flex h-12 w-full items-center justify-center gap-2 rounded-2xl bg-gradient-to-r from-[#7C3AED] to-[#DB2777] text-sm font-semibold text-white transition hover:opacity-95 disabled:cursor-not-allowed disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-60 ${FOCUS_RING}`;
const SECONDARY_BUTTON = `flex h-11 w-full items-center justify-center rounded-2xl border border-white/10 bg-[#1A2036] text-sm font-semibold text-[#F5F7FF] transition hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-50 ${FOCUS_RING}`;
const EYEBROW = 'text-[11px] font-semibold uppercase tracking-[0.12em] text-[#A78BFA]';
// A heading that receives focus when a step appears (so the step is announced); it is not a control.
const STEP_TITLE = 'pr-8 text-xl font-bold leading-snug focus:outline-none';

function InlineAlert({ children }: { children: ReactNode }) {
  return (
    <div role="alert" className="flex items-start gap-2.5 rounded-xl border border-[#F97316]/40 bg-[#1A2036] p-3 text-sm leading-relaxed text-[#FDBA74]">
      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[#F97316]" aria-hidden />
      <div className="min-w-0">{children}</div>
    </div>
  );
}

export function FitzyPlanUpdateDialog({ flow }: { flow: FitzyPlanUpdateFlow }) {
  const { open, phase } = flow;
  const titleRef = useRef<HTMLHeadingElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  // Compose: straight into the message box. Working / result: the step's heading, so the step is
  // announced and a long plan opens at its top instead of at the first button.
  const focusStep = useCallback(() => {
    if (phase === 'compose') textareaRef.current?.focus();
    else titleRef.current?.focus();
  }, [phase]);

  const lastPhase = useRef(phase);
  useEffect(() => {
    if (lastPhase.current === phase) return;
    lastPhase.current = phase;
    if (open) focusStep();
  }, [phase, open, focusStep]);

  return (
    <>
      <Dialog open={open} onOpenChange={(o) => (o ? flow.openDialog() : flow.closeDialog())}>
        <DialogContent
          data-testid="fitzy-plan-update-dialog"
          data-phase={phase}
          aria-busy={phase === 'working'}
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            focusStep();
          }}
          className="max-h-[90vh] overflow-y-auto border-white/[0.08] bg-[#11162A] p-5 text-[#F5F7FF] sm:max-w-lg sm:p-6"
        >
          {phase === 'compose' && <ComposeStep flow={flow} titleRef={titleRef} textareaRef={textareaRef} />}
          {phase === 'working' && <WorkingStep flow={flow} titleRef={titleRef} />}
          {phase === 'result' && flow.result && <ResultStep flow={flow} response={flow.result} titleRef={titleRef} />}
        </DialogContent>
      </Dialog>
      {flow.consentDialog}
    </>
  );
}

function ComposeStep({
  flow,
  titleRef,
  textareaRef,
}: {
  flow: FitzyPlanUpdateFlow;
  titleRef: React.RefObject<HTMLHeadingElement | null>;
  textareaRef: React.RefObject<HTMLTextAreaElement | null>;
}) {
  const fieldId = useId();
  const counterId = useId();
  const length = flow.draft.trim().length;
  const over = length > FITZY_REQUEST_MAX_CHARS;
  const showCounter = length >= COUNTER_FROM;
  const canSubmit = length > 0 && !over;

  const applyQuickStart = (text: string) => {
    const current = flow.draft.trim();
    if (!current) flow.setDraft(text);
    else if (!current.toLowerCase().includes(text.toLowerCase())) flow.setDraft(`${current}${/[.!?]$/.test(current) ? '' : '.'} ${text}`);
    const el = textareaRef.current;
    if (!el) return;
    el.focus();
    // After React has written the new value: caret at the end, ready to keep typing.
    requestAnimationFrame(() => el.setSelectionRange(el.value.length, el.value.length));
  };

  const error = flow.submitError;

  return (
    <form
      noValidate
      className="grid gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        void flow.submit();
      }}
    >
      <DialogHeader className="space-y-2 text-left">
        <DialogTitle ref={titleRef} tabIndex={-1} className={STEP_TITLE}>
          What&apos;s changed?
        </DialogTitle>
        <DialogDescription className="text-sm leading-relaxed text-[#AEB6CC]">
          Tell Fitzy in your own words and it will rebuild your plan around it. Nothing changes until you choose to use the new plan.
        </DialogDescription>
      </DialogHeader>

      <div>
        <label htmlFor={fieldId} className="text-xs font-semibold text-[#AEB6CC]">
          Your message to Fitzy
        </label>
        <textarea
          id={fieldId}
          ref={textareaRef}
          value={flow.draft}
          onChange={(e) => flow.setDraft(e.target.value)}
          rows={4}
          aria-invalid={over || undefined}
          aria-describedby={showCounter ? counterId : undefined}
          placeholder="For example: I joined a gym with a squat rack and can train four days a week now."
          className="mt-1.5 block w-full resize-none rounded-xl border border-white/10 bg-[#1A2036] px-3 py-2.5 text-sm leading-relaxed text-[#F5F7FF] placeholder:text-[#8E97AE] focus:border-[#8B5CF6] focus:outline-none focus-visible:ring-1 focus-visible:ring-[#8B5CF6]"
        />
        {showCounter && (
          <p id={counterId} className={`mt-1.5 text-right font-mono text-xs ${over ? 'text-[#FDBA74]' : 'text-[#8E97AE]'}`}>
            <span className="sr-only">{over ? 'Too long. ' : ''}Characters used: </span>
            {length} / {FITZY_REQUEST_MAX_CHARS}
          </p>
        )}
        {/* Spoken once when the message crosses the limit, not on every keystroke. */}
        <p role="status" className="sr-only">
          {over ? `Your message is over the ${FITZY_REQUEST_MAX_CHARS} character limit. Shorten it to continue.` : ''}
        </p>
      </div>

      <div role="group" aria-label="Quick starts">
        <p aria-hidden className="text-xs font-semibold text-[#AEB6CC]">
          Quick starts
        </p>
        <div className="mt-2 flex flex-wrap gap-2">
          {FITZY_UPDATE_QUICK_STARTS.map((text) => (
            <button
              key={text}
              type="button"
              onClick={() => applyQuickStart(text)}
              className={`min-h-[36px] rounded-full border border-white/10 bg-[#1A2036] px-3 py-1.5 text-left text-xs font-semibold text-[#AEB6CC] transition hover:border-[#8B5CF6]/60 hover:text-white ${FOCUS_RING}`}
            >
              {text}
            </button>
          ))}
        </div>
      </div>

      {error && (
        <InlineAlert>
          <p>{error.message}</p>
          {error.kind === 'consent' && (
            <Link
              href={PRIVACY_SETTINGS_PATH}
              target="_blank"
              rel="noreferrer"
              className="mt-1 inline-block font-semibold text-[#22D3EE] underline underline-offset-2 hover:text-white"
            >
              Open privacy settings
              <span className="sr-only"> (opens in a new tab)</span>
            </Link>
          )}
        </InlineAlert>
      )}

      <button type="submit" disabled={!canSubmit} className={PRIMARY_BUTTON}>
        <Sparkles className="h-4 w-4" aria-hidden />
        <span>Rebuild my plan</span>
      </button>
    </form>
  );
}

function WorkingStep({ flow, titleRef }: { flow: FitzyPlanUpdateFlow; titleRef: React.RefObject<HTMLHeadingElement | null> }) {
  // Read once per mount: a calm sweep, or nothing moving at all.
  const [still] = useState(() => prefersReducedMotion());
  return (
    <div className="grid gap-5 py-2 text-center" data-testid="fitzy-plan-update-working">
      <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-2xl bg-[#1A1640] text-[#A78BFA]">
        <Sparkles className={`h-6 w-6 ${still ? '' : 'motion-safe:animate-pulse'}`} aria-hidden />
      </div>
      <DialogHeader className="space-y-2 text-center sm:text-center">
        <DialogTitle ref={titleRef} tabIndex={-1} className="px-8 text-xl font-bold leading-snug focus:outline-none">
          Rebuilding your plan
        </DialogTitle>
        <DialogDescription className="text-sm leading-relaxed text-[#AEB6CC]">Fitzy is rebuilding your plan. This can take a minute.</DialogDescription>
      </DialogHeader>
      {!still && (
        <div aria-hidden data-testid="fitzy-plan-update-sweep" className="relative mx-auto h-1 w-40 overflow-hidden rounded-full bg-white/10 motion-reduce:hidden">
          <div className="absolute inset-0 -translate-x-full bg-gradient-to-r from-transparent via-[#A78BFA] to-transparent motion-safe:animate-shimmer" />
        </div>
      )}
      <p className="text-xs leading-relaxed text-[#8E97AE]">You can close this and keep browsing. Your new plan will be waiting here when it is ready.</p>
      <button type="button" onClick={flow.closeDialog} className={SECONDARY_BUTTON}>
        Keep browsing
      </button>
    </div>
  );
}

function ResultStep({
  flow,
  response,
  titleRef,
}: {
  flow: FitzyPlanUpdateFlow;
  response: FitzyPlanResponse;
  titleRef: React.RefObject<HTMLHeadingElement | null>;
}) {
  const { proposal, fallback } = response;
  const preview = proposal.preview;
  const days = preview?.days ?? [];
  // `key` is an open string (§8.10): every change is shown the same way, known key or not.
  const changes: ReadonlyArray<{ key: string; title: string; detail: string }> = proposal.profile_changes ?? [];
  const changesTitleId = useId();
  const error = flow.acceptError;

  return (
    <div className="grid gap-4">
      <DialogHeader className="space-y-1.5 text-left">
        <p className={EYEBROW}>Fitzy&apos;s new plan</p>
        <DialogTitle ref={titleRef} tabIndex={-1} className={STEP_TITLE}>
          {preview?.name || proposal.title}
        </DialogTitle>
        <DialogDescription className="text-sm leading-relaxed text-[#AEB6CC]">
          {proposal.rationale || 'Here is the plan Fitzy put together for you.'}
        </DialogDescription>
      </DialogHeader>

      {days.length > 0 && (
        <ol className="space-y-3" aria-label="Training days">
          {days.map((day) => (
            <li key={day.position} className="rounded-2xl border border-white/[0.07] bg-[#1A2036] p-3.5">
              <div className="flex items-center justify-between gap-3">
                <h3 className="min-w-0 font-semibold text-[#F5F7FF]">{day.name}</h3>
                {day.estimated_minutes > 0 && (
                  <span className="shrink-0 font-mono text-xs text-[#8E97AE]">
                    <span aria-hidden>~{day.estimated_minutes}m</span>
                    <span className="sr-only">about {day.estimated_minutes} minutes</span>
                  </span>
                )}
              </div>
              <ul className="mt-2 space-y-1.5">
                {day.exercises.map((ex) => {
                  const target = exerciseTarget(ex);
                  return (
                    <li key={ex.position} className="flex items-baseline justify-between gap-3 text-xs text-[#AEB6CC]">
                      <span className="min-w-0 break-words">{ex.exercise.name}</span>
                      {target && (
                        <span className="shrink-0 font-mono text-[#8E97AE]">
                          <span aria-hidden>{target.text}</span>
                          <span className="sr-only">{target.spoken}</span>
                        </span>
                      )}
                    </li>
                  );
                })}
              </ul>
            </li>
          ))}
        </ol>
      )}

      {fallback && (
        <p data-testid="fitzy-plan-update-fallback" className="text-xs leading-relaxed text-[#8E97AE]">
          This time Fitzy matched you with one of our proven plans that fits your schedule and equipment, rather than writing a custom one.
        </p>
      )}

      {changes.length > 0 ? (
        <section
          aria-labelledby={changesTitleId}
          data-testid="fitzy-plan-update-profile-changes"
          className="rounded-2xl border border-[#8B5CF6]/40 bg-[#1A1640] p-4"
        >
          <div className="flex items-start gap-2.5">
            <Settings2 className="mt-0.5 h-4 w-4 shrink-0 text-[#A78BFA]" aria-hidden />
            <h3 id={changesTitleId} className="text-sm font-semibold leading-snug text-[#F5F7FF]">
              Using this plan also updates your training profile
            </h3>
          </div>
          <dl className="mt-3 space-y-2.5">
            {changes.map((change, i) => (
              <div key={`${change.key}-${i}`} data-change-key={change.key}>
                <dt className="text-xs text-[#AEB6CC]">{change.title}</dt>
                <dd className="break-words text-sm font-semibold text-[#F5F7FF]">{change.detail}</dd>
              </div>
            ))}
          </dl>
        </section>
      ) : (
        <p data-testid="fitzy-plan-update-profile-unchanged" className="text-xs leading-relaxed text-[#8E97AE]">
          Your training profile stays as it is.
        </p>
      )}

      {error && (
        <InlineAlert>
          <p>{error.message}</p>
          {error.premium && (
            <button
              type="button"
              onClick={() => flow.showPaywall(error.paywall)}
              className={`mt-1 rounded font-semibold text-[#22D3EE] underline underline-offset-2 hover:text-white ${FOCUS_RING}`}
            >
              See FitCircle Pro
            </button>
          )}
        </InlineAlert>
      )}

      <div className="grid gap-2">
        {/* Busy, not `disabled`: a disabled button drops keyboard focus, and a failed save would leave it nowhere. `accept` ignores repeat presses. */}
        <button type="button" aria-disabled={flow.accepting} aria-busy={flow.accepting} onClick={() => void flow.accept()} className={PRIMARY_BUTTON}>
          {flow.accepting ? 'Saving your plan...' : 'Use this plan'}
        </button>
        <button type="button" disabled={flow.accepting} onClick={flow.decline} className={SECONDARY_BUTTON}>
          Not now
        </button>
        <p className="text-center text-xs text-[#8E97AE]">Nothing is saved until you choose Use this plan.</p>
      </div>
    </div>
  );
}
