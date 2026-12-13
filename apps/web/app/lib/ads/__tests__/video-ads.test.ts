/** Pure rewarded-video math (lib/ads/video-ads.ts): format match, allocation edge cases, rewards. */
import { describe, expect, it } from 'vitest';

import type { AdRevenueRow } from '../ad-revenue';
import { allocateVideoEarnings, funnelSteps, isRewardedFormat, rewardsGiven, type VideoClaim } from '../video-ads';

const row = (unit: string, earnings: number): AdRevenueRow => ({
  source: 'admob', date: '2026-11-02', app_id: 'a', app_name: null, platform: 'ios', ad_unit_id: unit, ad_unit_name: null, format: 'REWARDED', country: 'US', currency: 'USD',
  estimated_earnings: earnings, ad_requests: 1, matched_requests: 1, impressions: 1, clicks: 0,
});
const claim = (over: Partial<VideoClaim>): VideoClaim => ({
  id: 'c', userId: 'u1', offer: 'pro_pass', placement: null, status: 'granted', reward: {}, adUnitId: null, ssvVerifiedAt: null, clientCompletedAt: '2026-11-02T00:00:00Z', date: '2026-11-02', platform: 'ios', ...over,
});

describe('video ads math', () => {
  it('matches rewarded formats in any case, nothing else', () => {
    expect(isRewardedFormat('REWARDED')).toBe(true);
    expect(isRewardedFormat('rewarded')).toBe(true);
    expect(isRewardedFormat('REWARDED_INTERSTITIAL')).toBe(true);
    expect(isRewardedFormat('NATIVE')).toBe(false);
    expect(isRewardedFormat(null)).toBe(false);
  });

  it('allocation: no ad unit on claims → estimate by finished share; nothing finished → unallocated', () => {
    const claims = [claim({ offer: 'pro_pass' }), claim({ offer: 'pro_pass', userId: 'u2' }), claim({ offer: 'streak_shield' })];
    const a = allocateVideoEarnings([row('u', 0.3)], claims, 'offer');
    expect(a.method).toBe('estimate');
    expect(a.byKey.get('pro_pass')).toBeCloseTo(0.2);
    expect(a.byKey.get('streak_shield')).toBeCloseTo(0.1);
    const none = allocateVideoEarnings([row('u', 0.3)], [claim({ clientCompletedAt: null, status: 'expired' })], 'offer');
    expect(none).toMatchObject({ method: 'estimate', unallocated: 0.3 });
    expect(allocateVideoEarnings([], claims, 'offer').method).toBe('none');
    // Placement null → 'unknown' bucket.
    expect([...allocateVideoEarnings([row('u', 0.3)], claims, 'placement').byKey.keys()]).toEqual(['unknown']);
  });

  it('funnel conversion is null when a step is unknown or the previous step is 0', () => {
    const s = funnelSteps({ users: 0, count: 0 }, [claim({})]);
    expect(s[1].conversion).toBeNull();
    expect(s[2].conversion).toBe(1);
  });

  it('rewards: a shield with no count counts as one; repeat watchers need two grants', () => {
    const r = rewardsGiven([claim({ offer: 'streak_shield', reward: { type: 'streak_shield' } }), claim({ offer: 'fitzy_messages', reward: { count: 5 }, userId: 'u2' }), claim({ offer: 'fitzy_messages', reward: { count: 5 }, userId: 'u2' })]);
    expect(r).toMatchObject({ streakShields: 1, fitzyMessages: 10, repeatWatchers: 1, rewardedUsers: 2, watchers: 2, finishedVideos: 3 });
  });
});
