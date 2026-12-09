import type { NextRequest } from 'next/server';

import { idParamSchema } from '@/lib/workouts/fitzy/http';
import { proposalDeclineSchema } from '@/lib/workouts/schemas';
import { parseBody, parseQuery, workoutRoute } from '@/lib/workouts/services/plans-http';
import { TrainingProfileService, headerTimeZone } from '@/lib/workouts/services/profile-service';
import { WorkoutProposalService } from '@/lib/workouts/services/proposals-service';

/** POST /api/mobile/workouts/proposals/{id}/decline { reason? } → { proposal } (docs/WORKOUTS_SPEC.md §3.11). */
export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return workoutRoute('POST /api/mobile/workouts/proposals/[id]/decline', request, async ({ userId }) => {
    const { id } = parseQuery(await params, idParamSchema);
    const input = await parseBody(request, proposalDeclineSchema, true);
    const ctx = await TrainingProfileService.context(userId, headerTimeZone(request.headers));
    return { data: await WorkoutProposalService.decline(userId, id, input, ctx) };
  });
}
