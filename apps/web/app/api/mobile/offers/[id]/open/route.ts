import { type NextRequest } from 'next/server';

import { offersCapable } from '@/lib/conversion/client-feature';
import { fail, failFrom, offerContext, offerNotFound, offerRefusal, ok, openOfferBodySchema, readBody } from '@/lib/conversion/offers/http';
import { ConversionOfferService } from '@/lib/conversion/offers/service';
import { OfferError } from '@/lib/conversion/offers/types';
import { requireMobileAuth } from '@/lib/middleware/mobile-auth';
import { safeParseLenient, validationMessage } from '@/lib/validation/lenient-parse';

export const dynamic = 'force-dynamic';

/**
 * POST /api/mobile/offers/{id}/open { surface } (docs/CONVERSION_SPRINT_SPEC.md §4.3)
 *
 * The first view starts the window: `opened_at` and `expires_at` are stamped once and never
 * extended, on any device. A second call (the same device again, or another one) gets the existing
 * stamps. The response is the offer object plus `serverNow`.
 *
 * 404 OFFER_NOT_FOUND (unknown id, another person's, or no offer capability), 409 ALREADY_PRO,
 * 410 OFFER_EXPIRED, 403 OFFER_UNAVAILABLE.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const startTime = Date.now();
  try {
    const user = (await requireMobileAuth(request)) as { id: string };
    if (!offersCapable(request)) return offerNotFound();
    const { id } = await params;
    const parsed = safeParseLenient(openOfferBodySchema, await readBody(request), { route: 'mobile/offers/open' });
    if (!parsed.success) return fail(400, 'VALIDATION_ERROR', validationMessage(parsed.error));
    return ok(await ConversionOfferService.open(user.id, id, parsed.data, offerContext(request)), startTime);
  } catch (error: unknown) {
    if (error instanceof OfferError) return offerRefusal(error);
    return failFrom(error, 'mobile/offers/open');
  }
}
