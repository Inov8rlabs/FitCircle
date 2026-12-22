/**
 * Ads Console shared types (docs/ADS_CONSOLE_SPEC.md). Used by the connectors,
 * the services behind /api/admin/ads/*, and the admin UI (types only — the UI
 * talks to the API, never to Supabase).
 */
import type { AppStoreCampaignReport } from './app-store-campaigns';
import type { StoreTrialStarts } from './store-trials';
import type { TestUserReason } from './test-users';

export type AdChannel = 'apple_ads' | 'meta' | 'google_ads' | 'openai_ads';
/** Attribution channels also include outcome-only buckets. */
export type AttributionChannel = AdChannel | 'organic' | 'unknown';
export type AdPlatform = 'ios' | 'android' | 'web' | 'all';
export type AdLevel = 'campaign' | 'ad_group' | 'keyword' | 'ad' | 'creative';
export type AdChangeField = 'bid' | 'daily_budget' | 'status';
export type GroupBy = 'channel' | 'platform' | 'campaign' | 'ad_group' | 'keyword' | 'ad';

export const AD_CHANNELS: AdChannel[] = ['apple_ads', 'meta', 'google_ads', 'openai_ads'];
/**
 * Paid channels whose users we can attribute (user_attribution rows). ChatGPT ads
 * (openai_ads) report spend and clicks only: no install or sign-up is ever
 * attributed to them, so per-channel cost-per-user gates skip them.
 */
export const ATTRIBUTED_AD_CHANNELS: AdChannel[] = ['apple_ads', 'meta', 'google_ads'];
export const GROUP_BYS: GroupBy[] = ['channel', 'platform', 'campaign', 'ad_group', 'keyword', 'ad'];

export const CHANNEL_LABEL: Record<AttributionChannel, string> = {
  apple_ads: 'Apple Ads',
  meta: 'Meta',
  google_ads: 'Google Ads',
  openai_ads: 'ChatGPT ads',
  organic: 'Organic',
  unknown: 'Unknown',
};

export interface AdCreative {
  productPageId?: string | null;
  productPageName?: string | null;
  creativeId?: string | null;
  creativeType?: string | null;
  thumbnailUrl?: string | null;
  headline?: string | null;
  body?: string | null;
}

/** What a connector returns for one remote object (maps 1:1 to ad_entities). */
export interface AdEntityInput {
  channel: AdChannel;
  platform: AdPlatform;
  level: AdLevel;
  externalId: string;
  parentExternalId: string | null;
  campaignExternalId: string | null;
  name: string | null;
  status: string | null;
  servingStatus: string | null;
  bidStrategy: string | null;
  bidAmount: number | null;
  bidCurrency: string | null;
  dailyBudget: number | null;
  totalBudget: number | null;
  matchType: string | null;
  countries: string[] | null;
  startAt: string | null;
  endAt: string | null;
  creative: AdCreative | null;
  raw: unknown;
}

/** One delivery row per (entity, date). */
export interface AdDailyMetricInput {
  channel: AdChannel;
  level: AdLevel;
  externalId: string;
  campaignExternalId: string | null;
  date: string; // YYYY-MM-DD in the network's report time zone
  spend: number;
  /**
   * False when the network returned delivery for the row but no spend (stored as 0, migration 147).
   * Omitted = reported: connectors that always receive a spend number leave it out.
   */
  spendReported?: boolean;
  currency: string;
  impressions: number;
  taps: number;
  installs: number;
  newDownloads: number;
  redownloads: number;
}

/** Our bucket for a network conversion action (lib/ads/connectors/google-ads.ts conversionKind). */
export type AdConversionKind = 'install' | 'sign_up' | 'activation' | 'trial' | 'purchase' | 'other';

/** One network-reported conversion row per (campaign, date, conversion action) — maps 1:1 to ad_conversions_daily. */
export interface AdConversionDailyInput {
  channel: AdChannel;
  level: 'campaign';
  externalId: string;
  campaignExternalId: string | null;
  date: string; // YYYY-MM-DD in the network's report time zone
  conversionActionId: string;
  conversionActionName: string | null;
  category: string | null;
  kind: AdConversionKind;
  /** metrics.conversions (primary / "Conversions" column; fractional under data-driven attribution). */
  conversions: number;
  /** metrics.all_conversions (incl. secondary actions). */
  allConversions: number;
}

/** Row shape of ad_conversions_daily as read by the report. */
export interface AdConversionRow {
  channel: AdChannel;
  level: string;
  external_id: string;
  campaign_external_id: string | null;
  date: string;
  conversion_action_id: string;
  conversion_action_name: string | null;
  kind: AdConversionKind;
  conversions: number | string;
  all_conversions: number | string;
}

export interface AdEntityRef {
  channel: AdChannel;
  level: AdLevel;
  externalId: string;
  parentExternalId: string | null;
  campaignExternalId: string | null;
}

export interface AdChangeRequest extends AdEntityRef {
  field: AdChangeField;
  /** Number for bid / daily_budget (major units, e.g. USD); string for status. */
  value: number | string;
  currency: string;
}

/** Connector result for one applied change: the value read back from the network. */
export interface ConnectorChangeResult {
  confirmedValue: number | string | null;
  entity: AdEntityInput | null;
}

/** Row shape of ad_entities as stored. */
export interface AdEntityRow {
  id?: string;
  channel: AdChannel;
  platform: AdPlatform;
  level: AdLevel;
  external_id: string;
  parent_external_id: string | null;
  campaign_external_id: string | null;
  name: string | null;
  status: string | null;
  serving_status: string | null;
  bid_strategy: string | null;
  bid_amount: number | string | null;
  bid_currency: string | null;
  daily_budget: number | string | null;
  total_budget: number | string | null;
  match_type: string | null;
  countries: string[] | null;
  start_at: string | null;
  end_at: string | null;
  creative: AdCreative | null;
  raw?: unknown;
  synced_at: string;
}

export interface AdMetricRow {
  channel: AdChannel;
  level: AdLevel;
  external_id: string;
  campaign_external_id: string | null;
  date: string;
  spend: number | string;
  /**
   * ad_metrics_daily.spend_reported (migration 147): true reported, false delivery without spend yet,
   * null / absent unknown (written before 147, or read before it is applied). See lib/ads/spend-status.ts.
   */
  spend_reported?: boolean | null;
  currency: string;
  impressions: number;
  taps: number;
  installs: number;
  new_downloads?: number;
  redownloads?: number;
  /**
   * Set by AdsReportService.loadMetrics when it converted a non-USD row to USD
   * (lib/ads/fx.ts): the network's own currency and spend, and the rate used.
   * `spend` / `currency` are then the USD values. Absent on stored rows.
   */
  native_currency?: string | null;
  native_spend?: number | null;
  fx_rate?: number | null;
}

export interface AttributionRow {
  user_id: string;
  channel: AttributionChannel;
  platform: 'ios' | 'android' | 'web' | null;
  source: string;
  campaign_external_id: string | null;
  ad_group_external_id: string | null;
  keyword_external_id: string | null;
  ad_external_id: string | null;
  click_at: string | null;
  country: string | null;
  is_test: boolean;
  raw: unknown;
  reported_at?: string;
  /** Firebase app instance id (= GA4 BigQuery user_pseudo_id); Android only, migration 117. */
  app_instance_id?: string | null;
  /**
   * Meta SDK anonymous install id of the latest reporting install (migration 151). Held only
   * while both meta_*_tracking values are `enabled`; cleared by any other report.
   */
  fb_anon_id?: string | null;
  /** Device-reported Meta tracking state, latest report wins (migration 152; lib/ads/meta/conversions.ts). */
  meta_advertiser_tracking?: 'enabled' | 'disabled' | 'undetermined' | null;
  meta_application_tracking?: 'enabled' | 'disabled' | 'undetermined' | null;
  meta_install_platform?: 'ios' | 'android' | null;
  meta_os_version?: string | null;
  meta_app_version?: string | null;
  meta_app_build?: string | null;
  meta_event_ids_since?: string | null;
  meta_reported_at?: string | null;
  meta_consent_floor?: string | null;
}

/** A computed slice (one table row, or totals). Ratios are null when the denominator is 0. */
export interface AdsMetrics {
  spend: number;
  currency: string;
  /**
   * True when some spend in this slice is not USD and could not be converted
   * (no FX rate for its currency): it is then summed as-is. Converted spend
   * (ChatGPT ads CAD → USD, lib/ads/fx.ts) does not set this.
   */
  mixedCurrency: boolean;
  /**
   * Some spend in this slice is not confirmed as reported by the network (lib/ads/spend-status.ts):
   * `spend` is then a lower bound, and every spend-based ratio (cost per tap, install, sign-up,
   * activated user, trial, subscriber; ROAS) is null instead of a misleading number.
   */
  spendIncomplete: boolean;
  /**
   * No stored delivery row at all for a ChatGPT ads slice in range (spend-status.ts): `spend` is 0 by
   * absence, not reported. OpenAI cannot tell "no delivery" from "not processed yet", so it is shown as
   * unverified, never as a confirmed $0; spend-based ratios are null.
   */
  spendUnverified: boolean;
  impressions: number;
  taps: number;
  installs: number;
  users: number;
  activated: number;
  trials: number;
  payers: number;
  revenueD7: number;
  revenueD30: number;
  revenueToDate: number;
  cpt: number | null;
  ttr: number | null;
  cpi: number | null;
  costPerUser: number | null;
  costPerActivated: number | null;
  costPerPayer: number | null;
  /** Spend ÷ attributed trial starters. */
  costPerTrial: number | null;
  /** Installs ÷ taps (network-reported; Google: install conversions ÷ clicks). */
  conversionRate: number | null;
  roasD7: number | null;
  roasD30: number | null;
  roasToDate: number | null;
  installToUser: number | null;
  userToActivated: number | null;
  userToPayer: number | null;
  /**
   * The network's own sign-up conversions for this slice (Google Ads: an imported
   * GA4 `sign_up` action). Null when the network reports no sign-up conversion
   * (Apple, Meta, or Google before the action is imported) or the slice is below campaign level.
   */
  networkSignUps: number | null;
  /** The network's own trial conversions (Google Ads: imported `trial_start`). Null as for networkSignUps. */
  networkTrials: number | null;
  /**
   * Attributed users ÷ network sign-ups (or ÷ network installs when the network
   * reports no sign-ups). Null with no denominator. Below 1 = the network claims
   * more than we can tie to users.
   */
  attributionCoverage: number | null;
  /** Denominator of attributionCoverage ('mixed' in totals when channels differ). */
  attributionCoverageBasis: 'sign_ups' | 'installs' | 'mixed' | null;
  /** Cohort windows that have not closed yet (UI greys these). */
  incomplete: { activated: boolean; d7: boolean; d30: boolean };
}

export interface FieldEditability {
  editable: boolean;
  /** Why not (automated bidding, read-only connector, level has no such field…). */
  reason: string | null;
}

export interface Editability {
  bid: FieldEditability;
  dailyBudget: FieldEditability;
  status: FieldEditability;
}

export interface AdsRow {
  key: string;
  groupBy: GroupBy;
  label: string;
  sublabel: string | null;
  channel: AttributionChannel | null;
  platform: string | null;
  level: AdLevel | null;
  externalId: string | null;
  campaignExternalId: string | null;
  entity: AdEntityView | null;
  metrics: AdsMetrics;
}

export interface AdEntityView {
  channel: AdChannel;
  platform: AdPlatform;
  level: AdLevel;
  externalId: string;
  parentExternalId: string | null;
  campaignExternalId: string | null;
  name: string | null;
  status: string | null;
  servingStatus: string | null;
  bidStrategy: string | null;
  bidAmount: number | null;
  bidCurrency: string | null;
  dailyBudget: number | null;
  totalBudget: number | null;
  matchType: string | null;
  countries: string[] | null;
  startAt: string | null;
  endAt: string | null;
  creative: AdCreative | null;
  syncedAt: string;
  extra: Record<string, unknown>;
}

export interface ChannelSyncStatus {
  channel: AdChannel;
  configured: boolean;
  writeEnabled: boolean;
  finishedAt: string | null;
  startedAt: string | null;
  ok: boolean | null;
  error: string | null;
}

export interface AdsOverview {
  range: { start: string; end: string; timeZone: string };
  groupBy: GroupBy;
  rows: AdsRow[];
  totals: AdsRow;
  lastSync: ChannelSyncStatus[];
  /** Sign-ups left out of the counts (= excludedUsers.total; kept for older clients). */
  testUsers: number;
  excludedUsers: ExcludedUsers;
  targets: AdsTargets;
  /** Reconciliation / freshness checks computed on read (lib/ads/data-health.ts). */
  dataHealth: DataHealth;
  /** Metric key (AdsMetrics field) → one-line definition for UI tooltips (docs/ADS_METRICS_METHODOLOGY.md). */
  definitions: Record<string, string>;
}

// ---------------------------------------------------------------------------
// Data health (overview.dataHealth) and live verification (/api/admin/ads/verify)
// ---------------------------------------------------------------------------

export type HealthStatus = 'ok' | 'warn' | 'error';

/** One line of the "Data health" panel. */
export interface HealthCheck {
  key: 'sync' | 'spend_reconciliation' | 'spend_completeness' | 'attribution' | 'revenue' | 'currency';
  label: string;
  status: HealthStatus;
  /** Human-readable reasons (first one is the headline). */
  reasons: string[];
}

export interface SyncHealth {
  channel: AdChannel;
  configured: boolean;
  /** finished_at of the latest ok run (null = never succeeded). */
  lastSuccessAt: string | null;
  /** Minutes since lastSuccessAt (null = never). */
  ageMinutes: number | null;
  /** True when the latest finished run failed. */
  lastRunFailed: boolean;
  lastError: string | null;
  status: HealthStatus;
}

export interface SpendMismatch {
  channel: AdChannel;
  campaignExternalId: string;
  date: string;
  campaignSpend: number;
  adGroupSpend: number;
  /** campaignSpend − adGroupSpend. */
  diff: number;
}

export interface SpendReconciliation {
  status: HealthStatus;
  /** (campaign, day) pairs with delivery checked. */
  campaignDays: number;
  mismatchedCampaignDays: number;
  /** Worst first, at most 20. */
  mismatches: SpendMismatch[];
  /** Σ |campaign − ad group| over mismatched pairs. */
  totalAbsDiff: number;
  /** Apple Ads: Σ keyword spend ÷ Σ campaign spend × 100 (0–100, 1 decimal; the rest is Search Match / no keyword). Null with no Apple spend. */
  keywordCoveragePct: number | null;
  keywordSpend: number;
  appleCampaignSpend: number;
}

/** Attribution coverage of one paid channel (dataHealth.attribution.byChannel). */
export interface ChannelAttributionCoverage {
  channel: AdChannel;
  /** Network-reported installs (campaign level) in the range. */
  installs: number;
  /** Network-reported sign-up conversions; null when the network has no sign-up conversion action. */
  networkSignUps: number | null;
  networkTrials: number | null;
  /** Sign-ups in the cohort attributed to this channel (test users excluded). */
  attributedUsers: number;
  /** attributedUsers ÷ (networkSignUps, else installs) × 100, 1 decimal; null with no denominator. */
  coveragePct: number | null;
  basis: 'sign_ups' | 'installs' | null;
}

export interface AttributionCoverage {
  status: HealthStatus;
  /** Σ network-reported installs on paid channels in the range. */
  paidInstalls: number;
  /** Sign-ups in the cohort attributed to a paid channel (test users excluded). */
  attributedPaidUsers: number;
  /** attributedPaidUsers ÷ paidInstalls × 100 (0–100+, 1 decimal; null with 0 installs). */
  coveragePct: number | null;
  /** attributedPaidUsers by user_attribution.source (apple_search_ads, revenuecat, …). */
  bySource: Record<string, number>;
  /** Per paid channel with installs or attributed users. */
  byChannel: ChannelAttributionCoverage[];
  explanation: string;
}

export interface RevenueHealth {
  status: HealthStatus;
  /** PRODUCTION revenue-bearing events (purchases, renewals, refunds) after de-duplication. */
  revenueEvents: number;
  /** Events without takehome_percentage (deprecated by RevenueCat). */
  missingTakehome: number;
  /** Events with neither tax/commission percentages nor takehome → store fallback rate used. */
  fallbackRateUsed: number;
  /** Events with no usable USD price (counted as $0). */
  missingPrice: number;
  /** Family Sharing grants (no revenue; the organiser's purchase counts once). */
  familyShareExcluded: number;
  /** Duplicate deliveries of the same store transaction dropped. */
  duplicatesDropped: number;
}

/** Spend in one non-USD currency that the console converted to USD for every report. */
export interface CurrencyConversion {
  currency: string;
  /** USD per unit of `currency`. */
  rateToUsd: number;
  /** 'env' = ADS_FX_<CUR>_USD; 'fallback' = built-in default rate (set the env var). */
  source: 'env' | 'fallback';
  channels: AdChannel[];
  /** Campaign-level spend in the range, in `currency`. */
  nativeSpend: number;
  /** The same spend in USD, as counted in totals. */
  usdSpend: number;
}

export interface CurrencyHealth {
  status: HealthStatus;
  /** Spend in a currency the console could not convert is summed as-is (totals wrong). */
  mixedCurrency: boolean;
  /** Network currencies with non-zero spend in the range (before conversion). */
  currencies: string[];
  /** Non-USD spend converted to USD for the reports (empty when all spend is USD). */
  converted: CurrencyConversion[];
}

export interface DataHealth {
  /** Worst of the checks. */
  status: HealthStatus;
  generatedAt: string;
  checks: HealthCheck[];
  sync: SyncHealth[];
  spend: SpendReconciliation;
  attribution: AttributionCoverage;
  revenue: RevenueHealth;
  currency: CurrencyHealth;
}

export type VerifyField = 'spend' | 'impressions' | 'taps' | 'installs';

export interface VerifyFieldDiff {
  field: VerifyField;
  /** Live from the network (grand totals for the range). */
  network: number;
  /** Σ ad_metrics_daily campaign-level rows for the range. */
  stored: number;
  /** stored − network. */
  diff: number;
  /** diff ÷ network × 100 (percent, 2 decimals; null when network is 0). */
  diffPct: number | null;
  ok: boolean;
}

export interface VerifyCampaignDiff {
  campaignExternalId: string;
  name: string | null;
  fields: VerifyFieldDiff[];
}

export interface AdsVerifyResult {
  channel: AdChannel;
  range: { start: string; end: string; timeZone: string };
  fetchedAt: string;
  /** All four fields match within tolerance. */
  ok: boolean;
  /** Currency of every spend value in totals / campaigns: the network account's own (ChatGPT ads: CAD), not converted. */
  currency: string;
  totals: VerifyFieldDiff[];
  /** Campaigns where any field differs (empty when everything matches). */
  campaigns: VerifyCampaignDiff[];
  /** The network account's report time zone (Apple org time zone), when known. */
  networkTimeZone: string | null;
  /** False when the network's time zone differs from the console's report time zone. */
  timeZoneMatches: boolean | null;
  lastSyncAt: string | null;
  notes: string[];
}

export interface AdsTargets {
  costPerPayerMax: number;
  roasD7Min: number;
  roasD30Min: number;
  roas12mMin: number;
}

export interface CampaignDetailEntity extends AdEntityView {
  editability: Editability;
  metrics: AdsMetrics;
  todaySpend: number;
  /**
   * reported: every row for today is network-reported (a genuine $0 included).
   * lower_bound: a row for today has delivery but spend not reported yet; `todaySpend` is a lower bound.
   * unverified: ChatGPT ads entity with no row for today: no delivery or not processed yet, cannot tell; not a confirmed $0.
   */
  todaySpendStatus: TodaySpendStatus;
}

export type TodaySpendStatus = 'reported' | 'lower_bound' | 'unverified';

export interface CampaignDetail {
  range: { start: string; end: string; timeZone: string };
  campaign: CampaignDetailEntity;
  adGroups: CampaignDetailEntity[];
  keywords: CampaignDetailEntity[];
  ads: CampaignDetailEntity[];
  /** Attributed users of this campaign whose keyword/ad group we can't place. */
  unplaced: { adGroup: AdsMetrics | null; keyword: AdsMetrics | null };
  sync: ChannelSyncStatus;
  targets: AdsTargets;
}

export interface TimeseriesPoint {
  date: string;
  spend: number;
  installs: number;
  users: number;
  activated: number;
  payers: number;
  revenue: number;
  /** Cumulative to-date ROAS of the range so far (null while spend is 0, and from the first day with unconfirmed spend on). */
  cumulativeRoas: number | null;
  /** Some of this day's spend is not confirmed by the network yet (spend-status.ts): `spend` is a lower bound. */
  spendIncomplete: boolean;
}

export interface AdsTimeseries {
  range: { start: string; end: string; timeZone: string };
  points: TimeseriesPoint[];
  targets: AdsTargets;
}

export type GuardrailRule =
  | 'entity_exists'
  | 'writable'
  | 'field_supported'
  | 'manual_bidding'
  | 'valid_value'
  | 'no_change'
  | 'bounds'
  | 'step_limit'
  | 'fresh';

export interface GuardrailCheck {
  rule: GuardrailRule;
  ok: boolean;
  message: string;
}

export type ChangeOutcome = 'applied' | 'rejected' | 'failed' | 'dry_run';

export interface AdChangeResult {
  ok: boolean;
  outcome: ChangeOutcome;
  /** First failing rule (or 'stale' / 'apply_failed'). */
  code: string | null;
  message: string | null;
  checks: GuardrailCheck[];
  oldValue: number | string | null;
  requestedValue: number | string;
  newValue: number | string | null;
  pctChange: number | null;
  todaySpend: number;
  forced: boolean;
  logId: string | null;
}

export interface AdChangeLogEntry {
  id: string;
  actorUserId: string | null;
  actorEmail: string | null;
  actorName: string | null;
  /** 'external' = detected by sync (changed in the network's own UI); no actor is known. */
  source: 'console' | 'external';
  channel: string;
  level: string;
  externalId: string;
  campaignExternalId: string | null;
  entityName: string | null;
  field: AdChangeField;
  oldValue: string | null;
  newValue: string | null;
  requestedValue: string | null;
  outcome: ChangeOutcome;
  forced: boolean;
  error: string | null;
  createdAt: string;
}

/** Internal / review / test-lab / Play-tester sign-ups in the range (lib/ads/test-users.ts). */
export interface ExcludedUsers {
  total: number;
  byReason: Partial<Record<TestUserReason, number>>;
  /** True when ?includeTest=1 counted them anyway. */
  included: boolean;
}

// ---------------------------------------------------------------------------
// Virality (GET /api/admin/ads/virality, docs/ADS_METRICS_METHODOLOGY.md §8)
// ---------------------------------------------------------------------------

/** Where a cohort user stood with circles in their first 7 days (mutually exclusive, first match wins). */
export interface ViralityCircleStates {
  /** In a non-public circle with ≥ 1 other real active member (= sociallyActivated). */
  social: number;
  /** In a non-public circle, but alone (no other real active member in the window). */
  soloPrivate: number;
  /** Only in public circles (e.g. the public demo circle). */
  publicOnly: number;
  /** In no circle during the window. */
  none: number;
}

/** Virality of one slice of the sign-up cohort. Ratios are null when the denominator is 0. */
export interface ViralityMetrics {
  /** Cohort users in the slice (test users excluded unless includeTest). */
  users: number;
  /** Users who invited by any DB-visible route within 7 days of sign-up. */
  invited: number;
  invitedRate: number | null;
  /** Users per route (a user can take several routes). */
  invitedBy: { sentInvite: number; referralJoin: number; circleJoin: number };
  /** Users who sent ≥ 1 email/SMS invite (referral_invites) within 7 days. */
  inviters: number;
  /** Email/SMS invites sent within 7 days of the inviter's sign-up (status ≠ failed). */
  invitesSent: number;
  invitesPerInviter: number | null;
  /** Of invitesSent: status joined/qualified and the invitee is a real user (to date). */
  invitesJoined: number;
  inviteJoinRate: number | null;
  /** Invites whose delivery failed (not in invitesSent). */
  invitesFailed: number;
  /** Distinct new real users brought in by the slice within 7 days of the inviter's sign-up. */
  friendsBroughtIn: number;
  /** friendsBroughtIn ÷ users (window: 7 days after each sign-up). */
  kFactor: number | null;
  /** Same, with no window (joins so far). */
  friendsToDate: number;
  kFactorToDate: number | null;
  /** In a non-public circle with ≥ 1 other real active member within 7 days of sign-up. */
  sociallyActivated: number;
  sociallyActivatedRate: number | null;
  circles: ViralityCircleStates;
  /** Network spend of the slice (same as the overview). */
  spend: number;
  /** Users of the slice an ad network brought in. */
  paidUsers: number;
  /** Friends (7-day window) those paid users brought in. */
  paidFriends: number;
  /** spend ÷ (paidUsers + paidFriends); null without spend. */
  /** Spend is a lower bound (spend-status.ts); blendedCac and costPerPaidUser are then null. */
  spendIncomplete: boolean;
  blendedCac: number | null;
  /** spend ÷ paidUsers (for comparison); null without spend. */
  costPerPaidUser: number | null;
  /** True while a cohort day in the slice is younger than the 7-day window (numbers will still grow). */
  maturing: boolean;
}

export interface ViralityRow {
  key: string;
  groupBy: GroupBy;
  label: string;
  sublabel: string | null;
  channel: AttributionChannel | null;
  platform: string | null;
  level: AdLevel | null;
  externalId: string | null;
  campaignExternalId: string | null;
  metrics: ViralityMetrics;
}

export interface ViralityDay {
  /** Sign-up day (report time zone). */
  date: string;
  users: number;
  invited: number;
  friendsBroughtIn: number;
  sociallyActivated: number;
  /** The day's 7-day window has not closed yet. */
  maturing: boolean;
}

export interface ViralityCoverage {
  /** What the numbers include. */
  counted: string[];
  /** What they cannot include (not in the database). */
  notCounted: string[];
  /** Raw rows behind the numbers for this cohort (before test-user / window filters). */
  sourceRows: { referralInvites: number; referrals: number; circleInviteJoins: number };
}

export interface AdsVirality {
  range: { start: string; end: string; timeZone: string };
  groupBy: GroupBy;
  /** Every window used, in days after each user's sign-up. */
  window: { days: number; label: string };
  /** All cohort users (organic and unknown included — unlike the overview's paid-only totals). */
  totals: ViralityRow;
  rows: ViralityRow[];
  days: ViralityDay[];
  excludedUsers: ExcludedUsers;
  coverage: ViralityCoverage;
  definitions: Record<string, string>;
}

// ---------------------------------------------------------------------------
// Keyword funnel (GET /api/admin/ads/keywords, docs/ADS_METRICS_METHODOLOGY.md §10)
// ---------------------------------------------------------------------------

/** Levels the keyword funnel can be broken down by. */
export type FunnelLevel = 'keyword' | 'ad_group';
export const FUNNEL_LEVELS: FunnelLevel[] = ['keyword', 'ad_group'];

/** Spend → money for one keyword / ad group (or the channel total). Ratios are null without a denominator. */
export interface FunnelMetrics {
  spend: number;
  currency: string;
  mixedCurrency: boolean;
  /** Spend is a lower bound (spend-status.ts); every cost and ROAS figure is then null. */
  spendIncomplete: boolean;
  impressions: number;
  taps: number;
  installs: number;
  /** Attributed sign-ups (= AdsMetrics.users). */
  signUps: number;
  /** Of those, users with profiles.onboarding_paywall_at set. */
  paywall: number;
  trials: number;
  payers: number;
  /** Net revenue to date (= AdsMetrics.revenueToDate). */
  revenue: number;
  cpt: number | null;
  cpi: number | null;
  costPerSignUp: number | null;
  costPerTrial: number | null;
  costPerPayer: number | null;
  signUpToPaywall: number | null;
  signUpToTrial: number | null;
  roas: number | null;
  /** Fewer sign-ups than the low-sample threshold: too few to judge. */
  lowSample: boolean;
  /**
   * What stands out: 'no_signups' = spend but no attributed sign-up;
   * 'no_trials' = sign-ups but no trial; null otherwise. Read with lowSample.
   */
  flag: 'no_signups' | 'no_trials' | null;
}

export interface FunnelRow {
  key: string;
  label: string;
  sublabel: string | null;
  level: FunnelLevel | null;
  externalId: string | null;
  campaignExternalId: string | null;
  /** Keyword rows: their ad group. */
  adGroupExternalId: string | null;
  /** The channel's "(none)" row: delivery and users not tied to one keyword / ad group. */
  unattributed: boolean;
  /**
   * The attribution names an id that is not a synced keyword / ad group and has no
   * delivery (e.g. Google install-referrer ad group ids that are not the account's
   * ad groups): sign-ups shown honestly, but there is no spend to pair them with.
   */
  unknownEntity: boolean;
  matchType: string | null;
  status: string | null;
  bidAmount: number | null;
  bidCurrency: string | null;
  metrics: FunnelMetrics;
}

export interface FunnelReconciliation {
  /** Rows summed vs the channel's campaign-level total (same numbers as the overview by campaign). */
  field: 'spend' | 'taps' | 'installs' | 'signUps' | 'paywall' | 'trials' | 'payers' | 'revenue';
  rows: number;
  campaign: number;
  ok: boolean;
  /** Why a mismatch is expected (known network limitation), else null. */
  note: string | null;
}

export interface AdsKeywordFunnel {
  range: { start: string; end: string; timeZone: string };
  channel: AdChannel;
  level: FunnelLevel;
  /** Levels this channel can be broken down by (Google Ads: ad group only; no keyword attribution). */
  levels: FunnelLevel[];
  rows: FunnelRow[];
  /** The channel's campaign-level total (= overview by campaign, summed over this channel). */
  totals: FunnelRow;
  reconciliation: FunnelReconciliation[];
  /** Sign-ups on rows whose attribution id matches no synced keyword / ad group (FunnelRow.unknownEntity). */
  unknownEntitySignUps: number;
  /** Sign-ups below which a row is "too few to judge". */
  minSignUps: number;
  lastSync: ChannelSyncStatus | null;
  excludedUsers: ExcludedUsers;
  definitions: Record<string, string>;
}

// ---------------------------------------------------------------------------
// Channel funnel (GET /api/admin/ads/funnel, docs/ADS_METRICS_METHODOLOGY.md §12)
// ---------------------------------------------------------------------------

/** `organic` = organic + unknown attribution (no ad network). `all` = every sign-up. */
export type AdsFunnelChannel = 'all' | AdChannel | 'organic';
export const ADS_FUNNEL_CHANNELS: AdsFunnelChannel[] = ['all', 'apple_ads', 'google_ads', 'openai_ads', 'meta', 'organic'];
export type AdsFunnelPlatform = 'all' | 'ios' | 'android';
export const ADS_FUNNEL_PLATFORMS: AdsFunnelPlatform[] = ['all', 'ios', 'android'];

export type AdsFunnelStageKey = 'impressions' | 'clicks' | 'installs' | 'signUps' | 'activated' | 'trials' | 'subscribed';
export const ADS_FUNNEL_STAGES: AdsFunnelStageKey[] = ['impressions', 'clicks', 'installs', 'signUps', 'activated', 'trials', 'subscribed'];

export interface AdsFunnelStage {
  key: AdsFunnelStageKey;
  label: string;
  /** network = delivery on report days in the range; cohort = users who signed up in the range, followed to date. */
  kind: 'network' | 'cohort';
  /** False when this channel cannot have the stage (count is null, `reason` says why). Never shown as 0. */
  available: boolean;
  count: number | null;
  reason: string | null;
  /** count ÷ the previous stage's count; null when either is missing / 0, or they don't share a scope (`note`). */
  fromPrevious: number | null;
  /** count ÷ sign-ups (cohort stages only). */
  fromSignUps: number | null;
  /** The ratio rests on fewer than `minSignUps` people: too few to judge (grey it out). */
  lowSample: { fromPrevious: boolean; fromSignUps: boolean };
  /** The stage's cohort window (7 × 24 h after sign-up) is still open for some users: the count will grow. */
  incomplete: boolean;
  /** Scope caveat for this stage (e.g. paid-only installs vs all sign-ups), else null. */
  note: string | null;
  /**
   * ChatGPT ads only (cohort stages): the most this stage can be. An iPhone install carries nothing that ties it to
   * the ad, so its users count as Organic / unknown; this adds every Organic / unknown sign-up on a platform the
   * campaigns target (plus web and unattributed) since the channel's first delivery in the range. An upper bound for
   * sign-ups in the range, not an estimate; it does not cover later sign-ups, existing accounts or purchases not linked
   * to an account (docs/ADS_METRICS_METHODOLOGY.md §12). Null for every other channel and stage.
   */
  atMost: number | null;
}

export type AdsFunnelCoreEventKey = 'loggedMeal' | 'checkedIn' | 'loggedWorkout' | 'joinedCircle' | 'circleWithFriend' | 'invitedFriend';

/** One core product event among the sign-up cohort, within 7 × 24 h of sign-up. */
export interface AdsFunnelCoreEvent {
  key: AdsFunnelCoreEventKey;
  label: string;
  available: boolean;
  count: number | null;
  reason: string | null;
  /** count ÷ sign-ups. */
  ofSignUps: number | null;
  lowSample: boolean;
  incomplete: boolean;
}

export interface AdsFunnelCostBasis {
  signUps: number;
  trials: number;
  subscribers: number;
  perSignUp: number | null;
  perTrial: number | null;
  perSubscriber: number | null;
}

export interface AdsFunnelCost extends AdsFunnelCostBasis {
  /** USD (non-USD networks converted, lib/ads/fx.ts); null when the channel has no ad spend (organic). */
  spend: number | null;
  mixedCurrency: boolean;
  /**
   * Some of the spend is not confirmed as network-reported (lib/ads/spend-status.ts): `spend` is a
   * lower bound (show it as ≥) and every cost per figure, including `paidAttributed`, is null.
   */
  spendIncomplete: boolean;
  /** ChatGPT ads selected and no ChatGPT ads row in range: spend 0 by absence, unverified (not a reported $0). */
  spendUnverified: boolean;
  /** 'channel' = spend ÷ this channel's users; 'blended' = all spend ÷ all sign-ups incl. organic (All). */
  basis: 'channel' | 'blended' | null;
  /** All only: spend ÷ paid-attributed users — the Overview tiles' cost per user / trial / payer. */
  paidAttributed: AdsFunnelCostBasis | null;
  /** Why the cost-per figures are empty, else null. */
  reason: string | null;
}

export interface AdsFunnelCompareRow {
  channel: AdsFunnelChannel;
  label: string;
  stages: AdsFunnelStage[];
  cost: AdsFunnelCost;
  /** Fewer sign-ups than `minSignUps`. */
  lowSample: boolean;
}

export interface AdsFunnel {
  range: { start: string; end: string; timeZone: string };
  channel: AdsFunnelChannel;
  platform: AdsFunnelPlatform;
  /** Channels the filter should offer (Meta only when connected or it has data). */
  channels: AdsFunnelChannel[];
  stages: AdsFunnelStage[];
  coreEvents: AdsFunnelCoreEvent[];
  cost: AdsFunnelCost;
  /** Same stages for every offered channel (All last), for side-by-side comparison. */
  compare: AdsFunnelCompareRow[];
  /** Plain-language semantics of the two kinds of stages, for the UI. */
  semantics: { network: string; cohort: string; scope: string };
  /** Caveats for this selection (scope, platform, attribution), for the UI. */
  notes: string[];
  minSignUps: number;
  /** Fewer sign-ups than `minSignUps`. */
  lowSample: boolean;
  /** Activation / core events window still open for the last cohort days. */
  incomplete: { activated: boolean };
  excludedUsers: ExcludedUsers;
  lastSync: ChannelSyncStatus[];
  definitions: Record<string, string>;
  /**
   * Every free trial RevenueCat reported for the platform's store(s) in the range, from ALL
   * sources, beside (never inside) the channel funnel: not a channel or campaign conversion count,
   * and an observed floor, never a total or an upper bound (store-trials.ts).
   */
  storeTrialStarts: StoreTrialStarts;
  /**
   * Apple's aggregate campaign-token counts (app-store-campaigns.ts): a separate source, not part of
   * the stages, cost or storeTrialStarts, and never merged or deduplicated with them. Null for Android.
   */
  appStoreCampaigns: AppStoreCampaignReport | null;
}
