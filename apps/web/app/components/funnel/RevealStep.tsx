'use client';

import { ArrowRight, CalendarClock, Camera, CirclePlay, Users, type LucideIcon } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';

import { completeAnswers, funnelPlan, readFunnelDraft, type FunnelDraft, type FunnelObstacle, type FunnelPlan } from '@/lib/funnel/answers';
import { FEATURE_BLOCKS, featureBlockFor, LOCKED_HINT_BEFORE_SIGNUP, REVEAL_CTA, REVEAL_CTA_NOTE, REVEAL_TITLE } from '@/lib/funnel/copy';
import { FUNNEL_START_PATH, funnelRegisterHref } from '@/lib/funnel/links';

import { BlueprintRows } from './BlueprintRows';
import { FUNNEL_CARD, FUNNEL_PRIMARY, FunnelShell, FunnelTitle } from './FunnelShell';
import { useFunnelStepViewed } from './hooks';

const BLOCK_ICONS: Record<FunnelObstacle, LucideIcon> = {
  logging: Camera,
  workouts: CirclePlay,
  alone: Users,
  schedule: CalendarClock,
};

/**
 * /start/plan: the Blueprint reveal (docs/CONVERSION_SPRINT_SPEC.md §5.3). Computed in the browser
 * from the stored quiz answers with the existing engines; no API call and no pixel.
 *
 * Nobody has entered a height or weight yet, so the calorie and protein rows are locked: the
 * engine's reference-body figures are never shown as the visitor's own. `fitzyPlanUpdate` is
 * resolved by the server component (resolvePaywallHighlights for a signed-out web visitor) and
 * decides whether the "My week keeps changing" answer may get the Fitzy block.
 *
 * Without all five answers (a deep link, a new tab) the visitor is sent to the quiz.
 */
export function RevealStep({ fitzyPlanUpdate }: { fitzyPlanUpdate: boolean }) {
  const router = useRouter();
  const [view, setView] = useState<{ draft: FunnelDraft; obstacle: FunnelObstacle; plan: FunnelPlan } | null>(null);

  const started = useRef(false);

  useEffect(() => {
    // Once per mount: the answers are read when the page opens, whatever the router object does.
    if (started.current) return;
    started.current = true;
    const draft = readFunnelDraft();
    const answers = completeAnswers(draft);
    if (!answers) {
      router.replace(FUNNEL_START_PATH);
      return;
    }
    setView({ draft, obstacle: answers.obstacle, plan: funnelPlan(answers) });
  }, [router]);

  useFunnelStepViewed(view ? 'reveal' : null);

  if (!view) return <FunnelShell testId="funnel-reveal-pending">{null}</FunnelShell>;

  const block = featureBlockFor(view.obstacle, fitzyPlanUpdate);
  const BlockIcon = BLOCK_ICONS[block];

  return (
    <FunnelShell testId="funnel-reveal">
      <FunnelTitle testId="reveal-title" sub={view.plan.blueprint.headline}>
        {REVEAL_TITLE}
      </FunnelTitle>

      <section className={FUNNEL_CARD} aria-label={REVEAL_TITLE}>
        <BlueprintRows plan={view.plan} lockedHint={LOCKED_HINT_BEFORE_SIGNUP} />
      </section>

      <section className={`${FUNNEL_CARD} mt-4 flex items-start gap-3`} data-testid="reveal-feature" data-block={block}>
        <span className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-brand-pink/15 text-brand-pink">
          <BlockIcon className="h-[18px] w-[18px]" aria-hidden />
        </span>
        <p className="text-callout text-white">{FEATURE_BLOCKS[block]}</p>
      </section>

      <div className="mt-6">
        <a href={funnelRegisterHref(view.draft.landing, view.draft.tagged)} className={FUNNEL_PRIMARY} data-testid="reveal-save">
          {REVEAL_CTA}
          <ArrowRight className="h-5 w-5" aria-hidden />
        </a>
        <p className="mt-3 text-center text-footnote text-fg-secondary">{REVEAL_CTA_NOTE}</p>
        <p className="mt-4 text-center text-subhead">
          <a href={FUNNEL_START_PATH} className="font-semibold text-fg-secondary underline-offset-4 hover:text-white hover:underline" data-testid="reveal-change">
            Change my answers
          </a>
        </p>
      </div>
    </FunnelShell>
  );
}
