import { type NextRequest } from 'next/server';

import { attributionBodySchema } from '@/lib/ads/attribution';
import { AdsAttributionService } from '@/lib/ads/services/attribution-service';
import { MetaConversionService } from '@/lib/ads/services/meta-conversion-service';
import { readJson } from '@/lib/campaigns/http';
import { requireMobileAuth } from '@/lib/middleware/mobile-auth';
import { fail, ok } from '@/lib/referrals/http';
import { runAfterResponse } from '@/lib/utils/after-response';
import { safeParseLenient } from '@/lib/validation/lenient-parse';

export const dynamic = 'force-dynamic';

/**
 * POST /api/mobile/attribution (ADS_CONSOLE_SPEC §4)
 * Body: { platform: 'ios'|'android', source, campaignId?, adGroupId?, keywordId?, adId?, clickDate?, country?, raw?, appInstanceId? }
 * appInstanceId (Android, Firebase app instance id = GA4 user_pseudo_id) is stored even when the first touch is kept.
 *
 * Idempotent, first touch wins: the first report is stored; later reports are
 * no-ops unless the stored row is `unknown`. Apple's mock campaign 1234567890
 * is stored with isTest=true (excluded from the ads console).
 * → { channel, source, campaignId, adGroupId, keywordId, adId, isTest, created, updated }
 *
 * Meta tracking state (lib/ads/meta/conversions.ts), independent of the first touch and
 * LATEST report wins:
 *   metaTracking?: { advertiserTracking, applicationTracking: 'enabled'|'disabled'|'undetermined', osVersion? }
 *   fbAnonId?:     the Meta SDK anonymous install id; stored only while both values are `enabled`
 * plus the X-App-Version / X-App-Build / X-Client-Features headers of the reporting build.
 * The apps send it on every change and at least weekly, also when the answer is no: that
 * clears the stored id and ends the person's unsent Meta conversions. A report without
 * `metaTracking` leaves the stored state as it is. The response does not change.
 */
export async function POST(request: NextRequest) {
  let userId: string;
  try {
    userId = (await requireMobileAuth(request)).id;
  } catch {
    return fail(401, 'UNAUTHORIZED', 'Invalid or expired token');
  }
  const parsed = safeParseLenient(attributionBodySchema, await readJson(request));
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }));
    return fail(400, 'VALIDATION_ERROR', 'Invalid request body', { issues });
  }
  try {
    const { attribution: a, created, updated, metaTracking } = await AdsAttributionService.record(userId, parsed.data, new Date(), {
      appVersion: request.headers.get('x-app-version'),
      appBuild: request.headers.get('x-app-build'),
      clientFeatures: request.headers.get('x-client-features'),
    });
    // Conversions that were waiting for this install's permission / anon id go out now
    // (after the response; a no-op unless Meta sending is switched on).
    if (metaTracking?.consent === 'allowed' && MetaConversionService.enabled()) {
      runAfterResponse(() => MetaConversionService.flushUser(userId), 'meta-capi-flush');
    }
    return ok({
      channel: a.channel,
      platform: a.platform,
      source: a.source,
      campaignId: a.campaign_external_id,
      adGroupId: a.ad_group_external_id,
      keywordId: a.keyword_external_id,
      adId: a.ad_external_id,
      isTest: a.is_test,
      created,
      updated,
    });
  } catch (error: any) {
    console.error('[mobile/attribution] failed:', error?.message);
    return fail(500, 'INTERNAL_SERVER_ERROR', 'An unexpected error occurred');
  }
}
