import { type NextRequest, NextResponse } from 'next/server';

import { declaresConversion } from '@/lib/conversion/client-feature';
import { checkIntegrity } from '@/lib/integrity/enforcement';
import { requireMobileAuth } from '@/lib/middleware/mobile-auth';
import { EntitlementService } from '@/lib/services/entitlement-service';
import { SubscriptionService } from '@/lib/services/subscription-service';
import { resolveClientTimezone } from '@/lib/streaks/client-timezone';

/** Never cacheable: per-user (account-switch cache leak, 2026-09-15). */
const NO_STORE = { 'Cache-Control': 'no-store' };

/**
 * POST /api/mobile/subscriptions/sync — pull-based fallback for the RevenueCat webhook.
 *
 * After a purchase or restore the apps poll GET /api/mobile/entitlements waiting for
 * RevenueCat's webhook to land. If it is slow or dropped, this endpoint fetches the
 * user's subscriber record from RevenueCat's REST API right now, updates the profile,
 * and returns the fresh entitlements (same `data` shape as GET /api/mobile/entitlements).
 *
 * `meta.synced` is false when REVENUECAT_SECRET_API_KEY is not configured or the
 * RevenueCat call failed; `data` is then simply the current entitlements, so a client
 * can always render what it gets back.
 *
 * Both apps cache this response as their entitlements, so a caller that declares `conversion@1`
 * gets the same options as GET /api/mobile/entitlements (CONVERSION_SPRINT_SPEC §3.3): without
 * them a 1.2.2 app would lose clientConfig.conversion after every purchase and restore. A caller
 * without the token gets exactly the call shipped apps get today.
 */
export async function POST(request: NextRequest) {
  const startTime = Date.now();
  try {
    const user = await requireMobileAuth(request);

    // Android integrity_v1 clients must pass the device check.
    const integrity = await checkIntegrity(request, { action: 'entitlement_sync', userId: user.id });
    if (!integrity.allowed) return integrity.response!;

    let synced = false;
    if (process.env.REVENUECAT_SECRET_API_KEY) {
      try {
        await SubscriptionService.syncFromRevenueCat(user.id);
        synced = true;
      } catch (err: any) {
        console.warn(`[Mobile API] subscriptions/sync: RevenueCat sync failed for ${user.id}:`, err?.message);
      }
    }

    const entitlements = declaresConversion(request)
      ? await EntitlementService.getEntitlements(user.id, { timezone: resolveClientTimezone(request), conversion: true })
      : await EntitlementService.getEntitlements(user.id);
    return NextResponse.json(
      {
        success: true,
        data: entitlements,
        meta: { synced, requestTime: Date.now() - startTime },
        error: null,
      },
      { headers: NO_STORE }
    );
  } catch (error: any) {
    if (error?.message === 'Unauthorized') {
      return NextResponse.json(
        { success: false, data: null, error: { code: 'UNAUTHORIZED', message: 'Invalid or expired token', details: {}, timestamp: new Date().toISOString() }, meta: null },
        { status: 401, headers: NO_STORE }
      );
    }
    console.error('[Mobile API] subscriptions/sync error:', error?.message);
    return NextResponse.json(
      { success: false, data: null, error: { code: 'INTERNAL_SERVER_ERROR', message: 'An unexpected error occurred', details: {}, timestamp: new Date().toISOString() }, meta: null },
      { status: 500, headers: NO_STORE }
    );
  }
}
