import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as AnalyticsModule from '@/lib/analytics';

const track = vi.fn();
const vercelTrack = vi.fn();
vi.mock('@vercel/analytics', () => ({ track: (...a: unknown[]) => vercelTrack(...a) }));
/** Analytics consent as the facade reports it (the real facade drops events without it). */
let analyticsConsent = true;
vi.mock('@/lib/analytics', async (importOriginal) => {
  const actual = await importOriginal<typeof AnalyticsModule>();
  return {
    ...actual,
    analytics: {
      track: (...a: unknown[]) => track(...a),
      get hasConsent() {
        return analyticsConsent;
      },
    },
  };
});

import { OPENAI_PIXEL_SRC } from '@/lib/ad-landing/openai-pixel';
import { OPPREF_COOKIE } from '@/lib/ad-landing/oppref';
import { announceConsentChange } from '@/lib/analytics';
import { AD_LANDING_TAB_FLAG } from '@/lib/analytics/landing-privacy';

import { AdLandingTracker, VERCEL_LANDING_VIEW_EVENT } from '../AdLandingTracker';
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
  vercelTrack.mockClear();
  (window as { va?: unknown }).va = () => {}; // <Analytics /> has set up its queue
  analyticsConsent = true;
  sessionStorage.clear();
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
  it('sends Ad Landing Viewed with campaign, UTM categories and has_oppref, never the click id itself', () => {
    render(<AdLandingTracker page="new_year" pageName="New Year landing" tagged={false} />);
    expect(track).toHaveBeenCalledTimes(1);
    const payload = track.mock.calls[0][0];
    expect(payload.name).toBe('Ad Landing Viewed');
    expect(payload.properties).toEqual({
      campaign: 'chatgpt_newyear',
      landing_page: 'new_year',
      chatgpt_tagged: false, // no utm_campaign: not a tagged visit
      has_oppref: true,
      utm_source_class: 'chatgpt',
      utm_medium_class: 'cpc',
      utm_campaign_class: 'none',
      device_platform: 'desktop',
    });
    expect(JSON.stringify(payload)).not.toContain('gAAAAAb123');
  });

  it('a tagged visit: chatgpt_tagged comes from the server decision, UTMs only as categories (utm_content dropped)', () => {
    window.history.replaceState(null, '', '/new-year?utm_source=chatgpt&utm_medium=cpc&utm_campaign=chatgpt_newyear&utm_content=ad_9f8e7d');
    render(<AdLandingTracker page="new_year" pageName="New Year landing" tagged />);
    const { properties } = track.mock.calls[0][0];
    expect(properties).toMatchObject({ chatgpt_tagged: true, utm_source_class: 'chatgpt', utm_medium_class: 'cpc', utm_campaign_class: 'chatgpt_newyear' });
    expect(JSON.stringify(properties)).not.toContain('ad_9f8e7d');
    expect(Object.keys(properties).some((k) => k === 'utm_content' || k === 'utm_term')).toBe(false);
  });

  it.each([
    ['an email address', 'utm_source=jane.doe%40example.com&utm_medium=cpc&utm_campaign=chatgpt_newyear', 'jane.doe'],
    ['a user id', 'utm_source=chatgpt&utm_medium=uid_8812731&utm_campaign=chatgpt_newyear', '8812731'],
    ['an identifier-like campaign', 'utm_source=chatgpt&utm_medium=cpc&utm_campaign=user-7f3a9c21-4b2d', '7f3a9c21'],
    ['a phone number in utm_content', 'utm_source=chatgpt&utm_medium=cpc&utm_campaign=chatgpt_newyear&utm_content=%2B14165550123', '4165550123'],
    ['a mistyped source', 'utm_source=ChatGPT&utm_medium=cpc&utm_campaign=chatgpt_newyear', 'ChatGPT'],
    ['a long token', `utm_source=${'x'.repeat(200)}`, 'xxxxxxxxxx'],
  ])('identifier-like or unexpected UTM values are never sent (%s)', (_label, query, secret) => {
    window.history.replaceState(null, '', `/new-year?${query}`);
    render(<AdLandingTracker page="new_year" pageName="New Year landing" tagged={false} />);
    const payload = JSON.stringify(track.mock.calls[0][0]);
    expect(payload).not.toContain(secret);
    expect(track.mock.calls[0][0].properties.chatgpt_tagged).toBe(false);
    for (const k of ['utm_source_class', 'utm_medium_class', 'utm_campaign_class'] as const) {
      expect(['chatgpt', 'cpc', 'chatgpt_newyear', 'chatgpt_photofoodlog', 'chatgpt_workouts', 'other', 'none']).toContain(track.mock.calls[0][0].properties[k]);
    }
  });

  it('opt-out: without analytics consent nothing is tracked, the pixel stays off, and the click id is not stored', () => {
    vi.stubEnv('NEXT_PUBLIC_OPENAI_ADS_PIXEL_ID', 'px_test');
    analyticsConsent = false;
    render(<AdLandingTracker page="new_year" pageName="New Year landing" tagged />);
    expect(track).not.toHaveBeenCalled();
    expect(pixelScripts()).toHaveLength(0);
    expect(document.cookie).not.toContain(OPPREF_COOKIE);
    // Only the no-identifier tab flag that makes the SDKs collect less.
    expect(sessionStorage.getItem(AD_LANDING_TAB_FLAG)).toBe('1');
  });

  it('opt-in after arrival: analytics consent given on the page sends the view once', () => {
    analyticsConsent = false;
    render(<AdLandingTracker page="new_year" pageName="New Year landing" tagged={false} />);
    expect(track).not.toHaveBeenCalled();
    act(() => {
      analyticsConsent = true;
      announceConsentChange({ essential: true, analytics: true, marketing: false });
    });
    expect(track).toHaveBeenCalledTimes(1);
    expect(pixelScripts()).toHaveLength(0);
  });

  it('does not load the pixel when NEXT_PUBLIC_OPENAI_ADS_PIXEL_ID is unset, even with marketing consent', () => {
    vi.stubEnv('NEXT_PUBLIC_OPENAI_ADS_PIXEL_ID', '');
    setConsent(true);
    render(<AdLandingTracker page="new_year" pageName="New Year landing" tagged={false} />);
    expect(pixelScripts()).toHaveLength(0);
    expect((window as W).oaiq).toBeUndefined();
    // The click id is still kept (first-party) for the consented visitor.
    expect(document.cookie).toContain(`${OPPREF_COOKIE}=gAAAAAb123`);
  });

  it('does not load the pixel or store the click id without marketing consent', () => {
    vi.stubEnv('NEXT_PUBLIC_OPENAI_ADS_PIXEL_ID', 'px_test');
    setConsent(false);
    render(<AdLandingTracker page="new_year" pageName="New Year landing" tagged={false} />);
    expect(pixelScripts()).toHaveLength(0);
    expect(document.cookie).not.toContain(OPPREF_COOKIE);
  });

  it('loads the pixel and sends page_viewed with the env var and marketing consent', () => {
    vi.stubEnv('NEXT_PUBLIC_OPENAI_ADS_PIXEL_ID', 'px_test');
    setConsent(true);
    render(<AdLandingTracker page="food_log" pageName="Photo food log landing" tagged={false} />);
    expect(pixelScripts()).toHaveLength(1);
    expect(queued()).toContainEqual(['init', { pixelId: 'px_test' }]);
    expect(queued()).toContainEqual([
      'measure',
      'page_viewed',
      { type: 'contents', contents: [{ id: 'chatgpt_photofoodlog', name: 'Photo food log landing', content_type: 'page' }] },
    ]);
  });

  it('starts when marketing consent is granted on the page, and stops when it is withdrawn', () => {
    vi.stubEnv('NEXT_PUBLIC_OPENAI_ADS_PIXEL_ID', 'px_test');
    render(<AdLandingTracker page="new_year" pageName="New Year landing" tagged={false} />);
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
        <AdLandingTracker page="new_year" pageName="New Year landing" tagged={false} />
        <LandingStoreLink page="new_year" tagged store="app_store" placement="hero" href="https://apps.apple.com/app/apple-store/id6811432467?ct=chatgpt_newyear&mt=8">
          Download on the App Store
        </LandingStoreLink>
      </>
    );
    const link = screen.getByTestId('lp-store-app_store-hero');
    link.addEventListener('click', (e) => e.preventDefault()); // jsdom can't navigate
    fireEvent.click(link);

    const clicked = track.mock.calls.map((c) => c[0]).find((p) => p.name === 'Ad Landing Store Clicked');
    expect(clicked.properties).toMatchObject({ campaign: 'chatgpt_newyear', store: 'app_store', placement: 'hero', has_oppref: true, chatgpt_tagged: true });
    const tap = queued().find((args) => args[1] === 'lead_created');
    expect(tap?.[2]).toEqual({ type: 'customer_action' });
    expect(tap?.[3]).toEqual({ event_id: expect.any(String) });
  });

  it('a Google Play tap is tracked but is not a pixel conversion', () => {
    vi.stubEnv('NEXT_PUBLIC_OPENAI_ADS_PIXEL_ID', 'px_test');
    setConsent(true);
    render(
      <>
        <AdLandingTracker page="food_log" pageName="Photo food log landing" tagged={false} />
        <LandingStoreLink page="food_log" tagged={false} store="play_store" placement="hero" href="https://play.google.com/store/apps/details?id=x">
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

describe('Ad Landing View (Vercel Web Analytics): analytics consent only', () => {
  const SECRET_URL =
    '/new-year?utm_source=chatgpt&utm_medium=cpc&utm_campaign=chatgpt_newyear&utm_content=jane%40example.com&oppref=gAAAAAbSECRET&gclid=GCLID123';
  const onlyViews = () => vercelTrack.mock.calls.filter((c) => c[0] === VERCEL_LANDING_VIEW_EVENT);
  /** Every outbound call carries exactly the campaign token and the tagged decision, nothing else. */
  const expectCleanPayloads = () => {
    for (const [, props] of vercelTrack.mock.calls) expect(Object.keys(props as object).sort()).toEqual(expect.arrayContaining(['campaign', 'tagged']));
    for (const [, props] of onlyViews()) expect(Object.keys(props as object).sort()).toEqual(['campaign', 'tagged']);
    const sent = JSON.stringify(vercelTrack.mock.calls);
    for (const v of ['jane', 'example.com', 'gAAAAAbSECRET', 'GCLID123', 'utm_', 'oppref', 'gclid']) expect(sent).not.toContain(v);
  };
  /** What the cookie banner does: facade first, then the announcement. */
  const choose = (analyticsOn: boolean) =>
    act(() => {
      analyticsConsent = analyticsOn;
      announceConsentChange({ essential: true, analytics: analyticsOn, marketing: false });
    });
  const flush = () => act(async () => void (await vi.advanceTimersByTimeAsync(300)));

  beforeEach(() => {
    window.history.replaceState(null, '', SECRET_URL);
    vi.useFakeTimers();
  });
  afterEach(() => vi.useRealTimers());

  it('denied: nothing is sent (no Vercel event, no Amplitude event)', async () => {
    analyticsConsent = false;
    render(<AdLandingTracker page="new_year" pageName="New Year landing" tagged />);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(vercelTrack).not.toHaveBeenCalled();
    expect(track).not.toHaveBeenCalled();
  });

  it('granted on arrival: one event with only the campaign token and tagged', async () => {
    const { rerender } = render(<AdLandingTracker page="new_year" pageName="New Year landing" tagged />);
    rerender(<AdLandingTracker page="new_year" pageName="New Year landing" tagged />);
    await flush();
    expect(onlyViews()).toEqual([[VERCEL_LANDING_VIEW_EVENT, { campaign: 'chatgpt_newyear', tagged: true }]]);
    expectCleanPayloads();
  });

  it('untagged visit with consent: counted as untagged', async () => {
    window.history.replaceState(null, '', '/photo-food-log');
    render(<AdLandingTracker page="food_log" pageName="Photo landing" tagged={false} />);
    await flush();
    expect(onlyViews()).toEqual([[VERCEL_LANDING_VIEW_EVENT, { campaign: 'chatgpt_photofoodlog', tagged: false }]]);
  });

  it('granted later in the banner: sent once, at that moment', async () => {
    analyticsConsent = false;
    render(<AdLandingTracker page="new_year" pageName="New Year landing" tagged />);
    await flush();
    expect(onlyViews()).toHaveLength(0);
    choose(true);
    await flush();
    choose(true); // a second "accept" does not send again
    await flush();
    expect(onlyViews()).toEqual([[VERCEL_LANDING_VIEW_EVENT, { campaign: 'chatgpt_newyear', tagged: true }]]);
    expectCleanPayloads();
  });

  it('withdrawn before Vercel Analytics is ready: never sent', async () => {
    delete (window as { va?: unknown }).va;
    render(<AdLandingTracker page="new_year" pageName="New Year landing" tagged />);
    choose(false);
    (window as { va?: unknown }).va = () => {};
    await vi.advanceTimersByTimeAsync(10_000);
    expect(vercelTrack).not.toHaveBeenCalled();
  });

  it('withdrawn without a consent event (facade opted out) while waiting: never sent', async () => {
    delete (window as { va?: unknown }).va;
    render(<AdLandingTracker page="new_year" pageName="New Year landing" tagged />);
    analyticsConsent = false;
    (window as { va?: unknown }).va = () => {};
    await vi.advanceTimersByTimeAsync(10_000);
    expect(vercelTrack).not.toHaveBeenCalled();
  });

  it('withdrawn after the event was sent: nothing more on this page, granting again does not resend', async () => {
    render(<AdLandingTracker page="new_year" pageName="New Year landing" tagged />);
    await flush();
    expect(onlyViews()).toHaveLength(1);
    choose(false);
    await flush();
    choose(true);
    await flush();
    expect(onlyViews()).toHaveLength(1);
  });

  it('reload: one event per page view with consent, none after consent was withdrawn', async () => {
    const first = render(<AdLandingTracker page="new_year" pageName="New Year landing" tagged />);
    await flush();
    first.unmount();
    const second = render(<AdLandingTracker page="new_year" pageName="New Year landing" tagged />); // reload, consent kept
    await flush();
    expect(onlyViews()).toHaveLength(2);
    second.unmount();
    analyticsConsent = false; // withdrawn, then reload
    render(<AdLandingTracker page="new_year" pageName="New Year landing" tagged />);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(onlyViews()).toHaveLength(2);
    expectCleanPayloads();
  });

  it('unmount before Vercel Analytics is ready: the pending send is cancelled', async () => {
    delete (window as { va?: unknown }).va;
    const r = render(<AdLandingTracker page="new_year" pageName="New Year landing" tagged />);
    r.unmount();
    (window as { va?: unknown }).va = () => {};
    await vi.advanceTimersByTimeAsync(10_000);
    expect(vercelTrack).not.toHaveBeenCalled();
  });

  it('with consent, waits for Vercel Analytics to set up its queue (its effect runs after ours), then sends once', async () => {
    delete (window as { va?: unknown }).va;
    render(<AdLandingTracker page="new_year" pageName="New Year landing" tagged />);
    expect(vercelTrack).not.toHaveBeenCalled();
    (window as { va?: unknown }).va = () => {};
    await flush();
    await vi.advanceTimersByTimeAsync(2000);
    expect(onlyViews()).toHaveLength(1);
  });

  it('gives up quietly when Vercel Analytics never mounts', async () => {
    delete (window as { va?: unknown }).va;
    render(<AdLandingTracker page="new_year" pageName="New Year landing" tagged />);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(vercelTrack).not.toHaveBeenCalled();
  });

  it('Store Tap is unchanged without analytics consent: still sent, with exactly the original campaign/store/placement', () => {
    vi.useRealTimers();
    analyticsConsent = false;
    render(
      <LandingStoreLink page="new_year" tagged store="app_store" placement="hero" href="https://apps.apple.com/app/apple-store/id6811432467?ct=chatgpt_newyear&mt=8">
        Get
      </LandingStoreLink>
    );
    fireEvent.click(screen.getByRole('link'));
    expect(vercelTrack).toHaveBeenCalledWith('Store Tap', { campaign: 'chatgpt_newyear', store: 'app_store', placement: 'hero' });
    expect(onlyViews()).toHaveLength(0);
  });
});
