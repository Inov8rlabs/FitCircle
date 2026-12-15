import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  AD_LANDING_TAB_FLAG,
  isAdLandingPath,
  isLandingDerivedPageLoad,
  markAdLandingTab,
  scrubAdLandingEvent,
  stripQuery,
  URL_DERIVED_KEYS,
  vercelBeforeSend,
} from '../landing-privacy';

const PAGE = { origin: 'https://fitcircle.ai', pathname: '/new-year' };
const store = new Map<string, string>();

beforeEach(() => {
  store.clear();
  vi.stubGlobal('sessionStorage', {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  });
  window.history.replaceState(null, '', '/');
});
afterEach(() => vi.unstubAllGlobals());

describe('landing-derived page loads', () => {
  it('knows the ad landing paths, with or without a trailing slash', () => {
    expect(isAdLandingPath('/new-year')).toBe(true);
    expect(isAdLandingPath('/photo-food-log/')).toBe(true);
    expect(isAdLandingPath('/workouts')).toBe(true);
    expect(isAdLandingPath('/')).toBe(false);
    expect(isAdLandingPath('/new-year-sale')).toBe(false);
    expect(isAdLandingPath(null)).toBe(false);
  });

  it('a landing path, or any page after one in the same tab', () => {
    expect(isLandingDerivedPageLoad('/pricing')).toBe(false);
    expect(isLandingDerivedPageLoad('/new-year')).toBe(true);
    markAdLandingTab();
    expect(store.get(AD_LANDING_TAB_FLAG)).toBe('1');
    expect(isLandingDerivedPageLoad('/pricing')).toBe(true);
  });

  it('blocked storage falls back to the path alone and never throws', () => {
    vi.stubGlobal('sessionStorage', {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('blocked');
      },
    });
    expect(() => markAdLandingTab()).not.toThrow();
    expect(isLandingDerivedPageLoad('/pricing')).toBe(false);
    expect(isLandingDerivedPageLoad('/new-year')).toBe(true);
  });
});

describe('scrubAdLandingEvent', () => {
  it('page view: URL → origin + path, every URL-derived key removed, our own properties kept', () => {
    const out = scrubAdLandingEvent(
      {
        event_type: '[Amplitude] Page Viewed',
        event_properties: {
          '[Amplitude] Page Location': 'https://fitcircle.ai/new-year?utm_source=chatgpt&oppref=gAAAA#x',
          '[Amplitude] Page URL': 'https://fitcircle.ai/new-year?email=a%40b.c',
          '[Amplitude] Page Path': '/new-year',
          ...Object.fromEntries(URL_DERIVED_KEYS.map((k) => [k, `v_${k}`])),
          platform_app: 'web',
          utm_source_class: 'chatgpt',
        },
      },
      PAGE
    );
    expect(out?.event_properties).toEqual({
      '[Amplitude] Page Location': 'https://fitcircle.ai/new-year',
      '[Amplitude] Page URL': 'https://fitcircle.ai/new-year',
      '[Amplitude] Page Path': '/new-year',
      platform_app: 'web',
      utm_source_class: 'chatgpt',
    });
  });

  it('an unparsable page URL becomes the current origin + path', () => {
    const out = scrubAdLandingEvent({ event_properties: { '[Amplitude] Page Location': 'not a url?oppref=x' } }, PAGE);
    expect(out?.event_properties?.['[Amplitude] Page Location']).toBe('https://fitcircle.ai/new-year');
  });

  it('attribution $identify (only campaign keys) is dropped entirely', () => {
    const out = scrubAdLandingEvent(
      {
        event_type: '$identify',
        user_properties: {
          $set: { utm_source: 'chatgpt', referrer: 'https://chatgpt.com/', gclid: 'x' },
          $setOnce: { initial_utm_source: 'chatgpt', initial_referrer: 'https://chatgpt.com/', initial_oppref: 'gAAAA' },
          $unset: { utm_term: '-' },
        },
      },
      PAGE
    );
    expect(out).toBeNull();
  });

  it('an $identify with our own properties keeps them and loses only the campaign keys', () => {
    const out = scrubAdLandingEvent(
      { event_type: '$identify', user_properties: { $set: { plan: 'free', utm_campaign: 'x' }, $setOnce: { initial_referrer: 'r' } } },
      PAGE
    );
    expect(out?.user_properties).toEqual({ $set: { plan: 'free' } });
  });

  it('events without URL data pass through unchanged', () => {
    const e = { event_type: 'Pricing Viewed', event_properties: { step: 2 } };
    expect(scrubAdLandingEvent(e, PAGE)).toEqual(e);
  });

  it('stripQuery drops query and hash', () => {
    expect(stripQuery('https://fitcircle.ai/a/b?c=d#e', 'fb')).toBe('https://fitcircle.ai/a/b');
    expect(stripQuery('::', 'fb')).toBe('fb');
  });
});

describe('vercelBeforeSend', () => {
  it('landing-derived: URL without query or hash; otherwise unchanged', () => {
    const e = { type: 'pageview' as const, url: 'https://fitcircle.ai/get?utm_source=newsletter' };
    expect(vercelBeforeSend(e)).toEqual(e);
    window.history.replaceState(null, '', '/new-year?oppref=gAAAA');
    expect(vercelBeforeSend({ type: 'pageview', url: 'https://fitcircle.ai/new-year?oppref=gAAAA#top' }).url).toBe('https://fitcircle.ai/new-year');
    window.history.replaceState(null, '', '/pricing');
    markAdLandingTab();
    expect(vercelBeforeSend({ type: 'event', url: 'https://fitcircle.ai/pricing?ref=x' }).url).toBe('https://fitcircle.ai/pricing');
  });
});
