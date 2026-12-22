'use client';

/**
 * Full-screen live guided workout session player for Web (Workouts v1.2.0 parity).
 * Supports looping exercise demos (with video↔still toggle), inline last-time numbers,
 * set completion with auto-starting rest timer (-15s/+15s/Skip), equipment-filtered
 * exercise swaps, "This hurts" safety exit, localStorage crash recovery, and finish summary.
 */
import {
  AlertTriangle,
  ArrowLeftRight,
  Check,
  Clock,
  Pause,
  Play,
  Plus,
  SkipForward,
  Trophy,
  X,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';

import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { workoutsClient } from '@/lib/api/workouts-client';
import type {
  ExerciseRef,
  LastTime,
  Prescription,
  Session,
  SessionFinishResponse,
  SubstituteItem,
} from '@/lib/workouts/types';

interface DraftSet {
  /** Client-generated row id (uuid). The finish endpoint requires one per set and per exercise. */
  id: string;
  set_number: number;
  set_type: 'warmup' | 'normal' | 'drop' | 'failure' | 'amrap';
  reps: string;
  weight_kg: string;
  duration_seconds: number | null;
  target_reps: number | null;
  target_weight_kg: number | null;
  target_rir: number | null;
  is_completed: boolean;
  completed_at: string | null;
  pain_flag: boolean;
}

export interface DraftExercise {
  id: string;
  exercise: ExerciseRef;
  plan_exercise_id: string | null;
  position: number;
  superset_group: number | null;
  rest_seconds: number;
  effort: 'easy' | 'solid' | 'max' | null;
  swapped_from_exercise_id: string | null;
  ended_reason: 'pain' | 'skipped' | null;
  last_time: LastTime | null;
  sets: DraftSet[];
}

export interface LiveSessionStartPayload {
  clientSessionId: string;
  mode: 'plan' | 'freestyle' | 'repeat';
  planDayId: string | null;
  dayName: string;
  startedAt: string;
  shortenedToMinutes: number | null;
  prescriptions?: Prescription[];
  existingSession?: Session;
}

const DRAFT_STORAGE_KEY = 'fitcircle_web_active_workout_v1';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A v4 uuid; `crypto.randomUUID` only exists in secure contexts, so fall back to getRandomValues. */
export function newRowId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** Give every exercise and set a uuid (drafts saved before ids existed, or a malformed one). */
export function withRowIds<E extends { id?: unknown; sets: Array<{ id?: unknown }> }>(
  exercises: E[]
): Array<Omit<E, 'id' | 'sets'> & { id: string; sets: Array<E['sets'][number] & { id: string }> }> {
  const keep = (id: unknown): string => (typeof id === 'string' && UUID_RE.test(id) ? id : newRowId());
  return exercises.map((ex) => ({
    ...ex,
    id: keep(ex.id),
    sets: ex.sets.map((set) => ({ ...set, id: keep(set.id) })),
  }));
}

export function buildInitialDraft(payload: LiveSessionStartPayload): DraftExercise[] {
  if (payload.existingSession?.exercises?.length) {
    return payload.existingSession.exercises.map((ex, idx) => ({
      id: ex.id,
      exercise: ex.exercise,
      plan_exercise_id: ex.plan_exercise_id,
      position: idx,
      superset_group: ex.superset_group,
      rest_seconds: ex.rest_seconds ?? 90,
      effort: ex.effort,
      swapped_from_exercise_id: ex.swapped_from_exercise_id,
      ended_reason: ex.ended_reason,
      last_time: null,
      sets: ex.sets.map((s) => ({
        id: s.id,
        set_number: s.set_number,
        set_type: s.set_type,
        reps: s.reps != null ? String(s.reps) : s.target_reps != null ? String(s.target_reps) : '',
        weight_kg: s.weight_kg != null ? String(s.weight_kg) : s.target_weight_kg != null ? String(s.target_weight_kg) : '',
        duration_seconds: s.duration_seconds,
        target_reps: s.target_reps,
        target_weight_kg: s.target_weight_kg,
        target_rir: s.target_rir,
        is_completed: s.is_completed,
        completed_at: s.completed_at,
        pain_flag: s.pain_flag,
      })),
    }));
  }

  return (payload.prescriptions ?? [])
    .filter((p) => !p.dropped)
    .map((p, idx) => ({
      id: newRowId(),
      exercise: p.exercise,
      plan_exercise_id: p.plan_exercise_id,
      position: idx,
      superset_group: p.superset_group,
      rest_seconds: p.rest_seconds || 90,
      effort: null,
      swapped_from_exercise_id: p.substituted_from?.id ?? null,
      ended_reason: null,
      last_time: p.last_time,
      sets: (p.sets.length > 0
        ? p.sets
        : Array.from({ length: Math.max(1, p.target_sets) }, (_, i) => ({
            set_number: i + 1,
            set_type: 'normal' as const,
            target_reps: p.rep_max ?? p.rep_min ?? 10,
            target_weight_kg: p.load?.weight_kg ?? null,
            target_rir: p.target_rir ?? 2,
            target_seconds: p.target_seconds ?? null,
          }))
      ).map((s) => ({
        id: newRowId(),
        set_number: s.set_number,
        set_type: s.set_type,
        reps: s.target_reps != null ? String(s.target_reps) : '',
        weight_kg: s.target_weight_kg != null ? String(s.target_weight_kg) : '',
        duration_seconds: s.target_seconds,
        target_reps: s.target_reps,
        target_weight_kg: s.target_weight_kg,
        target_rir: s.target_rir,
        is_completed: false,
        completed_at: null,
        pain_flag: false,
      })),
    }));
}

/** The `exercises` array of POST /sessions/{id}/finish (sessionFinishSchema: every exercise and set carries its id). */
export function toFinishExercises(exercises: DraftExercise[]) {
  return exercises.map((ex, pos) => ({
    id: ex.id,
    exerciseId: ex.exercise.id,
    planExerciseId: ex.plan_exercise_id,
    position: pos,
    supersetGroup: ex.superset_group,
    restSeconds: ex.rest_seconds,
    effort: ex.effort,
    swappedFromExerciseId: ex.swapped_from_exercise_id,
    endedReason: ex.ended_reason,
    sets: ex.sets.map((s, sIdx) => ({
      id: s.id,
      setNumber: sIdx + 1,
      setType: s.set_type,
      reps: s.reps.trim() ? Number(s.reps) : null,
      weightKg: s.weight_kg.trim() ? Number(s.weight_kg) : null,
      durationSeconds: s.duration_seconds,
      targetReps: s.target_reps,
      targetWeightKg: s.target_weight_kg,
      targetRir: s.target_rir,
      isCompleted: s.is_completed,
      completedAt: s.completed_at,
      painFlag: s.pain_flag,
    })),
  }));
}

export function LiveSessionPlayer({
  payload,
  demoMode,
  onToggleDemoMode,
  onClose,
  onFinished,
}: {
  payload: LiveSessionStartPayload;
  demoMode: 'video' | 'still';
  onToggleDemoMode: () => void;
  onClose: () => void;
  onFinished: () => void;
}) {
  const [exercises, setExercises] = useState<DraftExercise[]>(() => {
    try {
      const raw = localStorage.getItem(DRAFT_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed?.clientSessionId === payload.clientSessionId && Array.isArray(parsed.exercises)) {
          return withRowIds(parsed.exercises as DraftExercise[]);
        }
      }
    } catch {
      // ignore storage errors
    }
    return buildInitialDraft(payload);
  });

  const [activeIndex, setActiveIndex] = useState(0);
  const [elapsedSec, setElapsedSec] = useState(() => Math.max(0, Math.floor((Date.now() - Date.parse(payload.startedAt)) / 1000)));
  const [restSeconds, setRestSeconds] = useState<number>(0);
  const [restTotal, setRestTotal] = useState<number>(90);
  const [pausedDemo, setPausedDemo] = useState(false);

  // Swap / Pain modal state
  const [swapForIdx, setSwapForIdx] = useState<number | null>(null);
  const [swapReason, setSwapReason] = useState<'swap' | 'pain'>('swap');
  const [substitutes, setSubstitutes] = useState<SubstituteItem[]>([]);
  const [loadingSubs, setLoadingSubs] = useState(false);

  // Finish state
  const [finishing, setFinishing] = useState(false);
  const [perceivedEffort, setPerceivedEffort] = useState<number>(4);
  const [finishResult, setFinishResult] = useState<SessionFinishResponse | null>(null);
  const [discarding, setDiscarding] = useState(false);

  const startedAtRef = useRef(payload.startedAt);

  // Persist local draft on every edit for offline/crash resilience
  useEffect(() => {
    if (finishResult) return;
    try {
      localStorage.setItem(
        DRAFT_STORAGE_KEY,
        JSON.stringify({ clientSessionId: payload.clientSessionId, exercises })
      );
    } catch {
      // ignore
    }
  }, [exercises, payload.clientSessionId, finishResult]);

  // Session elapsed timer
  useEffect(() => {
    if (finishResult) return;
    const id = setInterval(() => setElapsedSec((s) => s + 1), 1000);
    return () => clearInterval(id);
  }, [finishResult]);

  // Rest timer countdown
  useEffect(() => {
    if (restSeconds <= 0) return;
    const id = setInterval(() => setRestSeconds((s) => (s > 0 ? s - 1 : 0)), 1000);
    return () => clearInterval(id);
  }, [restSeconds]);

  const completedWorkingSets = useMemo(
    () =>
      exercises.reduce(
        (acc, ex) => acc + ex.sets.filter((s) => s.is_completed && s.set_type !== 'warmup').length,
        0
      ),
    [exercises]
  );

  const activeEx = exercises[activeIndex] ?? exercises[0];
  const heroMediaUrl =
    demoMode === 'video' && !pausedDemo
      ? activeEx?.exercise.animation_url || activeEx?.exercise.thumbnail_url || null
      : activeEx?.exercise.thumbnail_url || activeEx?.exercise.animation_url || null;

  const toggleSetComplete = (exIdx: number, setIdx: number) => {
    setExercises((prev) =>
      prev.map((ex, i) => {
        if (i !== exIdx) return ex;
        const nextSets = ex.sets.map((s, j) => {
          if (j !== setIdx) return s;
          const nowDone = !s.is_completed;
          if (nowDone && s.set_type !== 'drop') {
            const rest = ex.rest_seconds || 90;
            setRestTotal(rest);
            setRestSeconds(rest);
          }
          return { ...s, is_completed: nowDone, completed_at: nowDone ? new Date().toISOString() : null };
        });
        return { ...ex, sets: nextSets };
      })
    );
  };

  const updateSetField = (exIdx: number, setIdx: number, field: 'weight_kg' | 'reps', value: string) => {
    setExercises((prev) =>
      prev.map((ex, i) =>
        i !== exIdx
          ? ex
          : {
              ...ex,
              sets: ex.sets.map((s, j) => (j !== setIdx ? s : { ...s, [field]: value })),
            }
      )
    );
  };

  const addSet = (exIdx: number) => {
    setExercises((prev) =>
      prev.map((ex, i) => {
        if (i !== exIdx) return ex;
        const last = ex.sets[ex.sets.length - 1];
        return {
          ...ex,
          sets: [
            ...ex.sets,
            {
              id: newRowId(),
              set_number: ex.sets.length + 1,
              set_type: 'normal',
              reps: last?.reps ?? '10',
              weight_kg: last?.weight_kg ?? '',
              duration_seconds: last?.duration_seconds ?? null,
              target_reps: last?.target_reps ?? null,
              target_weight_kg: last?.target_weight_kg ?? null,
              target_rir: last?.target_rir ?? 2,
              is_completed: false,
              completed_at: null,
              pain_flag: false,
            },
          ],
        };
      })
    );
  };

  const setEffort = (exIdx: number, effort: 'easy' | 'solid' | 'max') => {
    setExercises((prev) => prev.map((ex, i) => (i === exIdx ? { ...ex, effort } : ex)));
  };

  const openSwap = async (exIdx: number, reason: 'swap' | 'pain') => {
    const ex = exercises[exIdx];
    if (!ex) return;
    if (reason === 'pain') {
      setExercises((prev) =>
        prev.map((item, i) =>
          i !== exIdx
            ? item
            : {
                ...item,
                ended_reason: 'pain',
                sets: item.sets.map((s, j) => (j === item.sets.length - 1 ? { ...s, pain_flag: true } : s)),
              }
        )
      );
    }
    setSwapReason(reason);
    setSwapForIdx(exIdx);
    setLoadingSubs(true);
    try {
      const res = await workoutsClient.getSubstitutes(ex.exercise.slug || ex.exercise.id);
      setSubstitutes(res.items ?? []);
    } catch {
      setSubstitutes([]);
    } finally {
      setLoadingSubs(false);
    }
  };

  const applySubstitute = (sub: SubstituteItem) => {
    if (swapForIdx == null) return;
    setExercises((prev) =>
      prev.map((ex, i) =>
        i !== swapForIdx
          ? ex
          : {
              ...ex,
              swapped_from_exercise_id: ex.exercise.id,
              ended_reason: null,
              exercise: sub,
            }
      )
    );
    setSwapForIdx(null);
    toast.success(`Swapped to ${sub.name}`);
  };

  const handleFinish = async () => {
    setFinishing(true);
    try {
      const res = await workoutsClient.finishSession(payload.clientSessionId, {
        mode: payload.mode,
        planDayId: payload.planDayId,
        startedAt: startedAtRef.current,
        endedAt: new Date().toISOString(),
        activeDurationSeconds: Math.max(60, elapsedSec),
        perceivedEffort,
        shortenedToMinutes: payload.shortenedToMinutes,
        exercises: toFinishExercises(exercises),
      });
      try {
        localStorage.removeItem(DRAFT_STORAGE_KEY);
      } catch {
        // ignore
      }
      if (res.discarded) {
        toast.info('No completed working sets — session discarded.');
        onFinished();
        return;
      }
      setFinishResult(res);
    } catch (e: unknown) {
      toast.error(e instanceof Error ? e.message : 'Could not finish session');
    } finally {
      setFinishing(false);
    }
  };

  const handleDiscard = async () => {
    if (!confirm('Discard this workout session?')) return;
    setDiscarding(true);
    try {
      await workoutsClient.abandonSession(payload.clientSessionId);
      localStorage.removeItem(DRAFT_STORAGE_KEY);
    } catch {
      // still exit cleanly
    } finally {
      setDiscarding(false);
      onClose();
    }
  };

  const fmtTime = (sec: number) => `${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`;

  if (finishResult?.summary) {
    const sum = finishResult.summary;
    return (
      <div className="fixed inset-0 z-50 overflow-y-auto bg-[#070A1A] p-4 sm:p-8" data-testid="workout-summary-view">
        <div className="mx-auto max-w-xl rounded-[24px] border border-white/[0.08] bg-[#11162A] p-6">
          <div className="flex items-center gap-3">
            <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-[#1A2036] text-[#22C55E]">
              <Trophy className="h-6 w-6" />
            </div>
            <div>
              <p className="text-[11px] font-semibold uppercase tracking-[0.12em] text-[#22C55E]">SESSION COMPLETE</p>
              <h2 className="text-2xl font-bold text-[#F5F7FF]">{sum.day_name || payload.dayName}</h2>
            </div>
          </div>

          <div className="mt-5 grid grid-cols-3 gap-3">
            <div className="rounded-2xl bg-[#1A2036] p-3">
              <div className="text-xs text-[#AEB6CC]">Duration</div>
              <div className="mt-1 font-mono text-xl font-bold text-[#F5F7FF]">{sum.duration_minutes}m</div>
            </div>
            <div className="rounded-2xl bg-[#1A2036] p-3">
              <div className="text-xs text-[#AEB6CC]">Working sets</div>
              <div className="mt-1 font-mono text-xl font-bold text-[#F5F7FF]">{sum.working_sets}</div>
            </div>
            <div className="rounded-2xl bg-[#1A2036] p-3">
              <div className="text-xs text-[#AEB6CC]">Volume</div>
              <div className="mt-1 font-mono text-xl font-bold text-[#F5F7FF]">{Math.round(sum.volume_kg)} kg</div>
            </div>
          </div>

          {sum.prs.length > 0 && (
            <div className="mt-4 rounded-2xl border border-[#F59E0B]/30 bg-[#1A2036] p-4">
              <p className="text-xs font-semibold uppercase tracking-[0.12em] text-[#F59E0B]">New personal records</p>
              <ul className="mt-2 space-y-1.5">
                {sum.prs.map((pr, idx) => (
                  <li key={idx} className="flex items-center justify-between text-sm text-[#F5F7FF]">
                    <span>{pr.exercise.name}</span>
                    <span className="font-mono text-[#F59E0B]">{Math.round(pr.value)} ({pr.kind})</span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {sum.fitzy_note?.text && (
            <div className="mt-4 rounded-2xl border border-[#22D3EE]/25 bg-[#1A2036] p-4">
              <p className="text-xs font-semibold uppercase tracking-[0.12em] text-[#22D3EE]">Fitzy coach note</p>
              <p className="mt-1 text-sm text-[#F5F7FF]">{sum.fitzy_note.text}</p>
            </div>
          )}

          <button
            type="button"
            onClick={onFinished}
            className="mt-6 h-12 w-full rounded-2xl bg-gradient-to-r from-[#7C3AED] to-[#DB2777] text-sm font-semibold text-white hover:opacity-95"
          >
            Done
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="fixed inset-0 z-50 flex flex-col bg-[#070A1A] text-[#F5F7FF]" data-testid="live-session-player">
      {/* Top Bar */}
      <header className="flex items-center justify-between border-b border-white/[0.07] bg-[#11162A] px-4 py-3">
        <div className="flex items-center gap-3">
          <button
            type="button"
            disabled={discarding}
            onClick={handleDiscard}
            className="rounded-xl border border-white/10 bg-[#1A2036] p-2 text-[#AEB6CC] hover:text-white"
            aria-label="Discard session"
          >
            <X className="h-4 w-4" />
          </button>
          <div>
            <div className="text-sm font-semibold text-[#F5F7FF]">{payload.dayName}</div>
            <div className="flex items-center gap-2 font-mono text-xs text-[#AEB6CC]">
              <Clock className="h-3.5 w-3.5 text-[#22D3EE]" />
              <span>{fmtTime(elapsedSec)}</span>
              <span>·</span>
              <span>{completedWorkingSets} sets done</span>
            </div>
          </div>
        </div>

        <button
          type="button"
          disabled={finishing}
          onClick={handleFinish}
          className="h-10 rounded-xl bg-gradient-to-r from-[#7C3AED] to-[#DB2777] px-4 text-sm font-semibold text-white hover:opacity-95 disabled:opacity-60"
        >
          {finishing ? 'Finishing...' : 'Finish'}
        </button>
      </header>

      {/* Main Content */}
      <div className="mx-auto grid w-full max-w-5xl flex-1 grid-cols-1 gap-5 overflow-y-auto p-4 lg:grid-cols-[320px_minmax(0,1fr)]">
        {/* Left: Exercise Hero Demo + Exercise Selector */}
        <div className="space-y-4">
          {activeEx && (
            <div className="overflow-hidden rounded-[20px] border border-white/[0.07] bg-[#11162A]">
              <div className="relative flex aspect-square items-center justify-center bg-[#0B1024]">
                {heroMediaUrl ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img
                    src={heroMediaUrl}
                    alt={activeEx.exercise.name}
                    className="h-full w-full object-contain p-3"
                  />
                ) : (
                  <div className="text-center text-xs text-[#8E97AE]">No demo media</div>
                )}
                <div className="absolute bottom-3 right-3 flex items-center gap-2">
                  {activeEx.exercise.animation_url && (
                    <button
                      type="button"
                      onClick={() => setPausedDemo((p) => !p)}
                      className="rounded-lg bg-black/60 p-2 text-white hover:bg-black/80"
                      aria-label={pausedDemo ? 'Play demo' : 'Pause demo'}
                    >
                      {pausedDemo ? <Play className="h-3.5 w-3.5" /> : <Pause className="h-3.5 w-3.5" />}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={onToggleDemoMode}
                    className="rounded-lg bg-black/60 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-black/80"
                  >
                    {demoMode === 'video' ? 'Still' : 'Demo'}
                  </button>
                </div>
              </div>
              <div className="p-4">
                <h2 className="text-lg font-bold text-[#F5F7FF]">{activeEx.exercise.name}</h2>
                <p className="mt-1 text-xs capitalize text-[#AEB6CC]">
                  {activeEx.exercise.primary_muscle_groups.join(', ').replace(/_/g, ' ')}
                </p>
                <div className="mt-3 flex gap-2">
                  <button
                    type="button"
                    onClick={() => void openSwap(activeIndex, 'swap')}
                    className="flex flex-1 items-center justify-center gap-1.5 rounded-xl border border-white/10 bg-[#1A2036] py-2 text-xs font-semibold text-[#F5F7FF] hover:bg-white/10"
                  >
                    <ArrowLeftRight className="h-3.5 w-3.5 text-[#22D3EE]" />
                    Swap
                  </button>
                  <button
                    type="button"
                    onClick={() => void openSwap(activeIndex, 'pain')}
                    className="flex flex-1 items-center justify-center gap-1.5 rounded-xl border border-[#F97316]/30 bg-[#1A2036] py-2 text-xs font-semibold text-[#F97316] hover:bg-[#F97316]/10"
                  >
                    <AlertTriangle className="h-3.5 w-3.5" />
                    This hurts
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* Exercise nav list */}
          <div className="rounded-[20px] border border-white/[0.07] bg-[#11162A] p-3">
            <p className="mb-2 px-1 text-[11px] font-semibold uppercase tracking-[0.12em] text-[#8E97AE]">
              Exercises ({exercises.length})
            </p>
            <div className="space-y-1.5">
              {exercises.map((ex, i) => {
                const doneCount = ex.sets.filter((s) => s.is_completed).length;
                return (
                  <button
                    key={`${ex.exercise.id}-${i}`}
                    type="button"
                    onClick={() => setActiveIndex(i)}
                    className={`flex w-full items-center justify-between rounded-xl px-3 py-2.5 text-left text-sm transition ${
                      i === activeIndex
                        ? 'border border-[#8B5CF6] bg-[#1A1640] text-white'
                        : 'border border-transparent bg-[#1A2036]/60 text-[#AEB6CC] hover:bg-[#1A2036]'
                    }`}
                  >
                    <span className="truncate font-medium">{ex.exercise.name}</span>
                    <span className="ml-2 shrink-0 font-mono text-xs text-[#22C55E]">
                      {doneCount}/{ex.sets.length}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        {/* Right: Active Exercise Set Table + Effort + Session Rating */}
        <div className="space-y-4">
          {activeEx && (
            <div className="rounded-[20px] border border-white/[0.07] bg-[#11162A] p-4">
              <div className="flex items-center justify-between">
                <h3 className="text-base font-semibold text-[#F5F7FF]">Sets</h3>
                {activeEx.last_time && (
                  <span className="text-xs text-[#8E97AE]">
                    Last ({activeEx.last_time.date}):{' '}
                    {activeEx.last_time.sets
                      .slice(0, 3)
                      .map((s) => `${s.weight_kg ?? 0}kg×${s.reps ?? 0}`)
                      .join(', ')}
                  </span>
                )}
              </div>

              <div className="mt-3 space-y-2">
                <div className="grid grid-cols-[44px_1fr_1fr_52px] gap-2 px-2 text-[11px] font-semibold uppercase tracking-wider text-[#8E97AE]">
                  <span>Set</span>
                  <span>Weight (kg)</span>
                  <span>Reps</span>
                  <span className="text-center">Done</span>
                </div>
                {activeEx.sets.map((s, sIdx) => (
                  <div
                    key={sIdx}
                    className={`grid grid-cols-[44px_1fr_1fr_52px] items-center gap-2 rounded-2xl border p-2 ${
                      s.is_completed
                        ? 'border-[#22C55E]/40 bg-[#22C55E]/10'
                        : 'border-white/[0.07] bg-[#1A2036]'
                    }`}
                  >
                    <span className="text-center font-mono text-xs font-semibold text-[#AEB6CC]">
                      {s.set_type === 'warmup' ? 'W' : s.set_number}
                    </span>
                    <input
                      type="number"
                      step="0.5"
                      inputMode="decimal"
                      value={s.weight_kg}
                      onChange={(e) => updateSetField(activeIndex, sIdx, 'weight_kg', e.target.value)}
                      placeholder="0"
                      className="h-10 w-full rounded-xl border border-white/10 bg-[#070A1A] px-3 font-mono text-sm text-[#F5F7FF] focus:border-[#8B5CF6] focus:outline-none"
                    />
                    <input
                      type="number"
                      inputMode="numeric"
                      value={s.reps}
                      onChange={(e) => updateSetField(activeIndex, sIdx, 'reps', e.target.value)}
                      placeholder="10"
                      className="h-10 w-full rounded-xl border border-white/10 bg-[#070A1A] px-3 font-mono text-sm text-[#F5F7FF] focus:border-[#8B5CF6] focus:outline-none"
                    />
                    <button
                      type="button"
                      onClick={() => toggleSetComplete(activeIndex, sIdx)}
                      aria-label={`Complete set ${s.set_number}`}
                      className={`mx-auto flex h-10 w-10 items-center justify-center rounded-xl transition ${
                        s.is_completed
                          ? 'bg-[#22C55E] text-[#070A1A]'
                          : 'border border-white/15 bg-[#11162A] text-[#AEB6CC] hover:border-[#22C55E]'
                      }`}
                    >
                      <Check className="h-4 w-4" />
                    </button>
                  </div>
                ))}
              </div>

              <button
                type="button"
                onClick={() => addSet(activeIndex)}
                className="mt-3 flex h-10 w-full items-center justify-center gap-1.5 rounded-xl border border-dashed border-white/15 text-xs font-semibold text-[#AEB6CC] hover:border-white/30 hover:text-white"
              >
                <Plus className="h-3.5 w-3.5" />
                Add set
              </button>

              {/* Effort rating */}
              <div className="mt-4 border-t border-white/[0.07] pt-4">
                <p className="text-xs font-medium text-[#AEB6CC]">How did this exercise feel?</p>
                <div className="mt-2 grid grid-cols-3 gap-2">
                  {(['easy', 'solid', 'max'] as const).map((eff) => (
                    <button
                      key={eff}
                      type="button"
                      onClick={() => setEffort(activeIndex, eff)}
                      className={`h-10 rounded-xl border text-xs font-semibold capitalize transition ${
                        activeEx.effort === eff
                          ? 'border-[#8B5CF6] bg-[#1A1640] text-white'
                          : 'border-white/[0.07] bg-[#1A2036] text-[#AEB6CC] hover:text-white'
                      }`}
                    >
                      {eff}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          )}

          {/* Session effort (1-5) */}
          <div className="rounded-[20px] border border-white/[0.07] bg-[#11162A] p-4">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-[#AEB6CC]">Overall session rating</span>
              <div className="flex gap-1.5">
                {[1, 2, 3, 4, 5].map((n) => (
                  <button
                    key={n}
                    type="button"
                    onClick={() => setPerceivedEffort(n)}
                    className={`h-8 w-8 rounded-lg font-mono text-xs font-semibold ${
                      perceivedEffort === n
                        ? 'border border-[#8B5CF6] bg-[#1A1640] text-white'
                        : 'bg-[#1A2036] text-[#AEB6CC]'
                    }`}
                  >
                    {n}
                  </button>
                ))}
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Bottom Rest Timer Bar */}
      {restSeconds > 0 && (
        <div className="border-t border-white/[0.08] bg-[#11162A] px-4 py-3">
          <div className="mx-auto flex max-w-5xl items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <span className="text-xs font-semibold uppercase tracking-wider text-[#22D3EE]">Rest timer</span>
              <span className="font-mono text-xl font-bold tabular-nums text-[#F5F7FF]">{fmtTime(restSeconds)}</span>
              <span className="hidden text-xs text-[#8E97AE] sm:inline">of {fmtTime(restTotal)}</span>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setRestSeconds((s) => Math.max(0, s - 15))}
                className="rounded-lg border border-white/10 bg-[#1A2036] px-3 py-1.5 font-mono text-xs font-semibold text-[#F5F7FF]"
              >
                -15s
              </button>
              <button
                type="button"
                onClick={() => setRestSeconds((s) => s + 15)}
                className="rounded-lg border border-white/10 bg-[#1A2036] px-3 py-1.5 font-mono text-xs font-semibold text-[#F5F7FF]"
              >
                +15s
              </button>
              <button
                type="button"
                onClick={() => setRestSeconds(0)}
                className="flex items-center gap-1 rounded-lg bg-white/10 px-3 py-1.5 text-xs font-semibold text-white"
              >
                <SkipForward className="h-3.5 w-3.5" />
                Skip
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Swap / Pain Substitute Dialog */}
      <Dialog open={swapForIdx !== null} onOpenChange={(o) => !o && setSwapForIdx(null)}>
        <DialogContent className="border-white/[0.08] bg-[#11162A] text-[#F5F7FF] sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{swapReason === 'pain' ? 'Stop this exercise and swap' : 'Swap exercise'}</DialogTitle>
            <DialogDescription className="text-[#AEB6CC]">
              {swapReason === 'pain'
                ? 'We flagged this exercise so you can skip it safely. If pain persists, check with a qualified professional.'
                : 'Choose a similar movement matched to your equipment.'}
            </DialogDescription>
          </DialogHeader>

          <div className="mt-2 max-h-80 space-y-2 overflow-y-auto">
            {loadingSubs ? (
              <p className="py-6 text-center text-sm text-[#AEB6CC]">Finding substitutes...</p>
            ) : substitutes.length === 0 ? (
              <p className="py-6 text-center text-sm text-[#AEB6CC]">No substitutes available for this movement.</p>
            ) : (
              substitutes.map((sub) => (
                <button
                  key={sub.id}
                  type="button"
                  onClick={() => applySubstitute(sub)}
                  className="flex w-full items-center justify-between rounded-2xl border border-white/[0.07] bg-[#1A2036] p-3 text-left hover:border-[#8B5CF6]"
                >
                  <div>
                    <div className="text-sm font-semibold text-[#F5F7FF]">{sub.name}</div>
                    <div className="text-xs capitalize text-[#AEB6CC]">
                      {sub.equipment_needed.join(', ').replace(/_/g, ' ')}
                    </div>
                  </div>
                  <span className="text-xs font-semibold text-[#A78BFA]">Use</span>
                </button>
              ))
            )}
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
