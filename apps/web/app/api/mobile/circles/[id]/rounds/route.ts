import { type NextRequest } from 'next/server';
import { z } from 'zod';

import { mobileFail, mobileOk } from '@/lib/api/mobile-envelope';
import { reportRouteError } from '@/lib/api/route-errors';
import { requireMobileAuth } from '@/lib/middleware/mobile-auth';
import { CircleRoundService, RoundError } from '@/lib/services/circle-round-service';
import { CircleService } from '@/lib/services/circle-service';
import { resolveClientTimezone } from '@/lib/streaks/client-timezone';
import { isUuid, normalizeId } from '@/lib/validation/circle-validation';
import { safeParseLenient } from '@/lib/validation/lenient-parse';

export const dynamic = 'force-dynamic';

const DAY = z.string().regex(/^\d{4}-\d{2}-\d{2}/).transform((v) => v.slice(0, 10));
const bodySchema = z
  .object({
    name: z.string().max(80).optional(),
    first_day: DAY.optional(),
    last_day: DAY.optional(),
    firstDay: DAY.optional(),
    lastDay: DAY.optional(),
    daily_goal_steps: z.number().int().nullable().optional(),
    dailyGoalSteps: z.number().int().nullable().optional(),
  })
  .passthrough();

/**
 * POST /api/mobile/circles/[id]/rounds — start the next round of a finished circle
 * with the same members (everyone in, can opt out). docs/CIRCLE_ROUNDS_SPEC.md §2.
 * Responds with the updated circle (GET /api/mobile/circles/[id] shape).
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const startTime = Date.now();
  try {
    const user = await requireMobileAuth(request);
    const { id: rawId } = await params;
    if (!isUuid(rawId)) return mobileFail('INVALID_CIRCLE_ID', 'Invalid circle ID format', 400);
    const circleId = normalizeId(rawId);
    const raw = await request.json().catch(() => ({}));
    const parsed = safeParseLenient(bodySchema, raw ?? {});
    if (!parsed.success) return mobileFail('VALIDATION_ERROR', 'Invalid round details', 400);
    const b = parsed.data;
    const tz = resolveClientTimezone(request);

    await CircleRoundService.startRound(
      circleId,
      user.id,
      {
        name: b.name,
        first_day: b.first_day ?? b.firstDay,
        last_day: b.last_day ?? b.lastDay,
        daily_goal_steps: b.daily_goal_steps ?? b.dailyGoalSteps,
      },
      tz
    );
    return mobileOk(await CircleService.getCircle(circleId, tz, user.id), startTime);
  } catch (error: any) {
    if (error instanceof RoundError) return mobileFail(error.code, error.message, error.status);
    if (error?.message === 'Unauthorized') return mobileFail('UNAUTHORIZED', 'Invalid or expired token', 401);
    reportRouteError('mobile/circles/[id]/rounds', error);
    return mobileFail('INTERNAL_SERVER_ERROR', 'An unexpected error occurred', 500);
  }
}
