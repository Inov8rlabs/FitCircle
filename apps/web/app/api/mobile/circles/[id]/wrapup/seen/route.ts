import { type NextRequest } from 'next/server';

import { mobileFail, mobileOk } from '@/lib/api/mobile-envelope';
import { reportRouteError } from '@/lib/api/route-errors';
import { requireMobileAuth } from '@/lib/middleware/mobile-auth';
import { CircleWrapupService } from '@/lib/services/circle-wrapup-service';
import { isUuid, normalizeId } from '@/lib/validation/circle-validation';

export const dynamic = 'force-dynamic';

/** POST /api/mobile/circles/[id]/wrapup/seen — the celebration was dismissed (idempotent). */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const startTime = Date.now();
  try {
    const user = await requireMobileAuth(request);
    const { id: rawId } = await params;
    if (!isUuid(rawId)) return mobileFail('INVALID_CIRCLE_ID', 'Invalid circle ID format', 400);
    const ok = await CircleWrapupService.markSeen(normalizeId(rawId), user.id);
    if (!ok) return mobileFail('FORBIDDEN', 'You must be a member of this circle', 403);
    return mobileOk({ seen: true }, startTime);
  } catch (error: any) {
    if (error?.message === 'Unauthorized') return mobileFail('UNAUTHORIZED', 'Invalid or expired token', 401);
    reportRouteError('mobile/circles/[id]/wrapup/seen', error);
    return mobileFail('INTERNAL_SERVER_ERROR', 'An unexpected error occurred', 500);
  }
}
