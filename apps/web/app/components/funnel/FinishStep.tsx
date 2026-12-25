'use client';

import { ArrowRight, Loader2 } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';

import { CONSENT_COPY } from '@/components/privacy/ConsentDialog';
import { useEntitlements } from '@/hooks/useEntitlements';
import { consentClient } from '@/lib/api/consent-client';
import { wave0Client } from '@/lib/api/wave0-client';
import {
  funnelPlan,
  FUNNEL_SEX,
  planAnswers,
  readFunnelDraft,
  updateFunnelDraft,
  type FunnelBody,
  type FunnelDays,
  type FunnelEquipment,
  type FunnelGoal,
  type FunnelPlanAnswers,
} from '@/lib/funnel/answers';
import { BODY_FIELD_MESSAGES, BODY_FIELD_MISSING, defaultUnits, EMPTY_BODY_FORM, parseBodyForm, type BodyFormValues, type UnitSystem } from '@/lib/funnel/body';
import {
  FINISH_CONSENT_AGREE,
  FINISH_CONSENT_NOT_NOW,
  FINISH_CONSENT_UNCHECKED,
  FINISH_CONTINUE,
  FINISH_DETAILS_BODY,
  FINISH_DETAILS_SAVE,
  FINISH_DETAILS_SKIP,
  FINISH_DETAILS_TITLE,
  FINISH_LOST_ANSWERS,
  FINISH_SAVED_TITLE,
  LOCKED_HINT_AFTER_SIGNUP,
  QUIZ_DAYS,
  QUIZ_EQUIPMENT,
  QUIZ_GOAL,
  REVEAL_TITLE,
  SEX_LABELS,
  type QuizQuestion,
} from '@/lib/funnel/copy';
import { FUNNEL_CHECKOUT_PATH, welcomeAppHref } from '@/lib/funnel/links';
import { answersFromCommitment, saveBodyDetails, saveFunnelCommitment } from '@/lib/funnel/save';
import { cn } from '@/lib/utils';

import { BlueprintRows } from './BlueprintRows';
import { FUNNEL_CARD, FUNNEL_PRIMARY, FUNNEL_SECONDARY, FunnelMessage, FunnelShell, FunnelTitle } from './FunnelShell';
import { isAlreadyPro, useFunnelStepViewed, useHealthDataConsent } from './hooks';

type Stage =
  /** Reading the consent state and the entitlements. */
  | 'loading'
  /** Asking for the health-data consent. Nothing has been saved. */
  | 'consent'
  /** The quiz answers are not on this device: questions 1, 3 and 4 again. */
  | 'answers'
  /** Saving the commitment. */
  | 'saving'
  | 'save_failed'
  /** The optional height, weight and sex. */
  | 'details'
  /** Body details saved: the Blueprint with the person's own targets. */
  | 'personal';

const INPUT =
  'h-12 w-full rounded-xl border border-hairline bg-surface-raised px-3 text-body text-white placeholder:text-fg-tertiary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-purple';

function Choice<V extends string | number>({
  question,
  value,
  onChange,
  name,
}: {
  question: QuizQuestion<V>;
  value: V | null;
  onChange: (value: V) => void;
  name: string;
}) {
  return (
    <fieldset className="mt-5">
      <legend className="text-headline text-white">{question.title}</legend>
      <div className="mt-3 flex flex-wrap gap-2">
        {question.options.map((option) => (
          <button
            key={String(option.value)}
            type="button"
            aria-pressed={value === option.value}
            onClick={() => onChange(option.value)}
            data-testid={`finish-${name}-${option.value}`}
            className={cn(
              'min-h-11 rounded-xl border-2 px-4 text-subhead font-semibold text-white transition duration-200 ease-ios',
              'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/60',
              value === option.value ? 'border-brand-purple bg-brand-purple/10' : 'border-hairline bg-surface-raised/50 hover:border-white/20'
            )}
          >
            {option.label}
          </button>
        ))}
      </div>
    </fieldset>
  );
}

/**
 * /start/finish (docs/CONVERSION_SPRINT_SPEC.md §5.4): the health-data consent, then the
 * commitment, then the optional body details.
 *
 * - The consent comes first and is required before anything from this page is saved: the same
 *   copy and unchecked checkbox as the web onboarding's first step, recorded with
 *   consentClient.set('health_data', true). "Not now" saves nothing and continues to the plan
 *   choice. `consented` is the only gate of both saves below.
 * - With consent the commitment is saved (the three plan answers and the matched template). If the
 *   answers are not on this device and no commitment is saved either, a short form asks questions
 *   1, 3 and 4 again.
 * - Then height, weight and sex, each optional, with "Skip for now" as prominent as "Save". Saved
 *   answers turn the two locked rows into the person's own targets.
 * - Someone who already has Pro has nothing to finish here and goes to /welcome/app.
 *
 * It does not write app onboarding progress and does not set `onboarding_completed`.
 */
export function FinishStep() {
  const { entitlements, isLoading: entitlementsLoading } = useEntitlements();
  const [stage, setStage] = useState<Stage>('loading');
  /** The server's answer about the health-data consent when the page opened. */
  const consentRead = useHealthDataConsent();
  /** True only after the server confirmed a granted health-data consent. Gates every save. */
  const consented = useRef(false);
  const started = useRef(false);

  const [checked, setChecked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const [answers, setAnswers] = useState<FunnelPlanAnswers | null>(null);
  const [lost, setLost] = useState<{ goal: FunnelGoal | null; equipment: FunnelEquipment | null; daysPerWeek: FunnelDays | null }>({
    goal: null,
    equipment: null,
    daysPerWeek: null,
  });
  const [form, setForm] = useState<BodyFormValues>({ units: 'metric', ...EMPTY_BODY_FORM });
  const [body, setBody] = useState<FunnelBody | null>(null);

  useEffect(() => {
    setForm((f) => ({ ...f, units: defaultUnits(typeof navigator !== 'undefined' ? navigator.language : null) }));
  }, []);

  const saveCommitment = useCallback(async (planFor: FunnelPlanAnswers) => {
    if (!consented.current) return; // never before the consent
    setAnswers(planFor);
    setStage('saving');
    try {
      await saveFunnelCommitment(planFor, funnelPlan(planFor));
      setStage('details');
    } catch {
      setStage('save_failed');
    }
  }, []);

  /** The consent is recorded: save the commitment, or find out which plan it is for. */
  const afterConsent = useCallback(async () => {
    consented.current = true;
    const stored = planAnswers(readFunnelDraft());
    if (stored) {
      await saveCommitment(stored);
      return;
    }
    // No answers on this device. A commitment saved earlier (another tab or visit) already names the plan.
    try {
      const saved = answersFromCommitment((await wave0Client.getCommitment()).commitment);
      if (saved) {
        setAnswers(saved);
        setStage('details');
        return;
      }
    } catch {
      // Not readable: ask again.
    }
    setStage('answers');
  }, [saveCommitment]);

  // Once the consent state and the entitlements are known: leave (already Pro), continue, or ask.
  useEffect(() => {
    if (started.current || !consentRead.settled || entitlementsLoading) return;
    started.current = true;
    if (isAlreadyPro(entitlements)) {
      window.location.replace(welcomeAppHref(consentRead.granted));
      return;
    }
    // Not recorded, or not known: the consent step is shown (agreeing again is harmless).
    if (consentRead.granted) void afterConsent();
    else setStage('consent');
  }, [consentRead.settled, consentRead.granted, entitlementsLoading, entitlements, afterConsent]);

  useFunnelStepViewed(stage === 'loading' ? null : 'finish');

  const agree = async () => {
    if (busy) return;
    if (!checked) {
      setMessage(FINISH_CONSENT_UNCHECKED);
      return;
    }
    setBusy(true);
    setMessage(null);
    try {
      const snapshot = await consentClient.set('health_data', true);
      if (snapshot.health_data?.granted !== true) throw new Error('We could not save your choice. Please try again.');
      await afterConsent();
    } catch (error) {
      setMessage(error instanceof Error && error.message ? error.message : 'We could not save your choice. Please try again.');
    } finally {
      setBusy(false);
    }
  };

  const continueWithLostAnswers = async () => {
    const { goal, equipment, daysPerWeek } = lost;
    if (!goal || !equipment || !daysPerWeek || busy) return;
    setBusy(true);
    // Kept for this tab like the quiz's own answers (sessionStorage; not an account write).
    const draft = updateFunnelDraft({ goal, equipment, daysPerWeek });
    await saveCommitment({ goal, equipment, daysPerWeek, activity: draft.activity });
    setBusy(false);
  };

  const saveDetails = async () => {
    if (busy || !consented.current || !answers) return;
    const parsed = parseBodyForm(form);
    if (!parsed.ok) {
      setMessage(form[parsed.field].trim() === '' ? BODY_FIELD_MISSING : BODY_FIELD_MESSAGES[parsed.field]);
      return;
    }
    setBusy(true);
    setMessage(null);
    const stored = await saveBodyDetails(parsed.body);
    setBusy(false);
    if (!stored) {
      setMessage('We could not save your details. Please try again, or skip for now.');
      return;
    }
    setBody(parsed.body);
    setStage('personal');
  };

  const setUnits = (units: UnitSystem) => {
    setForm({ units, ...EMPTY_BODY_FORM, sex: form.sex });
    setMessage(null);
  };

  if (stage === 'loading' || stage === 'saving') {
    return (
      <FunnelShell testId={`funnel-finish-${stage}`}>
        <div className="flex justify-center" role="status" aria-label={stage === 'saving' ? 'Saving your plan' : 'Loading'}>
          <Loader2 className="h-8 w-8 animate-spin text-brand-purple" aria-hidden />
        </div>
      </FunnelShell>
    );
  }

  if (stage === 'consent') {
    const copy = CONSENT_COPY.health_data;
    return (
      <FunnelShell testId="funnel-finish-consent">
        <FunnelTitle testId="finish-title">{copy.title}</FunnelTitle>
        <section className={FUNNEL_CARD} data-testid="health-consent">
          {copy.body.map((p) => (
            <p key={p} className="mb-3 text-subhead text-fg-secondary">
              {p}
            </p>
          ))}
          <label className="flex items-start gap-3 text-subhead text-white">
            <input
              type="checkbox"
              className="mt-0.5 h-5 w-5 shrink-0 rounded border-hairline bg-surface-raised accent-brand-purple"
              checked={checked}
              onChange={(e) => {
                setChecked(e.target.checked);
                setMessage(null);
              }}
              data-testid="finish-consent-checkbox"
            />
            <span>
              {copy.agree}.{' '}
              <a href="/privacy" target="_blank" rel="noreferrer" className="font-semibold text-brand-purple underline-offset-4 hover:underline">
                Privacy Policy
              </a>
            </span>
          </label>
        </section>
        {message && <FunnelMessage testId="finish-message">{message}</FunnelMessage>}
        <div className="mt-6 grid gap-3 sm:grid-cols-2">
          <button type="button" onClick={agree} disabled={busy} className={FUNNEL_SECONDARY} data-testid="finish-consent-agree">
            {busy && <Loader2 className="h-5 w-5 animate-spin" aria-hidden />}
            {FINISH_CONSENT_AGREE}
          </button>
          {/* Saves nothing: a plain link on to the plan choice. */}
          <a href={FUNNEL_CHECKOUT_PATH} className={FUNNEL_SECONDARY} data-testid="finish-consent-not-now">
            {FINISH_CONSENT_NOT_NOW}
          </a>
        </div>
      </FunnelShell>
    );
  }

  if (stage === 'answers') {
    const complete = !!lost.goal && !!lost.equipment && !!lost.daysPerWeek;
    return (
      <FunnelShell testId="funnel-finish-answers">
        <FunnelTitle testId="finish-title" sub={FINISH_LOST_ANSWERS}>
          {REVEAL_TITLE}
        </FunnelTitle>
        <section className={FUNNEL_CARD}>
          <Choice question={QUIZ_GOAL} name="goal" value={lost.goal} onChange={(goal) => setLost({ ...lost, goal })} />
          <Choice question={QUIZ_EQUIPMENT} name="equipment" value={lost.equipment} onChange={(equipment) => setLost({ ...lost, equipment })} />
          <Choice question={QUIZ_DAYS} name="days" value={lost.daysPerWeek} onChange={(daysPerWeek) => setLost({ ...lost, daysPerWeek })} />
        </section>
        <button
          type="button"
          onClick={continueWithLostAnswers}
          disabled={!complete || busy}
          className={`${FUNNEL_PRIMARY} mt-6`}
          data-testid="finish-answers-continue"
        >
          {FINISH_CONTINUE}
          <ArrowRight className="h-5 w-5" aria-hidden />
        </button>
      </FunnelShell>
    );
  }

  if (stage === 'save_failed' || !answers) {
    return (
      <FunnelShell testId="funnel-finish-save-failed">
        <FunnelTitle testId="finish-title" sub="Your answers are still here. You can try again, or continue and come back to it later.">
          We could not save your plan
        </FunnelTitle>
        <div className="grid gap-3 sm:grid-cols-2">
          <button
            type="button"
            onClick={() => (answers ? void saveCommitment(answers) : setStage('answers'))}
            className={FUNNEL_SECONDARY}
            data-testid="finish-save-retry"
          >
            Try again
          </button>
          <a href={FUNNEL_CHECKOUT_PATH} className={FUNNEL_SECONDARY} data-testid="finish-save-continue">
            {FINISH_CONTINUE}
          </a>
        </div>
      </FunnelShell>
    );
  }

  const plan = funnelPlan(answers, stage === 'personal' ? body : null);

  if (stage === 'personal') {
    return (
      <FunnelShell testId="funnel-finish-personal">
        <FunnelTitle testId="finish-title" sub={plan.blueprint.headline}>
          {FINISH_SAVED_TITLE}
        </FunnelTitle>
        {/* The person's own targets: kept out of session replay. */}
        <section className={`${FUNNEL_CARD} amp-block`}>
          <BlueprintRows plan={plan} lockedHint={LOCKED_HINT_AFTER_SIGNUP} />
        </section>
        <a href={FUNNEL_CHECKOUT_PATH} className={`${FUNNEL_PRIMARY} mt-6`} data-testid="finish-continue">
          {FINISH_CONTINUE}
          <ArrowRight className="h-5 w-5" aria-hidden />
        </a>
      </FunnelShell>
    );
  }

  const imperial = form.units === 'imperial';
  return (
    <FunnelShell testId="funnel-finish-details">
      <FunnelTitle testId="finish-title" sub={FINISH_DETAILS_BODY}>
        {FINISH_DETAILS_TITLE}
      </FunnelTitle>

      <section className={FUNNEL_CARD}>
        <BlueprintRows plan={plan} lockedHint={LOCKED_HINT_AFTER_SIGNUP} />
      </section>

      {/* Health details: kept out of session replay. */}
      <section className={`${FUNNEL_CARD} amp-block mt-4`} data-testid="finish-details-form">
        <div className="mb-4 inline-flex rounded-xl border border-hairline p-1" role="group" aria-label="Units">
          {(['imperial', 'metric'] as const).map((units) => (
            <button
              key={units}
              type="button"
              aria-pressed={form.units === units}
              onClick={() => setUnits(units)}
              data-testid={`finish-units-${units}`}
              className={cn(
                'min-h-9 rounded-lg px-3 text-footnote font-semibold transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/60',
                form.units === units ? 'bg-brand-purple/20 text-white' : 'text-fg-secondary hover:text-white'
              )}
            >
              {units === 'imperial' ? 'ft, lb' : 'cm, kg'}
            </button>
          ))}
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label htmlFor="funnel-height" className="mb-1.5 block text-subhead font-semibold text-white">
              Height ({imperial ? 'ft' : 'cm'})
            </label>
            <div className="flex gap-2">
              <input
                id="funnel-height"
                inputMode="decimal"
                autoComplete="off"
                className={INPUT}
                value={form.height}
                onChange={(e) => setForm({ ...form, height: e.target.value })}
                data-testid="finish-height"
              />
              {imperial && (
                <input
                  aria-label="Height (in)"
                  placeholder="in"
                  inputMode="decimal"
                  autoComplete="off"
                  className={INPUT}
                  value={form.heightInches}
                  onChange={(e) => setForm({ ...form, heightInches: e.target.value })}
                  data-testid="finish-height-inches"
                />
              )}
            </div>
          </div>
          <div>
            <label htmlFor="funnel-weight" className="mb-1.5 block text-subhead font-semibold text-white">
              Weight ({imperial ? 'lb' : 'kg'})
            </label>
            <input
              id="funnel-weight"
              inputMode="decimal"
              autoComplete="off"
              className={INPUT}
              value={form.weight}
              onChange={(e) => setForm({ ...form, weight: e.target.value })}
              data-testid="finish-weight"
            />
          </div>
          <div className="sm:col-span-2">
            <label htmlFor="funnel-sex" className="mb-1.5 block text-subhead font-semibold text-white">
              Sex (optional)
            </label>
            <select id="funnel-sex" className={INPUT} value={form.sex} onChange={(e) => setForm({ ...form, sex: e.target.value })} data-testid="finish-sex">
              <option value="">Not answered</option>
              {FUNNEL_SEX.map((sex) => (
                <option key={sex} value={sex}>
                  {SEX_LABELS[sex]}
                </option>
              ))}
            </select>
          </div>
        </div>
        {message && <FunnelMessage testId="finish-message">{message}</FunnelMessage>}
      </section>

      {/* Equal weight: the same button, side by side. */}
      <div className="mt-6 grid gap-3 sm:grid-cols-2">
        <button type="button" onClick={saveDetails} disabled={busy} className={FUNNEL_SECONDARY} data-testid="finish-details-save">
          {busy && <Loader2 className="h-5 w-5 animate-spin" aria-hidden />}
          {FINISH_DETAILS_SAVE}
        </button>
        <a href={FUNNEL_CHECKOUT_PATH} className={FUNNEL_SECONDARY} data-testid="finish-details-skip">
          {FINISH_DETAILS_SKIP}
        </a>
      </div>
    </FunnelShell>
  );
}
