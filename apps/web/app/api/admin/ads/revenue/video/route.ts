import { type NextRequest } from 'next/server';

import { adsFailFrom, ok, requireAdsAdmin } from '@/lib/ads/http';
import { parseRevenuePlatform } from '@/lib/ads/services/ad-revenue-report-service';
import { AdVideoReportService } from '@/lib/ads/services/ad-video-report-service';
import { parseRange } from '@/lib/ads/services/report-service';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/**
 * GET /api/admin/ads/revenue/video?start&end&includeTest&platform → AdsVideoReport:
 * rewarded video earnings, requests, show rate, CTR and eCPM (AdMob) by platform and ad unit;
 * the people funnel saw offer → tapped Watch → finished → granted (Amplitude + reward_claims)
 * by offer and placement; verification, failures and rewards given out. Read-only.
 */
export async function GET(request: NextRequest) {
  try {
    await requireAdsAdmin(request);
    const params = request.nextUrl.searchParams;
    return ok(await AdVideoReportService.report(parseRange(params), parseRevenuePlatform(params.get('platform'))));
  } catch (error) {
    return adsFailFrom(error, 'revenue/video');
  }
}
