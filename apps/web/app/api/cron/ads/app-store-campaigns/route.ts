import { type NextRequest, NextResponse } from 'next/server';

import { todayInTz } from '@/lib/ads/dates';
import { AppStoreCampaignService } from '@/lib/ads/services/app-store-campaign-service';
import { verifyCronSecret } from '@/lib/utils/api-auth';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

/**
 * GET /api/cron/ads/app-store-campaigns — NOT SCHEDULED yet: add it to vercel.json only after
 * migration 148 is applied and the Sales and Reports key is set. Imports Apple's detailed App Store
 * campaign reports (first-time downloads, free trial starts per campaign token). Read-only against
 * Apple; returns 'not_configured' without the key. CRON_SECRET bearer.
 * docs/CHATGPT_ADS_IOS_MEASUREMENT.md §10.
 */
export async function GET(request: NextRequest) {
  if (!verifyCronSecret(request)) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  try {
    const result = await AppStoreCampaignService.sync({ today: todayInTz('UTC') });
    if (result.status === 'failed') console.error('[cron/ads/app-store-campaigns]', result.error ?? result.reports.flatMap((r) => r.errors).join(' | '));
    return NextResponse.json({ success: result.status !== 'failed', data: result });
  } catch (error: any) {
    console.error('[cron/ads/app-store-campaigns] failed:', error?.message);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
