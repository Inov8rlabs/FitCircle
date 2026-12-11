import { type NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';

import { requireMobileAuth } from '@/lib/middleware/mobile-auth';
import { StreakClaimingService } from '@/lib/services/streak-claiming-service';

/**
 * GET /api/streaks/shields
 * Get user's available streak shields by type
 *
 * Response:
 * {
 *   "freezes": 1,
 *   "milestone_shields": 2,
 *   "purchased": 0,
 *   "total": 3,
 *   "unlimited": false,
 *   "cap": 3,                       // = shield_rules.max_balance
 *   "shield_rules": { "earn_interval_days": 7, "starter_count": 2, "max_balance": 3 },
 *   "last_freeze_reset": null,
 *   "next_freeze_reset": "2025-10-28T00:00:00Z"
 * }
 */
export async function GET(request: NextRequest) {
  try {
    // 1. Verify mobile authentication (Bearer token)
    const user = await requireMobileAuth(request);

    // 2. Get shield status
    const shields = await StreakClaimingService.getAvailableShields(user.id);

    return NextResponse.json(shields);
  } catch (error: any) {
    console.error('[GET /api/streaks/shields] Error:', error);
    // An expired/invalid token must surface as 401 so the client can refresh and
    // retry — not a 500, which the app can't recover from and which shows up in
    // Sentry as a server error (FITCIRCLE-IOS-2).
    if (error?.message === 'Unauthorized') {
      return NextResponse.json(
        { success: false, error: { code: 'UNAUTHORIZED', message: 'Invalid or expired token' } },
        { status: 401 }
      );
    }

    if (error?.message === 'Unauthorized') {
      return NextResponse.json(
        {
          success: false,
          error: { code: 'UNAUTHORIZED', message: 'Invalid or expired token' },
        },
        { status: 401 }
      );
    }

    Sentry.captureException(error, {
      level: 'error',
      tags: { feature: 'streaks', route: 'shields' },
    });

    return NextResponse.json(
      {
        success: false,
        error: {
          code: 'INTERNAL_SERVER_ERROR',
          message: 'An unexpected error occurred',
        },
      },
      { status: 500 }
    );
  }
}
