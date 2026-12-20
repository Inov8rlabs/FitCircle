'use client';

/**
 * Wave 0 & Workouts v1.2.0 Home Feed cards for the Web Dashboard:
 *   - QuickSaveFeedCard (+ 5-Minute Express Reset modal, 100% Free)
 *   - StarterSquadFeedCard (1-tap matched 21-day squad join)
 *   - WorkoutTodayFeedCard (jumps straight to /exercise-log)
 *   - WorkoutsTeaserFeedCard (intro | plan_saved variants)
 *
 * Strictly adheres to DESIGN_LANGUAGE.md: zero emoji, Lucide icons, dark tokens,
 * brand gradient reserved for primary CTAs.
 */
import { Bolt, Camera, CheckCircle2, Clock, Crown, Dumbbell, Play, Users, X } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';

import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { AnalyticsEvents, analytics } from '@/lib/analytics';
import { wave0Client } from '@/lib/api/wave0-client';
import { commitmentDayBand } from '@/lib/quick-save/rules';
import { EXPRESS_MOVE_ROUTINE, type QuickSaveActionKind, type QuickSaveCardProps } from '@/lib/quick-save/types';
import type { StarterSquadCardProps } from '@/lib/squads/types';
import type { WorkoutTodayCardProps, WorkoutsTeaserCardProps } from '@/lib/workouts/types';

export function QuickSaveFeedCard({
  props,
  onDismiss,
  onCompleted,
  onOpenCheckIn,
}: {
  props: QuickSaveCardProps;
  onDismiss: () => void;
  onCompleted: () => void;
  onOpenCheckIn: () => void;
}) {
  const router = useRouter();
  const [expressOpen, setExpressOpen] = useState(false);

  const handleAction = (kind: QuickSaveActionKind) => {
    analytics.track(
      AnalyticsEvents.quickSaveActionTapped({
        action_kind: kind,
        reason: props.reason,
        commitment_day_band: commitmentDayBand(props.commitment_day),
        source: 'web_dashboard',
      })
    );
    if (kind === 'express_move' || kind === 'walk_10') {
      setExpressOpen(true);
    } else if (kind === 'meal_snap') {
      router.push('/food-log?action=add');
    } else {
      onOpenCheckIn();
    }
  };

  return (
    <>
      <div
        className="rounded-[20px] border border-white/[0.07] bg-[#11162A] p-4"
        data-testid="quick-save-card"
      >
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-[#1A2036] text-[#F97316]">
              <Bolt className="h-5 w-5" />
            </div>
            <div>
              <p className="text-[11px] font-semibold uppercase tracking-[0.12em] text-[#F97316]">
                {props.eyebrow}
              </p>
              <h3 className="text-base font-semibold text-[#F5F7FF]">{props.title}</h3>
            </div>
          </div>
          <button
            type="button"
            aria-label="Dismiss 5-minute save"
            onClick={onDismiss}
            className="rounded-lg p-1.5 text-[#8E97AE] hover:bg-white/5 hover:text-[#F5F7FF]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <p className="mt-2 text-sm text-[#AEB6CC]">{props.body}</p>

        <div className="mt-4 grid grid-cols-1 gap-2 sm:grid-cols-3">
          {props.actions.map((a) => {
            const Icon = a.icon === 'bolt' ? Bolt : a.icon === 'camera' ? Camera : CheckCircle2;
            const accent = a.icon === 'bolt' ? 'text-[#22C55E]' : a.icon === 'camera' ? 'text-[#22D3EE]' : 'text-[#A78BFA]';
            return (
              <button
                key={a.kind}
                type="button"
                onClick={() => handleAction(a.kind)}
                className="flex items-center gap-2.5 rounded-2xl border border-white/[0.07] bg-[#1A2036] p-3 text-left transition hover:border-[#8B5CF6]/60"
              >
                <Icon className={`h-4 w-4 shrink-0 ${accent}`} />
                <div className="min-w-0">
                  <div className="truncate text-sm font-semibold text-[#F5F7FF]">{a.label}</div>
                  <div className="truncate text-xs text-[#AEB6CC]">{a.sublabel}</div>
                </div>
              </button>
            );
          })}
        </div>
      </div>

      <QuickSaveExpressModal
        open={expressOpen}
        onOpenChange={setExpressOpen}
        onCompleted={() => {
          setExpressOpen(false);
          onCompleted();
        }}
      />
    </>
  );
}

export function QuickSaveExpressModal({
  open,
  onOpenChange,
  onCompleted,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  onCompleted: () => void;
}) {
  const [running, setRunning] = useState(false);
  const [secondsLeft, setSecondsLeft] = useState(300);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) {
      setRunning(false);
      setSecondsLeft(300);
      return;
    }
    if (!running) return;
    const id = setInterval(() => {
      setSecondsLeft((s) => (s > 0 ? s - 1 : 0));
    }, 1000);
    return () => clearInterval(id);
  }, [open, running]);

  const mins = Math.floor(secondsLeft / 60);
  const secs = secondsLeft % 60;

  const markDone = async () => {
    setSaving(true);
    try {
      const res = await wave0Client.completeQuickSave({ actionKind: 'express_move', source: 'web_dashboard' });
      analytics.track(
        AnalyticsEvents.quickSaveCompleted({
          action_kind: 'express_move',
          streak_claimed: res.streakClaimed,
          source: 'web_dashboard',
        })
      );
      toast.success(res.streakClaimed ? 'Day saved. Streak updated.' : '5-minute reset logged.');
      onCompleted();
    } catch (e: unknown) {
      toast.error(e instanceof Error ? e.message : 'Could not save reset');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="border-white/[0.08] bg-[#11162A] text-[#F5F7FF] sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="text-xl font-bold text-[#F5F7FF]">5-minute express reset</DialogTitle>
          <DialogDescription className="text-[#AEB6CC]">
            Zero equipment. Complete these three moves at your own pace to lock in today.
          </DialogDescription>
        </DialogHeader>

        <div className="mt-2 flex items-center justify-between rounded-2xl border border-white/[0.07] bg-[#1A2036] px-4 py-3">
          <div className="flex items-center gap-2 text-sm text-[#AEB6CC]">
            <Clock className="h-4 w-4 text-[#22D3EE]" />
            <span>Timer</span>
          </div>
          <div className="flex items-center gap-3">
            <span className="font-mono text-2xl font-bold tabular-nums text-[#F5F7FF]">
              {String(mins).padStart(2, '0')}:{String(secs).padStart(2, '0')}
            </span>
            <button
              type="button"
              onClick={() => setRunning((r) => !r)}
              className="rounded-xl border border-white/10 bg-white/5 px-3 py-1.5 text-xs font-semibold text-[#F5F7FF] hover:bg-white/10"
            >
              {running ? 'Pause' : 'Start'}
            </button>
          </div>
        </div>

        <ol className="mt-3 space-y-2.5">
          {EXPRESS_MOVE_ROUTINE.map((step, i) => (
            <li key={step.id} className="rounded-2xl border border-white/[0.07] bg-[#1A2036] p-3">
              <div className="flex items-center justify-between">
                <span className="text-sm font-semibold text-[#F5F7FF]">
                  {i + 1}. {step.name}
                </span>
                <span className="font-mono text-xs text-[#22D3EE]">{step.durationSeconds}s</span>
              </div>
              <p className="mt-1 text-xs text-[#AEB6CC]">{step.cue}</p>
            </li>
          ))}
        </ol>

        <div className="mt-4 flex flex-col gap-2">
          <button
            type="button"
            disabled={saving}
            onClick={markDone}
            className="h-12 w-full rounded-2xl bg-gradient-to-r from-[#7C3AED] to-[#DB2777] text-sm font-semibold text-white transition hover:opacity-95 disabled:opacity-60"
          >
            {saving ? 'Saving...' : 'Mark done and claim today'}
          </button>
          <button
            type="button"
            onClick={() => onOpenChange(false)}
            className="h-10 w-full text-sm font-medium text-[#AEB6CC] hover:text-white"
          >
            Not now
          </button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function StarterSquadFeedCard({
  props,
  onDismiss,
}: {
  props: StarterSquadCardProps;
  onDismiss: () => void;
}) {
  const router = useRouter();
  const [joining, setJoining] = useState(false);

  const handleJoin = async () => {
    setJoining(true);
    try {
      const res = await wave0Client.joinStarterSquad({ track: props.track, source: 'home_feed' });
      analytics.track(
        AnalyticsEvents.starterSquadJoined({
          track: res.track,
          surface: 'home_feed',
          already_member: res.already_member,
        })
      );
      toast.success(`Joined ${res.circle_name}`);
      router.push(`/fitcircles/${res.circle_id}`);
    } catch (e: unknown) {
      toast.error(e instanceof Error ? e.message : 'Could not join circle');
      setJoining(false);
    }
  };

  return (
    <div
      className="rounded-[20px] border border-white/[0.07] bg-[#11162A] p-4"
      data-testid="starter-squad-card"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-[#1A2036] text-[#A78BFA]">
            <Users className="h-5 w-5" />
          </div>
          <div>
            <p className="text-[11px] font-semibold uppercase tracking-[0.12em] text-[#A78BFA]">
              {props.cohort_label}
            </p>
            <h3 className="text-base font-semibold text-[#F5F7FF]">{props.title}</h3>
          </div>
        </div>
        <button
          type="button"
          aria-label="Dismiss starter circle"
          onClick={onDismiss}
          className="rounded-lg p-1.5 text-[#8E97AE] hover:bg-white/5 hover:text-[#F5F7FF]"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <p className="mt-2 text-sm text-[#AEB6CC]">{props.subtitle}</p>

      <div className="mt-3 flex items-center justify-between text-xs text-[#8E97AE]">
        <span>
          {props.spots_filled > 0
            ? `${props.spots_filled} of ${props.max_members} spots filled`
            : `Up to ${props.max_members} members`}
        </span>
        <span>21-day accountability round</span>
      </div>

      <button
        type="button"
        disabled={joining}
        onClick={handleJoin}
        className="mt-4 h-12 w-full rounded-2xl bg-gradient-to-r from-[#7C3AED] to-[#DB2777] text-sm font-semibold text-white transition hover:opacity-95 disabled:opacity-60"
      >
        {joining ? 'Matching your circle...' : props.cta_label}
      </button>
    </div>
  );
}

export function WorkoutTodayFeedCard({ props }: { props: WorkoutTodayCardProps }) {
  const router = useRouter();
  return (
    <div
      className="rounded-[20px] border border-white/[0.07] bg-[#11162A] p-4"
      data-testid="workout-today-card"
    >
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-[#1A2036] text-[#22C55E]">
            <Dumbbell className="h-5 w-5" />
          </div>
          <div>
            <p className="text-[11px] font-semibold uppercase tracking-[0.12em] text-[#22C55E]">
              TODAY&apos;S WORKOUT
            </p>
            <h3 className="text-base font-semibold text-[#F5F7FF]">
              {props.day_name || 'Ready to train'}
            </h3>
          </div>
        </div>
        {props.estimated_minutes != null && (
          <span className="rounded-lg bg-[#1A2036] px-2.5 py-1 font-mono text-xs text-[#AEB6CC]">
            {props.estimated_minutes} min
          </span>
        )}
      </div>

      <button
        type="button"
        onClick={() => router.push('/exercise-log')}
        className="mt-4 flex h-11 w-full items-center justify-center gap-2 rounded-2xl bg-gradient-to-r from-[#7C3AED] to-[#DB2777] text-sm font-semibold text-white transition hover:opacity-95"
      >
        <Play className="h-4 w-4" />
        <span>{props.kind === 'in_progress' ? 'Resume session' : 'Open Workouts'}</span>
      </button>
    </div>
  );
}

export function WorkoutsTeaserFeedCard({
  props,
  onDismiss,
}: {
  props: WorkoutsTeaserCardProps;
  onDismiss: () => void;
}) {
  const router = useRouter();
  return (
    <div
      className="rounded-[20px] border border-white/[0.07] bg-[#11162A] p-4"
      data-testid="workouts-teaser-card"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-[#1A2036] text-[#F59E0B]">
            <Crown className="h-5 w-5" />
          </div>
          <div>
            <p className="text-[11px] font-semibold uppercase tracking-[0.12em] text-[#F59E0B]">
              {props.eyebrow}
            </p>
            <h3 className="text-base font-semibold text-[#F5F7FF]">{props.title}</h3>
          </div>
        </div>
        <button
          type="button"
          aria-label="Dismiss workouts teaser"
          onClick={onDismiss}
          className="rounded-lg p-1.5 text-[#8E97AE] hover:bg-white/5 hover:text-[#F5F7FF]"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <p className="mt-2 text-sm text-[#AEB6CC]">{props.body}</p>

      <div className="mt-4 flex items-center gap-2.5">
        <button
          type="button"
          onClick={() => router.push(`/upgrade?source=${encodeURIComponent(props.paywall_trigger)}`)}
          className="h-11 flex-1 rounded-2xl bg-gradient-to-r from-[#7C3AED] to-[#DB2777] px-4 text-sm font-semibold text-white transition hover:opacity-95"
        >
          {props.cta_label}
        </button>
        {props.secondary_label && (
          <button
            type="button"
            onClick={() => router.push('/exercise-log?view=library')}
            className="h-11 rounded-2xl border border-white/10 bg-[#1A2036] px-4 text-sm font-semibold text-[#F5F7FF] hover:bg-white/10"
          >
            {props.secondary_label}
          </button>
        )}
      </div>
    </div>
  );
}
