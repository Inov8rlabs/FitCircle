/**
 * App Store Connect Analytics Reports: READ-ONLY client for the campaign report import
 * (app-store-campaigns.ts, docs/CHATGPT_ADS_IOS_MEASUREMENT.md §10). GET requests only. It never
 * creates a report request: that is a one-time action that needs an Admin key (owner).
 *
 * Path (Apple docs): /v1/apps/{id}/analyticsReportRequests (filter[accessType]=ONGOING)
 *   → /v1/analyticsReportRequests/{id}/reports (filter[name]) → /v1/analyticsReports/{id}/instances
 *   (filter[granularity]=DAILY or WEEKLY) → /v1/analyticsReportInstances/{id}/segments → segment url (gzip TSV).
 *
 * Key: a dedicated "Sales and Reports" key (Apple: Admin, Sales and Reports or Finance can read
 * reports; the existing App Manager key cannot):
 *   ASC_ANALYTICS_KEY_ID, ASC_ANALYTICS_PRIVATE_KEY (p8 text), issuer ASC_ANALYTICS_ISSUER_ID
 *   (else ASC_ISSUER_ID). App: ASC_APP_ID. Optional ASC_ANALYTICS_REQUEST_ID pins the ONGOING request
 *   (Apple's role table doesn't say whether this role may list requests).
 */
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';

import { ASC_BASE, ascToken, DEFAULT_ASC_APP_ID, type AscConfig } from '@/lib/campaigns/app-store';

import { detailedReportName, type AscCampaignReportSpec, type AscGranularity } from '../app-store-campaigns';

export interface AscAnalyticsConfig extends AscConfig {
  requestId: string | null;
}

export function ascAnalyticsConfig(env: Record<string, string | undefined> = process.env): AscAnalyticsConfig | null {
  const keyId = env.ASC_ANALYTICS_KEY_ID?.trim();
  const privateKey = env.ASC_ANALYTICS_PRIVATE_KEY?.replace(/\\n/g, '\n').trim();
  const issuerId = (env.ASC_ANALYTICS_ISSUER_ID ?? env.ASC_ISSUER_ID)?.trim();
  if (!keyId || !privateKey || !issuerId) return null;
  return { keyId, privateKey, issuerId, appId: env.ASC_APP_ID?.trim() || DEFAULT_ASC_APP_ID, requestId: env.ASC_ANALYTICS_REQUEST_ID?.trim() || null };
}

export type AscAnalyticsErrorCode = 'forbidden' | 'no_ongoing_request' | 'report_not_found' | 'http' | 'segment';

export class AscAnalyticsError extends Error {
  constructor(
    readonly code: AscAnalyticsErrorCode,
    message: string
  ) {
    super(message);
    this.name = 'AscAnalyticsError';
  }
}

export interface AscInstance {
  id: string;
  processingDate: string;
  /** DAILY, or WEEKLY (Monday to Sunday; its Date column is the Monday). */
  granularity: AscGranularity;
}

type Json = Record<string, any>;
const MAX_PAGES = 10;

export class AppStoreAnalyticsClient {
  private token: string | null = null;
  constructor(
    private readonly cfg: AscAnalyticsConfig,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms))
  ) {}

  get appId() {
    return this.cfg.appId;
  }

  /** GET an App Store Connect path (or a `links.next` URL). Retries 5xx / 429 twice. */
  private async get(pathOrUrl: string): Promise<Json> {
    this.token ??= await ascToken(this.cfg);
    const url = pathOrUrl.startsWith('https://') ? pathOrUrl : `${ASC_BASE}${pathOrUrl}`;
    if (!url.startsWith(`${ASC_BASE}/`)) throw new AscAnalyticsError('http', 'Refusing a non-App Store Connect URL');
    let res: Response;
    for (let attempt = 0; ; attempt++) {
      res = await this.fetchImpl(url, { method: 'GET', headers: { Authorization: `Bearer ${this.token}` } });
      if (!(res.status >= 500 || res.status === 429) || attempt >= 2) break;
      await this.sleep(1000 * 2 ** attempt);
    }
    if (res.status === 401 || res.status === 403) {
      throw new AscAnalyticsError('forbidden', `App Store Connect refused the analytics key (HTTP ${res.status}): it needs the Sales and Reports, Finance or Admin role`);
    }
    if (!res.ok) throw new AscAnalyticsError('http', `App Store Connect HTTP ${res.status} for ${url.replace(ASC_BASE, '').split('?')[0]}`);
    return (await res.json()) as Json;
  }

  private async all(path: string): Promise<Json[]> {
    const out: Json[] = [];
    let next: string | null = path;
    for (let page = 0; next && page < MAX_PAGES; page++) {
      const body = await this.get(next);
      out.push(...(body.data ?? []));
      next = body.links?.next ?? null;
    }
    return out;
  }

  /** The app's active ONGOING report request (pinned by ASC_ANALYTICS_REQUEST_ID if set). */
  async ongoingRequestId(): Promise<string> {
    if (this.cfg.requestId) return this.cfg.requestId;
    const reqs = await this.all(
      `/v1/apps/${encodeURIComponent(this.cfg.appId)}/analyticsReportRequests?filter[accessType]=ONGOING&fields[analyticsReportRequests]=accessType,stoppedDueToInactivity&limit=50`
    );
    const active = reqs.filter((r) => r.attributes?.accessType === 'ONGOING' && r.attributes?.stoppedDueToInactivity !== true);
    if (active.length === 0) {
      const stopped = reqs.length > 0 ? ' (a request exists but Apple stopped it for inactivity)' : '';
      throw new AscAnalyticsError('no_ongoing_request', `No active ONGOING analytics report request for the app${stopped}. Creating one needs an Admin key once.`);
    }
    return active[0].id as string;
  }

  /** The request's "<title> Detailed" report: exactly one, or report_not_found. */
  async detailedReportId(requestId: string, spec: AscCampaignReportSpec): Promise<string> {
    const name = detailedReportName(spec);
    const reports = await this.all(
      `/v1/analyticsReportRequests/${encodeURIComponent(requestId)}/reports?filter[name]=${encodeURIComponent(name)}&fields[analyticsReports]=name,category&limit=50`
    );
    const exact = reports.filter((r) => r.attributes?.name === name);
    if (exact.length !== 1) {
      throw new AscAnalyticsError('report_not_found', `Expected one report named "${name}", found ${exact.length}`);
    }
    return exact[0].id as string;
  }

  /** Instances of one granularity processed on or after `since`, oldest first. Others are dropped. */
  async instances(reportId: string, since: string, granularity: AscGranularity): Promise<AscInstance[]> {
    const list = await this.all(
      `/v1/analyticsReports/${encodeURIComponent(reportId)}/instances?filter[granularity]=${granularity}&fields[analyticsReportInstances]=granularity,processingDate&limit=200`
    );
    return list
      .map((i) => ({ id: String(i.id), processingDate: String(i.attributes?.processingDate ?? ''), granularity: i.attributes?.granularity }))
      .filter((i) => i.granularity === granularity && /^\d{4}-\d{2}-\d{2}$/.test(i.processingDate) && i.processingDate >= since)
      .map(({ id, processingDate }) => ({ id, processingDate, granularity }))
      .sort((a, b) => a.processingDate.localeCompare(b.processingDate) || a.id.localeCompare(b.id));
  }

  /**
   * Every segment of an instance, downloaded, checked (size, MD5) and unzipped. Any failure throws:
   * an instance is used whole or not at all.
   */
  async instanceTexts(instanceId: string): Promise<string[]> {
    const segments = await this.all(`/v1/analyticsReportInstances/${encodeURIComponent(instanceId)}/segments?fields[analyticsReportSegments]=checksum,sizeInBytes,url&limit=200`);
    if (segments.length === 0) throw new AscAnalyticsError('segment', 'Instance has no segments');
    const out: string[] = [];
    for (const s of segments) {
      const url = s.attributes?.url;
      if (typeof url !== 'string' || !url.startsWith('https://')) throw new AscAnalyticsError('segment', 'Segment has no https download URL');
      // Pre-signed download URL: no Authorization header.
      const res = await this.fetchImpl(url, { method: 'GET' });
      if (!res.ok) throw new AscAnalyticsError('segment', `Segment download HTTP ${res.status}`);
      const bytes = Buffer.from(await res.arrayBuffer());
      const size = s.attributes?.sizeInBytes;
      if (typeof size === 'number' && size !== bytes.length) throw new AscAnalyticsError('segment', `Segment size ${bytes.length} ≠ ${size}`);
      const checksum = s.attributes?.checksum;
      if (typeof checksum === 'string' && checksum && createHash('md5').update(bytes).digest('hex') !== checksum.toLowerCase()) {
        throw new AscAnalyticsError('segment', 'Segment MD5 checksum mismatch');
      }
      if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) throw new AscAnalyticsError('segment', 'Segment is not gzip');
      out.push(gunzipSync(bytes).toString('utf8'));
    }
    return out;
  }
}
