import { type NextRequest } from 'next/server';

import { adsFailFrom, ok, requireAdsAdmin } from '@/lib/ads/http';
import { ConversionAdminOffers } from '@/lib/conversion/admin-offers';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/** GET /api/admin/conversion/offers/{userId}: that person's offer rows and events (§12.3). Read-only. */
export async function GET(request: NextRequest, { params }: { params: Promise<{ userId: string }> }) {
  try {
    await requireAdsAdmin(request);
    const { userId } = await params;
    return ok(await ConversionAdminOffers.forUser(userId));
  } catch (error) {
    return adsFailFrom(error, 'conversion/offers/user');
  }
}
