import { type NextRequest } from 'next/server';

import { adsFailFrom, ok, requireAdsAdmin } from '@/lib/ads/http';
import { AdsFunnelService, parseFunnelChannelParam, parseFunnelPlatform } from '@/lib/ads/services/funnel-service';
import { parseRange } from '@/lib/ads/services/report-service';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/**
 * GET /api/admin/ads/funnel?start&end&channel&platform&includeTest → AdsFunnel:
 * impressions → clicks → installs (network delivery in the range) → sign-ups →
 * activated → trial started → subscribed (the sign-up cohort, followed to date),
 * core events, spend and cost per stage, and the same stages per channel for
 * comparison (ADS_METRICS_METHODOLOGY §12). channel = all | apple_ads |
 * google_ads | openai_ads | meta | organic (organic + unknown); platform = all |
 * ios | android. Days are in the ads report time zone (like every ads route;
 * x-client-timezone is not used). Read-only.
 */
export async function GET(request: NextRequest) {
  try {
    await requireAdsAdmin(request);
    const params = request.nextUrl.searchParams;
    const channel = parseFunnelChannelParam(params.get('channel'));
    const platform = parseFunnelPlatform(params.get('platform'));
    return ok(await AdsFunnelService.report(parseRange(params), channel, platform));
  } catch (error) {
    return adsFailFrom(error, 'funnel');
  }
}
