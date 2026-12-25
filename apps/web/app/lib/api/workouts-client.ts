/**
 * Typed web API client for Workouts v1.2.0 + Pro Gate (/api/mobile/workouts/*).
 * Preserves 403 PREMIUM_REQUIRED paywall payloads cleanly so the UI opens the
 * contextual Workouts Pro modal without guessing.
 */
import type {
  FitzyPlanResponse,
  LibraryDetailResponse,
  LibraryListResponse,
  PlanResponse,
  PlansListResponse,
  ProposalAcceptResponse,
  ProposalDeclineReason,
  ProposalDeclineResponse,
  SessionDetailResponse,
  SessionFinishResponse,
  SessionResponse,
  SubstitutesResponse,
  TemplateDetailResponse,
  TemplatesListResponse,
  TodayResponse,
  TrainingProfileResponse,
  WorkoutPaywall,
} from '@/lib/workouts/types';

import { webClientHeaders } from './web-client-headers';

export class WorkoutPremiumError extends Error {
  readonly paywall: WorkoutPaywall | null;
  constructor(message: string, paywall: WorkoutPaywall | null) {
    super(message);
    this.name = 'WorkoutPremiumError';
    this.paywall = paywall;
  }
}

/**
 * A failed workouts request that is not a Pro gate. Still an `Error` with the server's message, so
 * call sites that only show `e.message` keep working; flows that need to tell failures apart read
 * `status` / `code` / `detailCode`.
 * - `code`: the envelope's `error.code` (`AI_CONSENT_REQUIRED`, `RATE_LIMITED`, `AI_UNAVAILABLE`, ...),
 *   or `NETWORK_ERROR` / `TIMEOUT` when no answer arrived (`status` 0).
 * - `detailCode`: `error.details.code` (e.g. `PROFILE_REQUIRED` on a 400).
 */
export class WorkoutApiError extends Error {
  readonly status: number;
  readonly code: string | null;
  readonly detailCode: string | null;
  constructor(message: string, info: { status: number; code?: string | null; detailCode?: string | null }) {
    super(message);
    this.name = 'WorkoutApiError';
    this.status = info.status;
    this.code = info.code ?? null;
    this.detailCode = info.detailCode ?? null;
  }
}

/**
 * How long the browser waits for `POST /fitzy/plan/update`. The route runs two model calls and may
 * take its full `maxDuration` (120 s); a little longer here so the server's own answer always wins.
 */
export const FITZY_PLAN_UPDATE_TIMEOUT_MS = 130_000;

/** The §0 envelope, as far as this client reads it. */
interface WorkoutEnvelope {
  data?: unknown;
  message?: string;
  error?: {
    code?: unknown;
    message?: string;
    paywall?: WorkoutPaywall | null;
    details?: { code?: unknown; paywall?: WorkoutPaywall | null } | null;
  } | null;
}

/**
 * The capability tokens this client has always declared (Workouts cards and the streak
 * celebration). The shared helper appends the web's base tokens (`consents_v1`, `conversion@1`)
 * once, and X-App-Platform: web and x-client-timezone (CONVERSION_SPRINT_SPEC §3.1).
 */
export const WORKOUTS_CLIENT_FEATURES: readonly string[] = ['workouts_teaser@1', 'workout_today@1', 'streak_celebration_v1'];

async function wJson<T>(url: string, init?: RequestInit, opts: { timeoutMs?: number } = {}): Promise<T> {
  const controller = opts.timeoutMs ? new AbortController() : null;
  let timedOut = false;
  const timer = controller
    ? setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, opts.timeoutMs)
    : null;
  let res: Response;
  let body: WorkoutEnvelope;
  try {
    res = await fetch(url, {
      credentials: 'include',
      cache: 'no-store',
      ...(controller ? { signal: controller.signal } : {}),
      ...init,
      headers: {
        'Content-Type': 'application/json',
        ...webClientHeaders({ features: WORKOUTS_CLIENT_FEATURES }),
        ...(init?.headers ?? {}),
      },
    });
    body = ((await res.json().catch(() => ({}))) ?? {}) as WorkoutEnvelope;
  } catch (err) {
    // No answer at all (offline, dropped connection, or our own timeout).
    throw new WorkoutApiError(err instanceof Error ? err.message : 'Workouts request failed', {
      status: 0,
      code: timedOut ? 'TIMEOUT' : 'NETWORK_ERROR',
    });
  } finally {
    if (timer) clearTimeout(timer);
  }
  // The timeout fired while the body was still arriving: what was read is not an answer.
  if (timedOut) throw new WorkoutApiError('Workouts request timed out', { status: 0, code: 'TIMEOUT' });
  if (res.status === 403 && body.error?.code === 'PREMIUM_REQUIRED') {
    throw new WorkoutPremiumError(body.error.message || 'Workouts Pro required', body.error.paywall ?? body.error.details?.paywall ?? null);
  }
  if (!res.ok) {
    const code = body.error?.code;
    const detailCode = body.error?.details?.code;
    throw new WorkoutApiError(body.error?.message || body.message || `Workouts request failed (${res.status})`, {
      status: res.status,
      code: typeof code === 'string' ? code : null,
      detailCode: typeof detailCode === 'string' ? detailCode : null,
    });
  }
  return (body.data ?? body) as T;
}

export interface WorkoutHistoryItem {
  id: string;
  exercise_type: string;
  day_name?: string | null;
  exercise_date: string;
  duration_minutes: number;
  status?: string | null;
  summary?: {
    sets_completed?: number;
    working_sets?: number;
    volume_kg?: number;
    prs?: Array<{ exercise?: { name?: string }; kind?: string; value?: number }>;
  } | null;
}

export interface WorkoutPrItem {
  id: string;
  exercise_id: string;
  exercise_name?: string;
  exercise?: { id: string; slug: string; name: string };
  kind: string;
  value: number;
  weight_kg?: number | null;
  reps?: number | null;
  achieved_at: string;
}

export const workoutsClient = {
  getToday(shortenMinutes?: number): Promise<TodayResponse> {
    const qs = shortenMinutes ? `?shorten=${shortenMinutes}` : '';
    return wJson(`/api/mobile/workouts/today${qs}`);
  },
  skipToday(): Promise<{ ok: boolean }> {
    return wJson('/api/mobile/workouts/today/skip', { method: 'POST', body: JSON.stringify({}) });
  },
  swapToday(planDayId: string): Promise<TodayResponse> {
    return wJson('/api/mobile/workouts/today/swap', { method: 'POST', body: JSON.stringify({ planDayId }) });
  },
  getProfile(): Promise<TrainingProfileResponse> {
    return wJson('/api/mobile/workouts/profile');
  },
  saveProfile(body: Record<string, unknown>): Promise<TrainingProfileResponse> {
    return wJson('/api/mobile/workouts/profile', { method: 'PUT', body: JSON.stringify(body) });
  },
  getTemplates(): Promise<TemplatesListResponse> {
    return wJson('/api/mobile/workouts/templates');
  },
  getTemplateDetail(key: string): Promise<TemplateDetailResponse> {
    return wJson(`/api/mobile/workouts/templates/${encodeURIComponent(key)}`);
  },
  instantiateTemplate(key: string, body: { activate?: boolean; name?: string } = { activate: true }): Promise<PlanResponse> {
    return wJson(`/api/mobile/workouts/templates/${encodeURIComponent(key)}/instantiate`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },
  getPlans(): Promise<PlansListResponse> {
    return wJson('/api/mobile/workouts/plans');
  },
  getPlan(id: string): Promise<PlanResponse> {
    return wJson(`/api/mobile/workouts/plans/${encodeURIComponent(id)}`);
  },
  activatePlan(id: string): Promise<PlanResponse> {
    return wJson(`/api/mobile/workouts/plans/${encodeURIComponent(id)}/activate`, { method: 'POST', body: JSON.stringify({}) });
  },
  getLibrary(params: { q?: string; muscle?: string; equipment?: string; coreOnly?: boolean; limit?: number } = {}): Promise<LibraryListResponse> {
    const sp = new URLSearchParams();
    if (params.q) sp.set('q', params.q);
    if (params.muscle) sp.set('muscle', params.muscle);
    if (params.equipment) sp.set('equipment', params.equipment);
    if (params.coreOnly) sp.set('coreOnly', 'true');
    sp.set('limit', String(params.limit ?? 48));
    return wJson(`/api/mobile/workouts/library?${sp.toString()}`);
  },
  getExerciseDetail(idOrSlug: string): Promise<LibraryDetailResponse> {
    return wJson(`/api/mobile/workouts/library/${encodeURIComponent(idOrSlug)}`);
  },
  getSubstitutes(idOrSlug: string): Promise<SubstitutesResponse> {
    return wJson(`/api/mobile/workouts/library/${encodeURIComponent(idOrSlug)}/substitutes`);
  },
  getHistory(limit = 25): Promise<{ items: WorkoutHistoryItem[] }> {
    return wJson(`/api/mobile/workouts/history?limit=${limit}`);
  },
  getPrs(): Promise<{ items: WorkoutPrItem[] }> {
    return wJson('/api/mobile/workouts/prs');
  },
  startSession(clientSessionId: string, body: Record<string, unknown>): Promise<SessionResponse> {
    return wJson(`/api/mobile/workouts/sessions/${encodeURIComponent(clientSessionId)}`, {
      method: 'PUT',
      body: JSON.stringify(body),
    });
  },
  getSession(id: string): Promise<SessionDetailResponse> {
    return wJson(`/api/mobile/workouts/sessions/${encodeURIComponent(id)}`);
  },
  finishSession(clientSessionId: string, body: Record<string, unknown>): Promise<SessionFinishResponse> {
    return wJson(`/api/mobile/workouts/sessions/${encodeURIComponent(clientSessionId)}/finish`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },
  abandonSession(clientSessionId: string): Promise<{ session: unknown }> {
    return wJson(`/api/mobile/workouts/sessions/${encodeURIComponent(clientSessionId)}/abandon`, {
      method: 'POST',
      body: JSON.stringify({ reason: 'user' }),
    });
  },
  markEndedSheetSeen(): Promise<{ seen: boolean }> {
    return wJson('/api/mobile/workouts/access/ended-sheet-seen', { method: 'POST', body: JSON.stringify({}) });
  },
  /**
   * "Something changed" (docs/WORKOUTS_SPEC.md §3.13, §8.10): the person says what is different and
   * Fitzy answers with a plan suggestion. Nothing is saved until `acceptProposal`. Slow (two model
   * calls), so it has its own timeout; callers must not send it twice.
   */
  fitzyPlanUpdate(message: string): Promise<FitzyPlanResponse> {
    return wJson(
      '/api/mobile/workouts/fitzy/plan/update',
      { method: 'POST', body: JSON.stringify({ message }) },
      { timeoutMs: FITZY_PLAN_UPDATE_TIMEOUT_MS }
    );
  },
  /** Creates and activates the suggested plan, and saves its `profile_changes` to the training profile (§3.11, §8.10). */
  acceptProposal(id: string, body: { activate?: boolean; name?: string } = { activate: true }): Promise<ProposalAcceptResponse> {
    return wJson(`/api/mobile/workouts/proposals/${encodeURIComponent(id)}/accept`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },
  /** Turns the suggestion down; nothing about the plan or the profile changes (§3.11). */
  declineProposal(id: string, reason: ProposalDeclineReason = 'not_now'): Promise<ProposalDeclineResponse> {
    return wJson(`/api/mobile/workouts/proposals/${encodeURIComponent(id)}/decline`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    });
  },
};
