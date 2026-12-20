/**
 * Typed web API client for Wave 0 Q5 Sprint endpoints (uses cookie auth via requireMobileAuth).
 */
import type { BlueprintEquipment, OnboardingBlueprint, UserCommitmentView } from '@/lib/onboarding/blueprint';
import type { PlanTargets } from '@/lib/onboarding/plan';
import type { QuickSaveActionKind, QuickSaveCompleteResult, QuickSaveSource } from '@/lib/quick-save/types';
import type { SquadJoinResult, SquadMatchPreview, SquadTrack } from '@/lib/squads/types';

function tzHeader(): Record<string, string> {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return tz ? { 'x-client-timezone': tz } : {};
  } catch {
    return {};
  }
}

async function apiJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    credentials: 'include',
    cache: 'no-store',
    ...init,
    headers: {
      'Content-Type': 'application/json',
      'X-App-Platform': 'web',
      ...tzHeader(),
      ...(init?.headers ?? {}),
    },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = body?.error?.message || body?.message || `Request failed (${res.status})`;
    throw new Error(msg);
  }
  return (body?.data ?? body) as T;
}

export type OnboardingPlanWithBlueprint = PlanTargets & { blueprint: OnboardingBlueprint };

export const wave0Client = {
  fetchOnboardingPlan(body: {
    goal: string;
    heightCm?: number | null;
    weightKg?: number | null;
    targetWeightKg?: number | null;
    sex?: string | null;
    dateOfBirth?: string | null;
    activityLevel?: string | null;
    equipment?: BlueprintEquipment | null;
    daysPerWeek?: number | null;
  }): Promise<OnboardingPlanWithBlueprint> {
    return apiJson('/api/mobile/onboarding/plan', { method: 'POST', body: JSON.stringify(body) });
  },

  getCommitment(): Promise<{ commitment: UserCommitmentView | null }> {
    return apiJson('/api/mobile/onboarding/commitment');
  },

  saveCommitment(body: {
    goal: string;
    templateKey?: string | null;
    equipment?: BlueprintEquipment | null;
    daysPerWeek?: number;
  }): Promise<{ commitment: UserCommitmentView }> {
    return apiJson('/api/mobile/onboarding/commitment', { method: 'POST', body: JSON.stringify(body) });
  },

  previewStarterSquad(track?: SquadTrack | null): Promise<SquadMatchPreview> {
    const qs = track ? `?track=${encodeURIComponent(track)}` : '';
    return apiJson(`/api/mobile/squads/match${qs}`);
  },

  joinStarterSquad(body: {
    track?: SquadTrack | null;
    source: 'onboarding' | 'home_feed' | 'circles_tab' | 'web_onboarding';
  }): Promise<SquadJoinResult> {
    return apiJson('/api/mobile/squads/join', { method: 'POST', body: JSON.stringify(body) });
  },

  completeQuickSave(body: {
    actionKind: QuickSaveActionKind;
    source?: QuickSaveSource;
  }): Promise<QuickSaveCompleteResult> {
    return apiJson('/api/mobile/quick-save/complete', { method: 'POST', body: JSON.stringify(body) });
  },

  async dismissFeedCard(decisionId: string | null, cardId: string, cardType: string, position: number): Promise<void> {
    if (!decisionId) return;
    await fetch('/api/mobile/home-feed/events', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json', 'X-App-Platform': 'web', ...tzHeader() },
      body: JSON.stringify({
        decision_id: decisionId,
        events: [{ card_id: cardId, card_type: cardType, position, event: 'dismiss', at: new Date().toISOString() }],
      }),
    }).catch(() => {});
  },
};
