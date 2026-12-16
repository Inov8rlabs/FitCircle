import { type NextRequest } from 'next/server';

import { todayInTz } from '@/lib/ads/dates';
import { adsFailFrom, ok, readJson, requireAdsAdmin } from '@/lib/ads/http';
import { AppStoreCampaignService } from '@/lib/ads/services/app-store-campaign-service';
import { CampaignError } from '@/lib/campaigns/http';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

/**
 * Apple campaign-link reports (App Store Connect Analytics), for the Admin Tools panel.
 * docs/CHATGPT_ADS_IOS_MEASUREMENT.md §10.
 *
 * GET  → { status }: import health from the database only (never calls Apple).
 * POST { action: 'check' }  → { availability }: which daily instances Apple lists (GET requests to
 *      App Store Connect, signed with the Sales and Reports key; nothing downloaded or written).
 * POST { action: 'import' } → { result, status }: the same import the cron route runs (downloads
 *      new instances, stages, publishes under the lease). A change: needs the admin actor.
 */
export async function GET(request: NextRequest) {
  try {
    await requireAdsAdmin(request);
    return ok({ status: await AppStoreCampaignService.importStatus() });
  } catch (error) {
    return adsFailFrom(error, 'app-store-campaigns-status');
  }
}

export async function POST(request: NextRequest) {
  try {
    const body = await readJson(request);
    const action = body?.action;
    await requireAdsAdmin(request, { mutating: action === 'import' });
    if (action !== 'check' && action !== 'import') throw new CampaignError(400, 'VALIDATION_ERROR', "action must be 'check' or 'import'");
    const today = todayInTz('UTC');
    if (action === 'check') return ok({ availability: await AppStoreCampaignService.availability({ today }) });
    const result = await AppStoreCampaignService.sync({ today });
    if (result.status === 'failed') console.error('[admin/ads/app-store-campaigns] import failed:', result.error ?? result.reports.flatMap((r) => r.errors).join(' | '));
    return ok({ result, status: await AppStoreCampaignService.importStatus() });
  } catch (error) {
    return adsFailFrom(error, 'app-store-campaigns-run');
  }
}
