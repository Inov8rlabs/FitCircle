import { describe, expect, it } from 'vitest';

import {
  AD_LANDING_PATHS,
  ASC_PROVIDER_TOKEN,
  CHATGPT_CAMPAIGNS,
  UTM_CAMPAIGN_CANONICAL,
  WORKOUTS_LANDING_LIVE,
  campaignAppStoreUrl,
  campaignPlayStoreUrl,
  classifyLandingUtm,
  storeHref,
  isChatgptTaggedVisit,
  landingLinks,
  providerToken,
  untaggedAppStoreUrl,
} from '../campaigns';

describe('ChatGPT ad campaigns', () => {
  it('uses the agreed App Store campaign tokens and paths', () => {
    expect(CHATGPT_CAMPAIGNS.new_year).toMatchObject({ path: '/new-year', ct: 'chatgpt_newyear' });
    expect(CHATGPT_CAMPAIGNS.food_log).toMatchObject({ path: '/photo-food-log', ct: 'chatgpt_photofoodlog' });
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
    ['chatgpt_photofoodlog'],
    ['chatgpt_workouts'],
  ])('builds the App Store Connect campaign link for %s', (ct) => {
    expect(campaignAppStoreUrl(ct, '123456')).toBe(`https://apps.apple.com/app/apple-store/id6811432467?pt=123456&ct=${ct}&mt=8`);
  });

  it('leaves pt out when no provider token is known (the link still opens the listing)', () => {
    expect(campaignAppStoreUrl('chatgpt_newyear', null)).toBe('https://apps.apple.com/app/apple-store/id6811432467?ct=chatgpt_newyear&mt=8');
  });

  it('drops a malformed provider token instead of putting it in the URL', () => {
    expect(campaignAppStoreUrl('chatgpt_photofoodlog', '12 34&x=y')).toBe('https://apps.apple.com/app/apple-store/id6811432467?ct=chatgpt_photofoodlog&mt=8');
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
    const url = new URL(campaignPlayStoreUrl('chatgpt_photofoodlog'));
    expect(url.origin + url.pathname).toBe('https://play.google.com/store/apps/details');
    expect(url.searchParams.get('id')).toBe('com.inov8rlabs.apps.fitcircle');
    const referrer = new URLSearchParams(url.searchParams.get('referrer') ?? '');
    expect(referrer.get('utm_source')).toBe('chatgpt');
    expect(referrer.get('utm_medium')).toBe('cpc');
    expect(referrer.get('utm_campaign')).toBe('chatgpt_photofoodlog');
  });

});

const NY = CHATGPT_CAMPAIGNS.new_year;
const PHOTO = CHATGPT_CAMPAIGNS.food_log;
const TAGGED_NY = 'utm_source=chatgpt&utm_medium=cpc&utm_campaign=chatgpt_newyear&utm_content=ad_123';
const TAGGED_PHOTO = 'utm_source=chatgpt&utm_medium=cpc&utm_campaign=chatgpt_photofoodlog&utm_content=ad_456';
const UNTAGGED_APP_STORE = 'https://apps.apple.com/app/id6811432467';

describe('ChatGPT-tagged landing visits (landingLinks)', () => {
  it('the Photo campaign token is the one generated in App Store Connect', () => {
    expect(PHOTO.ct).toBe('chatgpt_photofoodlog');
    expect(campaignAppStoreUrl(PHOTO.ct, '128939460')).toBe('https://apps.apple.com/app/apple-store/id6811432467?pt=128939460&ct=chatgpt_photofoodlog&mt=8');
    expect(campaignAppStoreUrl(NY.ct, '128939460')).toBe('https://apps.apple.com/app/apple-store/id6811432467?pt=128939460&ct=chatgpt_newyear&mt=8');
  });

  it('exact ChatGPT UTMs for the page: campaign link and ChatGPT Play referrer (when allowed: storeHref)', () => {
    const l = landingLinks(NY, new URLSearchParams(TAGGED_NY), '128939460');
    expect(l.tagged).toBe(true);
    expect(l.appStore).toBe('https://apps.apple.com/app/apple-store/id6811432467?pt=128939460&ct=chatgpt_newyear&mt=8');
    expect(new URLSearchParams(new URL(l.play).searchParams.get('referrer') ?? '').get('utm_source')).toBe('chatgpt');
    expect(landingLinks(PHOTO, TAGGED_PHOTO, '128939460').appStore).toContain('ct=chatgpt_photofoodlog');
  });

  it('works with the Next.js searchParams object, first value winning', () => {
    const l = landingLinks(PHOTO, { utm_source: ['chatgpt', 'google'], utm_medium: 'cpc', utm_campaign: 'chatgpt_photofoodlog' }, '1');
    expect(l.tagged).toBe(true);
    expect(landingLinks(PHOTO, { utm_source: ['google', 'chatgpt'], utm_medium: 'cpc', utm_campaign: 'chatgpt_photofoodlog' }, '1').tagged).toBe(false);
  });

  it.each([
    ['the page path alone (no query)', ''],
    ['an empty query', '?'],
    ['only the ChatGPT click id', 'oppref=gAAAAAb123'],
    ['source + medium without a campaign', 'utm_source=chatgpt&utm_medium=cpc'],
    ['source + campaign without the medium', 'utm_source=chatgpt&utm_campaign=chatgpt_newyear'],
    ['another source with the right campaign', 'utm_source=google&utm_medium=cpc&utm_campaign=chatgpt_newyear'],
    ['another medium', 'utm_source=chatgpt&utm_medium=social&utm_campaign=chatgpt_newyear'],
    ['the other ad’s campaign on this page', 'utm_source=chatgpt&utm_medium=cpc&utm_campaign=chatgpt_photofoodlog'],
    ['different case', 'utm_source=ChatGPT&utm_medium=CPC&utm_campaign=chatgpt_newyear'],
    ['a malformed value', 'utm_source=chat%20gpt&utm_medium=cpc&utm_campaign=chatgpt_newyear'],
    ['an injected value', 'utm_source=chatgpt%26utm_medium%3Dcpc&utm_campaign=chatgpt_newyear'],
    ['empty values', 'utm_source=&utm_medium=&utm_campaign='],
    ['an unrelated newsletter link', 'utm_source=newsletter&utm_medium=email&utm_campaign=dec'],
    ['an email address as a value', 'utm_source=jane.doe%40example.com&utm_medium=cpc&utm_campaign=chatgpt_newyear'],
    ['a repeated key whose first value is wrong', 'utm_source=google&utm_source=chatgpt&utm_medium=cpc&utm_campaign=chatgpt_newyear'],
  ])('untagged → the untagged App Store link: %s', (_label, query) => {
    const l = landingLinks(NY, new URLSearchParams(query), '128939460');
    expect(l.tagged).toBe(false);
    expect(l.appStore).toBe(UNTAGGED_APP_STORE);
    expect(l.appStore).not.toContain('ct=');
    expect(new URLSearchParams(new URL(l.play).searchParams.get('referrer') ?? '').get('utm_source')).not.toBe('chatgpt');
  });

  it('Photo’s live ad value (utm_campaign=chatgpt_foodlog) tags the Photo page, with the canonical App Store token', () => {
    const live = 'utm_source=chatgpt&utm_medium=cpc&utm_campaign=chatgpt_foodlog&utm_content=probe-123';
    const l = landingLinks(PHOTO, live, '128939460');
    expect(l.tagged).toBe(true);
    expect(l.appStore).toBe('https://apps.apple.com/app/apple-store/id6811432467?pt=128939460&ct=chatgpt_photofoodlog&mt=8');
    expect(l.appStore).not.toContain('chatgpt_foodlog');
    expect(new URLSearchParams(new URL(l.play).searchParams.get('referrer') ?? '').get('utm_campaign')).toBe('chatgpt_photofoodlog');
    // The alias belongs to Photo only: on the New Year page it is another campaign.
    expect(landingLinks(NY, live, '1').tagged).toBe(false);
  });

  it.each([
    ['different case', 'Chatgpt_foodlog'],
    ['a longer value', 'chatgpt_foodlog2'],
    ['a prefix', 'chatgpt_food'],
    ['an encoded separator', 'chatgpt_foodlog%26x%3D1'],
  ])('Photo alias near-misses stay untagged: %s', (_label, value) => {
    expect(landingLinks(PHOTO, `utm_source=chatgpt&utm_medium=cpc&utm_campaign=${value}`, '1').tagged).toBe(false);
  });

  it('the alias still needs the ChatGPT source and medium; the path alone never tags', () => {
    expect(landingLinks(PHOTO, 'utm_campaign=chatgpt_foodlog', '1').tagged).toBe(false);
    expect(landingLinks(PHOTO, 'utm_source=google&utm_medium=cpc&utm_campaign=chatgpt_foodlog', '1').tagged).toBe(false);
    expect(landingLinks(PHOTO, '', '1').tagged).toBe(false);
  });

  it('every accepted utm_campaign value belongs to exactly one page', () => {
    const all = Object.values(CHATGPT_CAMPAIGNS).flatMap((c) => [c.ct, ...(c.utmCampaignAliases ?? [])]);
    expect(new Set(all).size).toBe(all.length);
    expect([...UTM_CAMPAIGN_CANONICAL.entries()]).toEqual([
      ['chatgpt_newyear', 'chatgpt_newyear'],
      ['chatgpt_photofoodlog', 'chatgpt_photofoodlog'],
      ['chatgpt_foodlog', 'chatgpt_photofoodlog'],
      ['chatgpt_workouts', 'chatgpt_workouts'],
    ]);
  });

  it('surrounding spaces are ignored; everything else must match exactly', () => {
    expect(landingLinks(NY, 'utm_source=%20chatgpt%20&utm_medium=cpc&utm_campaign=chatgpt_newyear', '1').tagged).toBe(true);
  });

  it('tagged without a provider token: ct still set', () => {
    const l = landingLinks(NY, TAGGED_NY, null);
    expect(l.tagged).toBe(true);
    expect(l.appStore).toBe('https://apps.apple.com/app/apple-store/id6811432467?ct=chatgpt_newyear&mt=8');
  });

  it('untaggedAppStoreUrl has no campaign or provider token', () => {
    expect(untaggedAppStoreUrl()).toBe(UNTAGGED_APP_STORE);
  });
});

describe('classifyLandingUtm (what analytics may record)', () => {
  it('maps exact allow-listed values to themselves', () => {
    expect(classifyLandingUtm(TAGGED_PHOTO)).toEqual({ utm_source_class: 'chatgpt', utm_medium_class: 'cpc', utm_campaign_class: 'chatgpt_photofoodlog' });
  });

  it('records a campaign alias as its canonical token, never the raw value', () => {
    expect(classifyLandingUtm('utm_source=chatgpt&utm_medium=cpc&utm_campaign=chatgpt_foodlog').utm_campaign_class).toBe('chatgpt_photofoodlog');
    expect(classifyLandingUtm('utm_campaign=CHATGPT_FOODLOG').utm_campaign_class).toBe('other');
  });

  it('absent or blank → none; anything else (identifiers, typos, other campaigns) → other', () => {
    expect(classifyLandingUtm('')).toEqual({ utm_source_class: 'none', utm_medium_class: 'none', utm_campaign_class: 'none' });
    expect(classifyLandingUtm('utm_source=%20&utm_medium=')).toEqual({ utm_source_class: 'none', utm_medium_class: 'none', utm_campaign_class: 'none' });
    expect(
      classifyLandingUtm('utm_source=jane.doe%40example.com&utm_medium=uid_8812731&utm_campaign=chatgpt_foodlog_jane')
    ).toEqual({ utm_source_class: 'other', utm_medium_class: 'other', utm_campaign_class: 'other' });
    expect(classifyLandingUtm(`utm_campaign=${'x'.repeat(500)}`).utm_campaign_class).toBe('other');
  });

  it('isChatgptTaggedVisit needs all three to match the page', () => {
    const c = classifyLandingUtm(TAGGED_NY);
    expect(isChatgptTaggedVisit(NY, c)).toBe(true);
    expect(isChatgptTaggedVisit(PHOTO, c)).toBe(false);
  });
});

describe('storeHref: the campaign link only when allowed (tagged visit + analytics consent)', () => {
  it('not allowed → the untagged links, whatever the campaign', () => {
    expect(storeHref(NY, 'app_store', false, '128939460')).toBe(UNTAGGED_APP_STORE);
    const play = new URL(storeHref(NY, 'play_store', false, '128939460'));
    expect(new URLSearchParams(play.searchParams.get('referrer') ?? '').get('utm_source')).not.toBe('chatgpt');
    expect(storeHref(PHOTO, 'app_store', false)).not.toContain('ct=');
  });

  it('allowed → the App Store Connect campaign link and the ChatGPT Play referrer', () => {
    expect(storeHref(NY, 'app_store', true, '128939460')).toBe('https://apps.apple.com/app/apple-store/id6811432467?pt=128939460&ct=chatgpt_newyear&mt=8');
    expect(storeHref(PHOTO, 'app_store', true, '128939460')).toBe('https://apps.apple.com/app/apple-store/id6811432467?pt=128939460&ct=chatgpt_photofoodlog&mt=8');
    const play = new URL(storeHref(PHOTO, 'play_store', true));
    expect(new URLSearchParams(play.searchParams.get('referrer') ?? '').get('utm_campaign')).toBe('chatgpt_photofoodlog');
  });
});
