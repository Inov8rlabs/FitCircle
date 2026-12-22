import { createHash, timingSafeEqual } from 'node:crypto';

import { type NextRequest, NextResponse } from 'next/server';

import { AdsAttributionService } from '@/lib/ads/services/attribution-service';
import { Ga4ConversionService } from '@/lib/ads/services/ga4-conversion-service';
import { MetaConversionService } from '@/lib/ads/services/meta-conversion-service';
import {
  SubscriptionService,
  type RevenueCatEvent,
} from '@/lib/services/subscription-service';
import { runAfterResponse } from '@/lib/utils/after-response';

export const dynamic = 'force-dynamic';

/**
 * POST /api/webhooks/revenuecat — the single writer of subscription state.
 *
 * RevenueCat is configured (dashboard → Integrations → Webhooks) to send every
 * subscription lifecycle event here with a fixed Authorization header; that header
 * is the shared secret (REVENUECAT_WEBHOOK_AUTH_TOKEN). Verification is
 * constant-time and fails CLOSED: no configured secret → 500, never fail-open.
 *
 * Response contract (per RevenueCat retry semantics):
 *  - 200 for anything handled OR deliberately skipped (duplicates, stale events,
 *    unknown users, sandbox-in-prod) — retrying would not change the outcome.
 *  - 401 for bad auth.
 *  - 500 only for transient failures (DB down) where a retry can succeed.
 */
export async function POST(request: NextRequest) {
  const expected = process.env.REVENUECAT_WEBHOOK_AUTH_TOKEN;
  if (!expected) {
    console.error('[RevenueCat webhook] REVENUECAT_WEBHOOK_AUTH_TOKEN is not configured');
    return NextResponse.json({ error: 'Webhook not configured' }, { status: 500 });
  }

  const provided = request.headers.get('authorization') ?? '';
  // Hash both sides so timingSafeEqual gets equal-length buffers regardless of input length.
  const providedDigest = createHash('sha256').update(provided).digest();
  const expectedDigest = createHash('sha256').update(expected).digest();
  if (!timingSafeEqual(providedDigest, expectedDigest)) {
    console.warn('[RevenueCat webhook] rejected: bad authorization header');
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  let event: RevenueCatEvent | undefined;
  try {
    const body = await request.json();
    event = body?.event;
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }
  if (!event?.id || !event?.type) {
    return NextResponse.json({ error: 'Missing event' }, { status: 400 });
  }

  // Sandbox events reaching production are recorded for audit but never applied.
  const sandboxInProd =
    event.environment === 'SANDBOX' &&
    process.env.NODE_ENV === 'production' &&
    process.env.ALLOW_SANDBOX_WEBHOOKS !== 'true';

  try {
    const outcome = await SubscriptionService.processRevenueCatEvent(event, {
      apply: !sandboxInProd,
    });
    if (outcome !== 'applied') {
      console.log(`[RevenueCat webhook] ${event.type} ${event.id}: ${outcome}`);
    }
    // Ads console attribution fallback (ADS_CONSOLE_SPEC §4.2): after the response,
    // best-effort, only when RevenueCat carries $mediaSource and the user has no row.
    if (outcome === 'applied' && event.subscriber_attributes?.$mediaSource) {
      const rcEvent = event;
      runAfterResponse(() => AdsAttributionService.fromRevenueCat(rcEvent), 'ads-attribution-fallback');
    }
    // Server-side GA4 conversion (docs/GA4_SERVER_CONVERSIONS.md): first delivery of a
    // PRODUCTION event only, after the response; off unless configured, never throws.
    if (outcome !== 'already_processed' && event.environment === 'PRODUCTION' && Ga4ConversionService.enabled()) {
      const eventId = event.id;
      runAfterResponse(() => Ga4ConversionService.sendForEventId(eventId), 'ga4-conversion');
    }
    // Server-side Meta Conversions API (StartTrial, Subscribe): queue the conversion and try it
    // once, after the response. Off unless META_CAPI_ENABLED=true and configured; retries, the
    // consent rules and the no-double-count rules live in MetaConversionService, and
    // /api/cron/ads/meta-conversions picks up anything this task loses.
    if (outcome !== 'already_processed' && event.environment === 'PRODUCTION' && MetaConversionService.enabled()) {
      const eventId = event.id;
      runAfterResponse(() => MetaConversionService.sendForEventId(eventId), 'meta-conversion');
    }
    return NextResponse.json({ received: true, outcome });
  } catch (error: any) {
    console.error('[RevenueCat webhook] processing failed:', error?.message, event.id);
    return NextResponse.json({ error: 'Processing failed' }, { status: 500 });
  }
}
