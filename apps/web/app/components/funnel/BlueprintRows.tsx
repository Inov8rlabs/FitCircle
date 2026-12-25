import { CalendarCheck, Dumbbell, Flame, Footprints, Lock, Utensils, type LucideIcon } from 'lucide-react';

import type { FunnelPlan } from '@/lib/funnel/answers';
import { LOCKED_CALORIES_LABEL, LOCKED_PROTEIN_LABEL } from '@/lib/funnel/copy';

const whole = (n: number): string => Math.round(n).toLocaleString('en-US');

function Row({ icon: Icon, title, detail, testId }: { icon: LucideIcon; title: string; detail?: string; testId: string }) {
  return (
    <li className="flex items-start gap-3 py-3" data-testid={testId}>
      <span className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-brand-purple/15 text-brand-purple">
        <Icon className="h-[18px] w-[18px]" aria-hidden />
      </span>
      <span className="min-w-0">
        <span className="block text-headline text-white">{title}</span>
        {detail && <span className="mt-0.5 block text-subhead text-fg-secondary">{detail}</span>}
      </span>
    </li>
  );
}

function LockedRow({ label, hint, testId }: { label: string; hint: string; testId: string }) {
  return (
    <li className="flex items-start gap-3 py-3" data-testid={testId} data-locked="true">
      <span className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-white/5 text-fg-tertiary">
        <Lock className="h-[18px] w-[18px]" aria-hidden />
      </span>
      <span className="min-w-0">
        <span className="block text-headline text-white">{label}</span>
        <span className="mt-0.5 block text-subhead text-fg-secondary">{hint}</span>
      </span>
    </li>
  );
}

/**
 * The rows of a Blueprint (docs/CONVERSION_SPRINT_SPEC.md §5.3): the matched workout, the number
 * of workouts in the plan's days, daily steps, and the calorie and protein targets.
 *
 * The calorie and protein rows show a number only when the plan was computed from the person's
 * own height and weight (`plan.personal`, the engine's `basis: 'personal'`). Otherwise both are
 * locked rows with `lockedHint`: the engine's reference-body figures are never shown as theirs.
 * The list is the person's workout plan, so session replay never records it (spec §1.3).
 */
export function BlueprintRows({ plan, lockedHint }: { plan: FunnelPlan; lockedHint: string }) {
  const { workout, targets, durationDays } = plan.blueprint;
  return (
    <ul className="amp-block divide-y divide-hairline" data-testid="blueprint-rows">
      <Row
        icon={Dumbbell}
        title={workout.name}
        detail={`${workout.daysPerWeek} days a week, ${workout.sessionMinutes} minutes a session`}
        testId="blueprint-workout"
      />
      <Row icon={CalendarCheck} title={`${targets.workoutsIn21Days} workouts in ${durationDays} days`} testId="blueprint-workouts-total" />
      <Row icon={Footprints} title={`${whole(targets.dailySteps)} steps a day`} detail="Daily steps" testId="blueprint-steps" />
      {plan.personal ? (
        <>
          <Row icon={Flame} title={`${whole(plan.targets.calories)} kcal`} detail={LOCKED_CALORIES_LABEL} testId="blueprint-calories" />
          <Row icon={Utensils} title={`${whole(plan.targets.proteinG)} g`} detail={LOCKED_PROTEIN_LABEL} testId="blueprint-protein" />
        </>
      ) : (
        <>
          <LockedRow label={LOCKED_CALORIES_LABEL} hint={lockedHint} testId="blueprint-calories" />
          <LockedRow label={LOCKED_PROTEIN_LABEL} hint={lockedHint} testId="blueprint-protein" />
        </>
      )}
    </ul>
  );
}
