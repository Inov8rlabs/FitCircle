'use client';

/**
 * Authenticated Web Workouts v1.2.0 Hub (Today · Plan · History · Library)
 * with full Workouts Pro Gate parity (docs/WORKOUTS_PRO_GATE_CONTRACT.md).
 *
 * Mounted inside `/exercise-log` so the public `/workouts` ChatGPT Ad landing
 * page stays completely untouched.
 */
import {
  Check,
  ChevronRight,
  Clock,
  Crown,
  Dumbbell,
  Film,
  Image as ImageIcon,
  Lock,
  Play,
  Search,
  Settings2,
  SlidersHorizontal,
  Trophy,
} from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';

import { startTrialLabel, webQuoteTrialDays } from '@/components/billing/UpgradePrompt';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Skeleton } from '@/components/ui/skeleton';
import { useEntitlements } from '@/hooks/useEntitlements';
import { useWebOffer } from '@/hooks/useWebOffer';
import { AnalyticsEvents, analytics } from '@/lib/analytics';
import { wave0Client } from '@/lib/api/wave0-client';
import { WorkoutPremiumError, workoutsClient, type WorkoutHistoryItem, type WorkoutPrItem } from '@/lib/api/workouts-client';
import {
  WORKOUT_PAYWALL_HEADLINES,
  type LibraryDetailResponse,
  type LibraryItem,
  type Plan,
  type PlansListResponse,
  type TemplateDetailResponse,
  type TemplateSummary,
  type TodayResponse,
  type TrainingGoal,
  type TrainingProfileDto,
  type WorkoutPaywall,
} from '@/lib/workouts/types';

import { FitzyPlanUpdateCard, FitzyPlanUpdateDialog, useFitzyPlanUpdate } from './FitzyPlanUpdateDialog';
import { LiveSessionPlayer, type LiveSessionStartPayload } from './LiveSessionPlayer';
import { prefersReducedMotion } from './motion';

type SubView = 'plan' | 'history' | 'library';

const DEMO_MODE_KEY = 'fitcircle_workout_demo_mode';

/** What an upgrade button says when no trial is confirmed and its own label would promise one. */
export const WORKOUTS_SEE_PLANS_LABEL = 'See plans';

/**
 * The label of an upgrade button on this screen (docs/CONVERSION_SPRINT_SPEC.md §8.4). Trial wording
 * comes from the web quote only: "Start {n}-day free trial" when the quote confirms a trial for this
 * person. Without that, a label that promises a trial (`workouts_access` and the server's paywall
 * are worded for the app stores) reads "See plans"; any other label is kept.
 */
export function workoutsUpgradeLabel(label: string, quoteTrialDays: number): string {
  if (quoteTrialDays > 0) return startTrialLabel(quoteTrialDays);
  return /trial/i.test(label) ? WORKOUTS_SEE_PLANS_LABEL : label;
}

/** The person's committed plan, as the gate dialog lists it. */
export interface WorkoutsGatePlan {
  templateKey: string;
  name: string;
  /** Names of the first three exercises of day 1. Names only: load targets stay locked. */
  exercises: string[];
}

/** Day 1 of a template preview: its first three exercises by position. Null when there is nothing to list. */
export function workoutsGatePlanOf(detail: TemplateDetailResponse | null | undefined): WorkoutsGatePlan | null {
  const days = detail?.preview?.days;
  if (!detail?.template?.key || !Array.isArray(days) || days.length === 0) return null;
  const dayOne = [...days].sort((a, b) => a.position - b.position)[0];
  const exercises = [...(dayOne?.exercises ?? [])]
    .sort((a, b) => a.position - b.position)
    .map((e) => (typeof e.exercise?.name === 'string' ? e.exercise.name.trim() : ''))
    .filter((name) => name.length > 0)
    .slice(0, 3);
  if (exercises.length === 0) return null;
  return { templateKey: detail.template.key, name: detail.template.name, exercises };
}

export function WorkoutsHub({ onOpenManualLog }: { onOpenManualLog: () => void }) {
  const router = useRouter();
  const { entitlements, isPro, conversion } = useEntitlements();

  const [today, setToday] = useState<TodayResponse | null>(null);
  const [loadingToday, setLoadingToday] = useState(true);
  const [profile, setProfile] = useState<TrainingProfileDto | null>(null);
  const [plans, setPlans] = useState<PlansListResponse | null>(null);
  const [activePlanDetail, setActivePlanDetail] = useState<Plan | null>(null);
  const [templates, setTemplates] = useState<TemplateSummary[]>([]);
  const [history, setHistory] = useState<WorkoutHistoryItem[]>([]);
  const [prs, setPrs] = useState<WorkoutPrItem[]>([]);

  // Library state
  const [libraryItems, setLibraryItems] = useState<LibraryItem[]>([]);
  const [loadingLibrary, setLoadingLibrary] = useState(false);
  const [searchQ, setSearchQ] = useState('');
  const [muscleFilter, setMuscleFilter] = useState('');
  const [equipFilter, setEquipFilter] = useState('');

  // Demo mode (video vs still)
  const [demoMode, setDemoMode] = useState<'video' | 'still'>(() => {
    try {
      const stored = localStorage.getItem(DEMO_MODE_KEY);
      if (stored === 'video' || stored === 'still') return stored;
    } catch {
      // ignore
    }
    return prefersReducedMotion() ? 'still' : 'video';
  });

  // Free users default to Library (per WORKOUTS_PRO_GATE_CONTRACT §3); Pro default to Plan
  const [subView, setSubView] = useState<SubView>(isPro ? 'plan' : 'library');

  // Modals / sheets
  const [exerciseDetail, setExerciseDetail] = useState<LibraryDetailResponse | null>(null);
  const [templatePreview, setTemplatePreview] = useState<TemplateDetailResponse | null>(null);
  const [paywallModal, setPaywallModal] = useState<WorkoutPaywall | null>(null);
  const [trialEndedOpen, setTrialEndedOpen] = useState(false);
  const [profileOpen, setProfileOpen] = useState(false);
  const [liveSession, setLiveSession] = useState<LiveSessionStartPayload | null>(null);
  const [startingSession, setStartingSession] = useState(false);

  const workoutsAccess = entitlements?.workouts_access;
  const trainingAllowed = entitlements?.features?.workouts_training?.allowed ?? isPro;
  const gated = entitlements != null && !trainingAllowed;

  // Trial wording on this screen comes from the web quote only (GET /api/billing/offer), read for
  // people who meet the gate. 0 until it answers and whenever it confirms no trial.
  const { offer: webOffer } = useWebOffer(gated);
  const quoteTrialDays = webQuoteTrialDays(webOffer);

  // Gate dialog hero (spec §8.2, §8.4): day 1 of the plan the person committed to, when there is an
  // active commitment. Switch: clientConfig.conversion.triggerHeroes. Never sent to analytics.
  const heroOn = gated && conversion?.triggerHeroes === true;
  const [gatePlan, setGatePlan] = useState<WorkoutsGatePlan | null>(null);
  useEffect(() => {
    if (!heroOn) return undefined;
    let cancelled = false;
    void (async () => {
      try {
        const { commitment } = await wave0Client.getCommitment();
        if (cancelled || !commitment || commitment.status !== 'active' || !commitment.templateKey) return;
        const detail = await workoutsClient.getTemplateDetail(commitment.templateKey);
        if (!cancelled) setGatePlan(workoutsGatePlanOf(detail));
      } catch {
        // No commitment or no preview: the dialog shows no list.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [heroOn]);

  // One-time trial-ended sheet (WORKOUTS_PRO_GATE_CONTRACT §3)
  useEffect(() => {
    if (
      workoutsAccess &&
      ['trial_ended', 'pass_ended', 'lapsed'].includes(workoutsAccess.state) &&
      workoutsAccess.ended_sheet_seen === false
    ) {
      setTrialEndedOpen(true);
    }
  }, [workoutsAccess]);

  const dismissTrialEnded = async (goSubscribe: boolean) => {
    setTrialEndedOpen(false);
    void workoutsClient.markEndedSheetSeen().catch(() => {});
    if (goSubscribe) router.push('/upgrade?source=workouts_trial_ended');
  };

  const toggleDemoMode = () => {
    const next = demoMode === 'video' ? 'still' : 'video';
    setDemoMode(next);
    try {
      localStorage.setItem(DEMO_MODE_KEY, next);
    } catch {
      // ignore
    }
  };

  const loadCore = useCallback(async () => {
    setLoadingToday(true);
    const [tRes, pRes, tplRes, profRes, histRes, prRes] = await Promise.allSettled([
      workoutsClient.getToday(),
      workoutsClient.getPlans(),
      workoutsClient.getTemplates(),
      workoutsClient.getProfile(),
      workoutsClient.getHistory(25),
      workoutsClient.getPrs(),
    ]);
    if (tRes.status === 'fulfilled') setToday(tRes.value);
    if (pRes.status === 'fulfilled') {
      setPlans(pRes.value);
      const active = pRes.value.items.find((p) => p.status === 'active');
      if (active) {
        workoutsClient
          .getPlan(active.id)
          .then((r) => setActivePlanDetail(r.plan))
          .catch(() => {});
      } else {
        setActivePlanDetail(null);
      }
    }
    if (tplRes.status === 'fulfilled') setTemplates(tplRes.value.items ?? []);
    if (profRes.status === 'fulfilled') setProfile(profRes.value.profile);
    if (histRes.status === 'fulfilled') setHistory(histRes.value.items ?? []);
    if (prRes.status === 'fulfilled') setPrs(prRes.value.items ?? []);
    setLoadingToday(false);
  }, []);

  useEffect(() => {
    void loadCore();
  }, [loadCore]);

  useEffect(() => {
    let cancelled = false;
    setLoadingLibrary(true);
    const timer = setTimeout(() => {
      workoutsClient
        .getLibrary({
          q: searchQ.trim() || undefined,
          muscle: muscleFilter || undefined,
          equipment: equipFilter || undefined,
          coreOnly: !searchQ.trim() && !muscleFilter && !equipFilter,
          limit: 48,
        })
        .then((res) => {
          if (!cancelled) setLibraryItems(res.items ?? []);
        })
        .catch(() => {
          if (!cancelled) setLibraryItems([]);
        })
        .finally(() => {
          if (!cancelled) setLoadingLibrary(false);
        });
    }, 180);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [searchQ, muscleFilter, equipFilter]);

  const openPaywall = (trigger: WorkoutPaywall['trigger'], serverPaywall?: WorkoutPaywall | null) => {
    if (serverPaywall) {
      setPaywallModal(serverPaywall);
      return;
    }
    const trialDays = workoutsAccess?.trial_days ?? 7;
    const trialEligible = workoutsAccess?.trial_eligible ?? true;
    setPaywallModal({
      trigger,
      headline:
        trigger === 'workout_plan_save'
          ? 'Save your plan with Pro'
          : trigger === 'workout_plan_ai'
            ? WORKOUT_PAYWALL_HEADLINES.workout_plan_ai
            : 'Start training with Pro',
      bullets: [
        'Guided sessions with looping form demos and rest timer',
        'Plans adapted to your equipment and weekly schedule',
        'Next weights set automatically after every session',
      ],
      cta: trialEligible ? `Start ${trialDays}-day free trial` : 'Subscribe to Pro',
    });
  };

  const handleStartToday = async (shortenMinutes?: number) => {
    if (!trainingAllowed && !today?.active_session) {
      openPaywall('workout_start', today?.paywall ?? null);
      return;
    }
    setStartingSession(true);
    try {
      const targetToday = shortenMinutes ? await workoutsClient.getToday(shortenMinutes) : today;
      if (targetToday?.active_session) {
        const det = await workoutsClient.getSession(targetToday.active_session.id);
        setLiveSession({
          clientSessionId: targetToday.active_session.client_session_id,
          mode: det.session.mode ?? 'plan',
          planDayId: det.session.plan_day_id,
          dayName: det.session.day_name || targetToday.day?.name || 'Workout',
          startedAt: det.session.started_at || new Date().toISOString(),
          shortenedToMinutes: det.session.shortened_to_minutes,
          existingSession: det.session,
        });
        return;
      }
      const clientSessionId = crypto.randomUUID();
      const startedAt = new Date().toISOString();
      const mode = targetToday?.day?.id ? 'plan' : 'freestyle';
      await workoutsClient.startSession(clientSessionId, {
        mode,
        planDayId: targetToday?.day?.id ?? null,
        startedAt,
        shortenedToMinutes: shortenMinutes ?? null,
      });
      setLiveSession({
        clientSessionId,
        mode,
        planDayId: targetToday?.day?.id ?? null,
        dayName: targetToday?.day?.name || 'Freestyle workout',
        startedAt,
        shortenedToMinutes: shortenMinutes ?? null,
        prescriptions: targetToday?.exercises ?? [],
      });
    } catch (e: unknown) {
      if (e instanceof WorkoutPremiumError) {
        openPaywall('workout_start', e.paywall);
      } else {
        toast.error(e instanceof Error ? e.message : 'Could not start workout');
      }
    } finally {
      setStartingSession(false);
    }
  };

  const handleUseTemplate = async (key: string) => {
    if (!trainingAllowed) {
      openPaywall('workout_plan_save');
      return;
    }
    try {
      const res = await workoutsClient.instantiateTemplate(key, { activate: true });
      setTemplatePreview(null);
      setActivePlanDetail(res.plan);
      toast.success(`${res.plan.name} is now your active plan`);
      void loadCore();
    } catch (e: unknown) {
      if (e instanceof WorkoutPremiumError) openPaywall('workout_plan_save', e.paywall);
      else toast.error(e instanceof Error ? e.message : 'Could not activate plan');
    }
  };

  const handleOpenTemplate = async (key: string) => {
    try {
      const res = await workoutsClient.getTemplateDetail(key);
      setTemplatePreview(res);
    } catch {
      toast.error('Could not load template preview');
    }
  };

  const handleOpenExercise = async (item: LibraryItem) => {
    try {
      const res = await workoutsClient.getExerciseDetail(item.slug || item.id);
      setExerciseDetail(res);
    } catch {
      toast.error('Could not load exercise details');
    }
  };

  const handleSkipToday = async () => {
    if (!trainingAllowed) {
      openPaywall('workout_plan_save');
      return;
    }
    try {
      await workoutsClient.skipToday();
      toast.success('Rest day set. Rotation stays ready for next time.');
      void loadCore();
    } catch (e: unknown) {
      if (e instanceof WorkoutPremiumError) openPaywall('workout_plan_save', e.paywall);
      else toast.error(e instanceof Error ? e.message : 'Could not skip today');
    }
  };

  // "Something changed": tell Fitzy what is different and get the plan rebuilt (FitzyPlanUpdateDialog).
  const fitzyUpdate = useFitzyPlanUpdate({
    onPaywall: (paywall) => openPaywall('workout_plan_ai', paywall),
    onProfileRequired: () => setProfileOpen(true),
    onAccepted: (plan) => {
      // The accept saved the plan and (when listed) the training profile: show it now, then reload
      // today, plans, the active plan and the profile.
      setActivePlanDetail(plan);
      toast.success(`${plan.name} is now your active plan`);
      void loadCore();
    },
  });

  const handleTellFitzy = () => {
    if (!trainingAllowed) {
      openPaywall('workout_plan_ai');
      return;
    }
    fitzyUpdate.openDialog();
  };

  const visibleTodayExercises = useMemo(() => (today?.exercises ?? []).filter((e) => !e.dropped), [today]);

  if (liveSession) {
    return (
      <LiveSessionPlayer
        payload={liveSession}
        demoMode={demoMode}
        onToggleDemoMode={toggleDemoMode}
        onClose={() => {
          setLiveSession(null);
          void loadCore();
        }}
        onFinished={() => {
          setLiveSession(null);
          void loadCore();
        }}
      />
    );
  }

  return (
    <div className="space-y-5" data-testid="workouts-v120-hub">
      {/* Top Action Strip: Demo Mode Toggle + Training Profile + Manual Log */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          {workoutsAccess?.state === 'trial' && workoutsAccess.trial_days_left != null && (
            <button
              type="button"
              onClick={() => router.push('/upgrade?source=workouts_trial_strip')}
              className="flex items-center gap-1.5 rounded-full border border-[#F59E0B]/40 bg-[#1A2036] px-3 py-1 text-xs font-semibold text-[#F59E0B]"
            >
              <Crown className="h-3.5 w-3.5" />
              Pro trial · {workoutsAccess.trial_days_left}d left
            </button>
          )}
          <button
            type="button"
            onClick={() => setProfileOpen(true)}
            className="flex items-center gap-1.5 rounded-xl border border-white/10 bg-[#11162A] px-3 py-1.5 text-xs font-semibold text-[#AEB6CC] hover:text-white"
          >
            <Settings2 className="h-3.5 w-3.5 text-[#A78BFA]" />
            {profile?.active_equipment_profile ? `Profile (${profile.active_equipment_profile})` : 'Training profile'}
          </button>
          <button
            type="button"
            onClick={toggleDemoMode}
            className="flex items-center gap-1.5 rounded-xl border border-white/10 bg-[#11162A] px-3 py-1.5 text-xs font-semibold text-[#AEB6CC] hover:text-white"
          >
            {demoMode === 'video' ? <Film className="h-3.5 w-3.5 text-[#22D3EE]" /> : <ImageIcon className="h-3.5 w-3.5 text-[#22D3EE]" />}
            {demoMode === 'video' ? 'Looping demos' : 'Still images'}
          </button>
        </div>

        <button
          type="button"
          onClick={onOpenManualLog}
          className="rounded-xl border border-white/10 bg-[#11162A] px-3 py-1.5 text-xs font-semibold text-[#AEB6CC] hover:text-white"
        >
          Log a past workout
        </button>
      </div>

      {/* Hero: Today Card (Pro) or Workouts Pro Gate Card (Free) */}
      {loadingToday ? (
        <Skeleton className="h-44 rounded-[20px]" />
      ) : !trainingAllowed && !today?.active_session ? (
        <div className="rounded-[20px] border border-[#F59E0B]/25 bg-[#11162A] p-5" data-testid="workouts-pro-gate-card">
          <div className="flex items-start justify-between gap-4">
            <div className="flex items-center gap-3">
              <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-[#1A2036] text-[#F59E0B]">
                <Crown className="h-5 w-5" />
              </div>
              <div>
                <p className="text-[11px] font-semibold uppercase tracking-[0.12em] text-[#F59E0B]">WORKOUTS PRO</p>
                <h2 className="text-xl font-bold text-[#F5F7FF]">
                  {workoutsAccess?.has_plan && workoutsAccess.plan_name
                    ? `${workoutsAccess.plan_name} is saved and ready`
                    : 'Guided workouts built for your equipment'}
                </h2>
              </div>
            </div>
          </div>
          <p className="mt-2 text-sm text-[#AEB6CC]">
            Browse all 1,200+ exercises, looping form demos, and templates free. Start guided sessions with auto-progression and rest timers with Pro.
          </p>
          <div className="mt-4 flex flex-wrap gap-2.5">
            <button
              type="button"
              onClick={() => openPaywall('workout_start', today?.paywall ?? null)}
              className="h-11 rounded-2xl bg-gradient-to-r from-[#7C3AED] to-[#DB2777] px-5 text-sm font-semibold text-white hover:opacity-95"
            >
              {quoteTrialDays > 0
                ? startTrialLabel(quoteTrialDays)
                : workoutsAccess?.trial_eligible
                  ? WORKOUTS_SEE_PLANS_LABEL
                  : 'Unlock guided workouts'}
            </button>
            <button
              type="button"
              onClick={() => setSubView('library')}
              className="h-11 rounded-2xl border border-white/10 bg-[#1A2036] px-4 text-sm font-semibold text-[#F5F7FF] hover:bg-white/10"
            >
              Explore library free
            </button>
          </div>
        </div>
      ) : (
        <div className="rounded-[20px] border border-white/[0.07] bg-[#11162A] p-5" data-testid="workouts-today-hero">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <p className="text-[11px] font-semibold uppercase tracking-[0.12em] text-[#22C55E]">
                {today?.active_session
                  ? 'IN PROGRESS'
                  : today?.plan
                    ? `${today.plan.name}${today.plan.week_number ? ` · WEEK ${today.plan.week_number}` : ''}`
                    : 'TODAY'}
              </p>
              <h2 className="mt-0.5 text-2xl font-bold text-[#F5F7FF]">
                {today?.day?.name || (today?.kind === 'done' ? 'Workout complete today' : 'Pick a workout plan')}
              </h2>
              {today?.day && (
                <p className="mt-1 flex items-center gap-2 text-xs capitalize text-[#AEB6CC]">
                  <Clock className="h-3.5 w-3.5 text-[#22D3EE]" />
                  <span>~{today.day.estimated_minutes} min</span>
                  {today.day.focus_muscles.length > 0 && (
                    <>
                      <span>·</span>
                      <span>{today.day.focus_muscles.slice(0, 3).join(', ').replace(/_/g, ' ')}</span>
                    </>
                  )}
                </p>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {today?.actions?.can_shorten && !today.active_session && (
                <button
                  type="button"
                  disabled={startingSession}
                  onClick={() => void handleStartToday(30)}
                  className="h-10 rounded-xl border border-white/10 bg-[#1A2036] px-3 text-xs font-semibold text-[#F5F7FF] hover:bg-white/10"
                >
                  Shorten to 30m
                </button>
              )}
              {today?.actions?.can_skip && !today.active_session && (
                <button
                  type="button"
                  onClick={() => void handleSkipToday()}
                  className="h-10 rounded-xl border border-white/10 bg-[#1A2036] px-3 text-xs font-semibold text-[#AEB6CC] hover:text-white"
                >
                  Not today
                </button>
              )}
              <button
                type="button"
                disabled={startingSession}
                onClick={() => void handleStartToday()}
                className="flex h-11 items-center gap-2 rounded-2xl bg-gradient-to-r from-[#7C3AED] to-[#DB2777] px-5 text-sm font-semibold text-white hover:opacity-95 disabled:opacity-60"
              >
                <Play className="h-4 w-4" />
                <span>
                  {startingSession
                    ? 'Starting...'
                    : today?.active_session
                      ? 'Resume session'
                      : today?.day
                        ? 'Start workout'
                        : 'Start freestyle'}
                </span>
              </button>
            </div>
          </div>

          {visibleTodayExercises.length > 0 && (
            <div className="mt-4 grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {visibleTodayExercises.slice(0, 6).map((p) => {
                const thumb = demoMode === 'video' ? p.exercise.animation_url || p.exercise.thumbnail_url : p.exercise.thumbnail_url || p.exercise.animation_url;
                return (
                  <div
                    key={p.exercise.id}
                    className="flex items-center gap-3 rounded-2xl border border-white/[0.06] bg-[#1A2036] p-2.5"
                  >
                    <div className="flex h-12 w-12 shrink-0 items-center justify-center overflow-hidden rounded-xl bg-[#070A1A]">
                      {thumb ? (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img src={thumb} alt={p.exercise.name} className="h-full w-full object-contain p-1" />
                      ) : (
                        <Dumbbell className="h-4 w-4 text-[#8E97AE]" />
                      )}
                    </div>
                    <div className="min-w-0">
                      <div className="truncate text-sm font-semibold text-[#F5F7FF]">{p.exercise.name}</div>
                      <div className="font-mono text-xs text-[#AEB6CC]">
                        {p.target_sets} × {p.rep_min && p.rep_max ? `${p.rep_min}–${p.rep_max}` : p.target_seconds ? `${p.target_seconds}s` : '10'}
                        {p.load?.display_weight ? ` @ ${p.load.display_weight} ${p.load.display_unit}` : p.load?.weight_kg ? ` @ ${p.load.weight_kg} kg` : ''}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Segmented Control: Plan · History · Library */}
      <div className="grid h-11 grid-cols-3 rounded-xl border border-white/[0.07] bg-white/5 p-1 sm:max-w-md">
        {(
          [
            { id: 'plan', label: 'Plan' },
            { id: 'history', label: 'History' },
            { id: 'library', label: 'Library' },
          ] as const
        ).map((s) => (
          <button
            key={s.id}
            type="button"
            onClick={() => setSubView(s.id)}
            className={`rounded-lg text-sm font-semibold transition ${
              subView === s.id ? 'bg-[#1A2036] text-white' : 'text-[#AEB6CC] hover:text-white'
            }`}
          >
            {s.label}
          </button>
        ))}
      </div>

      {/* Subview: Plan & Templates */}
      {subView === 'plan' && (
        <div className="space-y-5">
          {activePlanDetail && (
            <div className="rounded-[20px] border border-white/[0.07] bg-[#11162A] p-5">
              <div className="flex items-center justify-between">
                <div>
                  <p className="text-[11px] font-semibold uppercase tracking-[0.12em] text-[#A78BFA]">ACTIVE PLAN</p>
                  <h3 className="text-lg font-bold text-[#F5F7FF]">{activePlanDetail.name}</h3>
                </div>
                <span className="rounded-lg bg-[#1A2036] px-2.5 py-1 text-xs capitalize text-[#AEB6CC]">
                  {activePlanDetail.schedule_mode} · {activePlanDetail.days.length} days
                </span>
              </div>
              <div className="mt-4 grid grid-cols-1 gap-3 md:grid-cols-2">
                {activePlanDetail.days.map((day) => (
                  <div key={day.id} className="rounded-2xl border border-white/[0.06] bg-[#1A2036] p-3.5">
                    <div className="flex items-center justify-between">
                      <span className="font-semibold text-[#F5F7FF]">{day.name}</span>
                      <span className="font-mono text-xs text-[#8E97AE]">~{day.estimated_minutes}m</span>
                    </div>
                    <ul className="mt-2 space-y-1">
                      {day.exercises.map((ex) => (
                        <li key={ex.id} className="flex items-center justify-between text-xs text-[#AEB6CC]">
                          <span className="truncate">{ex.exercise.name}</span>
                          <span className="ml-2 shrink-0 font-mono text-[#8E97AE]">
                            {ex.target_sets}×{ex.rep_min ?? ''}{ex.rep_max ? `-${ex.rep_max}` : ''}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </div>
                ))}
              </div>
              {profile && <FitzyPlanUpdateCard phase={fitzyUpdate.phase} locked={!trainingAllowed} onOpen={handleTellFitzy} />}
            </div>
          )}

          <div>
            <div className="mb-3 flex items-center justify-between">
              <h3 className="text-base font-semibold text-[#F5F7FF]">Starter workout templates</h3>
              <span className="text-xs text-[#8E97AE]">Preview any template free</span>
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {templates.map((tpl) => (
                <button
                  key={tpl.key}
                  type="button"
                  onClick={() => void handleOpenTemplate(tpl.key)}
                  className="flex flex-col justify-between rounded-[20px] border border-white/[0.07] bg-[#11162A] p-4 text-left transition hover:border-[#8B5CF6]/60"
                >
                  <div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-base font-semibold text-[#F5F7FF]">{tpl.name}</span>
                      <ChevronRight className="h-4 w-4 text-[#8E97AE]" />
                    </div>
                    <p className="mt-1 text-xs text-[#AEB6CC]">{tpl.tagline}</p>
                  </div>
                  <div className="mt-3 flex flex-wrap gap-1.5 text-[11px] text-[#8E97AE]">
                    <span className="rounded-md bg-[#1A2036] px-2 py-0.5 font-mono">{tpl.days_per_week}d/wk</span>
                    <span className="rounded-md bg-[#1A2036] px-2 py-0.5 font-mono">~{tpl.estimated_minutes}m</span>
                    <span className="rounded-md bg-[#1A2036] px-2 py-0.5 capitalize">{tpl.level}</span>
                  </div>
                </button>
              ))}
            </div>
          </div>

          {plans && plans.items.length > 1 && (
            <div className="rounded-[20px] border border-white/[0.07] bg-[#11162A] p-4">
              <h3 className="text-sm font-semibold text-[#F5F7FF]">Saved plans ({plans.items.length})</h3>
              <div className="mt-2 space-y-2">
                {plans.items.map((p) => (
                  <div key={p.id} className="flex items-center justify-between rounded-xl bg-[#1A2036] px-3 py-2 text-sm">
                    <span className="text-[#F5F7FF]">{p.name}</span>
                    {p.status === 'active' ? (
                      <span className="text-xs font-semibold text-[#22C55E]">Active</span>
                    ) : (
                      <button
                        type="button"
                        onClick={async () => {
                          try {
                            await workoutsClient.activatePlan(p.id);
                            toast.success(`Activated ${p.name}`);
                            void loadCore();
                          } catch (e: unknown) {
                            if (e instanceof WorkoutPremiumError) openPaywall('workout_plan_save', e.paywall);
                          }
                        }}
                        className="text-xs font-semibold text-[#A78BFA] hover:underline"
                      >
                        Activate
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Subview: History & PRs */}
      {subView === 'history' && (
        <div className="grid grid-cols-1 gap-5 lg:grid-cols-[minmax(0,1fr)_320px]">
          <div className="space-y-3">
            <h3 className="text-base font-semibold text-[#F5F7FF]">Recent guided sessions</h3>
            {history.length === 0 ? (
              <div className="rounded-[20px] border border-white/[0.07] bg-[#11162A] p-6 text-center text-sm text-[#AEB6CC]">
                No guided workout sessions logged yet.
              </div>
            ) : (
              history.map((h) => (
                <div key={h.id} className="flex items-center justify-between rounded-[20px] border border-white/[0.07] bg-[#11162A] p-4">
                  <div>
                    <div className="font-semibold text-[#F5F7FF]">{h.day_name || h.exercise_type}</div>
                    <div className="mt-0.5 text-xs text-[#AEB6CC]">
                      {h.exercise_date} · {h.duration_minutes} min
                      {h.summary?.working_sets ? ` · ${h.summary.working_sets} sets` : ''}
                      {h.summary?.volume_kg ? ` · ${Math.round(h.summary.volume_kg)} kg` : ''}
                    </div>
                  </div>
                  {h.summary?.prs && h.summary.prs.length > 0 && (
                    <span className="flex items-center gap-1 rounded-lg bg-[#F59E0B]/15 px-2.5 py-1 text-xs font-semibold text-[#F59E0B]">
                      <Trophy className="h-3.5 w-3.5" />
                      {h.summary.prs.length} PR
                    </span>
                  )}
                </div>
              ))
            )}
          </div>

          <div className="space-y-3">
            <h3 className="text-base font-semibold text-[#F5F7FF]">Personal records</h3>
            <div className="rounded-[20px] border border-white/[0.07] bg-[#11162A] p-4">
              {prs.length === 0 ? (
                <p className="text-xs text-[#AEB6CC]">Complete guided sessions to build your PR timeline.</p>
              ) : (
                <ul className="space-y-2.5">
                  {prs.slice(0, 12).map((pr) => (
                    <li key={pr.id} className="flex items-center justify-between border-b border-white/[0.06] pb-2 last:border-0 last:pb-0">
                      <div className="min-w-0">
                        <div className="truncate text-sm font-medium text-[#F5F7FF]">
                          {pr.exercise?.name || pr.exercise_name || 'Exercise'}
                        </div>
                        <div className="text-[11px] uppercase text-[#8E97AE]">{pr.kind}</div>
                      </div>
                      <span className="ml-2 shrink-0 font-mono text-sm font-semibold text-[#22C55E]">
                        {Math.round(pr.value)}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Subview: Exercise Library (100% Free to browse & watch demos) */}
      {subView === 'library' && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center gap-2.5">
            <div className="relative min-w-[220px] flex-1">
              <Search className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-[#8E97AE]" />
              <input
                type="search"
                value={searchQ}
                onChange={(e) => setSearchQ(e.target.value)}
                placeholder="Search 1,200+ exercises..."
                className="h-11 w-full rounded-xl border border-white/10 bg-[#11162A] pl-10 pr-3 text-sm text-[#F5F7FF] placeholder:text-[#8E97AE] focus:border-[#8B5CF6] focus:outline-none"
              />
            </div>
            <div className="flex items-center gap-2">
              <SlidersHorizontal className="h-4 w-4 text-[#8E97AE]" />
              <select
                value={muscleFilter}
                onChange={(e) => setMuscleFilter(e.target.value)}
                aria-label="Filter by muscle"
                className="h-11 rounded-xl border border-white/10 bg-[#11162A] px-3 text-xs font-medium text-[#F5F7FF]"
              >
                <option value="">All muscles</option>
                {['chest', 'lats', 'upper_back', 'quads', 'hamstrings', 'glutes', 'front_delts', 'biceps', 'triceps', 'abs'].map((m) => (
                  <option key={m} value={m}>
                    {m.replace(/_/g, ' ')}
                  </option>
                ))}
              </select>
              <select
                value={equipFilter}
                onChange={(e) => setEquipFilter(e.target.value)}
                aria-label="Filter by equipment"
                className="h-11 rounded-xl border border-white/10 bg-[#11162A] px-3 text-xs font-medium text-[#F5F7FF]"
              >
                <option value="">All equipment</option>
                {['barbell', 'dumbbell', 'cable', 'machine', 'bodyweight', 'kettlebell', 'band'].map((eq) => (
                  <option key={eq} value={eq}>
                    {eq}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {loadingLibrary ? (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {Array.from({ length: 6 }).map((_, i) => (
                <Skeleton key={i} className="h-20 rounded-2xl" />
              ))}
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {libraryItems.map((ex) => {
                const thumb = demoMode === 'video' ? ex.animation_url || ex.thumbnail_url : ex.thumbnail_url || ex.animation_url;
                return (
                  <button
                    key={ex.id}
                    type="button"
                    onClick={() => void handleOpenExercise(ex)}
                    className="flex items-center gap-3 rounded-[20px] border border-white/[0.07] bg-[#11162A] p-3 text-left transition hover:border-[#8B5CF6]/60"
                  >
                    <div className="flex h-14 w-14 shrink-0 items-center justify-center overflow-hidden rounded-xl bg-[#070A1A]">
                      {thumb ? (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img src={thumb} alt={ex.name} className="h-full w-full object-contain p-1" />
                      ) : (
                        <Dumbbell className="h-5 w-5 text-[#8E97AE]" />
                      )}
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="truncate text-sm font-semibold text-[#F5F7FF]">{ex.name}</span>
                        {ex.has_animation && (
                          <span className="shrink-0 rounded-md bg-[#22D3EE]/15 px-1.5 py-0.5 text-[10px] font-semibold uppercase text-[#22D3EE]">
                            Demo
                          </span>
                        )}
                      </div>
                      <p className="mt-0.5 truncate text-xs capitalize text-[#AEB6CC]">
                        {ex.primary_muscle_groups.join(', ').replace(/_/g, ' ')} · {ex.equipment_needed.join(', ').replace(/_/g, ' ')}
                      </p>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Exercise Detail Dialog (Free demo + how-to, gated Start button) */}
      <Dialog open={exerciseDetail !== null} onOpenChange={(o) => !o && setExerciseDetail(null)}>
        <DialogContent className="max-h-[90vh] overflow-y-auto border-white/[0.08] bg-[#11162A] text-[#F5F7FF] sm:max-w-lg">
          {exerciseDetail && (
            <>
              <DialogHeader>
                <DialogTitle className="text-xl font-bold">{exerciseDetail.exercise.name}</DialogTitle>
                <DialogDescription className="capitalize text-[#AEB6CC]">
                  {exerciseDetail.exercise.primary_muscle_groups.join(', ').replace(/_/g, ' ')} ·{' '}
                  {exerciseDetail.exercise.equipment_needed.join(', ').replace(/_/g, ' ')}
                </DialogDescription>
              </DialogHeader>

              {(exerciseDetail.exercise.media?.animation_url || exerciseDetail.exercise.media?.still_url) && (
                <div className="flex aspect-video items-center justify-center overflow-hidden rounded-2xl bg-[#070A1A]">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={
                      demoMode === 'video'
                        ? exerciseDetail.exercise.media?.animation_url || exerciseDetail.exercise.media?.still_url || ''
                        : exerciseDetail.exercise.media?.still_url || exerciseDetail.exercise.media?.animation_url || ''
                    }
                    alt={exerciseDetail.exercise.name}
                    className="h-full w-full object-contain p-3"
                  />
                </div>
              )}

              {exerciseDetail.exercise.instructions && exerciseDetail.exercise.instructions.length > 0 && (
                <div>
                  <h4 className="text-xs font-semibold uppercase tracking-wider text-[#8E97AE]">How to perform</h4>
                  <ol className="mt-2 list-decimal space-y-1.5 pl-4 text-sm text-[#AEB6CC]">
                    {exerciseDetail.exercise.instructions.map((s, i) => (
                      <li key={i}>{s}</li>
                    ))}
                  </ol>
                </div>
              )}

              {exerciseDetail.exercise.cues && exerciseDetail.exercise.cues.length > 0 && (
                <div>
                  <h4 className="text-xs font-semibold uppercase tracking-wider text-[#22C55E]">Form cues</h4>
                  <ul className="mt-1.5 space-y-1 text-sm text-[#AEB6CC]">
                    {exerciseDetail.exercise.cues.map((c, i) => (
                      <li key={i}>• {c}</li>
                    ))}
                  </ul>
                </div>
              )}

              {exerciseDetail.exercise.safety && exerciseDetail.exercise.safety.length > 0 && (
                <div className="rounded-xl border border-[#F97316]/30 bg-[#1A2036] p-3 text-xs text-[#F97316]">
                  {exerciseDetail.exercise.safety.join(' ')}
                </div>
              )}

              <button
                type="button"
                onClick={() => {
                  setExerciseDetail(null);
                  void handleStartToday();
                }}
                className="mt-2 flex h-12 w-full items-center justify-center gap-2 rounded-2xl bg-gradient-to-r from-[#7C3AED] to-[#DB2777] text-sm font-semibold text-white"
              >
                {!trainingAllowed && <Lock className="h-4 w-4" />}
                <span>{trainingAllowed ? 'Start a workout' : 'Start training with Pro'}</span>
              </button>
            </>
          )}
        </DialogContent>
      </Dialog>

      {/* Template Preview Dialog (Free read-only preview, Pro to activate) */}
      <Dialog open={templatePreview !== null} onOpenChange={(o) => !o && setTemplatePreview(null)}>
        <DialogContent className="max-h-[88vh] overflow-y-auto border-white/[0.08] bg-[#11162A] text-[#F5F7FF] sm:max-w-lg">
          {templatePreview && (
            <>
              <DialogHeader>
                <DialogTitle>{templatePreview.template.name}</DialogTitle>
                <DialogDescription className="text-[#AEB6CC]">{templatePreview.template.tagline}</DialogDescription>
              </DialogHeader>
              <div className="space-y-3">
                {templatePreview.preview.days.map((d) => (
                  <div key={d.position} className="rounded-2xl border border-white/[0.07] bg-[#1A2036] p-3.5">
                    <div className="flex items-center justify-between">
                      <span className="font-semibold text-[#F5F7FF]">{d.name}</span>
                      <span className="font-mono text-xs text-[#8E97AE]">~{d.estimated_minutes}m</span>
                    </div>
                    <ul className="mt-2 space-y-1 text-xs text-[#AEB6CC]">
                      {d.exercises.map((ex) => (
                        <li key={ex.position} className="flex justify-between">
                          <span>{ex.exercise.name}</span>
                          <span className="font-mono text-[#8E97AE]">{ex.target_sets} sets</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                ))}
              </div>
              <button
                type="button"
                onClick={() => void handleUseTemplate(templatePreview.template.key)}
                className="mt-3 flex h-12 w-full items-center justify-center gap-2 rounded-2xl bg-gradient-to-r from-[#7C3AED] to-[#DB2777] text-sm font-semibold text-white"
              >
                {!trainingAllowed && <Lock className="h-4 w-4" />}
                <span>{trainingAllowed ? 'Use this plan' : 'Save your plan with Pro'}</span>
              </button>
            </>
          )}
        </DialogContent>
      </Dialog>

      {/* Contextual Workouts Pro Gate Paywall Modal */}
      <Dialog open={paywallModal !== null} onOpenChange={(o) => !o && setPaywallModal(null)}>
        <DialogContent className="border-white/[0.08] bg-[#11162A] text-[#F5F7FF] sm:max-w-md">
          {paywallModal && (
            <>
              <DialogHeader>
                <div className="mb-2 flex h-11 w-11 items-center justify-center rounded-xl bg-[#1A2036] text-[#F59E0B]">
                  <Crown className="h-5 w-5" />
                </div>
                <DialogTitle className="text-xl font-bold">{paywallModal.headline}</DialogTitle>
                <DialogDescription className="text-[#AEB6CC]">
                  Unlock guided workouts, adaptive plans, and progression on iOS, Android, and Web.
                </DialogDescription>
              </DialogHeader>
              <ul className="mt-2 space-y-2.5">
                {paywallModal.bullets.map((b, i) => (
                  <li key={i} className="flex items-start gap-2.5 text-sm text-[#F5F7FF]">
                    <Check className="mt-0.5 h-4 w-4 shrink-0 text-[#22C55E]" />
                    <span>{b}</span>
                  </li>
                ))}
              </ul>
              {/* The committed plan's day 1. A person previewing another template is not shown this one. */}
              {heroOn && gatePlan && (!templatePreview || templatePreview.template.key === gatePlan.templateKey) && (
                <div className="amp-block mt-3 rounded-2xl border border-glass bg-surface-raised/50 p-3.5" data-testid="workouts-gate-plan">
                  <div className="flex items-center justify-between gap-3">
                    <span className="min-w-0 truncate text-subhead font-semibold text-fg-primary">{gatePlan.name}</span>
                    <span className="shrink-0 text-caption text-fg-tertiary">Day 1</span>
                  </div>
                  <ul className="mt-2 space-y-1 text-footnote text-fg-secondary">
                    {gatePlan.exercises.map((name, i) => (
                      <li key={`${i}-${name}`}>{name}</li>
                    ))}
                  </ul>
                </div>
              )}
              <button
                type="button"
                onClick={() => {
                  const trigger = paywallModal.trigger;
                  setPaywallModal(null);
                  router.push(`/upgrade?source=${encodeURIComponent(trigger)}`);
                }}
                className="mt-4 h-12 w-full rounded-2xl bg-gradient-to-r from-[#7C3AED] to-[#DB2777] text-sm font-semibold text-white hover:opacity-95"
              >
                {workoutsUpgradeLabel(paywallModal.cta, quoteTrialDays)}
              </button>
            </>
          )}
        </DialogContent>
      </Dialog>

      {/* One-time Trial-Ended Sheet */}
      <Dialog open={trialEndedOpen} onOpenChange={(o) => !o && void dismissTrialEnded(false)}>
        <DialogContent className="border-white/[0.08] bg-[#11162A] text-[#F5F7FF] sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="text-xl font-bold">Your workout plan is saved</DialogTitle>
            <DialogDescription className="text-[#AEB6CC]">
              {workoutsAccess?.plan_name
                ? `${workoutsAccess.plan_name} and your history are waiting right where you left off.`
                : 'Your training history and PRs are saved. Subscribe to keep training with guided progression.'}
            </DialogDescription>
          </DialogHeader>
          <div className="mt-3 flex flex-col gap-2">
            <button
              type="button"
              onClick={() => void dismissTrialEnded(true)}
              className="h-12 w-full rounded-2xl bg-gradient-to-r from-[#7C3AED] to-[#DB2777] text-sm font-semibold text-white"
            >
              Keep training with Pro
            </button>
            <button
              type="button"
              onClick={() => void dismissTrialEnded(false)}
              className="h-10 w-full text-sm font-medium text-[#AEB6CC] hover:text-white"
            >
              Continue browsing free
            </button>
          </div>
        </DialogContent>
      </Dialog>

      {/* "Something changed": tell Fitzy and rebuild the plan */}
      <FitzyPlanUpdateDialog flow={fitzyUpdate} />

      {/* Training Profile Setup Dialog */}
      <TrainingProfileDialog
        open={profileOpen}
        onOpenChange={setProfileOpen}
        current={profile}
        onSaved={(p) => {
          setProfile(p);
          setProfileOpen(false);
          void loadCore();
        }}
      />
    </div>
  );
}

/**
 * The server's TRAINING_GOALS, with the labels the apps use. Typed by key so a goal the
 * profile endpoint rejects cannot be offered (three of the first four were, behind `as any`).
 */
export const TRAINING_GOAL_OPTIONS: ReadonlyArray<{ key: TrainingGoal; label: string }> = [
  { key: 'build_muscle', label: 'Build muscle' },
  { key: 'get_stronger', label: 'Get stronger' },
  { key: 'general_fitness', label: 'General fitness' },
  { key: 'build_habit', label: 'Build a habit' },
];

function TrainingProfileDialog({
  open,
  onOpenChange,
  current,
  onSaved,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  current: TrainingProfileDto | null;
  onSaved: (p: TrainingProfileDto) => void;
}) {
  const [goal, setGoal] = useState(current?.goal ?? 'general_fitness');
  const [experience, setExperience] = useState(current?.experience ?? 'beginner');
  const [daysPerWeek, setDaysPerWeek] = useState(current?.days_per_week ?? 3);
  const [sessionMinutes, setSessionMinutes] = useState(current?.session_minutes ?? 45);
  const [equipmentKey, setEquipmentKey] = useState(current?.active_equipment_profile ?? 'gym');
  const [saving, setSaving] = useState(false);

  // The dialog mounts with the hub, before the profile has loaded, so the initial state above is
  // only the defaults. Re-seed from the saved profile each time the dialog opens, or Save would
  // overwrite the user's real settings with those defaults.
  useEffect(() => {
    if (!open || !current) return;
    setGoal(current.goal ?? 'general_fitness');
    setExperience(current.experience ?? 'beginner');
    setDaysPerWeek(current.days_per_week ?? 3);
    setSessionMinutes(current.session_minutes ?? 45);
    setEquipmentKey(current.active_equipment_profile ?? 'gym');
  }, [open, current]);

  const handleSave = async () => {
    setSaving(true);
    try {
      const res = await workoutsClient.saveProfile({
        goal,
        experience,
        daysPerWeek,
        scheduleMode: 'rotation',
        sessionMinutes,
        activeEquipmentProfile: equipmentKey,
        complete: true,
      });
      toast.success('Training profile updated');
      if (res.profile) onSaved(res.profile);
      else onOpenChange(false);
    } catch (e: unknown) {
      toast.error(e instanceof Error ? e.message : 'Could not save training profile');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="border-white/[0.08] bg-[#11162A] text-[#F5F7FF] sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Training profile</DialogTitle>
          <DialogDescription className="text-[#AEB6CC]">
            Templates adapt automatically to your equipment and schedule.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <div>
            <label className="text-xs font-semibold text-[#AEB6CC]">Where you train</label>
            <div className="mt-1.5 grid grid-cols-3 gap-2">
              {[
                { key: 'gym', label: 'Full gym' },
                { key: 'home', label: 'Home DBs' },
                { key: 'travel', label: 'Bodyweight' },
              ].map((eq) => (
                <button
                  key={eq.key}
                  type="button"
                  onClick={() => setEquipmentKey(eq.key as any)}
                  className={`h-10 rounded-xl border text-xs font-semibold ${
                    equipmentKey === eq.key ? 'border-[#8B5CF6] bg-[#1A1640] text-white' : 'border-white/10 bg-[#1A2036] text-[#AEB6CC]'
                  }`}
                >
                  {eq.label}
                </button>
              ))}
            </div>
          </div>

          <div>
            <label className="text-xs font-semibold text-[#AEB6CC]">Goal</label>
            <div className="mt-1.5 grid grid-cols-2 gap-2">
              {TRAINING_GOAL_OPTIONS.map((g) => (
                <button
                  key={g.key}
                  type="button"
                  onClick={() => setGoal(g.key)}
                  className={`h-10 rounded-xl border text-xs font-semibold ${
                    goal === g.key ? 'border-[#8B5CF6] bg-[#1A1640] text-white' : 'border-white/10 bg-[#1A2036] text-[#AEB6CC]'
                  }`}
                >
                  {g.label}
                </button>
              ))}
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="text-xs font-semibold text-[#AEB6CC]">Experience</label>
              <select
                value={experience}
                onChange={(e) => setExperience(e.target.value as any)}
                className="mt-1 h-10 w-full rounded-xl border border-white/10 bg-[#1A2036] px-2.5 text-xs text-white"
              >
                <option value="beginner">Beginner</option>
                <option value="intermediate">Intermediate</option>
                <option value="advanced">Advanced</option>
              </select>
            </div>
            <div>
              <label className="text-xs font-semibold text-[#AEB6CC]">Days per week</label>
              <select
                value={daysPerWeek}
                onChange={(e) => setDaysPerWeek(Number(e.target.value))}
                className="mt-1 h-10 w-full rounded-xl border border-white/10 bg-[#1A2036] px-2.5 text-xs text-white"
              >
                {[2, 3, 4, 5, 6].map((d) => (
                  <option key={d} value={d}>
                    {d} days / week
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div>
            <label className="text-xs font-semibold text-[#AEB6CC]">Session length</label>
            <div className="mt-1.5 grid grid-cols-4 gap-2">
              {[20, 30, 45, 60].map((m) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => setSessionMinutes(m as any)}
                  className={`h-9 rounded-xl border font-mono text-xs font-semibold ${
                    sessionMinutes === m ? 'border-[#8B5CF6] bg-[#1A1640] text-white' : 'border-white/10 bg-[#1A2036] text-[#AEB6CC]'
                  }`}
                >
                  {m}m
                </button>
              ))}
            </div>
          </div>

          <button
            type="button"
            disabled={saving}
            onClick={() => void handleSave()}
            className="h-11 w-full rounded-2xl bg-gradient-to-r from-[#7C3AED] to-[#DB2777] text-sm font-semibold text-white"
          >
            {saving ? 'Saving...' : 'Save profile'}
          </button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
