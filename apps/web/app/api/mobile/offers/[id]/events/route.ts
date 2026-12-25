import { NextResponse, type NextRequest } from 'next/server';

import { offersCapable } from '@/lib/conversion/client-feature';
import { fail, failFrom, offerContext, offerEventBodySchema, offerNotFound, offerRefusal, readBody } from '@/lib/conversion/offers/http';
import { ConversionOfferService } from '@/lib/conversion/offers/service';
import { OfferError } from '@/lib/conversion/offers/types';
import { requireMobileAuth } from '@/lib/middleware/mobile-auth';
import { safeParseLenient, validationMessage } from '@/lib/validation/lenient-parse';

export const dynamic = 'force-dynamic';

/**
 * POST /api/mobile/offers/{id}/events { event, surface?, reason? } (docs/CONVERSION_SPRINT_SPEC.md §4.3)
 *
 * Appends one row for this device and answers 204. It never changes the offer. An `unavailable`
 * report with a definitive reason (offering_missing, not_cheaper, currency_mismatch) holds the Home
 * card for that platform for 24 hours; a transient reason (store_unavailable, offline,
 * purchases_not_allowed) changes nothing.
 *
 * 404 OFFER_NOT_FOUND, 409 ALREADY_PRO, 410 OFFER_EXPIRED, 403 OFFER_UNAVAILABLE.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = (await requireMobileAuth(request)) as { id: string };
    if (!offersCapable(request)) return offerNotFound();
    const { id } = await params;
    const parsed = safeParseLenient(offerEventBodySchema, await readBody(request), { route: 'mobile/offers/events' });
    if (!parsed.success) return fail(400, 'VALIDATION_ERROR', validationMessage(parsed.error));
    await ConversionOfferService.recordEvent(user.id, id, parsed.data, offerContext(request));
    return new NextResponse(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
  } catch (error: unknown) {
    if (error instanceof OfferError) return offerRefusal(error);
    return failFrom(error, 'mobile/offers/events');
  }
}
