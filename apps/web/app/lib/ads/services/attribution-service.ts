/**
 * user_attribution writes (docs/ADS_CONSOLE_SPEC.md §4).
 *
 *  - The acquisition touch: first touch wins, only an `unknown` row may be upgraded. Two
 *    writers: the apps (POST /api/mobile/attribution) and the RevenueCat webhook fallback.
 *  - The Meta tracking state of the user's install (`metaTracking` + `fbAnonId` in the same
 *    request): the LATEST report wins, because it is a permission that can be withdrawn and
 *    an id that changes with a reinstall or a new device (lib/ads/meta/conversions.ts).
 */
import { attributionFromBody, attributionFromRevenueCat, shouldReplace, type AttributionBody } from '../attribution';
import { parseMetaTrackingReport, planMetaTrackingUpdate, type MetaConsent } from '../meta/conversions';
import type { AttributionRow } from '../types';

import { db } from './db';
import { MetaConversionService } from './meta-conversion-service';

/** What the request headers say about the reporting build (X-App-Version, X-App-Build, X-Client-Features). */
export interface ReportingClient {
  appVersion?: string | null;
  appBuild?: string | null;
  clientFeatures?: string | null;
}

export interface RecordResult {
  attribution: AttributionRow;
  created: boolean;
  updated: boolean;
  /**
   * Set when the report carried `metaTracking` and it was stored. Null: no `metaTracking`
   * (older builds), or migration 152 is not applied.
   */
  metaTracking: { consent: Exclude<MetaConsent, 'none'>; anonIdChanged: boolean } | null;
}

const PURCHASE_TYPES = new Set(['INITIAL_PURCHASE', 'NON_RENEWING_PURCHASE', 'RENEWAL', 'PRODUCT_CHANGE', 'UNCANCELLATION']);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** PostgREST / Postgres "column does not exist" (a migration not applied yet). */
const isMissingColumn = (e: { code?: string; message?: string }) => e.code === 'PGRST204' || e.code === '42703';

function withoutAppInstanceId(row: AttributionRow): AttributionRow {
  const { app_instance_id: _drop, ...rest } = row;
  return rest;
}

let lastMissingMetaColumnsLog = 0;
function logMissingMetaColumns() {
  const now = Date.now();
  if (now - lastMissingMetaColumnsLog < 10 * 60_000) return;
  lastMissingMetaColumnsLog = now;
  console.warn('[ads/attribution] user_attribution lacks the meta_* columns (migration 152 not applied); Meta tracking state not stored');
}

export class AdsAttributionService {
  static async get(userId: string): Promise<AttributionRow | null> {
    const { data, error } = await db().from('user_attribution').select('*').eq('user_id', userId).maybeSingle();
    if (error) throw new Error(`user_attribution read: ${error.message}`);
    return (data as AttributionRow | null) ?? null;
  }

  static async record(userId: string, body: AttributionBody, now = new Date(), client: ReportingClient = {}): Promise<RecordResult> {
    const touch = await this.recordTouch(userId, body, now);
    const metaTracking = await this.recordMetaTracking(userId, body, touch.attribution, now, client);
    return { ...touch, metaTracking };
  }

  /** The acquisition touch (first touch wins). */
  private static async recordTouch(userId: string, body: AttributionBody, now: Date): Promise<Omit<RecordResult, 'metaTracking'>> {
    const incoming = attributionFromBody(userId, body);
    const existing = await this.get(userId);
    const action = shouldReplace(existing, incoming);
    if (action === 'keep') {
      // First touch stays, but a newly reported GA4 app_instance_id is backfilled.
      if (incoming.app_instance_id && !existing!.app_instance_id) {
        const patch = { app_instance_id: incoming.app_instance_id };
        const { error } = await db().from('user_attribution').update(patch).eq('user_id', userId);
        if (error) console.warn('[ads/attribution] join id backfill failed:', error.message);
        else return { attribution: { ...existing!, ...patch }, created: false, updated: false };
      }
      return { attribution: existing!, created: false, updated: false };
    }
    let row: AttributionRow = { ...incoming, reported_at: now.toISOString() };
    if (action === 'upgrade') {
      // Guarded on channel so two concurrent upgrades can't both win.
      let { data, error } = await db().from('user_attribution').update(row).eq('user_id', userId).eq('channel', 'unknown').select('*');
      if (error && isMissingColumn(error) && 'app_instance_id' in row) {
        row = withoutAppInstanceId(row);
        ({ data, error } = await db().from('user_attribution').update(row).eq('user_id', userId).eq('channel', 'unknown').select('*'));
      }
      if (error) throw new Error(`user_attribution update: ${error.message}`);
      const hit = (data ?? [])[0] as AttributionRow | undefined;
      if (hit) return { attribution: hit, created: false, updated: true };
      return { attribution: (await this.get(userId)) ?? existing!, created: false, updated: false };
    }
    let { error } = await db().from('user_attribution').insert(row);
    if (error && isMissingColumn(error) && 'app_instance_id' in row) {
      // Backend deployed before migration 117: keep the attribution, drop the optional join id.
      row = withoutAppInstanceId(row);
      ({ error } = await db().from('user_attribution').insert(row));
    }
    if (error) {
      // Lost a race with another report: first touch (the stored one) wins.
      if (error.code === '23505') return { attribution: (await this.get(userId)) ?? row, created: false, updated: false };
      throw new Error(`user_attribution insert: ${error.message}`);
    }
    return { attribution: row, created: true, updated: false };
  }

  /**
   * Store what the install says about Meta tracking. The latest report replaces the
   * previous one: an allowed report stores its anon id (a reinstall / new device replaces
   * the old one), any other report clears the stored id, and a refusal also ends the
   * person's unsent conversions.
   *
   * A report without `metaTracking` (builds before the field) changes nothing, even when it
   * carries `fbAnonId`. A failed write throws, so the app gets a 5xx and reports again: a
   * refusal must not be lost behind a 200.
   */
  private static async recordMetaTracking(userId: string, body: AttributionBody, current: AttributionRow, now: Date, client: ReportingClient): Promise<RecordResult['metaTracking']> {
    const report = parseMetaTrackingReport({ platform: body.platform, metaTracking: body.metaTracking, fbAnonId: body.fbAnonId, ...client });
    if (!report) return null;
    const serverOptOut = await this.optedOutOfSharing(userId);
    const plan = planMetaTrackingUpdate(current, report, now.toISOString(), { serverOptOut });
    const { error } = await db().from('user_attribution').update(plan.patch).eq('user_id', userId);
    if (error) {
      if (isMissingColumn(error)) {
        logMissingMetaColumns();
        return null;
      }
      throw new Error(`user_attribution meta tracking update: ${error.message}`);
    }
    if (plan.consent === 'denied') await MetaConversionService.endPendingForUser(userId, serverOptOut ? 'do_not_sell' : 'tracking_denied', now.getTime());
    return { consent: plan.consent, anonIdChanged: plan.anonIdChanged };
  }

  /**
   * The web "do not sell or share" switch or a honoured Global Privacy Control signal.
   * A read failure counts as "not opted out" here only: this decides what is stored; the
   * send path reads the setting again and fails closed (MetaConversionService).
   */
  private static async optedOutOfSharing(userId: string): Promise<boolean> {
    const { data, error } = await db().from('privacy_settings').select('do_not_sell, gpc_honored').eq('user_id', userId).limit(5);
    if (error) {
      console.warn('[ads/attribution] privacy_settings read failed:', error.message);
      return false;
    }
    return ((data ?? []) as Array<{ do_not_sell?: boolean | null; gpc_honored?: boolean | null }>).some((s) => s.do_not_sell === true || s.gpc_honored === true);
  }

  /**
   * The person switched on "do not sell or share" on the web (POST /api/ccpa/do-not-sell):
   * drop the stored Meta anon id, mark the app-level permission as refused and end their
   * unsent conversions. The device's next report cannot undo it while the setting is on.
   * Never throws.
   */
  static async optOutOfMetaSharing(userId: string, now = new Date()): Promise<void> {
    try {
      let { error } = await db().from('user_attribution').update({ fb_anon_id: null, meta_application_tracking: 'disabled' }).eq('user_id', userId);
      // Before migration 152 there is no tracking state; the id (migration 151) is still dropped.
      if (error && isMissingColumn(error)) ({ error } = await db().from('user_attribution').update({ fb_anon_id: null }).eq('user_id', userId));
      if (error && !isMissingColumn(error)) console.warn('[ads/attribution] Meta opt-out update failed:', error.message);
      await MetaConversionService.endPendingForUser(userId, 'do_not_sell', now.getTime());
    } catch (e: any) {
      console.warn('[ads/attribution] Meta opt-out failed:', e?.message);
    }
  }

  /**
   * RevenueCat fallback: insert only when the user has no row at all. Returns
   * the outcome for logging; never throws (callers run it after the response).
   */
  static async fromRevenueCat(event: Record<string, any>): Promise<'inserted' | 'exists' | 'skipped' | 'error'> {
    try {
      if (!event || !PURCHASE_TYPES.has(String(event.type))) return 'skipped';
      if (String(event.environment ?? '').toUpperCase() !== 'PRODUCTION') return 'skipped';
      if (!UUID_RE.test(String(event.app_user_id ?? ''))) return 'skipped';
      const row = attributionFromRevenueCat(event);
      if (!row) return 'skipped';
      if (await this.get(row.user_id)) return 'exists';
      const { error } = await db().from('user_attribution').insert({ ...row, reported_at: new Date().toISOString() });
      if (error) {
        if (error.code === '23505') return 'exists';
        console.warn('[ads/attribution] revenuecat fallback insert failed:', error.message);
        return 'error';
      }
      return 'inserted';
    } catch (e: any) {
      console.warn('[ads/attribution] revenuecat fallback failed:', e?.message);
      return 'error';
    }
  }
}
