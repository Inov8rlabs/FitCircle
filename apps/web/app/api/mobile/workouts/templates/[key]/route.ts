import type { NextRequest } from 'next/server';

import { workoutRoute } from '@/lib/workouts/services/plans-http';
import { TrainingProfileService, headerTimeZone } from '@/lib/workouts/services/profile-service';
import { WorkoutTemplateService } from '@/lib/workouts/services/templates-service';

/** GET /api/mobile/workouts/templates/{key} → { template, preview: PlanDraft, adaptations } (§3.4). */
export async function GET(request: NextRequest, { params }: { params: Promise<{ key: string }> }) {
  return workoutRoute('GET /api/mobile/workouts/templates/[key]', request, async ({ userId }) => {
    const { key } = await params;
    const ctx = await TrainingProfileService.context(userId, headerTimeZone(request.headers));
    return { data: await WorkoutTemplateService.detail(key, ctx) };
  });
}
