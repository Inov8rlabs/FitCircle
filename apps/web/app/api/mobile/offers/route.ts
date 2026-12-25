import { type NextRequest } from 'next/server';

import { offersCapable } from '@/lib/conversion/client-feature';
import { failFrom, isPeek, noOffers, offerContext, ok } from '@/lib/conversion/offers/http';
import { ConversionOfferService } from '@/lib/conversion/offers/service';
import { requireMobileAuth } from '@/lib/middleware/mobile-auth';

export const dynamic = 'force-dynamic';

/**
 * GET /api/mobile/offers[?peek=1] (docs/CONVERSION_SPRINT_SPEC.md §4.3)
 *
 * The caller's comeback offer: at most one item, `ready` or `open`, inside its window. Without
 * `peek`, an eligible person with no offer gets one created; `peek=1` never writes. A person who
 * is Pro now gets none. Carries no price: the two RevenueCat offering ids (or, on the web, the
 * live Stripe Prices of GET /api/billing/offer) are where every amount comes from.
 *
 * Offer capability (§3.1): `conversion@1` AND (`paywall_exit_save@1` OR platform web). Any other
 * caller, every shipped app among them, gets `offers: []` and costs no read. No cache header
 * beyond `no-store`.
 */
export async function GET(request: NextRequest) {
  const startTime = Date.now();
  try {
    const user = (await requireMobileAuth(request)) as { id: string };
    if (!offersCapable(request)) return ok(noOffers(), startTime);
    return ok(await ConversionOfferService.list(user.id, { ...offerContext(request), peek: isPeek(request) }), startTime);
  } catch (error: unknown) {
    return failFrom(error, 'mobile/offers');
  }
}
