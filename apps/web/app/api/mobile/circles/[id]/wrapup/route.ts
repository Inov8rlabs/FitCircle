import { type NextRequest } from 'next/server';

import { mobileFail, mobileOk } from '@/lib/api/mobile-envelope';
import { reportRouteError } from '@/lib/api/route-errors';
import { requireMobileAuth } from '@/lib/middleware/mobile-auth';
import { CircleWrapupService } from '@/lib/services/circle-wrapup-service';
import { isUuid, normalizeId } from '@/lib/validation/circle-validation';

export const dynamic = 'force-dynamic';

/**
 * GET /api/mobile/circles/[id]/wrapup[?round=N] — final standings for the caller
 * (docs/CIRCLE_WRAPUP_SPEC.md §2; past rounds: docs/CIRCLE_ROUNDS_SPEC.md §2).
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const startTime = Date.now();
  try {
    const user = await requireMobileAuth(request);
    const { id: rawId } = await params;
    if (!isUuid(rawId)) return mobileFail('INVALID_CIRCLE_ID', 'Invalid circle ID format', 400);
    const round = Number(request.nextUrl.searchParams.get('round')) || null;
    const res = await CircleWrapupService.forViewer(normalizeId(rawId), user.id, round);
    if (res.ok) return mobileOk(res.wrapup, startTime);
    if (res.code === 'NOT_FOUND') return mobileFail('CIRCLE_NOT_FOUND', 'Circle not found', 404);
    if (res.code === 'FORBIDDEN') return mobileFail('FORBIDDEN', 'You must be a member of this circle', 403);
    return mobileFail('NOT_FINAL', 'This circle has not finished yet', 404);
  } catch (error: any) {
    if (error?.message === 'Unauthorized') return mobileFail('UNAUTHORIZED', 'Invalid or expired token', 401);
    reportRouteError('mobile/circles/[id]/wrapup', error);
    return mobileFail('INTERNAL_SERVER_ERROR', 'An unexpected error occurred', 500);
  }
}
