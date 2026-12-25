import { type NextRequest, NextResponse } from 'next/server';

import { EntitlementService } from '@/lib/services/entitlement-service';
import { resolveClientTimezone } from '@/lib/streaks/client-timezone';
import { createServerSupabase } from '@/lib/supabase-server';

export const dynamic = 'force-dynamic';

/**
 * GET /api/entitlements — web-session twin of GET /api/mobile/entitlements.
 * Same payload shape so web components and mobile clients share one contract.
 *
 * The web deploys with the backend, so it always gets the conversion-sprint fields
 * (clientConfig.conversion, proPass.keepPro; CONVERSION_SPRINT_SPEC §3.3). It is resolved as
 * platform `web` in the browser's time zone (x-client-timezone), the same inputs the web sends on
 * its /api/mobile/* calls.
 */
export async function GET(request: NextRequest) {
  try {
    const supabase = await createServerSupabase();
    const {
      data: { user },
    } = await supabase.auth.getUser();
    if (!user) {
      return NextResponse.json(
        { success: false, data: null, error: { code: 'UNAUTHORIZED', message: 'Not authenticated' } },
        { status: 401 }
      );
    }

    const entitlements = await EntitlementService.getEntitlements(user.id, {
      conversion: true,
      timezone: resolveClientTimezone(request),
      platform: 'web',
    });
    return NextResponse.json({ success: true, data: entitlements, error: null });
  } catch (error: any) {
    console.error('[entitlements] error:', error?.message);
    return NextResponse.json(
      { success: false, data: null, error: { code: 'INTERNAL_SERVER_ERROR', message: 'An unexpected error occurred' } },
      { status: 500 }
    );
  }
}
