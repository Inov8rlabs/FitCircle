import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/supabase-admin', () => ({ createAdminSupabase: () => ({}) }));

import type { RewardedCardProps } from '@/lib/rewards/types';

import { parseClientCards } from '../candidates';
import { DEFAULT_ORDER } from '../catalog';
import { composeFeed } from '../compose';
import { buildFeedContext, proFromProfile, type ContextLoaders } from '../context';
import { violations } from '../guardrails';

import { IOS_CARDS, SPEC_CARDS, SPEC_SUPPORT, makeCtx, rule, types, withCampaign } from './helpers';

// docs/REWARDED_PRO_SPEC.md §4 — the `rewarded_offer@1` card.

const PROPS: RewardedCardProps = {
  offer: 'pro_pass',
  title: 'Pro free for today',
  body: 'Watch a short video to unlock Fitzy plans, unlimited food AI and no ads for 24 hours.',
  cta: 'Watch video',
  reward: { type: 'pro_pass', hours: 24 },
};
const IOS_NEW = parseClientCards(`${IOS_CARDS},rewarded_offer@1`);
const ANDROID_NEW = parseClientCards(`${SPEC_CARDS},rewarded_offer@1`);

describe('rewarded_offer feed card', () => {
  it('never sent to clients that did not declare rewarded_offer@1 (shipped fixtures unchanged)', () => {
    const { response } = composeFeed({ support: SPEC_SUPPORT, ctx: makeCtx({ rewardedOffer: PROPS }) });
    expect(types(response.cards)).not.toContain('rewarded_offer');
    expect(DEFAULT_ORDER).not.toContain('rewarded_offer');
  });

  it('declared + offer → right after header/campaign, before hydration, with the spec props', () => {
    for (const support of [IOS_NEW, ANDROID_NEW]) {
      for (const extra of [{}, withCampaign()]) {
        const { response } = composeFeed({ support, ctx: makeCtx({ rewardedOffer: PROPS, ...extra }) });
        const order = types(response.cards);
        const at = order.indexOf('rewarded_offer');
        expect(at).toBeGreaterThan(order.indexOf('header'));
        if ('campaign' in extra) expect(at).toBe(order.indexOf('campaign') + 1);
        expect(at).toBeLessThan(order.indexOf('hydration'));
        expect(violations(response.cards.slice(1))).toEqual([]);
      }
    }
    const { response } = composeFeed({ support: IOS_NEW, ctx: makeCtx({ rewardedOffer: PROPS }) });
    expect(response.cards.find((c) => c.type === 'rewarded_offer')).toEqual({
      id: 'rewarded_offer',
      type: 'rewarded_offer',
      version: 1,
      dismissible: true,
      props: PROPS,
    });
  });

  it('no offer (Pro, pass running, caps, off, unknown context) → no card', () => {
    for (const ctx of [makeCtx({ rewardedOffer: null }), makeCtx(), null]) {
      expect(types(composeFeed({ support: IOS_NEW, ctx }).response.cards)).not.toContain('rewarded_offer');
    }
  });

  it('a rule can hide it like any card', () => {
    const { response } = composeFeed({
      support: IOS_NEW,
      ctx: makeCtx({ rewardedOffer: PROPS }),
      rules: [rule({ key: 'hide_rewarded', actions: [{ op: 'hide', card: 'rewarded_offer' }] })],
    });
    expect(types(response.cards)).not.toContain('rewarded_offer');
  });
});

describe('context: the rewarded loader only runs for declaring clients', () => {
  const profile = { id: '11111111-1111-4111-8111-111111111111', created_at: '2026-12-01T00:00:00Z', subscription_tier: 'free' };
  const info = { platform: 'ios' as const, appVersion: '1.1.9', appBuild: 120, clientTimezone: 'America/New_York' };
  const loaders = (rewardedOffer: ContextLoaders['rewardedOffer']): ContextLoaders => ({
    campaign: async () => ({ present: false, slug: null, phase: null }),
    referralProgramEnabled: async () => true,
    subscriptionsEnabled: async () => true,
    activeCircleCount: async () => 1,
    checkedIn: async () => false,
    waterTodayMl: async () => 0,
    rewardedOffer,
  });

  it('zero cost unless wantRewarded', async () => {
    const load = vi.fn(async () => PROPS);
    const without = await buildFeedContext(profile, info, { loaders: loaders(load) });
    expect(load).not.toHaveBeenCalled();
    expect(without).not.toHaveProperty('rewardedOffer');
    const withCard = await buildFeedContext(profile, info, { loaders: loaders(load), wantRewarded: true });
    expect(load).toHaveBeenCalledWith(profile, info, expect.any(Date));
    expect(withCard.rewardedOffer).toEqual(PROPS);
  });

  it('a failing loader → no card, never a failed feed', async () => {
    const ctx = await buildFeedContext(profile, info, {
      loaders: loaders(async () => {
        throw new Error('boom');
      }),
      wantRewarded: true,
    });
    expect(ctx.rewardedOffer).toBeNull();
  });

  it('an ended rewarded pass reads as free for the feed (ads, pro cards)', () => {
    const ended = { id: 'x', subscription_tier: 'premium', subscription_platform: 'promotional', subscription_product_id: 'rewarded_pass', subscription_expires_at: '2020-01-01T00:00:00Z' };
    expect(proFromProfile(ended)).toBe(false);
    expect(proFromProfile({ ...ended, subscription_expires_at: '2099-01-01T00:00:00Z' })).toBe(true);
  });
});
