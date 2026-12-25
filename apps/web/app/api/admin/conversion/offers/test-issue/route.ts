import { type NextRequest } from 'next/server';

import { adsFailFrom, ok, readJson, requireAdsAdmin } from '@/lib/ads/http';
import { adminActorEmail } from '@/lib/campaigns/admin-auth';
import { CampaignError } from '@/lib/campaigns/http';
import { ConversionAdminOffers, testIssueBodySchema } from '@/lib/conversion/admin-offers';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/**
 * POST /api/admin/conversion/offers/test-issue { userId } (§12.3): a `ready` comeback offer for an
 * admin account or a listed store-review account. X-Admin-Actor is required of every caller,
 * signed-in admins included.
 */
export async function POST(request: NextRequest) {
  try {
    const actor = await requireAdsAdmin(request, { mutating: true });
    if (!adminActorEmail(request)) throw new CampaignError(400, 'missing_actor', 'X-Admin-Actor (admin email) is required to issue a test offer');
    const { userId } = testIssueBodySchema.parse(await readJson(request));
    const offer = await ConversionAdminOffers.testIssue(userId);
    console.info(`[conversion/admin] test offer ${offer.id} issued by ${actor.userId ?? 'an admin without a FitCircle profile'}`);
    return ok({ offer });
  } catch (error) {
    return adsFailFrom(error, 'conversion/offers/test-issue');
  }
}
