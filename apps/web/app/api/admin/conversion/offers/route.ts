import { type NextRequest } from 'next/server';

import { adsFailFrom, ok, requireAdsAdmin } from '@/lib/ads/http';
import { ConversionAdminOffers, parseAdminOffersQuery } from '@/lib/conversion/admin-offers';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/** GET /api/admin/conversion/offers?range=30d&status=&includeTest= (docs/CONVERSION_SPRINT_SPEC.md §12.3). Read-only. */
export async function GET(request: NextRequest) {
  try {
    await requireAdsAdmin(request);
    return ok(await ConversionAdminOffers.list(parseAdminOffersQuery(new URL(request.url).searchParams)));
  } catch (error) {
    return adsFailFrom(error, 'conversion/offers');
  }
}
