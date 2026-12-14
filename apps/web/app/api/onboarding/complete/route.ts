import { type NextRequest, NextResponse } from 'next/server';

import { Ga4ConversionService } from '@/lib/ads/services/ga4-conversion-service';
import { requireMobileAuth } from '@/lib/middleware/mobile-auth';
import { OnboardingService } from '@/lib/services/onboarding-service';
import { runAfterResponse } from '@/lib/utils/after-response';

/**
 * POST /api/onboarding/complete
 * Mark onboarding as complete
 * - Award achievement
 * - Grant XP
 * - Set user status to active
 */
export async function POST(request: NextRequest) {
  const startTime = Date.now();

  try {
    const user = await requireMobileAuth(request);

    console.log('[Onboarding API] Completing onboarding for user:', user.id);

    const result = await OnboardingService.completeOnboarding(user.id);
    // GA4 `tutorial_complete` (docs/GA4_SERVER_CONVERSIONS.md): once per user, after the response.
    if (Ga4ConversionService.enabled()) {
      runAfterResponse(() => Ga4ConversionService.sendOnboardingForUser(user.id), 'ga4-onboarding');
    }

    return NextResponse.json({
      success: true,
      data: result,
      meta: {
        requestTime: Date.now() - startTime,
      },
      error: null,
    });
  } catch (error: any) {
    console.error('[Onboarding API] Complete onboarding error:', error);

    if (error.message === 'Unauthorized') {
      return NextResponse.json(
        {
          success: false,
          data: null,
          error: {
            code: 'UNAUTHORIZED',
            message: 'Invalid or expired token',
            details: {},
            timestamp: new Date().toISOString(),
          },
          meta: null,
        },
        { status: 401 }
      );
    }

    if (error.message === 'User not found') {
      return NextResponse.json(
        {
          success: false,
          data: null,
          error: {
            code: 'USER_NOT_FOUND',
            message: 'User not found',
            details: {},
            timestamp: new Date().toISOString(),
          },
          meta: null,
        },
        { status: 404 }
      );
    }

    return NextResponse.json(
      {
        success: false,
        data: null,
        error: {
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to complete onboarding',
          details: {},
          timestamp: new Date().toISOString(),
        },
        meta: null,
      },
      { status: 500 }
    );
  }
}
