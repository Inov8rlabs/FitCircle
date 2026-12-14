/**
 * Channel funnel (docs/ADS_METRICS_METHODOLOGY.md §12): impressions → clicks →
 * installs → sign-ups → activated → trial started → subscribed, for one
 * channel (or all, or organic + unknown) and platform, plus core product
 * events of the sign-up cohort and spend / cost per stage.
 *
 * Pure: no I/O, no clock reads. Every number comes from the overview's own
 * slicing (report.ts buildRows / buildTotals) and metrics.ts (computeMetrics /
 * userOutcome), so a channel's funnel equals its overview row and the All
 * delivery equals the overview tiles. This file only decides which stages a
 * channel can have, the step ratios, and the small-sample flags.
 *
 * Two kinds of stages (never mixed in one ratio without saying so):
 *  - network: delivery the networks report for days in [start, end];
 *  - cohort:  users who signed up in [start, end], followed to date
 *             (activation within 7 × 24 h; trials and payers to date).
 */
import { MIN_SIGNUPS_TO_JUDGE } from './keyword-funnel';
import { ACTIVATION_DAYS, computeMetrics, emptyDelivery, incompleteFlags, ratio, userOutcome, type CohortUser } from './metrics';
import { buildRows, buildTotals, defaultPlatform, effectiveAttribution, type SliceInput } from './report';
import {
  AD_CHANNELS,
  ATTRIBUTED_AD_CHANNELS,
  CHANNEL_LABEL,
  type AdChannel,
  type AdEntityRow,
  type AdMetricRow,
  type AdsFunnelChannel,
  type AdsFunnelCompareRow,
  type AdsFunnelCoreEvent,
  type AdsFunnelCoreEventKey,
  type AdsFunnelCost,
  type AdsFunnelPlatform,
  type AdsFunnelStage,
  type AdsFunnelStageKey,
  type AdsMetrics,
} from './types';

const DAY_MS = 86_400_000;
const GRACE_MS = 60_000;

/** Which networks report installs. ChatGPT ads link to the App Store and report none. */
export const INSTALLS_REPORTED: Record<AdChannel, boolean> = { apple_ads: true, google_ads: true, meta: true, openai_ads: false };

export const FUNNEL_CHANNEL_LABEL: Record<AdsFunnelChannel, string> = {
  all: 'All channels',
  apple_ads: CHANNEL_LABEL.apple_ads,
  google_ads: CHANNEL_LABEL.google_ads,
  openai_ads: CHANNEL_LABEL.openai_ads,
  meta: CHANNEL_LABEL.meta,
  organic: 'Organic / unknown',
};

export const STAGE_LABEL: Record<AdsFunnelStageKey, string> = {
  impressions: 'Impressions',
  clicks: 'Clicks / taps',
  installs: 'Installs',
  signUps: 'Sign-ups',
  activated: 'Activated',
  trials: 'Trial started',
  subscribed: 'Subscribed',
};

export const CORE_EVENT_LABEL: Record<AdsFunnelCoreEventKey, string> = {
  loggedMeal: 'Logged a meal',
  checkedIn: 'Checked in',
  loggedWorkout: 'Logged a workout',
  joinedCircle: 'Joined or created a private circle',
  circleWithFriend: 'In a circle with a friend',
  invitedFriend: 'Invited a friend',
};

/** Core events the service loads (meal / check-in come with the cohort). */
export type LoadedCoreEventKey = Exclude<AdsFunnelCoreEventKey, 'loggedMeal' | 'checkedIn'>;

export const REASONS = {
  organicDelivery: 'Organic and unknown sign-ups have no ad delivery: impressions, clicks and installs exist only for paid channels.',
  notConnected: (label: string) => `${label} is not connected and has no delivery in this range.`,
  noNetwork: 'No ad network is connected and there is no delivery in this range.',
  openaiInstalls:
    'ChatGPT ads report no installs: the ad opens the App Store and nothing ties an install to the click. App Store Connect campaign installs (ct=chatgpt_*) are future work.',
  openaiUsers: 'No sign-up is attributed to ChatGPT ads: nothing ties an install to the click, so those users count as Organic / unknown.',
  organicCost: 'Organic and unknown sign-ups have no ad spend.',
  noUsersCost: 'No attributed sign-ups, so there is no cost per sign-up, trial or subscriber.',
  sourceUnavailable: 'Could not read this data source; see the server log.',
} as const;

export interface ChannelFunnelInput {
  /** Delivery rows for the range, spend already in USD (AdsReportService.loadMetrics). */
  metricRows: AdMetricRow[];
  entities: AdEntityRow[];
  /** Sign-up cohort (test users already left out unless includeTest). */
  cohort: CohortUser[];
  rangeEnd: string;
  today: string;
  platform: AdsFunnelPlatform;
  /** Connected networks (AdsSyncService.status → configured). */
  configured: Partial<Record<AdChannel, boolean>>;
  /** Cohort users who did each loaded core event within 7 × 24 h of sign-up; null = the source could not be read. */
  coreEventUsers?: Partial<Record<LoadedCoreEventKey, ReadonlySet<string> | null>>;
  minSignUps?: number;
}

type Bucket = AdChannel | 'organic' | 'unknown';
const bucketOf = (u: CohortUser): Bucket => (effectiveAttribution(u)?.channel ?? 'unknown') as Bucket;
const userPlatform = (u: CohortUser) => effectiveAttribution(u)?.platform ?? 'unknown';

/** Campaign platform (ad_entities targeting), else the channel default — the overview's platform rule. */
export function rowPlatform(r: Pick<AdMetricRow, 'channel' | 'level' | 'external_id' | 'campaign_external_id'>, campaigns: Map<string, AdEntityRow>): string {
  const id = r.level === 'campaign' ? r.external_id : r.campaign_external_id;
  return (id ? campaigns.get(`${r.channel}:${id}`)?.platform : null) ?? defaultPlatform(r.channel);
}

export interface PlatformSlice {
  metricRows: AdMetricRow[];
  cohort: CohortUser[];
  /** Campaign-level spend left out because its campaign targets another / every platform. */
  otherPlatformSpend: number;
  /** Sign-ups left out because their attribution names another platform or none. */
  otherPlatformUsers: number;
}

/** Delivery by campaign platform, users by attribution platform (both as the overview's platform breakdown). */
export function platformSlice(input: Pick<ChannelFunnelInput, 'metricRows' | 'entities' | 'cohort' | 'platform'>): PlatformSlice {
  if (input.platform === 'all') return { metricRows: input.metricRows, cohort: input.cohort, otherPlatformSpend: 0, otherPlatformUsers: 0 };
  const campaigns = new Map(input.entities.filter((e) => e.level === 'campaign').map((e) => [`${e.channel}:${e.external_id}`, e]));
  const metricRows: AdMetricRow[] = [];
  let otherCents = 0;
  for (const r of input.metricRows) {
    if (rowPlatform(r, campaigns) === input.platform) metricRows.push(r);
    else if (r.level === 'campaign') otherCents += Math.round((Number(r.spend) || 0) * 100);
  }
  const cohort = input.cohort.filter((u) => userPlatform(u) === input.platform);
  return { metricRows, cohort, otherPlatformSpend: otherCents / 100, otherPlatformUsers: input.cohort.length - cohort.length };
}

interface ChannelFacts {
  channel: AdsFunnelChannel;
  /** Null: the channel has no delivery by nature (organic) or nothing is connected / synced. */
  network: (Pick<AdsMetrics, 'spend' | 'mixedCurrency' | 'impressions' | 'taps' | 'installs'> & { tapsWithInstalls: number; openaiTaps: number }) | null;
  networkReason: string | null;
  installsReason: string | null;
  /** The overview metrics for this slice (users, activated, trials, payers, cost per …). */
  m: AdsMetrics;
  users: CohortUser[];
  usersAvailable: boolean;
  usersReason: string | null;
  /** All only: the overview tiles (paid-attributed users). */
  paidTotals: AdsMetrics | null;
}

interface Built {
  slice: PlatformSlice;
  byChannel: Map<string, AdsMetrics>;
  totals: AdsMetrics;
  ctx: { rangeEnd: string; today: string };
  hasDelivery: Set<string>;
}

function prepare(input: ChannelFunnelInput): Built {
  const slice = platformSlice(input);
  const sliceInput: SliceInput = { metricRows: slice.metricRows, entities: input.entities, cohort: slice.cohort, rangeEnd: input.rangeEnd, today: input.today };
  const byChannel = new Map(buildRows('channel', sliceInput).map((r) => [r.key, r.metrics]));
  const hasDelivery = new Set(slice.metricRows.filter((r) => r.level === 'campaign').map((r) => r.channel));
  return { slice, byChannel, totals: buildTotals(sliceInput).metrics, ctx: { rangeEnd: input.rangeEnd, today: input.today }, hasDelivery };
}

function usersOf(channel: AdsFunnelChannel, cohort: CohortUser[]): CohortUser[] {
  if (channel === 'all') return cohort;
  if (channel === 'organic') return cohort.filter((u) => bucketOf(u) === 'organic' || bucketOf(u) === 'unknown');
  return cohort.filter((u) => bucketOf(u) === channel);
}

function factsFor(channel: AdsFunnelChannel, b: Built, input: ChannelFunnelInput): ChannelFacts {
  const users = usersOf(channel, b.slice.cohort);
  const delivery = (m: AdsMetrics, tapsWithInstalls: number, openaiTaps: number) => ({
    spend: m.spend,
    mixedCurrency: m.mixedCurrency,
    impressions: m.impressions,
    taps: m.taps,
    installs: m.installs,
    tapsWithInstalls,
    openaiTaps,
  });

  if (channel === 'organic') {
    return {
      channel,
      network: null,
      networkReason: REASONS.organicDelivery,
      installsReason: REASONS.organicDelivery,
      m: computeMetrics(emptyDelivery(), users.map(userOutcome), b.ctx),
      users,
      usersAvailable: true,
      usersReason: null,
      paidTotals: null,
    };
  }

  if (channel === 'all') {
    const connected = AD_CHANNELS.some((c) => input.configured[c] || b.hasDelivery.has(c));
    const tapsOf = (pred: (c: AdChannel) => boolean) => AD_CHANNELS.filter(pred).reduce((s, c) => s + (b.byChannel.get(c)?.taps ?? 0), 0);
    // Users: every sign-up (paid + organic + unknown); delivery: the overview tiles (paid channels only).
    const m = computeMetrics(emptyDelivery(), users.map(userOutcome), b.ctx);
    return {
      channel,
      network: connected ? delivery(b.totals, tapsOf((c) => INSTALLS_REPORTED[c]), tapsOf((c) => !INSTALLS_REPORTED[c])) : null,
      networkReason: connected ? null : REASONS.noNetwork,
      installsReason: connected ? null : REASONS.noNetwork,
      m,
      users,
      usersAvailable: true,
      usersReason: null,
      paidTotals: b.totals,
    };
  }

  const m = b.byChannel.get(channel) ?? computeMetrics(emptyDelivery(), [], b.ctx);
  const connected = !!input.configured[channel] || b.hasDelivery.has(channel);
  const label = CHANNEL_LABEL[channel];
  const usersAvailable = ATTRIBUTED_AD_CHANNELS.includes(channel) || users.length > 0;
  return {
    channel,
    network: connected ? delivery(m, INSTALLS_REPORTED[channel] ? m.taps : 0, INSTALLS_REPORTED[channel] ? 0 : m.taps) : null,
    networkReason: connected ? null : REASONS.notConnected(label),
    installsReason: !connected ? REASONS.notConnected(label) : INSTALLS_REPORTED[channel] ? null : REASONS.openaiInstalls,
    m,
    users,
    usersAvailable,
    usersReason: usersAvailable ? null : REASONS.openaiUsers,
    paidTotals: null,
  };
}

function stagesOf(f: ChannelFacts, minSignUps: number, incompleteActivated: boolean): AdsFunnelStage[] {
  const n = f.network;
  const installsAvailable = !!n && !f.installsReason;
  const signUps = f.usersAvailable ? f.m.users : null;
  const raw: Array<{ key: AdsFunnelStageKey; count: number | null; reason: string | null; prev: number | null; prevScopeNote?: string | null }> = [
    { key: 'impressions', count: n ? n.impressions : null, reason: n ? null : f.networkReason, prev: null },
    { key: 'clicks', count: n ? n.taps : null, reason: n ? null : f.networkReason, prev: n ? n.impressions : null },
    {
      key: 'installs',
      count: installsAvailable ? n!.installs : null,
      reason: installsAvailable ? null : f.installsReason,
      // Installs ÷ clicks of the networks that report installs (ChatGPT clicks have no install counterpart).
      prev: installsAvailable ? n!.tapsWithInstalls : null,
    },
    {
      key: 'signUps',
      count: signUps,
      reason: f.usersAvailable ? null : f.usersReason,
      prev: f.channel === 'all' || !installsAvailable ? null : n!.installs,
    },
    { key: 'activated', count: f.usersAvailable ? f.m.activated : null, reason: f.usersAvailable ? null : f.usersReason, prev: signUps },
    { key: 'trials', count: f.usersAvailable ? f.m.trials : null, reason: f.usersAvailable ? null : f.usersReason, prev: f.usersAvailable ? f.m.activated : null },
    { key: 'subscribed', count: f.usersAvailable ? f.m.payers : null, reason: f.usersAvailable ? null : f.usersReason, prev: f.usersAvailable ? f.m.trials : null },
  ];

  return raw.map((s) => {
    const kind: AdsFunnelStage['kind'] = s.key === 'impressions' || s.key === 'clicks' || s.key === 'installs' ? 'network' : 'cohort';
    const available = s.count !== null;
    const fromPrevious = available && s.prev !== null ? ratio(s.count!, s.prev) : null;
    const fromSignUps = available && kind === 'cohort' && signUps !== null ? ratio(s.count!, signUps) : null;
    return {
      key: s.key,
      label: STAGE_LABEL[s.key],
      kind,
      available,
      count: s.count,
      reason: available ? null : s.reason,
      fromPrevious,
      fromSignUps,
      lowSample: {
        fromPrevious: fromPrevious !== null && (s.prev ?? 0) < minSignUps,
        fromSignUps: fromSignUps !== null && (signUps ?? 0) < minSignUps,
      },
      incomplete: available && s.key === 'activated' && incompleteActivated,
      note: available ? stageNote(f, s.key, fromPrevious) : null,
    };
  });
}

function stageNote(f: ChannelFacts, key: AdsFunnelStageKey, fromPrevious: number | null): string | null {
  if (key === 'installs' && f.channel === 'all' && (f.network?.openaiTaps ?? 0) > 0) {
    return 'Apple Ads, Google Ads and Meta only: ChatGPT ads report no installs, so their clicks are left out of this step.';
  }
  if (key === 'signUps' && f.channel === 'all') return 'Installs are paid channels only; sign-ups include organic and unknown, so there is no step rate.';
  if (key === 'signUps' && f.channel !== 'organic' && f.channel !== 'all') {
    return `Only sign-ups whose install attribution names ${CHANNEL_LABEL[f.channel]}; the rest count as Organic / unknown.`;
  }
  if (key === 'trials' && fromPrevious !== null && fromPrevious > 1) return 'Stages are counted on their own, not nested: users can start a trial before they log anything.';
  if (key === 'subscribed' && fromPrevious !== null && fromPrevious > 1) return 'Includes subscribers who paid without a free trial.';
  return null;
}

function costOf(f: ChannelFacts): AdsFunnelCost {
  const counts = { signUps: f.m.users, trials: f.m.trials, subscribers: f.m.payers };
  const empty = { perSignUp: null, perTrial: null, perSubscriber: null };
  if (f.channel === 'organic') return { ...counts, ...empty, spend: null, mixedCurrency: false, basis: null, paidAttributed: null, reason: REASONS.organicCost };
  const spend = f.network?.spend ?? null;
  const mixedCurrency = f.network?.mixedCurrency ?? false;
  if (!f.usersAvailable) return { ...counts, ...empty, spend, mixedCurrency, basis: null, paidAttributed: null, reason: f.usersReason };
  // Nothing connected / synced: no spend to divide (not $0 per sign-up).
  if (!f.network) return { ...counts, ...empty, spend: null, mixedCurrency: false, basis: null, paidAttributed: null, reason: f.networkReason };
  if (f.channel === 'all') {
    const p = f.paidTotals!;
    const s = spend ?? 0;
    return {
      ...counts,
      // Blended: all spend ÷ every sign-up incl. organic. No spend → no cost (not $0).
      perSignUp: s > 0 ? ratio(s, counts.signUps) : null,
      perTrial: s > 0 ? ratio(s, counts.trials) : null,
      perSubscriber: s > 0 ? ratio(s, counts.subscribers) : null,
      spend,
      mixedCurrency,
      basis: 'blended',
      paidAttributed: { signUps: p.users, trials: p.trials, subscribers: p.payers, perSignUp: p.costPerUser, perTrial: p.costPerTrial, perSubscriber: p.costPerPayer },
      reason: null,
    };
  }
  // A paid channel: exactly the overview row's cost per user / trial / payer.
  return {
    ...counts,
    perSignUp: f.m.costPerUser,
    perTrial: f.m.costPerTrial,
    perSubscriber: f.m.costPerPayer,
    spend,
    mixedCurrency,
    basis: 'channel',
    paidAttributed: null,
    reason: counts.signUps === 0 ? REASONS.noUsersCost : null,
  };
}

const inWindow = (signupAt: string, at: string | null | undefined) => {
  if (!at) return false;
  const s = Date.parse(signupAt);
  const t = Date.parse(at);
  return Number.isFinite(s) && Number.isFinite(t) && t >= s - GRACE_MS && t - s < ACTIVATION_DAYS * DAY_MS;
};

const CORE_EVENT_KEYS: AdsFunnelCoreEventKey[] = ['loggedMeal', 'checkedIn', 'loggedWorkout', 'joinedCircle', 'circleWithFriend', 'invitedFriend'];

function coreEventsOf(f: ChannelFacts, input: ChannelFunnelInput, minSignUps: number, incomplete: boolean): AdsFunnelCoreEvent[] {
  const signUps = f.users.length;
  return CORE_EVENT_KEYS.map((key) => {
    let count: number | null = null;
    let reason: string | null = f.usersAvailable ? null : f.usersReason;
    if (f.usersAvailable) {
      if (key === 'loggedMeal') count = f.users.filter((u) => inWindow(u.signupAt, u.firstMealAt)).length;
      else if (key === 'checkedIn') count = f.users.filter((u) => inWindow(u.signupAt, u.firstCheckInAt)).length;
      else {
        const set = input.coreEventUsers?.[key];
        if (set) count = f.users.filter((u) => set.has(u.userId)).length;
        else reason = REASONS.sourceUnavailable;
      }
    }
    const ofSignUps = count === null ? null : ratio(count, signUps);
    return {
      key,
      label: CORE_EVENT_LABEL[key],
      available: count !== null,
      count,
      reason: count === null ? reason : null,
      ofSignUps,
      lowSample: ofSignUps !== null && signUps < minSignUps,
      incomplete: count !== null && incomplete,
    };
  });
}

/** Channels the filter offers: Meta only when it is connected or has delivery / attributed users. */
export function offeredChannels(input: Pick<ChannelFunnelInput, 'configured' | 'metricRows' | 'cohort'>): AdsFunnelChannel[] {
  const meta = !!input.configured.meta || input.metricRows.some((r) => r.channel === 'meta') || input.cohort.some((u) => bucketOf(u) === 'meta');
  return ['all', 'apple_ads', 'google_ads', 'openai_ads', ...(meta ? (['meta'] as const) : []), 'organic'];
}

export interface ChannelFunnelResult {
  stages: AdsFunnelStage[];
  coreEvents: AdsFunnelCoreEvent[];
  cost: AdsFunnelCost;
  compare: AdsFunnelCompareRow[];
  channels: AdsFunnelChannel[];
  semantics: { network: string; cohort: string; scope: string };
  notes: string[];
  minSignUps: number;
  lowSample: boolean;
  incomplete: { activated: boolean };
}

const money = (v: number) => `$${v.toFixed(2)}`;

export function scopeText(channel: AdsFunnelChannel): string {
  if (channel === 'all') {
    return 'All channels: impressions, clicks and installs exist only for paid channels (summed over them); sign-ups and every later stage count every sign-up, including organic and unknown.';
  }
  if (channel === 'organic') return 'Organic / unknown: sign-ups with no paid attribution. There is no ad delivery, so impressions, clicks and installs do not apply.';
  return `${CHANNEL_LABEL[channel]}: delivery of its campaigns; sign-ups and later stages count only users whose install attribution names ${CHANNEL_LABEL[channel]}.`;
}

export const SEMANTICS = {
  network: 'Impressions, clicks, installs and spend: what the networks report for days in the range (report time zone). Spend is in USD.',
  cohort:
    'Sign-ups and later stages: users who signed up in the range, followed to date (activated and core events within 7 × 24 h of sign-up; trial and subscription to date). Test and internal accounts are left out.',
};

/** The funnel for `channel`, plus a comparison row per offered channel (All last). */
export function buildChannelFunnel(input: ChannelFunnelInput & { channel: AdsFunnelChannel }): ChannelFunnelResult {
  const minSignUps = input.minSignUps ?? MIN_SIGNUPS_TO_JUDGE;
  const built = prepare(input);
  const incompleteActivated = incompleteFlags(input.rangeEnd, input.today).activated;
  const channels = offeredChannels(input);

  const one = (channel: AdsFunnelChannel) => {
    const f = factsFor(channel, built, input);
    return { f, stages: stagesOf(f, minSignUps, incompleteActivated), cost: costOf(f) };
  };

  const main = one(input.channel);
  const compareOrder: AdsFunnelChannel[] = [...channels.filter((c) => c !== 'all'), 'all'];
  const compare: AdsFunnelCompareRow[] = compareOrder.map((channel) => {
    const r = channel === input.channel ? main : one(channel);
    return { channel, label: FUNNEL_CHANNEL_LABEL[channel], stages: r.stages, cost: r.cost, lowSample: r.f.usersAvailable && r.f.m.users < minSignUps };
  });

  const notes: string[] = [];
  if (input.platform !== 'all') {
    notes.push(
      `Platform: delivery by each campaign's targeting, sign-ups by the platform in their install attribution. Sign-ups without an attribution row count only under All platforms (${built.slice.otherPlatformUsers} sign-up${built.slice.otherPlatformUsers === 1 ? '' : 's'} not on ${input.platform === 'ios' ? 'iOS' : 'Android'}).`
    );
    if (built.slice.otherPlatformSpend > 0) notes.push(`${money(built.slice.otherPlatformSpend)} of spend is on campaigns that target another or every platform and is not in this view.`);
  }
  if (input.channel === 'openai_ads' || input.channel === 'all') {
    const openai = built.byChannel.get('openai_ads');
    if (input.channel === 'openai_ads' || (openai && openai.spend > 0)) {
      notes.push('ChatGPT ads send people to the App Store; nothing ties an install or a sign-up to the click, so those users count as Organic / unknown.');
    }
  }
  if (main.cost.mixedCurrency) notes.push('Some spend could not be converted to USD (no FX rate): spend and cost per stage mix currencies. See Data health on the overview.');

  const signUps = main.f.usersAvailable ? main.f.m.users : 0;
  return {
    stages: main.stages,
    coreEvents: coreEventsOf(main.f, input, minSignUps, incompleteActivated),
    cost: main.cost,
    compare,
    channels,
    semantics: { ...SEMANTICS, scope: scopeText(input.channel) },
    notes,
    minSignUps,
    lowSample: main.f.usersAvailable && signUps < minSignUps,
    incomplete: { activated: incompleteActivated },
  };
}
