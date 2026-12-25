'use client';

import {
  Armchair,
  ArrowLeft,
  Bike,
  CalendarClock,
  CalendarDays,
  Camera,
  ClipboardList,
  Dumbbell,
  Flame,
  Footprints,
  House,
  PersonStanding,
  Salad,
  Users,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';

import { AnalyticsEvents, analytics } from '@/lib/analytics';
import {
  completeAnswers,
  EMPTY_FUNNEL_DRAFT,
  FUNNEL_QUESTIONS,
  landingFromQuery,
  readFunnelDraft,
  updateFunnelDraft,
  type FunnelDraft,
  type FunnelQuestion,
} from '@/lib/funnel/answers';
import { QUIZ } from '@/lib/funnel/copy';
import { FUNNEL_PLAN_PATH } from '@/lib/funnel/links';
import { cn } from '@/lib/utils';

import { FunnelShell, FunnelTitle } from './FunnelShell';
import { useFunnelStepViewed } from './hooks';

/** Icon components for the options (never emoji). Keyed by question, then by stored value. */
const ICONS: Record<FunnelQuestion, Record<string, LucideIcon>> = {
  goal: { lose_weight: Flame, build_muscle: Dumbbell, stay_active: Footprints, eat_healthier: Salad },
  obstacle: { logging: Camera, workouts: ClipboardList, alone: Users, schedule: CalendarClock },
  equipment: { full_gym: Dumbbell, home_dumbbells: House, bodyweight: PersonStanding },
  daysPerWeek: {},
  activity: { sedentary: Armchair, light: Footprints, moderate: Bike, very_active: Zap },
};

/**
 * /start: the quiz (docs/CONVERSION_SPRINT_SPEC.md §5.2). One question per screen, five taps, no
 * free text and no form field. Answers are stored in sessionStorage as they are given
 * (lib/funnel/answers.ts) and never put in a URL. After the fifth answer the reveal opens.
 *
 * The page key and tagged flag of an ad landing visit (`?lp=<page>[&lpt=1]`) are kept beside the
 * answers so the sign-up link can carry them on. No pixel loads here.
 */
export function QuizStep() {
  const router = useRouter();
  const [draft, setDraft] = useState<FunnelDraft>(EMPTY_FUNNEL_DRAFT);
  const [index, setIndex] = useState(0);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    const from = landingFromQuery(window.location.search);
    // A visit that began on an ad landing page replaces whatever an earlier visit in this tab stored.
    setDraft(from.landing ? updateFunnelDraft(from) : readFunnelDraft());
    setReady(true);
  }, []);

  const question = FUNNEL_QUESTIONS[index];
  const screen = QUIZ[question];
  useFunnelStepViewed(ready ? screen.step : null);

  const choose = (value: string | number) => {
    const next = updateFunnelDraft({ [question]: value } as Partial<FunnelDraft>);
    setDraft(next);
    if (index < FUNNEL_QUESTIONS.length - 1) {
      setIndex(index + 1);
      return;
    }
    const answers = completeAnswers(next);
    if (!answers) {
      // An earlier answer is missing (storage was cleared mid-quiz): ask it again.
      setIndex(Math.max(0, FUNNEL_QUESTIONS.findIndex((q) => next[q] === null)));
      return;
    }
    // Product enums only: the activity answer is not sent (§10).
    analytics.track(
      AnalyticsEvents.webFunnelQuizCompleted({
        goal: answers.goal,
        obstacle: answers.obstacle,
        equipment: answers.equipment,
        days_per_week: answers.daysPerWeek,
      })
    );
    router.push(FUNNEL_PLAN_PATH);
  };

  const selected = draft[question];
  const days = question === 'daysPerWeek';

  return (
    <FunnelShell
      testId="funnel-quiz"
      aside={
        <p className="text-footnote font-semibold text-fg-secondary" data-testid="quiz-progress" aria-live="polite">
          {index + 1} of {FUNNEL_QUESTIONS.length}
        </p>
      }
    >
      <FunnelTitle testId="quiz-question">{screen.title}</FunnelTitle>
      <div className={cn(days ? 'grid grid-cols-5 gap-2' : 'flex flex-col gap-3')} role="group" aria-label={screen.title}>
        {screen.options.map((option) => {
          const Icon = ICONS[question][String(option.value)];
          const isSelected = selected === option.value;
          return (
            <button
              key={String(option.value)}
              type="button"
              onClick={() => choose(option.value)}
              aria-pressed={isSelected}
              aria-label={days ? `${option.label} days a week` : undefined}
              data-testid={`quiz-option-${option.value}`}
              className={cn(
                'flex min-h-14 select-none items-center rounded-xl border-2 text-left transition duration-200 ease-ios active:scale-[0.98]',
                'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/60',
                days ? 'flex-col justify-center gap-1 px-2 py-4' : 'gap-4 px-4 py-3',
                isSelected ? 'border-brand-purple bg-brand-purple/10 shadow-glow' : 'border-hairline bg-surface-raised/50 hover:border-white/20'
              )}
            >
              {days ? (
                <>
                  <CalendarDays className="h-5 w-5 text-brand-purple" aria-hidden />
                  <span className="text-title2 text-white">{option.label}</span>
                </>
              ) : (
                <>
                  {Icon && (
                    <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-brand-purple/15 text-brand-purple">
                      <Icon className="h-5 w-5" aria-hidden />
                    </span>
                  )}
                  <span className="min-w-0">
                    <span className="block text-headline text-white">{option.label}</span>
                    {option.detail && <span className="mt-0.5 block text-subhead text-fg-secondary">{option.detail}</span>}
                  </span>
                </>
              )}
            </button>
          );
        })}
      </div>
      {index > 0 && (
        <button
          type="button"
          onClick={() => setIndex(index - 1)}
          className="mt-6 inline-flex min-h-11 items-center gap-1.5 self-start rounded-lg px-2 text-subhead font-semibold text-fg-secondary transition hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/60"
          data-testid="quiz-back"
        >
          <ArrowLeft className="h-4 w-4" aria-hidden />
          Back
        </button>
      )}
    </FunnelShell>
  );
}
