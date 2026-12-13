import type { NextRequest } from 'next/server';

import { idParamSchema } from '@/lib/workouts/fitzy/http';
import { proposalAcceptSchema } from '@/lib/workouts/schemas';
import { WorkoutAccessService } from '@/lib/workouts/services/access-service';
import { parseBody, parseQuery, workoutRoute } from '@/lib/workouts/services/plans-http';
import { TrainingProfileService, headerTimeZone } from '@/lib/workouts/services/profile-service';
import { WorkoutProposalService } from '@/lib/workouts/services/proposals-service';

/**
 * POST /api/mobile/workouts/proposals/{id}/accept  { activate?, name? } → { proposal, plan }
 * (docs/WORKOUTS_SPEC.md §3.11). 409 PROPOSAL_NOT_PENDING | PLAN_CHANGED, 422 PLAN_INVALID,
 * 403 PREMIUM_REQUIRED (plan limit for new plans).
 */
export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return workoutRoute('POST /api/mobile/workouts/proposals/[id]/accept', request, async ({ userId }) => {
    await WorkoutAccessService.requireTraining(userId, 'workout_plan_save', { action: 'proposal_accept', request });
    const { id } = parseQuery(await params, idParamSchema);
    const input = await parseBody(request, proposalAcceptSchema, true);
    const ctx = await TrainingProfileService.context(userId, headerTimeZone(request.headers));
    return { data: await WorkoutProposalService.accept(userId, id, input, ctx) };
  });
}
