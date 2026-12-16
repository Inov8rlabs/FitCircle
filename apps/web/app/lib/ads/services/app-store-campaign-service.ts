/**
 * Import and read App Store Connect campaign reports (app-store-campaigns.ts; migration 148).
 * docs/CHATGPT_ADS_IOS_MEASUREMENT.md §10.
 *
 * Import (daily cron, read-only against Apple): for each report and granularity, the DAILY instances
 * processed in the last LOOKBACK_DAYS and the WEEKLY instances processed in the last
 * WEEKLY_LOOKBACK_DAYS that are not published yet, oldest first. Daily and weekly are separate
 * snapshots (pointer key: report, granularity, Date; migration 149) and never replace each other. An instance is used whole (every
 * segment downloaded, checked and parsed) or not at all. For each Date in it, a strictly newer
 * processingDate replaces the published one (Apple: "Instances from a more recent processingDate
 * overwrite instances with an earlier processingDate"; never merge a Date across instances).
 *
 * Consistency, without stored procedures:
 * - Stage, then publish. Count rows carry their instance id. Readers count only rows from each
 *   Date's published instance, and publishing a Date is one row change. So a reader sees one whole
 *   instance per Date, whatever fails or is interrupted.
 * - Staging is immutable: INSERT … ON CONFLICT DO NOTHING, then the staged rows are read back and
 *   must equal the parsed instance exactly before anything is published. A retry with different
 *   content for the same instance id aborts.
 * - Nothing is ever deleted. Superseded snapshots stay (a few rows per day), so a reader holding a
 *   previous pointer always finds its rows, and there is no destructive write to authorize.
 * - Publish is authorized atomically by the CURRENT lock: each pointer row has a composite foreign
 *   key (lock_name, fence) → app_store_import_lock(name, fence) ON UPDATE CASCADE, and every takeover
 *   bumps the lock's fence. PostgreSQL checks the FK inside the publishing statement (with a key-share
 *   lock on the lock row), so once a takeover has committed, a stale holder's INSERT or UPDATE of any
 *   Date (even one the new holder never touched) fails with 23503, and a takeover waits for an
 *   in-flight publish. Freshness: the UPDATE is `WHERE processing_date < P`, so a Date only moves
 *   forward.
 * - Two different instances with the SAME processingDate (Apple's docs neither rule this out nor
 *   order them): if their staged contents differ for a Date, the Date is marked `conflict` and shown
 *   as unverified, never as either version. Identical contents are a no-op.
 * - The lease itself (expiry) is only for efficiency: a run that finds it held does nothing ('busy').
 *
 * Unit-tested against an in-memory fake that models these semantics, and checked against a real
 * PostgreSQL 17.6 (migration 148 plus these statements, 2026-12-16): docs/CHATGPT_ADS_IOS_MEASUREMENT.md §10.
 *
 * Nothing here joins these counts to users, sign-ups, RevenueCat or ad spend.
 */
import { addDays } from '../dates';
import {
  ASC_CAMPAIGN_REPORTS,
  ASC_GRANULARITIES,
  buildAppStoreCampaignReport,
  detailedReportName,
  mondayOf,
  parseCampaignCounts,
  type AppStoreCampaignReport,
  type AscCampaignReportKey,
  type AscCampaignReportSpec,
  type AscCampaignRow,
  type AscDayRow,
  type AscGranularity,
  type ParsedCampaignCounts,
} from '../app-store-campaigns';
import { AppStoreAnalyticsClient, AscAnalyticsError, ascAnalyticsConfig, type AscInstance } from '../connectors/app-store-analytics';
import { chunk, db, selectAll } from './db';

export const DAYS_TABLE = 'app_store_report_days';
export const COUNTS_TABLE = 'app_store_campaign_daily';
export const LOCK_TABLE = 'app_store_import_lock';
export const LOCK_NAME = 'campaign_reports';
/** Longer than the cron function's maxDuration (300 s). Expiry only lets a later run take over. */
export const LOCK_LEASE_MS = 15 * 60 * 1000;
export const LOOKBACK_DAYS = 10;
/** Weekly instances arrive once a week (Fridays): three weeks back tolerates a missed run or two. */
export const WEEKLY_LOOKBACK_DAYS = 21;
export const lookbackSince = (today: string, granularity: AscGranularity) => addDays(today, -(granularity === 'WEEKLY' ? WEEKLY_LOOKBACK_DAYS : LOOKBACK_DAYS));

export interface AscImportedInstance {
  instanceId: string;
  processingDate: string;
  datesPublished: string[];
  datesKeptNewer: string[];
  /** Dates where another instance with the same processingDate has different content: marked unverified. */
  datesConflicting: string[];
  rowsMatched: number;
}
export interface AscReportSyncResult {
  report: AscCampaignReportKey;
  granularity: AscGranularity;
  ok: boolean;
  instancesSeen: number;
  /** Instances an earlier run had published (re-checked from staging; not downloaded again). */
  alreadyPublished: number;
  imported: AscImportedInstance[];
  /**
   * Instances an earlier run published only partly (stopped between publish steps, e.g. at the
   * function's maxDuration): their remaining Dates were published from the staged rows now.
   */
  resumed: AscImportedInstance[];
  errors: string[];
}
export interface AscSyncResult {
  status: 'ok' | 'not_configured' | 'failed' | 'busy';
  error: string | null;
  reports: AscReportSyncResult[];
}

/** What Apple lists right now (GET requests only: nothing downloaded, nothing written, no lock). */
export interface AscAvailabilityReport {
  report: AscCampaignReportKey;
  reportName: string;
  /** Apple lists the Detailed report under the ONGOING request. */
  found: boolean;
  /**
   * Daily instances since `since` and weekly ones since `weeklySince`, oldest first within each
   * granularity; `published` = an import already chose it (sync re-checks it without downloading).
   */
  instances: Array<{ processingDate: string; granularity: AscGranularity; published: boolean }>;
  error: string | null;
}
export interface AscAvailability {
  status: 'ok' | 'not_configured' | 'failed';
  error: string | null;
  since: string;
  weeklySince: string;
  reports: AscAvailabilityReport[];
}

/** Import health from the database only (no Apple call). */
export interface AscImportStatus {
  configured: boolean;
  error: string | null;
  reports: Array<{
    report: AscCampaignReportKey;
    reportName: string;
    lastProcessingDate: string | null;
    lastImportedAt: string | null;
    datesPublished: number;
    conflictDays: number;
    /** Apple's weekly report (separate snapshots; Date = the week's Monday). */
    weekly: { lastProcessingDate: string | null; lastImportedAt: string | null; weeksPublished: number; conflictWeeks: number };
  }>;
  lock: { held: boolean; expiresAt: string; fence: number } | null;
}

export class StagingMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StagingMismatchError';
  }
}

/** Merge the segments of one instance (segments partition an instance, so counts add). */
export function mergeSegments(parts: ParsedCampaignCounts[]): ParsedCampaignCounts {
  const dates = new Set<string>();
  const sums = new Map<string, number>();
  let rowsRead = 0;
  let rowsMatched = 0;
  let rowsOtherApp = 0;
  for (const p of parts) {
    p.dates.forEach((d) => dates.add(d));
    for (const r of p.rows) sums.set(`${r.date}\t${r.campaign}`, (sums.get(`${r.date}\t${r.campaign}`) ?? 0) + r.value);
    rowsRead += p.rowsRead;
    rowsMatched += p.rowsMatched;
    rowsOtherApp += p.rowsOtherApp;
  }
  return {
    dates: [...dates].sort(),
    rows: [...sums].map(([k, value]) => ({ date: k.split('\t')[0], campaign: k.split('\t')[1], value })),
    rowsRead,
    rowsMatched,
    rowsOtherApp,
  };
}

const errText = (e: unknown) => String((e as any)?.message ?? e).slice(0, 300);
const rowKey = (date: string, campaign: string) => `${date}\t${campaign}`;
const fkText = (error: { code?: string; message: string }) => (error.code === '23503' ? 'lock no longer held (fence superseded)' : error.message);

export class AppStoreCampaignService {
  static async sync(opts: { client?: AppStoreAnalyticsClient | null; today: string; holder?: string; clock?: () => Date }): Promise<AscSyncResult> {
    let client = opts.client ?? null;
    if (!client) {
      const cfg = ascAnalyticsConfig();
      if (!cfg) return { status: 'not_configured', error: 'ASC_ANALYTICS_KEY_ID / ASC_ANALYTICS_PRIVATE_KEY not set', reports: [] };
      client = new AppStoreAnalyticsClient(cfg);
    }
    const holder = opts.holder ?? `run-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    const clock = opts.clock ?? (() => new Date());
    let fence: number | null;
    try {
      fence = await this.acquireLock(holder, clock());
    } catch (e) {
      return { status: 'failed', error: `lock: ${errText(e)}`, reports: [] };
    }
    if (fence === null) return { status: 'busy', error: 'Another import holds the lock', reports: [] };
    try {
      let requestId: string;
      try {
        requestId = await client.ongoingRequestId();
      } catch (e) {
        return { status: 'failed', error: e instanceof AscAnalyticsError ? `${e.code}: ${e.message}` : errText(e), reports: [] };
      }
      const reports: AscReportSyncResult[] = [];
      for (const spec of ASC_CAMPAIGN_REPORTS) {
        for (const g of ASC_GRANULARITIES) reports.push(await this.syncReport(client, requestId, spec, lookbackSince(opts.today, g), fence, g));
      }
      return { status: reports.every((r) => r.ok) ? 'ok' : 'failed', error: null, reports };
    } finally {
      await this.releaseLock(holder, fence).catch((e) => console.warn('[ads/app-store-campaigns] lock release failed:', errText(e)));
    }
  }

  /**
   * Which instances Apple has made available, for the admin "Check Apple" action. GET requests to
   * App Store Connect only: no segment downloads, no database writes, no lock. A Detailed report
   * Apple has not listed yet is `found: false` (not an error).
   */
  static async availability(opts: { client?: AppStoreAnalyticsClient | null; today: string }): Promise<AscAvailability> {
    const since = lookbackSince(opts.today, 'DAILY');
    const weeklySince = lookbackSince(opts.today, 'WEEKLY');
    let client = opts.client ?? null;
    if (!client) {
      const cfg = ascAnalyticsConfig();
      if (!cfg) return { status: 'not_configured', error: 'ASC_ANALYTICS_KEY_ID / ASC_ANALYTICS_PRIVATE_KEY not set', since, weeklySince, reports: [] };
      client = new AppStoreAnalyticsClient(cfg);
    }
    let requestId: string;
    try {
      requestId = await client.ongoingRequestId();
    } catch (e) {
      return { status: 'failed', error: e instanceof AscAnalyticsError ? `${e.code}: ${e.message}` : errText(e), since, weeklySince, reports: [] };
    }
    const reports: AscAvailabilityReport[] = [];
    for (const spec of ASC_CAMPAIGN_REPORTS) {
      const out: AscAvailabilityReport = { report: spec.key, reportName: detailedReportName(spec), found: false, instances: [], error: null };
      try {
        let reportId: string;
        try {
          reportId = await client.detailedReportId(requestId, spec);
        } catch (e) {
          if (e instanceof AscAnalyticsError && e.code === 'report_not_found') {
            reports.push(out);
            continue;
          }
          throw e;
        }
        out.found = true;
        for (const g of ASC_GRANULARITIES) {
          const from = lookbackSince(opts.today, g);
          const instances = await client.instances(reportId, from, g);
          const seen = await selectAll<{ instance_id: string }>(() =>
            db().from(DAYS_TABLE).select('instance_id').eq('report', spec.key).eq('granularity', g).gte('processing_date', from).order('date', { ascending: true })
          );
          const published = new Set(seen.map((r) => r.instance_id));
          out.instances.push(
            ...[...instances]
              .sort((a, b) => a.processingDate.localeCompare(b.processingDate))
              .map((i) => ({ processingDate: i.processingDate, granularity: g, published: published.has(i.id) }))
          );
        }
      } catch (e) {
        out.error = e instanceof AscAnalyticsError ? `${e.code}: ${e.message}` : errText(e);
      }
      reports.push(out);
    }
    return { status: reports.some((r) => r.error) ? 'failed' : 'ok', error: null, since, weeklySince, reports };
  }

  /** Import health from the database only: newest imported instance per report and the lease. Never throws. */
  static async importStatus(now: Date = new Date()): Promise<AscImportStatus> {
    const configured = ascAnalyticsConfig() !== null;
    const empty = ASC_CAMPAIGN_REPORTS.map((spec) => ({
      report: spec.key,
      reportName: detailedReportName(spec),
      lastProcessingDate: null as string | null,
      lastImportedAt: null as string | null,
      datesPublished: 0,
      conflictDays: 0,
      weekly: { lastProcessingDate: null as string | null, lastImportedAt: null as string | null, weeksPublished: 0, conflictWeeks: 0 },
    }));
    if (!configured) return { configured, error: null, reports: empty, lock: null };
    try {
      const days = await selectAll<{ report: AscCampaignReportKey; granularity: AscGranularity; processing_date: string; imported_at: string; conflict: boolean }>(() =>
        db().from(DAYS_TABLE).select('report, granularity, processing_date, imported_at, conflict').order('report').order('granularity').order('date')
      );
      const maxOf = (xs: string[]) => (xs.length ? xs.reduce((a, b) => (b > a ? b : a)) : null);
      const reports = empty.map((r) => {
        const daily = days.filter((d) => d.report === r.report && (d.granularity ?? 'DAILY') === 'DAILY');
        const weekly = days.filter((d) => d.report === r.report && d.granularity === 'WEEKLY');
        return {
          ...r,
          lastProcessingDate: maxOf(daily.map((d) => String(d.processing_date).slice(0, 10))),
          lastImportedAt: maxOf(daily.map((d) => String(d.imported_at))),
          datesPublished: daily.filter((d) => !d.conflict).length,
          conflictDays: daily.filter((d) => d.conflict).length,
          weekly: {
            lastProcessingDate: maxOf(weekly.map((d) => String(d.processing_date).slice(0, 10))),
            lastImportedAt: maxOf(weekly.map((d) => String(d.imported_at))),
            weeksPublished: weekly.filter((d) => !d.conflict).length,
            conflictWeeks: weekly.filter((d) => d.conflict).length,
          },
        };
      });
      const { data: lockRow, error } = await db().from(LOCK_TABLE).select('fence, expires_at').eq('name', LOCK_NAME).maybeSingle();
      if (error) throw new Error(error.message);
      const lock = lockRow
        ? { held: Date.parse(lockRow.expires_at) > now.getTime(), expiresAt: String(lockRow.expires_at), fence: Number(lockRow.fence) }
        : null;
      return { configured, error: null, reports, lock };
    } catch (e) {
      return { configured, error: errText(e), reports: empty, lock: null };
    }
  }

  /**
   * Take the lease and a fencing token. First ever: INSERT fence 1 (fails on conflict). Otherwise:
   * compare-and-swap an expired lease, `UPDATE … SET fence = old + 1 WHERE fence = old AND
   * expires_at < now` (one statement; one winner per old fence). The FK cascade moves every pointer
   * to the new fence in the same statement, which is what makes older fences unauthorized.
   * Returns the fence, or null when the lease is held.
   */
  static async acquireLock(holder: string, now: Date = new Date()): Promise<number | null> {
    const expires = new Date(now.getTime() + LOCK_LEASE_MS).toISOString();
    const { error } = await db().from(LOCK_TABLE).insert({ name: LOCK_NAME, holder, expires_at: expires, fence: 1 });
    if (!error) return 1;
    if (error.code !== '23505') throw new Error(error.message);
    const { data: cur, error: readErr } = await db().from(LOCK_TABLE).select('fence, expires_at').eq('name', LOCK_NAME).maybeSingle();
    if (readErr) throw new Error(readErr.message);
    if (!cur || !(Date.parse(cur.expires_at) < now.getTime())) return null;
    const fence = Number(cur.fence) + 1;
    const { data, error: upErr } = await db()
      .from(LOCK_TABLE)
      .update({ holder, expires_at: expires, fence })
      .eq('name', LOCK_NAME)
      .eq('fence', cur.fence)
      .lt('expires_at', now.toISOString())
      .select('fence');
    if (upErr) throw new Error(upErr.message);
    return (data ?? []).length === 1 ? fence : null;
  }

  /** Release: expire the caller's own lease now (holder and fence must match). The fence stays. */
  static async releaseLock(holder: string, fence: number): Promise<void> {
    const { error } = await db().from(LOCK_TABLE).update({ expires_at: new Date(0).toISOString() }).eq('name', LOCK_NAME).eq('holder', holder).eq('fence', fence);
    if (error) throw new Error(error.message);
  }

  private static async syncReport(
    client: AppStoreAnalyticsClient,
    requestId: string,
    spec: AscCampaignReportSpec,
    since: string,
    fence: number,
    granularity: AscGranularity
  ): Promise<AscReportSyncResult> {
    const out: AscReportSyncResult = { report: spec.key, granularity, ok: true, instancesSeen: 0, alreadyPublished: 0, imported: [], resumed: [], errors: [] };
    let instances: AscInstance[];
    let seen: Array<{ instance_id: string; date: string }>;
    try {
      const reportId = await client.detailedReportId(requestId, spec);
      instances = await client.instances(reportId, since, granularity);
      seen = await selectAll<{ instance_id: string; date: string }>(() =>
        db()
          .from(DAYS_TABLE)
          .select('instance_id, date')
          .eq('report', spec.key)
          .eq('granularity', granularity)
          .gte('processing_date', since)
          .order('date', { ascending: true })
      );
    } catch (e) {
      return { ...out, ok: false, errors: [e instanceof AscAnalyticsError ? `${e.code}: ${e.message}` : errText(e)] };
    }
    out.instancesSeen = instances.length;
    // An instance some pointer already references was fully staged (staging is verified before any
    // publish step). It is not downloaded again, but its publish is re-run from the staged rows: the
    // steps are guarded and idempotent, so this is a no-op when complete and finishes a publish that
    // stopped part-way (a pointer exists for some Dates only). One never published is imported again.
    const pointedAt = new Map<string, number>();
    for (const r of seen) pointedAt.set(r.instance_id, (pointedAt.get(r.instance_id) ?? 0) + 1);
    for (const inst of instances) {
      if (pointedAt.has(inst.id)) {
        try {
          const staged = await this.stagedDates(spec, inst.id);
          const r = await this.publish(spec, inst, staged.dates, fence);
          if (r.datesPublished.length > pointedAt.get(inst.id)!) {
            out.resumed.push({ instanceId: inst.id, processingDate: inst.processingDate, ...r, rowsMatched: staged.rows });
          } else out.alreadyPublished++;
        } catch (e) {
          out.ok = false;
          out.errors.push(`${inst.processingDate} (resume): ${errText(e)}`);
        }
        continue;
      }
      try {
        const texts = await client.instanceTexts(inst.id);
        const parsed = mergeSegments(texts.map((t) => parseCampaignCounts(spec, t, client.appId, inst.granularity)));
        out.imported.push(await this.write(spec, inst, parsed, fence));
      } catch (e) {
        out.ok = false;
        out.errors.push(`${inst.processingDate}: ${e instanceof AscAnalyticsError ? `${e.code}: ${e.message}` : errText(e)}`);
      }
    }
    return out;
  }

  /** Stage (immutable, verified), then publish under the current lock. A failure leaves the previous snapshot. */
  static async write(spec: AscCampaignReportSpec, inst: AscInstance, parsed: ParsedCampaignCounts, fence: number): Promise<AscImportedInstance> {
    const result: AscImportedInstance = { instanceId: inst.id, processingDate: inst.processingDate, datesPublished: [], datesKeptNewer: [], datesConflicting: [], rowsMatched: parsed.rowsMatched };
    if (parsed.dates.length === 0) return result;
    await this.stage(spec, inst, parsed);
    Object.assign(result, await this.publish(spec, inst, parsed.dates, fence));
    return result;
  }

  /**
   * Stage: INSERT … ON CONFLICT DO NOTHING (never overwrites a staged row), then read the instance's
   * rows back and require exactly the parsed set. Retries are idempotent; different content for the
   * same instance id throws StagingMismatchError and nothing is published.
   */
  static async stage(spec: AscCampaignReportSpec, inst: AscInstance, parsed: ParsedCampaignCounts): Promise<void> {
    const now = new Date().toISOString();
    for (const part of chunk(parsed.rows, 500)) {
      const { error } = await db()
        .from(COUNTS_TABLE)
        .upsert(
          part.map((r) => ({
            report: spec.key,
            metric: spec.metric,
            granularity: inst.granularity,
            date: r.date,
            campaign: r.campaign,
            instance_id: inst.id,
            value: r.value,
            processing_date: inst.processingDate,
            synced_at: now,
          })),
          { onConflict: 'report,metric,date,campaign,instance_id', ignoreDuplicates: true }
        );
      if (error) throw new Error(`stage: ${error.message}`);
    }
    const staged = await this.stagedRows(spec, inst.id, parsed.dates);
    const want = new Map(parsed.rows.map((r) => [rowKey(r.date, r.campaign), r.value]));
    const got = new Map(staged.map((r) => [rowKey(r.date, r.campaign), r.value]));
    const same = want.size === got.size && [...want].every(([k, v]) => got.get(k) === v);
    if (!same) throw new StagingMismatchError(`stage: instance ${inst.processingDate} differs from the rows already staged for it; not publishing`);
  }

  /** Every Date an instance staged, and its staged row count (complete once any pointer references the instance). */
  private static async stagedDates(spec: AscCampaignReportSpec, instanceId: string): Promise<{ dates: string[]; rows: number }> {
    const rows = await selectAll<{ date: string }>(() =>
      db().from(COUNTS_TABLE).select('date').eq('report', spec.key).eq('metric', spec.metric).eq('instance_id', instanceId).order('date', { ascending: true })
    );
    return { dates: [...new Set(rows.map((r) => String(r.date).slice(0, 10)))].sort(), rows: rows.length };
  }
  private static async stagedRows(spec: AscCampaignReportSpec, instanceId: string, dates: string[]): Promise<Array<{ date: string; campaign: string; value: number }>> {
    const { data, error } = await db().from(COUNTS_TABLE).select('date, campaign, value').eq('report', spec.key).eq('metric', spec.metric).eq('instance_id', instanceId).in('date', dates);
    if (error) throw new Error(`stage: ${error.message}`);
    return (data ?? []) as Array<{ date: string; campaign: string; value: number }>;
  }

  /**
   * Publish under the current lock (FK on (lock_name, fence)) with a freshness guard:
   * - Dates with no pointer: one INSERT … ON CONFLICT DO NOTHING (a Date another run inserted
   *   meanwhile is skipped here and decided by the guarded UPDATE).
   * - Every Date: one UPDATE … WHERE processing_date < P (only older pointers move).
   * - Dates whose pointer has the same processingDate but another instance: compare staged contents;
   *   different → one UPDATE … SET conflict = true (also FK-checked).
   * Every write here is a single statement whose FK check runs against the current lock row.
   * Returns where this instance is published (re-read, so a retry counts as published).
   */
  static async publish(
    spec: AscCampaignReportSpec,
    inst: AscInstance,
    dates: string[],
    fence: number
  ): Promise<{ datesPublished: string[]; datesKeptNewer: string[]; datesConflicting: string[] }> {
    const now = new Date().toISOString();
    const g = inst.granularity;
    const pointer = (date: string) => ({
      report: spec.key,
      granularity: g,
      date,
      processing_date: inst.processingDate,
      instance_id: inst.id,
      imported_at: now,
      lock_name: LOCK_NAME,
      fence,
      conflict: false,
    });
    const readPointers = async () => {
      const { data, error } = await db().from(DAYS_TABLE).select('date, instance_id, processing_date, conflict').eq('report', spec.key).eq('granularity', g).in('date', dates);
      if (error) throw new Error(`publish: ${error.message}`);
      return new Map(((data ?? []) as Array<{ date: string; instance_id: string; processing_date: string; conflict: boolean }>).map((r) => [r.date, r]));
    };
    const before = await readPointers();
    const fresh = dates.filter((d) => !before.has(d));
    if (fresh.length) {
      const { error } = await db().from(DAYS_TABLE).upsert(fresh.map(pointer), { onConflict: 'report,granularity,date', ignoreDuplicates: true });
      if (error) throw new Error(`publish: ${fkText(error)}`);
    }
    {
      const { error } = await db()
        .from(DAYS_TABLE)
        .update({ processing_date: inst.processingDate, instance_id: inst.id, imported_at: now, lock_name: LOCK_NAME, fence, conflict: false })
        .eq('report', spec.key)
        .eq('granularity', g)
        .in('date', dates)
        .lt('processing_date', inst.processingDate);
      if (error) throw new Error(`publish: ${fkText(error)}`);
    }

    // Same processingDate, different instance: unverifiable unless the contents are identical.
    const after = await readPointers();
    const ties = dates.filter((d) => {
      const p = after.get(d);
      return p && p.processing_date === inst.processingDate && p.instance_id !== inst.id && !p.conflict;
    });
    for (const d of ties) {
      const other = after.get(d)!.instance_id;
      const [mine, theirs] = await Promise.all([this.stagedRows(spec, inst.id, [d]), this.stagedRows(spec, other, [d])]);
      const a = new Map(mine.map((r) => [r.campaign, r.value]));
      const b = new Map(theirs.map((r) => [r.campaign, r.value]));
      if (a.size === b.size && [...a].every(([k, v]) => b.get(k) === v)) continue;
      const { error } = await db()
        .from(DAYS_TABLE)
        .update({ conflict: true, lock_name: LOCK_NAME, fence })
        .eq('report', spec.key)
        .eq('granularity', g)
        .eq('date', d)
        .eq('processing_date', inst.processingDate)
        .eq('instance_id', other);
      if (error) throw new Error(`publish: ${fkText(error)}`);
    }
    const final = await readPointers();
    const isMine = (d: string) => final.get(d)?.instance_id === inst.id && final.get(d)?.conflict !== true;
    const isConflict = (d: string) => final.get(d)?.conflict === true;
    return {
      datesPublished: dates.filter(isMine),
      datesKeptNewer: dates.filter((d) => !isMine(d) && !isConflict(d)),
      datesConflicting: dates.filter(isConflict),
    };
  }

  /** Read side for the funnel. Never throws: a failed load is status 'load_failed' (unknown), never zeros. */
  static async report(range: { start: string; end: string }): Promise<AppStoreCampaignReport> {
    // Disabled until the Sales and Reports key is set: no database read (migration 148 may not exist yet).
    if (ascAnalyticsConfig() === null) {
      return buildAppStoreCampaignReport({
        start: range.start,
        end: range.end,
        status: 'not_configured',
        statusReason: 'Not enabled: needs migration 148, a Sales and Reports key (ASC_ANALYTICS_*) and an ONGOING report request created once with an Admin key.',
        days: [],
        rows: [],
        lastProcessingDate: {},
      });
    }
    // Weekly pointers are dated the Monday of their week, which can fall before range.start.
    const from = mondayOf(range.start);
    try {
      const days = await selectAll<AscDayRow>(() =>
        db()
          .from(DAYS_TABLE)
          .select('report, granularity, date, processing_date, instance_id, conflict')
          .gte('date', from)
          .lte('date', range.end)
          .order('report')
          .order('granularity')
          .order('date')
      );
      // Rows are read after the pointers. Snapshots are never deleted, so every pointer read above
      // still finds all of its rows here, even if a publish happened in between.
      const rows = await selectAll<AscCampaignRow>(() =>
        db()
          .from(COUNTS_TABLE)
          .select('report, metric, date, campaign, value, instance_id')
          .gte('date', from)
          .lte('date', range.end)
          .order('report')
          .order('metric')
          .order('date')
          .order('campaign')
          .order('instance_id')
      );
      const newest = async (granularity: AscGranularity) =>
        Promise.all(
          ASC_CAMPAIGN_REPORTS.map(async (spec) => {
            const { data, error } = await db()
              .from(DAYS_TABLE)
              .select('processing_date')
              .eq('report', spec.key)
              .eq('granularity', granularity)
              .order('processing_date', { ascending: false })
              .limit(1);
            if (error) throw new Error(error.message);
            return [spec.key, (data?.[0]?.processing_date as string | undefined) ?? null] as const;
          })
        );
      const last = await newest('DAILY');
      const lastWeekly = await newest('WEEKLY');
      const lastProcessingDate = Object.fromEntries(last) as Record<AscCampaignReportKey, string | null>;
      const lastWeeklyProcessingDate = Object.fromEntries(lastWeekly) as Record<AscCampaignReportKey, string | null>;
      const anyImport = [...last, ...lastWeekly].some(([, d]) => d !== null);
      const status = anyImport ? 'ok' : 'not_imported';
      const statusReason = status === 'not_imported' ? 'No report instance imported yet (Apple delivers the first reports 1–2 days after the request).' : null;
      return buildAppStoreCampaignReport({ start: range.start, end: range.end, status, statusReason, days, rows, lastProcessingDate, lastWeeklyProcessingDate });
    } catch (e) {
      console.warn('[ads/app-store-campaigns] load failed:', errText(e));
      return buildAppStoreCampaignReport({ start: range.start, end: range.end, status: 'load_failed', statusReason: 'Could not load the stored App Store campaign reports.', days: [], rows: [], lastProcessingDate: {} });
    }
  }
}
