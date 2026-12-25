import { type NextRequest, NextResponse } from 'next/server';

import { declaresConversion } from '@/lib/conversion/client-feature';
import { requireMobileAuth } from '@/lib/middleware/mobile-auth';
import { AppOpenService } from '@/lib/services/app-open-service';
import { EntitlementService } from '@/lib/services/entitlement-service';
import { resolveClientTimezone } from '@/lib/streaks/client-timezone';
import { runAfterResponse } from '@/lib/utils/after-response';

/** Never cacheable: per-user (account-switch cache leak, 2026-09-15). */
const NO_STORE = { 'Cache-Control': 'no-store' };

/**
 * GET /api/mobile/entitlements — the user's tier + per-feature allowed/requiredTier map.
 * Clients fetch after auth, cache, and re-fetch on app foreground; gated endpoints ALSO
 * enforce server-side (403 PREMIUM_REQUIRED). BODY_COMP_BUILD_CONTRACT §2.
 * Additive (ONBOARDING_V2 §3.2/§5.5): subscription.isTrial / trialEndsAt, top-level
 * gate ('none'|'subscription_required') and locked (gate && !pro && subscriptionsEnabled).
 * Additive (1.1.0, USER_TARGETS_CONTRACT §4): proBadge { marker, offerId } and memberSince.
 * Additive (1.2.2, CONVERSION_SPRINT_SPEC §3.3), only for callers whose X-Client-Features lists
 * `conversion@1`: clientConfig.conversion and proPass.keepPro. Every other caller gets today's payload.
 */
export async function GET(request: NextRequest) {
  const startTime = Date.now();
  try {
    const user = await requireMobileAuth(request);
    const entitlements = await EntitlementService.getEntitlements(user.id, {
      timezone: resolveClientTimezone(request),
      conversion: declaresConversion(request),
    });
    // Both apps fetch this on every foreground: the server-side app-open signal (AppOpenService).
    runAfterResponse(() => AppOpenService.record(user, request, 'entitlements'), 'app open');
    return NextResponse.json(
      { success: true, data: entitlements, meta: { requestTime: Date.now() - startTime }, error: null },
      { headers: NO_STORE }
    );
  } catch (error: any) {
    if (error?.message === 'Unauthorized') {
      return NextResponse.json(
        { success: false, data: null, error: { code: 'UNAUTHORIZED', message: 'Invalid or expired token', details: {}, timestamp: new Date().toISOString() }, meta: null },
        { status: 401, headers: NO_STORE }
      );
    }
    console.error('[Mobile API] entitlements error:', error?.message);
    return NextResponse.json(
      { success: false, data: null, error: { code: 'INTERNAL_SERVER_ERROR', message: 'An unexpected error occurred', details: {}, timestamp: new Date().toISOString() }, meta: null },
      { status: 500, headers: NO_STORE }
    );
  }
}
