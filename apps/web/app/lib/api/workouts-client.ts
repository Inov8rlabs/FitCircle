/**
 * Typed web API client for Workouts v1.2.0 + Pro Gate (/api/mobile/workouts/*).
 * Preserves 403 PREMIUM_REQUIRED paywall payloads cleanly so the UI opens the
 * contextual Workouts Pro modal without guessing.
 */
import type {
  LibraryDetailResponse,
  LibraryListResponse,
  PlanResponse,
  PlansListResponse,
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

export class WorkoutPremiumError extends Error {
  readonly paywall: WorkoutPaywall | null;
  constructor(message: string, paywall: WorkoutPaywall | null) {
    super(message);
    this.name = 'WorkoutPremiumError';
    this.paywall = paywall;
  }
}

function tzHeader(): Record<string, string> {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return tz ? { 'x-client-timezone': tz } : {};
  } catch {
    return {};
  }
}

async function wJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    credentials: 'include',
    cache: 'no-store',
    ...init,
    headers: {
      'Content-Type': 'application/json',
      'X-App-Platform': 'web',
      'X-Client-Features': 'workouts_teaser@1,workout_today@1,streak_celebration_v1',
      ...tzHeader(),
      ...(init?.headers ?? {}),
    },
  });
  const body = await res.json().catch(() => ({}));
  if (res.status === 403 && body?.error?.code === 'PREMIUM_REQUIRED') {
    throw new WorkoutPremiumError(
      body?.error?.message || 'Workouts Pro required',
      (body?.error?.paywall ?? body?.error?.details?.paywall ?? null) as WorkoutPaywall | null
    );
  }
  if (!res.ok) {
    throw new Error(body?.error?.message || body?.message || `Workouts request failed (${res.status})`);
  }
  return (body?.data ?? body) as T;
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
};
