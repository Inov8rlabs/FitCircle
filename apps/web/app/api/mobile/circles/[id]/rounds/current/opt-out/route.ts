import { type NextRequest } from 'next/server';

import { mobileFail, mobileOk } from '@/lib/api/mobile-envelope';
import { reportRouteError } from '@/lib/api/route-errors';
import { requireMobileAuth } from '@/lib/middleware/mobile-auth';
import { CircleRoundService, RoundError } from '@/lib/services/circle-round-service';
import { isUuid, normalizeId } from '@/lib/validation/circle-validation';

export const dynamic = 'force-dynamic';

/** POST /api/mobile/circles/[id]/rounds/current/opt-out — sit the current round out (idempotent). */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const startTime = Date.now();
  try {
    const user = await requireMobileAuth(request);
    const { id: rawId } = await params;
    if (!isUuid(rawId)) return mobileFail('INVALID_CIRCLE_ID', 'Invalid circle ID format', 400);
    const round = await CircleRoundService.setOptOut(normalizeId(rawId), user.id, true);
    return mobileOk({ round }, startTime);
  } catch (error: any) {
    if (error instanceof RoundError) return mobileFail(error.code, error.message, error.status);
    if (error?.message === 'Unauthorized') return mobileFail('UNAUTHORIZED', 'Invalid or expired token', 401);
    reportRouteError('mobile/circles/[id]/rounds/current/opt-out', error);
    return mobileFail('INTERNAL_SERVER_ERROR', 'An unexpected error occurred', 500);
  }
}
