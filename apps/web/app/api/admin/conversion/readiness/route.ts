import { type NextRequest } from 'next/server';

import { adsFailFrom, ok, requireAdsAdmin } from '@/lib/ads/http';
import { conversionReadiness } from '@/lib/conversion/readiness';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/** GET /api/admin/conversion/readiness (docs/CONVERSION_SPRINT_SPEC.md §12.4). Reads only: no store, RevenueCat, Stripe or database write. */
export async function GET(request: NextRequest) {
  try {
    await requireAdsAdmin(request);
    return ok(await conversionReadiness());
  } catch (error) {
    return adsFailFrom(error, 'conversion/readiness');
  }
}
