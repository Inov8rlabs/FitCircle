import { type NextRequest } from 'next/server';

import { mobileFailFrom, ok, readJson } from '@/lib/experiments/http';
import { requireMobileAuth } from '@/lib/middleware/mobile-auth';
import { QuickSaveService, quickSaveCompleteSchema } from '@/lib/services/quick-save-service';
import { resolveClientTimezone } from '@/lib/streaks/client-timezone';
import { parseLenient } from '@/lib/validation/lenient-parse';

export const dynamic = 'force-dynamic';

/**
 * POST /api/mobile/quick-save/complete
 * Completes a 5-Minute Save micro-action (always Free; auto-claims streak on express_move / walk_10).
 */
export async function POST(request: NextRequest) {
  const startTime = Date.now();
  try {
    const user = await requireMobileAuth(request);
    const input = parseLenient(quickSaveCompleteSchema, await readJson(request));
    const tz = resolveClientTimezone(request);
    const features = request.headers.get('x-client-features') ?? '';
    const inAppCelebration = features.includes('streak_celebration_v1');
    const result = await QuickSaveService.complete(user.id, {
      actionKind: input.actionKind,
      source: input.source,
      timezone: tz,
      inAppCelebration,
    });
    return ok(result, startTime);
  } catch (error) {
    return mobileFailFrom(error, 'quick-save/complete POST');
  }
}
