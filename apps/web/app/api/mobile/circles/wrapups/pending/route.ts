import { type NextRequest } from 'next/server';

import { mobileFail, mobileOk } from '@/lib/api/mobile-envelope';
import { reportRouteError } from '@/lib/api/route-errors';
import { requireMobileAuth } from '@/lib/middleware/mobile-auth';
import { CircleWrapupService } from '@/lib/services/circle-wrapup-service';

export const dynamic = 'force-dynamic';

/**
 * GET /api/mobile/circles/wrapups/pending — finalized circle wrap-ups the caller
 * hasn't dismissed (newest first, max 5). docs/CIRCLE_WRAPUP_SPEC.md §2.
 */
export async function GET(request: NextRequest) {
  const startTime = Date.now();
  try {
    const user = await requireMobileAuth(request);
    return mobileOk({ wrapups: await CircleWrapupService.pending(user.id) }, startTime);
  } catch (error: any) {
    if (error?.message === 'Unauthorized') return mobileFail('UNAUTHORIZED', 'Invalid or expired token', 401);
    reportRouteError('mobile/circles/wrapups/pending', error);
    return mobileFail('INTERNAL_SERVER_ERROR', 'An unexpected error occurred', 500);
  }
}
