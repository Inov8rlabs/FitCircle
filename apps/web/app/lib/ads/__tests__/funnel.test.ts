/** lib/ads/funnel.ts: channel filter, organic bucket, not-available stages, cohort semantics, small-sample flags. */
import { describe, expect, it } from 'vitest';

import { buildChannelFunnel, type ChannelFunnelInput, INSTALLS_REPORTED, platformSlice, REASONS } from '../funnel';
import { MIN_SIGNUPS_TO_JUDGE } from '../keyword-funnel';
import type { CohortUser, RevenueEvent } from '../metrics';
import { buildRows, buildTotals } from '../report';
import type { AdEntityRow, AdMetricRow, AdsFunnelChannel, AdsFunnelStage, AttributionRow } from '../types';

const ent = (over: Partial<AdEntityRow>): AdEntityRow => ({
  channel: 'apple_ads',
  platform: 'ios',
  level: 'campaign',
  external_id: 'C1',
  parent_external_id: null,
  campaign_external_id: 'C1',
  name: 'US Search',
  status: 'ENABLED',
  serving_status: 'RUNNING',
  bid_strategy: 'MANUAL_CPT',
  bid_amount: null,
  bid_currency: 'USD',
  daily_budget: 50,
  total_budget: null,
  match_type: null,
  countries: ['US'],
  start_at: null,
  end_at: null,
  creative: null,
  synced_at: '2026-10-24T12:00:00Z',
  ...over,
});

const ENTITIES: AdEntityRow[] = [
  ent({}),
  ent({ channel: 'google_ads', platform: 'android', external_id: 'GC1', campaign_external_id: 'GC1', name: 'Android installs' }),
  ent({ channel: 'openai_ads', platform: 'ios', external_id: 'OC1', campaign_external_id: 'OC1', name: 'ChatGPT iOS' }),
  ent({ channel: 'openai_ads', platform: 'all', external_id: 'OC2', campaign_external_id: 'OC2', name: 'ChatGPT all' }),
];

const row = (channel: AdMetricRow['channel'], camp: string, spend: number, impressions: number, taps: number, installs: number, level: AdMetricRow['level'] = 'campaign'): AdMetricRow => ({
  channel,
  level,
  external_id: level === 'campaign' ? camp : `${camp}-G`,
  campaign_external_id: camp,
  date: '2026-10-20',
  spend,
  currency: 'USD',
  impressions,
  taps,
  installs,
});

const METRICS: AdMetricRow[] = [
  row('apple_ads', 'C1', 30, 1000, 40, 8),
  row('apple_ads', 'C1', 30, 1000, 40, 8, 'ad_group'), // child rows never double count
  row('google_ads', 'GC1', 40, 5000, 50, 10),
  row('openai_ads', 'OC1', 14.4, 3000, 20, 0), // already USD (loadMetrics converts CAD)
  row('openai_ads', 'OC2', 7.2, 1000, 5, 0),
];

const attr = (channel: AttributionRow['channel'], platform: string, over: Partial<AttributionRow> = {}): AttributionRow => ({
  user_id: 'x',
  channel,
  platform,
  source: channel,
  campaign_external_id: channel === 'apple_ads' ? 'C1' : channel === 'google_ads' ? 'GC1' : null,
  ad_group_external_id: null,
  keyword_external_id: null,
  ad_external_id: null,
  is_test: false,
  ...over,
} as AttributionRow);

const trialEvent = (id: string, at: string): RevenueEvent => ({ id, user_id: id, type: 'INITIAL_PURCHASE', store: 'APP_STORE', environment: 'PRODUCTION', event_timestamp: at, raw: { price: 0, period_type: 'TRIAL' } });
const paidEvent = (id: string, at: string): RevenueEvent => ({ id: `${id}-p`, user_id: id, type: 'RENEWAL', store: 'APP_STORE', environment: 'PRODUCTION', event_timestamp: at, raw: { price: 9.99, takehome_percentage: 0.85, transaction_id: `${id}-tx` } });

const user = (id: string, a: AttributionRow | null, over: Partial<CohortUser> & { trial?: boolean; paid?: boolean } = {}): CohortUser => {
  const signupAt = over.signupAt ?? '2026-10-20T15:00:00.000Z';
  const events: RevenueEvent[] = [];
  if (over.trial) events.push(trialEvent(id, '2026-10-20T15:10:00Z'));
  if (over.paid) events.push(paidEvent(id, '2026-10-27T15:10:00Z'));
  return {
    userId: id,
    signupAt,
    signupDate: '2026-10-20',
    attribution: a ? { ...a, user_id: id } : null,
    firstActivityAt: over.firstActivityAt ?? null,
    firstMealAt: over.firstMealAt ?? null,
    firstCheckInAt: over.firstCheckInAt ?? null,
    events,
  };
};

const ACT = '2026-10-21T10:00:00.000Z';
const COHORT: CohortUser[] = [
  // Apple: 3 sign-ups, 2 activated (meal, check-in), 2 trials, 1 payer
  user('a1', attr('apple_ads', 'ios'), { firstActivityAt: ACT, firstMealAt: ACT, trial: true, paid: true }),
  user('a2', attr('apple_ads', 'ios'), { firstActivityAt: ACT, firstCheckInAt: ACT, trial: true }),
  user('a3', attr('apple_ads', 'ios')),
  // Google: 2 sign-ups, 1 activated, 0 trials
  user('g1', attr('google_ads', 'android'), { firstActivityAt: ACT, firstMealAt: ACT }),
  user('g2', attr('google_ads', 'android')),
  // Organic: 2 with an organic row, 1 unknown (no row), 1 with a mock (test) attribution → unknown
  user('o1', attr('organic', 'ios'), { firstActivityAt: ACT, trial: true }),
  user('o2', attr('organic', 'android')),
  user('u1', null, { firstActivityAt: ACT, firstMealAt: ACT }),
  user('u2', attr('apple_ads', 'ios', { is_test: true })),
];

const base = (over: Partial<ChannelFunnelInput> = {}): ChannelFunnelInput => ({
  metricRows: METRICS,
  entities: ENTITIES,
  cohort: COHORT,
  rangeEnd: '2026-10-20',
  today: '2026-12-14',
  platform: 'all',
  configured: { apple_ads: true, google_ads: true, openai_ads: true, meta: false },
  coreEventUsers: { loggedWorkout: new Set(['a1']), joinedCircle: new Set(['a1', 'a2', 'o1']), circleWithFriend: new Set(['a1']), invitedFriend: new Set(['a2']) },
  ...over,
});

const funnel = (channel: AdsFunnelChannel, over: Partial<ChannelFunnelInput> = {}) => buildChannelFunnel({ ...base(over), channel });
const stage = (stages: AdsFunnelStage[], key: AdsFunnelStage['key']) => stages.find((s) => s.key === key)!;
const counts = (stages: AdsFunnelStage[]) => Object.fromEntries(stages.map((s) => [s.key, s.count]));

describe('channel funnel: paid channel', () => {
  it('Apple Ads: equals the overview by-channel row, stage by stage', () => {
    const f = funnel('apple_ads');
    const ov = buildRows('channel', { metricRows: METRICS, entities: ENTITIES, cohort: COHORT, rangeEnd: '2026-10-20', today: '2026-12-14' }).find((r) => r.key === 'apple_ads')!.metrics;
    expect(counts(f.stages)).toEqual({ impressions: ov.impressions, clicks: ov.taps, installs: ov.installs, signUps: ov.users, activated: ov.activated, trials: ov.trials, subscribed: ov.payers });
    expect(counts(f.stages)).toEqual({ impressions: 1000, clicks: 40, installs: 8, signUps: 3, activated: 2, trials: 2, subscribed: 1 });
    expect(f.cost).toMatchObject({ spend: 30, basis: 'channel', perSignUp: ov.costPerUser, perTrial: ov.costPerTrial, perSubscriber: ov.costPerPayer, paidAttributed: null });
    expect(f.cost.perSignUp).toBe(10);
  });

  it('step rates: from the previous stage and from sign-ups', () => {
    const s = funnel('apple_ads').stages;
    expect(stage(s, 'impressions').fromPrevious).toBeNull();
    expect(stage(s, 'clicks').fromPrevious).toBeCloseTo(0.04);
    expect(stage(s, 'installs').fromPrevious).toBeCloseTo(0.2);
    expect(stage(s, 'signUps').fromPrevious).toBeCloseTo(3 / 8);
    expect(stage(s, 'activated')).toMatchObject({ fromSignUps: 2 / 3 });
    expect(stage(s, 'activated').fromPrevious).toBeCloseTo(2 / 3);
    expect(stage(s, 'trials').fromPrevious).toBe(1);
    expect(stage(s, 'subscribed')).toMatchObject({ fromPrevious: 0.5, fromSignUps: 1 / 3 });
    expect(stage(s, 'signUps').fromSignUps).toBe(1);
    // Network stages have no "from sign-ups".
    expect(stage(s, 'installs').fromSignUps).toBeNull();
    expect(stage(s, 'signUps').note).toMatch(/Organic \/ unknown/);
  });

  it('ChatGPT ads: delivery yes, installs and every user stage not available (with reasons, never 0)', () => {
    const f = funnel('openai_ads');
    expect(INSTALLS_REPORTED.openai_ads).toBe(false);
    expect(stage(f.stages, 'impressions')).toMatchObject({ available: true, count: 4000 });
    expect(stage(f.stages, 'clicks')).toMatchObject({ available: true, count: 25, fromPrevious: 25 / 4000 });
    expect(stage(f.stages, 'installs')).toMatchObject({ available: false, count: null, reason: REASONS.openaiInstalls, fromPrevious: null });
    for (const k of ['signUps', 'activated', 'trials', 'subscribed'] as const) {
      expect(stage(f.stages, k)).toMatchObject({ available: false, count: null, reason: REASONS.openaiUsers, fromPrevious: null, fromSignUps: null });
    }
    expect(f.cost).toMatchObject({ spend: 21.6, perSignUp: null, perTrial: null, perSubscriber: null, reason: REASONS.openaiUsers });
    expect(f.coreEvents.every((e) => !e.available && e.count === null)).toBe(true);
    expect(f.lowSample).toBe(false);
    expect(f.notes.join(' ')).toMatch(/App Store/);
  });

  it('a paid channel that is not connected and has no delivery: network stages not available, users still count', () => {
    const cohort = [...COHORT, user('m1', attr('meta', 'android'))];
    const f = funnel('meta', { cohort });
    expect(stage(f.stages, 'impressions')).toMatchObject({ available: false, reason: REASONS.notConnected('Meta') });
    expect(stage(f.stages, 'installs').available).toBe(false);
    expect(stage(f.stages, 'signUps')).toMatchObject({ available: true, count: 1, fromPrevious: null });
    expect(f.cost).toMatchObject({ spend: null, perSignUp: null, reason: REASONS.notConnected('Meta') }); // not $0 per sign-up
  });
});

describe('channel funnel: organic bucket', () => {
  it('organic = organic + unknown attribution (incl. no row and mock attribution)', () => {
    const f = funnel('organic');
    expect(stage(f.stages, 'signUps').count).toBe(4);
    const ov = buildRows('channel', { metricRows: METRICS, entities: ENTITIES, cohort: COHORT, rangeEnd: '2026-10-20', today: '2026-12-14' });
    const users = (k: string) => ov.find((r) => r.key === k)?.metrics.users ?? 0;
    expect(stage(f.stages, 'signUps').count).toBe(users('organic') + users('unknown'));
    expect(counts(f.stages)).toMatchObject({ activated: 2, trials: 1, subscribed: 0 });
  });

  it('organic has no network stages and no cost', () => {
    const f = funnel('organic');
    for (const k of ['impressions', 'clicks', 'installs'] as const) expect(stage(f.stages, k)).toMatchObject({ available: false, count: null, reason: REASONS.organicDelivery });
    expect(stage(f.stages, 'signUps').fromPrevious).toBeNull();
    expect(f.cost).toMatchObject({ spend: null, basis: null, perSignUp: null, reason: REASONS.organicCost });
  });
});

describe('channel funnel: All', () => {
  it('network stages = the overview tiles (paid channels summed); user stages = every sign-up incl. organic', () => {
    const f = funnel('all');
    const t = buildTotals({ metricRows: METRICS, entities: ENTITIES, cohort: COHORT, rangeEnd: '2026-10-20', today: '2026-12-14' }).metrics;
    expect(counts(f.stages)).toMatchObject({ impressions: t.impressions, clicks: t.taps, installs: t.installs, signUps: COHORT.length });
    expect(counts(f.stages)).toEqual({ impressions: 10000, clicks: 115, installs: 18, signUps: 9, activated: 5, trials: 3, subscribed: 1 });
    expect(f.cost.spend).toBe(t.spend);
    expect(f.cost.spend).toBe(91.6);
  });

  it('installs ÷ clicks uses only the networks that report installs; no installs → sign-ups step (different scope)', () => {
    const s = funnel('all').stages;
    expect(stage(s, 'installs').fromPrevious).toBeCloseTo(18 / 90); // Apple 40 + Google 50 clicks; ChatGPT's 25 left out
    expect(stage(s, 'installs').note).toMatch(/ChatGPT ads report no installs/);
    expect(stage(s, 'signUps')).toMatchObject({ fromPrevious: null, fromSignUps: 1 });
    expect(stage(s, 'signUps').note).toMatch(/paid channels only/);
  });

  it('cost: blended over every sign-up, plus the overview tiles (paid-attributed users)', () => {
    const f = funnel('all');
    const t = buildTotals({ metricRows: METRICS, entities: ENTITIES, cohort: COHORT, rangeEnd: '2026-10-20', today: '2026-12-14' }).metrics;
    expect(f.cost.basis).toBe('blended');
    expect(f.cost.perSignUp).toBeCloseTo(91.6 / 9);
    expect(f.cost.paidAttributed).toEqual({ signUps: t.users, trials: t.trials, subscribers: t.payers, perSignUp: t.costPerUser, perTrial: t.costPerTrial, perSubscriber: t.costPerPayer });
    expect(f.cost.paidAttributed!.signUps).toBe(5);
  });

  it('nothing connected and no delivery: network stages not available, users still counted', () => {
    const f = funnel('all', { metricRows: [], configured: {} });
    expect(stage(f.stages, 'impressions')).toMatchObject({ available: false, reason: REASONS.noNetwork });
    expect(stage(f.stages, 'signUps').count).toBe(9);
    expect(f.cost.perSignUp).toBeNull(); // no spend → no cost, not $0
  });
});

describe('channel funnel: cohort semantics', () => {
  it('activation is the overview definition (7 × 24 h), flagged incomplete while the window is open', () => {
    const open = funnel('apple_ads', { rangeEnd: '2026-12-10', today: '2026-12-14' });
    expect(stage(open.stages, 'activated').incomplete).toBe(true);
    expect(open.incomplete.activated).toBe(true);
    expect(stage(open.stages, 'trials').incomplete).toBe(false); // trials / payers are "to date"
    expect(funnel('apple_ads').incomplete.activated).toBe(false);
  });

  it('core events: share of sign-ups within 7 × 24 h; a meal after day 7 does not count', () => {
    const late = user('a4', attr('apple_ads', 'ios'), { firstMealAt: '2026-10-28T15:00:01.000Z' });
    const f = funnel('apple_ads', { cohort: [...COHORT, late] });
    const by = Object.fromEntries(f.coreEvents.map((e) => [e.key, e]));
    expect(by.loggedMeal).toMatchObject({ count: 1, ofSignUps: 1 / 4, available: true });
    expect(by.checkedIn.count).toBe(1);
    expect(by.loggedWorkout.count).toBe(1);
    expect(by.joinedCircle.count).toBe(2);
    expect(by.circleWithFriend.count).toBe(1);
    expect(by.invitedFriend.count).toBe(1);
  });

  it('a core-event source that failed to load is not available, not 0', () => {
    const f = funnel('apple_ads', { coreEventUsers: { loggedWorkout: null } });
    const by = Object.fromEntries(f.coreEvents.map((e) => [e.key, e]));
    expect(by.loggedWorkout).toMatchObject({ available: false, count: null, reason: REASONS.sourceUnavailable });
    expect(by.loggedMeal.available).toBe(true);
  });

  it('stages are counted on their own: a step above 100% carries a note', () => {
    const cohort = [user('t1', attr('apple_ads', 'ios'), { trial: true }), user('t2', attr('apple_ads', 'ios'), { trial: true, firstActivityAt: ACT })];
    const s = funnel('apple_ads', { cohort }).stages;
    expect(stage(s, 'trials')).toMatchObject({ count: 2, fromPrevious: 2 });
    expect(stage(s, 'trials').note).toMatch(/not nested/);
  });
});

describe('channel funnel: small samples', () => {
  it(`fewer than ${MIN_SIGNUPS_TO_JUDGE} sign-ups → cohort rates greyed out`, () => {
    const f = funnel('apple_ads');
    expect(f.lowSample).toBe(true);
    expect(f.minSignUps).toBe(MIN_SIGNUPS_TO_JUDGE);
    expect(stage(f.stages, 'trials').lowSample).toEqual({ fromPrevious: true, fromSignUps: true });
    expect(stage(f.stages, 'clicks').lowSample).toEqual({ fromPrevious: false, fromSignUps: false }); // 1000 impressions
    expect(f.coreEvents.every((e) => e.lowSample)).toBe(true);
  });

  it('enough sign-ups → not greyed; a small denominator still is', () => {
    const many = Array.from({ length: 12 }, (_, i) => user(`b${i}`, attr('apple_ads', 'ios'), { firstActivityAt: i < 3 ? ACT : null, trial: i < 2 }));
    const f = funnel('apple_ads', { cohort: many });
    expect(f.lowSample).toBe(false);
    expect(stage(f.stages, 'activated').lowSample).toEqual({ fromPrevious: false, fromSignUps: false });
    // trials ÷ activated rests on 3 people.
    expect(stage(f.stages, 'trials').lowSample).toEqual({ fromPrevious: true, fromSignUps: false });
    expect(f.compare.find((r) => r.channel === 'apple_ads')!.lowSample).toBe(false);
  });
});

describe('channel funnel: filters and comparison', () => {
  it('platform: delivery by campaign targeting, users by attribution platform', () => {
    const slice = platformSlice({ metricRows: METRICS, entities: ENTITIES, cohort: COHORT, platform: 'ios' });
    expect(slice.metricRows.map((r) => r.external_id).sort()).toEqual(['C1', 'C1-G', 'OC1']);
    expect(slice.otherPlatformSpend).toBe(47.2); // Google 40 + ChatGPT "all" 7.2
    expect(slice.cohort.map((u) => u.userId).sort()).toEqual(['a1', 'a2', 'a3', 'o1']);

    const ios = funnel('all', { platform: 'ios' });
    expect(counts(ios.stages)).toMatchObject({ impressions: 4000, clicks: 60, installs: 8, signUps: 4 });
    expect(ios.notes.join(' ')).toMatch(/\$47\.20 of spend/);
    const android = funnel('google_ads', { platform: 'android' });
    expect(counts(android.stages)).toMatchObject({ clicks: 50, signUps: 2 });
    expect(stage(funnel('google_ads', { platform: 'ios' }).stages, 'signUps').count).toBe(0);
  });

  it('offers Meta only when connected or it has data; compare has one row per channel, All last', () => {
    const f = funnel('all');
    expect(f.channels).toEqual(['all', 'apple_ads', 'google_ads', 'openai_ads', 'organic']);
    expect(f.compare.map((r) => r.channel)).toEqual(['apple_ads', 'google_ads', 'openai_ads', 'organic', 'all']);
    expect(funnel('all', { configured: { meta: true } }).channels).toContain('meta');
    // Compare rows are the same builder as the selected channel.
    const g = funnel('google_ads');
    expect(f.compare.find((r) => r.channel === 'google_ads')!.stages).toEqual(g.stages);
    expect(f.compare.find((r) => r.channel === 'all')!.stages).toEqual(f.stages);
  });

  it('paid channels + organic add up to All for every user stage', () => {
    const f = funnel('all');
    const sum = (k: AdsFunnelStage['key']) => f.compare.filter((r) => r.channel !== 'all').reduce((s, r) => s + (stage(r.stages, k).count ?? 0), 0);
    for (const k of ['signUps', 'activated', 'trials', 'subscribed'] as const) expect(sum(k)).toBe(stage(f.stages, k).count);
    for (const k of ['impressions', 'clicks', 'installs'] as const) expect(sum(k)).toBe(stage(f.stages, k).count);
  });
});

describe('channel funnel: ChatGPT ads upper bound (“at most”)', () => {
  // The live setup: one campaign targeting iOS app + iOS web (entity platform ios).
  const IOS_ONLY = METRICS.filter((r) => r.channel !== 'openai_ads' || r.campaign_external_id === 'OC1');
  const cohortStages = ['signUps', 'activated', 'trials', 'subscribed'] as const;

  it('iPhone-only campaigns: counts stay n/a, atMost = Organic / unknown sign-ups on iOS, web or with no attribution since the first delivery', () => {
    const f = funnel('openai_ads', { metricRows: IOS_ONLY });
    // Pool: o1 (organic iOS, activated, trial), u1 (no row, activated), u2 (mock attribution → unknown). Not o2 (Android).
    expect(Object.fromEntries(cohortStages.map((k) => [k, stage(f.stages, k).atMost]))).toEqual({ signUps: 3, activated: 2, trials: 1, subscribed: 0 });
    for (const k of cohortStages) expect(stage(f.stages, k)).toMatchObject({ available: false, count: null, reason: REASONS.openaiUsers });
    for (const k of ['impressions', 'clicks', 'installs'] as const) expect(stage(f.stages, k).atMost).toBeNull();
    expect(f.notes.join(' ')).toMatch(/3 sign-ups, 1 with a trial, 0 subscribed, to date/);
    expect(f.notes.join(' ')).toMatch(/iOS, web or no attribution from 2026-10-20/);
    expect(f.notes.join(' ')).toMatch(/Not covered: sign-ups after the range ends, people who already had an account, purchases not linked to an account/);
    expect(f.notes.join(' ')).not.toMatch(/came from ChatGPT/);
    // The comparison row carries the same bound.
    expect(stage(f.compare.find((r) => r.channel === 'openai_ads')!.stages, 'trials').atMost).toBe(1);
  });

  it('a campaign targeting every platform widens the pool to Android', () => {
    const f = funnel('openai_ads'); // OC2 targets all
    expect(stage(f.stages, 'signUps').atMost).toBe(4);
  });

  it('sign-ups before the first ChatGPT delivery day are not in the bound', () => {
    const early: CohortUser = { ...user('e1', attr('organic', 'ios'), { trial: true }), signupDate: '2026-10-19', signupAt: '2026-10-19T15:00:00.000Z' };
    const f = funnel('openai_ads', { metricRows: IOS_ONLY, cohort: [...COHORT, early] });
    expect(stage(f.stages, 'signUps').atMost).toBe(3);
    expect(stage(f.stages, 'trials').atMost).toBe(1);
  });

  it('no Organic / unknown iPhone sign-up since delivery started → atMost 0 at every cohort stage (none came from ChatGPT ads)', () => {
    const paidOnly = COHORT.filter((u) => ['a1', 'a2', 'a3', 'g1', 'g2', 'o2'].includes(u.userId));
    const f = funnel('openai_ads', { metricRows: IOS_ONLY, cohort: paidOnly });
    for (const k of cohortStages) expect(stage(f.stages, k)).toMatchObject({ available: false, count: null, atMost: 0 });
  });

  it('no ChatGPT delivery in the range (or the platform filter excludes its campaigns) → no bound', () => {
    expect(stage(funnel('openai_ads', { metricRows: METRICS.filter((r) => r.channel !== 'openai_ads') }).stages, 'signUps').atMost).toBeNull();
    expect(stage(funnel('openai_ads', { metricRows: IOS_ONLY, platform: 'android' }).stages, 'signUps').atMost).toBeNull();
  });

  it('platform filter iOS: unattributed sign-ups drop out, and a note says the bound is complete only under All platforms', () => {
    const f = funnel('openai_ads', { metricRows: IOS_ONLY, platform: 'ios' });
    expect(stage(f.stages, 'signUps').atMost).toBe(1); // o1 only; u1 / u2 have no platform
    expect(f.notes.join(' ')).toMatch(/complete only under All platforms/);
  });

  it('attributed ChatGPT users (Android installs via the Play link) are counted, and the bound adds the pool on top', () => {
    const cohort = [...COHORT, user('c1', attr('openai_ads', 'android'), { trial: true })];
    const f = funnel('openai_ads', { metricRows: IOS_ONLY, cohort });
    expect(stage(f.stages, 'signUps')).toMatchObject({ available: true, count: 1, atMost: 4 });
    expect(stage(f.stages, 'trials')).toMatchObject({ available: true, count: 1, atMost: 2 });
  });

  it('every other channel has no bound', () => {
    for (const ch of ['all', 'apple_ads', 'google_ads', 'organic'] as const) {
      expect(funnel(ch).stages.every((s) => s.atMost === null)).toBe(true);
    }
  });
});
