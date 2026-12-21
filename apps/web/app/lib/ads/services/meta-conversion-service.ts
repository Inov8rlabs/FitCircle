/**
 * MetaConversionService — sends RevenueCat StartTrial, Subscribe (paid / trial→paid),
 * and Purchase conversions to Meta Conversions API (CAPI) for App Events.
 *
 * Triggered non-blockingly from POST /api/webhooks/revenuecat via runAfterResponse.
 * Off unless META_CAPI_ENABLED=true + META_CAPI_ACCESS_TOKEN + META_DATASET_ID (or META_APP_ID)
 * are configured. Fails soft if migration 151 (`meta_conversion_sends`) is not applied yet.
 */
import { createAdminSupabase } from '@/lib/supabase-admin';

import {
  buildMetaCapiPayload,
  mapRevenueCatToMeta,
  metaCapiConfig,
  metaCapiUrl,
  metaUserEligibility,
  type MetaUserFacts,
} from '../meta/conversions';
import type { RevenueEvent } from '../metrics';

const MISSING_TABLE = (e: { code?: string; message?: string } | null | undefined) =>
  !!e &&
  (e.code === '42P01' ||
    e.code === 'PGRST205' ||
    (/meta_conversion_sends/.test(e.message ?? '') && /does not exist|schema cache/i.test(e.message ?? '')));

let lastMissingTableLog = 0;

export class MetaConversionService {
  static enabled(env: NodeJS.ProcessEnv = process.env): boolean {
    return metaCapiConfig(env) !== null;
  }

  static async sendForEventId(eventId: string): Promise<'sent' | 'skipped' | 'failed' | 'disabled'> {
    const config = metaCapiConfig();
    if (!config) return 'disabled';

    const db = createAdminSupabase();
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    const { data: eventRow, error: eventErr } = await db
      .from('subscription_events')
      .select('id, user_id, type, store, environment, event_timestamp, raw')
      .eq('id', eventId)
      .maybeSingle();
    if (eventErr || !eventRow) {
      console.warn('[meta-capi] subscription_events read failed or missing:', eventId, eventErr?.message);
      return 'skipped';
    }

    const event = eventRow as RevenueEvent;
    const mapped = mapRevenueCatToMeta(event);
    if (!mapped.send) return 'skipped';

    const conv = mapped.conversion;
    const userId = event.user_id ?? null;

    // Claim idempotently in meta_conversion_sends before sending.
    const { error: claimErr } = await db.from('meta_conversion_sends').insert({
      subscription_event_id: eventId,
      user_id: userId,
      event_name: conv.name,
      event_id: conv.eventId,
      event_at: conv.atMs ? new Date(conv.atMs).toISOString() : null,
      status: 'sending',
      attempts: 1,
      value: conv.value,
      currency: conv.currency,
      created_at: nowIso,
      updated_at: nowIso,
    });

    if (claimErr) {
      if (MISSING_TABLE(claimErr)) {
        if (nowMs - lastMissingTableLog > 10 * 60_000) {
          lastMissingTableLog = nowMs;
          console.warn('[meta-capi] meta_conversion_sends missing (migration 151 not applied); skipping');
        }
        return 'skipped';
      }
      if (claimErr.code === '23505') return 'skipped'; // Already claimed/sent
      console.warn('[meta-capi] claim failed:', claimErr.message);
      return 'failed';
    }

    const finish = async (patch: {
      status: 'sent' | 'failed' | 'skipped';
      skip_reason?: string | null;
      http_status?: number | null;
      error?: string | null;
      sent_at?: string | null;
    }) => {
      await db
        .from('meta_conversion_sends')
        .update({ ...patch, updated_at: new Date().toISOString() })
        .eq('subscription_event_id', eventId);
    };

    if (!userId) {
      await finish({ status: 'skipped', skip_reason: 'no_user' });
      return 'skipped';
    }

    const [profileRes, attrRes] = await Promise.all([
      db.from('profiles').select('id, email, is_admin').eq('id', userId).maybeSingle(),
      db.from('user_attribution').select('fb_anon_id, platform, country, is_test').eq('user_id', userId).maybeSingle(),
    ]);

    if (profileRes.error || !profileRes.data) {
      await finish({ status: 'skipped', skip_reason: 'no_user' });
      return 'skipped';
    }

    const attr = attrRes.error ? null : (attrRes.data as any);
    const userFacts: MetaUserFacts = {
      email: (profileRes.data as any).email ?? null,
      isAdmin: (profileRes.data as any).is_admin ?? null,
      fbAnonId: attr?.fb_anon_id ?? null,
      platform: attr?.platform ?? null,
      country: attr?.country ?? (event.raw as any)?.country_code ?? null,
      mockAttribution: attr?.is_test === true,
    };

    const eligibility = metaUserEligibility(userFacts, conv.platform);
    if (!eligibility.ok) {
      await finish({ status: 'skipped', skip_reason: eligibility.reason });
      return 'skipped';
    }

    const built = buildMetaCapiPayload(
      conv,
      eligibility.fbAnonId,
      eligibility.platform,
      nowMs,
      config.testEventCode,
    );
    if (!built.ok) {
      await finish({ status: 'skipped', skip_reason: built.reason });
      return 'skipped';
    }

    try {
      const res = await fetch(`${metaCapiUrl(config)}?access_token=${encodeURIComponent(config.accessToken)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(built.payload),
      });
      if (res.ok) {
        await finish({ status: 'sent', http_status: res.status, sent_at: new Date().toISOString() });
        return 'sent';
      }
      const errText = (await res.text().catch(() => '')).slice(0, 500);
      await finish({ status: 'failed', http_status: res.status, error: errText || `HTTP ${res.status}` });
      console.warn(`[meta-capi] ${conv.name} failed (${res.status}):`, errText);
      return 'failed';
    } catch (err: any) {
      await finish({ status: 'failed', error: String(err?.message ?? err).slice(0, 500) });
      console.warn(`[meta-capi] ${conv.name} network error:`, err?.message);
      return 'failed';
    }
  }
}
