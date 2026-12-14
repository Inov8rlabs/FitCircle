import { describe, expect, it } from 'vitest';

import {
  AD_LANDING_PATHS,
  ASC_PROVIDER_TOKEN,
  CHATGPT_CAMPAIGNS,
  WORKOUTS_LANDING_LIVE,
  campaignAppStoreUrl,
  campaignPlayStoreUrl,
  providerToken,
  smartBannerContent,
} from '../campaigns';

describe('ChatGPT ad campaigns', () => {
  it('uses the agreed App Store campaign tokens and paths', () => {
    expect(CHATGPT_CAMPAIGNS.new_year).toMatchObject({ path: '/new-year', ct: 'chatgpt_newyear' });
    expect(CHATGPT_CAMPAIGNS.food_log).toMatchObject({ path: '/photo-food-log', ct: 'chatgpt_foodlog' });
    expect(CHATGPT_CAMPAIGNS.workouts).toMatchObject({ path: '/workouts', ct: 'chatgpt_workouts' });
    expect(AD_LANDING_PATHS).toEqual(['/new-year', '/photo-food-log', '/workouts']);
  });

  it('keeps /workouts unlisted until 1.2.0 is live', () => {
    expect(CHATGPT_CAMPAIGNS.workouts.live).toBe(WORKOUTS_LANDING_LIVE);
    expect(CHATGPT_CAMPAIGNS.new_year.live).toBe(true);
    expect(CHATGPT_CAMPAIGNS.food_log.live).toBe(true);
  });

  it('every campaign token fits App Store Connect (≤ 30 chars, URL-safe)', () => {
    for (const c of Object.values(CHATGPT_CAMPAIGNS)) expect(c.ct).toMatch(/^[a-z0-9_]{1,30}$/);
  });
});

describe('campaignAppStoreUrl', () => {
  it.each([
    ['chatgpt_newyear'],
    ['chatgpt_foodlog'],
    ['chatgpt_workouts'],
  ])('builds the App Store Connect campaign link for %s', (ct) => {
    expect(campaignAppStoreUrl(ct, '123456')).toBe(`https://apps.apple.com/app/apple-store/id6811432467?pt=123456&ct=${ct}&mt=8`);
  });

  it('leaves pt out when no provider token is known (the link still opens the listing)', () => {
    expect(campaignAppStoreUrl('chatgpt_newyear', null)).toBe('https://apps.apple.com/app/apple-store/id6811432467?ct=chatgpt_newyear&mt=8');
  });

  it('drops a malformed provider token instead of putting it in the URL', () => {
    expect(campaignAppStoreUrl('chatgpt_foodlog', '12 34&x=y')).toBe('https://apps.apple.com/app/apple-store/id6811432467?ct=chatgpt_foodlog&mt=8');
  });

  it('throws on a malformed or too-long campaign token', () => {
    expect(() => campaignAppStoreUrl('chatgpt new year', '1')).toThrow();
    expect(() => campaignAppStoreUrl('x'.repeat(31), '1')).toThrow();
    expect(() => campaignAppStoreUrl('', '1')).toThrow();
  });

  it('reads pt from NEXT_PUBLIC_ASC_PROVIDER_TOKEN, falling back to the constant', () => {
    expect(providerToken('987654')).toBe('987654');
    expect(providerToken('  987654 ')).toBe('987654');
    expect(providerToken(undefined)).toBe(ASC_PROVIDER_TOKEN);
    expect(providerToken('')).toBe(ASC_PROVIDER_TOKEN);
  });
});

describe('store links', () => {
  it('Google Play carries utm_source=chatgpt and the campaign in the install referrer', () => {
    const url = new URL(campaignPlayStoreUrl('chatgpt_foodlog'));
    expect(url.origin + url.pathname).toBe('https://play.google.com/store/apps/details');
    expect(url.searchParams.get('id')).toBe('com.inov8rlabs.apps.fitcircle');
    const referrer = new URLSearchParams(url.searchParams.get('referrer') ?? '');
    expect(referrer.get('utm_source')).toBe('chatgpt');
    expect(referrer.get('utm_medium')).toBe('cpc');
    expect(referrer.get('utm_campaign')).toBe('chatgpt_foodlog');
  });

  it('Smart App Banner carries pt + ct only when a provider token is known', () => {
    expect(smartBannerContent('chatgpt_newyear', '123456')).toBe('app-id=6811432467, affiliate-data=pt=123456&ct=chatgpt_newyear');
    expect(smartBannerContent('chatgpt_newyear', null)).toBe('app-id=6811432467');
  });
});
