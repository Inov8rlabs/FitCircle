import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as AnalyticsModule from '@/lib/analytics';

const track = vi.fn();
vi.mock('@/lib/analytics', async (importOriginal) => {
  const actual = await importOriginal<typeof AnalyticsModule>();
  return { ...actual, analytics: { track: (...a: unknown[]) => track(...a), hasConsent: true } };
});

import { OPENAI_PIXEL_SRC } from '@/lib/ad-landing/openai-pixel';
import { OPPREF_COOKIE } from '@/lib/ad-landing/oppref';
import { announceConsentChange } from '@/lib/analytics';

import { AdLandingTracker } from '../AdLandingTracker';
import { LandingStoreLink } from '../LandingStoreLink';

type W = Window & { oaiq?: { q?: ArrayLike<unknown>[] } };
const pixelScripts = () => document.querySelectorAll(`script[src="${OPENAI_PIXEL_SRC}"]`);
const queued = () => ((window as W).oaiq?.q ?? []).map((args) => Array.from(args));

function setConsent(marketing: boolean) {
  document.cookie = `fc_consent=${encodeURIComponent(JSON.stringify({ essential: true, analytics: true, marketing }))};path=/`;
}
function clearCookies() {
  for (const name of ['fc_consent', OPPREF_COOKIE]) document.cookie = `${name}=;max-age=0;path=/`;
}

beforeEach(() => {
  track.mockClear();
  clearCookies();
  delete (window as W).oaiq;
  pixelScripts().forEach((s) => s.remove());
  window.history.replaceState(null, '', '/new-year?utm_source=chatgpt&utm_medium=cpc&oppref=gAAAAAb123');
});
afterEach(() => {
  vi.unstubAllEnvs();
  clearCookies();
});

describe('AdLandingTracker', () => {
  it('sends Ad Landing Viewed with campaign, UTM and has_oppref, never the click id itself', () => {
    render(<AdLandingTracker page="new_year" pageName="New Year landing" />);
    expect(track).toHaveBeenCalledTimes(1);
    const payload = track.mock.calls[0][0];
    expect(payload.name).toBe('Ad Landing Viewed');
    expect(payload.properties).toMatchObject({
      campaign: 'chatgpt_newyear',
      landing_page: 'new_year',
      has_oppref: true,
      utm_source: 'chatgpt',
      utm_medium: 'cpc',
      device_platform: 'desktop',
    });
    expect(JSON.stringify(payload)).not.toContain('gAAAAAb123');
  });

  it('does not load the pixel when NEXT_PUBLIC_OPENAI_ADS_PIXEL_ID is unset, even with marketing consent', () => {
    vi.stubEnv('NEXT_PUBLIC_OPENAI_ADS_PIXEL_ID', '');
    setConsent(true);
    render(<AdLandingTracker page="new_year" pageName="New Year landing" />);
    expect(pixelScripts()).toHaveLength(0);
    expect((window as W).oaiq).toBeUndefined();
    // The click id is still kept (first-party) for the consented visitor.
    expect(document.cookie).toContain(`${OPPREF_COOKIE}=gAAAAAb123`);
  });

  it('does not load the pixel or store the click id without marketing consent', () => {
    vi.stubEnv('NEXT_PUBLIC_OPENAI_ADS_PIXEL_ID', 'px_test');
    setConsent(false);
    render(<AdLandingTracker page="new_year" pageName="New Year landing" />);
    expect(pixelScripts()).toHaveLength(0);
    expect(document.cookie).not.toContain(OPPREF_COOKIE);
  });

  it('loads the pixel and sends page_viewed with the env var and marketing consent', () => {
    vi.stubEnv('NEXT_PUBLIC_OPENAI_ADS_PIXEL_ID', 'px_test');
    setConsent(true);
    render(<AdLandingTracker page="food_log" pageName="Photo food log landing" />);
    expect(pixelScripts()).toHaveLength(1);
    expect(queued()).toContainEqual(['init', { pixelId: 'px_test' }]);
    expect(queued()).toContainEqual([
      'measure',
      'page_viewed',
      { type: 'contents', contents: [{ id: 'chatgpt_foodlog', name: 'Photo food log landing', content_type: 'page' }] },
    ]);
  });

  it('starts when marketing consent is granted on the page, and stops when it is withdrawn', () => {
    vi.stubEnv('NEXT_PUBLIC_OPENAI_ADS_PIXEL_ID', 'px_test');
    render(<AdLandingTracker page="new_year" pageName="New Year landing" />);
    expect(pixelScripts()).toHaveLength(0);

    act(() => {
      setConsent(true);
      announceConsentChange({ essential: true, analytics: true, marketing: true });
    });
    expect(pixelScripts()).toHaveLength(1);
    expect(document.cookie).toContain(`${OPPREF_COOKIE}=gAAAAAb123`);

    act(() => {
      setConsent(false);
      announceConsentChange({ essential: true, analytics: true, marketing: false });
    });
    expect(queued().at(-1)).toEqual(['consent', false]);
    expect(document.cookie).not.toContain(OPPREF_COOKIE);
  });
});

describe('LandingStoreLink', () => {
  it('tracks the App Store tap and sends the pixel conversion only with consent', () => {
    vi.stubEnv('NEXT_PUBLIC_OPENAI_ADS_PIXEL_ID', 'px_test');
    setConsent(true);
    render(
      <>
        <AdLandingTracker page="new_year" pageName="New Year landing" />
        <LandingStoreLink page="new_year" store="app_store" placement="hero" href="https://apps.apple.com/app/apple-store/id6811432467?ct=chatgpt_newyear&mt=8">
          Download on the App Store
        </LandingStoreLink>
      </>
    );
    const link = screen.getByTestId('lp-store-app_store-hero');
    link.addEventListener('click', (e) => e.preventDefault()); // jsdom can't navigate
    fireEvent.click(link);

    const clicked = track.mock.calls.map((c) => c[0]).find((p) => p.name === 'Ad Landing Store Clicked');
    expect(clicked.properties).toMatchObject({ campaign: 'chatgpt_newyear', store: 'app_store', placement: 'hero', has_oppref: true });
    const tap = queued().find((args) => args[1] === 'lead_created');
    expect(tap?.[2]).toEqual({ type: 'customer_action' });
    expect(tap?.[3]).toEqual({ event_id: expect.any(String) });
  });

  it('a Google Play tap is tracked but is not a pixel conversion', () => {
    vi.stubEnv('NEXT_PUBLIC_OPENAI_ADS_PIXEL_ID', 'px_test');
    setConsent(true);
    render(
      <>
        <AdLandingTracker page="food_log" pageName="Photo food log landing" />
        <LandingStoreLink page="food_log" store="play_store" placement="hero" href="https://play.google.com/store/apps/details?id=x">
          Also on Google Play
        </LandingStoreLink>
      </>
    );
    const link = screen.getByTestId('lp-store-play_store-hero');
    link.addEventListener('click', (e) => e.preventDefault());
    fireEvent.click(link);
    expect(track.mock.calls.map((c) => c[0].name)).toContain('Ad Landing Store Clicked');
    expect(queued().some((args) => args[1] === 'lead_created')).toBe(false);
  });
});
