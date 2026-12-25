/**
 * What /start/finish saves (docs/CONVERSION_SPRINT_SPEC.md §5.4), through two existing routes:
 *  - the commitment: POST /api/mobile/onboarding/commitment (idempotent; the start date is fixed
 *    at the first save),
 *  - the optional body details: PUT /api/mobile/profile.
 * Both are called only after the health-data consent is recorded (FinishStep enforces it).
 *
 * Nothing here writes app onboarding progress or sets `onboarding_completed`: a web-written
 * progress row would be resumed by shipped apps, and the app's own onboarding still runs on first
 * sign-in. The request bodies below hold exactly the fields named, so neither can be sent by
 * accident.
 */
import { wave0Client } from '@/lib/api/wave0-client';
import { webClientHeaders } from '@/lib/api/web-client-headers';
import type { UserCommitmentView } from '@/lib/onboarding/blueprint';

import { isFunnelDays, isFunnelEquipment, isFunnelGoal, type FunnelBody, type FunnelPlan, type FunnelPlanAnswers, type FunnelSex } from './answers';

/** The body of the commitment save: the three plan answers and the template the Blueprint matched. */
export function commitmentRequest(answers: FunnelPlanAnswers, plan: FunnelPlan) {
  return {
    goal: answers.goal,
    templateKey: plan.blueprint.workout.templateKey,
    equipment: answers.equipment,
    daysPerWeek: answers.daysPerWeek,
  };
}

export async function saveFunnelCommitment(answers: FunnelPlanAnswers, plan: FunnelPlan): Promise<UserCommitmentView> {
  const { commitment } = await wave0Client.saveCommitment(commitmentRequest(answers, plan));
  return commitment;
}

/**
 * The plan answers of a commitment saved earlier (another tab, an earlier visit), when it holds
 * all three in the quiz's own values. Null otherwise: the lost-answers form then asks again.
 */
export function answersFromCommitment(commitment: Pick<UserCommitmentView, 'goal' | 'equipment' | 'daysPerWeek' | 'status'> | null | undefined): FunnelPlanAnswers | null {
  if (!commitment || commitment.status !== 'active') return null;
  const { goal, equipment, daysPerWeek } = commitment;
  if (!isFunnelGoal(goal) || !isFunnelEquipment(equipment) || !isFunnelDays(daysPerWeek)) return null;
  return { goal, equipment, daysPerWeek, activity: null };
}

/** The body of the profile update: height, weight and, when answered, sex. No other field. */
export function profileRequest(body: FunnelBody): { heightCm: number; weightKg: number; gender?: FunnelSex } {
  return { heightCm: body.heightCm, weightKg: body.weightKg, ...(body.sex ? { gender: body.sex } : {}) };
}

/** Saves the body details. Resolves true only when the server stored them. Never throws. */
export async function saveBodyDetails(body: FunnelBody): Promise<boolean> {
  try {
    const res = await fetch('/api/mobile/profile', {
      method: 'PUT',
      credentials: 'include',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json', ...webClientHeaders() },
      body: JSON.stringify(profileRequest(body)),
    });
    const json = (await res.json().catch(() => null)) as { success?: boolean } | null;
    return res.ok && json?.success === true;
  } catch {
    return false;
  }
}
