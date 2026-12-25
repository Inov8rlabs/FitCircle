import { type NextRequest } from 'next/server';

import { offersCapable } from '@/lib/conversion/client-feature';
import { claimOfferBodySchema, fail, failFrom, offerContext, offerNotFound, offerRefusal, ok, readBody } from '@/lib/conversion/offers/http';
import { ConversionOfferService } from '@/lib/conversion/offers/service';
import { OfferError } from '@/lib/conversion/offers/types';
import { requireMobileAuth } from '@/lib/middleware/mobile-auth';
import { safeParseLenient, validationMessage } from '@/lib/validation/lenient-parse';

export const dynamic = 'force-dynamic';

/**
 * POST /api/mobile/offers/{id}/claim { platform } (docs/CONVERSION_SPRINT_SPEC.md §4.3)
 *
 * Called immediately before the store sheet or the Stripe redirect. Stamps `claimed_at`: a store
 * purchase within 24 hours of it redeems the offer (§4.4). Grants nothing. The switches are read
 * fresh here; with the pricing discount switch off every claim is refused with 403.
 *
 * Response `{ ok: true, expiresAt, serverNow }`.
 * 404 OFFER_NOT_FOUND, 409 ALREADY_PRO, 410 OFFER_EXPIRED, 403 OFFER_UNAVAILABLE.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const startTime = Date.now();
  try {
    const user = (await requireMobileAuth(request)) as { id: string };
    if (!offersCapable(request)) return offerNotFound();
    const { id } = await params;
    const parsed = safeParseLenient(claimOfferBodySchema, await readBody(request), { route: 'mobile/offers/claim' });
    if (!parsed.success) return fail(400, 'VALIDATION_ERROR', validationMessage(parsed.error));
    return ok(await ConversionOfferService.claim(user.id, id, parsed.data, offerContext(request)), startTime);
  } catch (error: unknown) {
    if (error instanceof OfferError) return offerRefusal(error);
    return failFrom(error, 'mobile/offers/claim');
  }
}
