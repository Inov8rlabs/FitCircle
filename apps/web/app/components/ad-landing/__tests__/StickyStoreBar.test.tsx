import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as AnalyticsModule from '@/lib/analytics';

vi.mock('next/image', () => ({
  // eslint-disable-next-line @next/next/no-img-element
  default: (p: Record<string, unknown>) => <img src={String(p.src)} alt={String(p.alt ?? '')} />,
}));
const vercelTrack = vi.fn();
vi.mock('@vercel/analytics', () => ({ track: (...a: unknown[]) => vercelTrack(...a) }));
const track = vi.fn();
vi.mock('@/lib/analytics', async (importOriginal) => {
  const actual = await importOriginal<typeof AnalyticsModule>();
  return { ...actual, analytics: { track: (...a: unknown[]) => track(...a), hasConsent: false } };
});

import { LandingSignupLink, VERCEL_SIGNUP_TAP_EVENT } from '../LandingSignupLink';
import { LandingStoreLink, VERCEL_STORE_TAP_EVENT } from '../LandingStoreLink';
import { IN_FLOW_CTA_IDS, StickyStoreBar } from '../StickyStoreBar';

type IOCallback = (entries: Array<{ target: Element; isIntersecting: boolean }>) => void;
let ioCallback: IOCallback | null = null;
class FakeIO {
  constructor(cb: IOCallback) {
    ioCallback = cb;
  }
  observe() {}
  disconnect() {}
}

/** The untagged fallbacks the server renders; with no analytics consent (these tests) they stay the href. */
const HREF = 'https://apps.apple.com/app/id6811432467';
const PLAY = 'https://play.google.com/store/apps/details?id=com.inov8rlabs.apps.fitcircle';

function Page({ platform = 'ios' }: { platform?: 'ios' | 'android' | 'desktop' }) {
  return (
    <>
      <LandingSignupLink page="new_year" tagged placement="hero">
        hero
      </LandingSignupLink>
      <LandingStoreLink page="new_year" tagged store="app_store" placement="hero" href={HREF}>
        hero store
      </LandingStoreLink>
      <LandingSignupLink page="new_year" tagged placement="final">
        final
      </LandingSignupLink>
      <StickyStoreBar page="new_year" tagged platform={platform} appStore={HREF} play={PLAY} />
    </>
  );
}

const bar = () => screen.getByTestId('lp-sticky-store-bar');
const cta = (p: 'hero' | 'final') => screen.getByTestId(`lp-signup-${p}`);
const report = (hero: boolean, final: boolean) =>
  act(() => ioCallback!([{ target: cta('hero'), isIntersecting: hero }, { target: cta('final'), isIntersecting: final }]));

beforeEach(() => {
  vercelTrack.mockClear();
  track.mockClear();
  ioCallback = null;
  vi.stubGlobal('IntersectionObserver', FakeIO);
  document.cookie = 'fc_consent=;max-age=0;path=/';
  window.history.replaceState(null, '', '/new-year');
});
afterEach(() => vi.unstubAllGlobals());

describe('StickyStoreBar', () => {
  it('watches the in-flow "Start free" buttons', () => {
    expect(IN_FLOW_CTA_IDS).toEqual(['lp-signup-hero', 'lp-signup-final']);
  });

  it('is hidden and inert while an in-flow "Start free" button is on screen', () => {
    render(<Page />);
    expect(bar().dataset.visible).toBe('false');
    expect(bar()).toHaveAttribute('inert');
    report(true, false);
    expect(bar().dataset.visible).toBe('false');
    report(false, true);
    expect(bar().dataset.visible).toBe('false');
  });

  it('appears once both in-flow buttons are off screen, and hides again when one returns', () => {
    render(<Page />);
    report(false, false);
    expect(bar().dataset.visible).toBe('true');
    expect(bar()).not.toHaveAttribute('inert');
    report(false, true);
    expect(bar().dataset.visible).toBe('false');
  });

  it('without analytics consent links to the untagged App Store URL and reports placement "sticky"', () => {
    render(<Page />);
    report(false, false);
    const link = screen.getByTestId('lp-store-app_store-sticky');
    expect(link).toHaveAttribute('href', HREF);
    link.addEventListener('click', (e) => e.preventDefault());
    fireEvent.click(link);
    expect(vercelTrack).toHaveBeenCalledWith(VERCEL_STORE_TAP_EVENT, { campaign: 'chatgpt_newyear', store: 'app_store', placement: 'sticky' });
  });

  it('has "Start free" to /register?lp=…, sending nothing without analytics consent', () => {
    render(<Page />);
    report(false, false);
    const link = screen.getByTestId('lp-signup-sticky');
    expect(link).toHaveAttribute('href', '/register?lp=new_year&lpt=1');
    link.addEventListener('click', (e) => e.preventDefault());
    fireEvent.click(link);
    expect(vercelTrack).not.toHaveBeenCalledWith(VERCEL_SIGNUP_TAP_EVENT, expect.anything());
    expect(track).not.toHaveBeenCalled();
  });

  it('on Android the store button is Google Play', () => {
    render(<Page platform="android" />);
    expect(screen.getByTestId('lp-store-play_store-sticky')).toHaveAttribute('href', PLAY);
    expect(screen.queryByTestId('lp-store-app_store-sticky')).toBeNull();
  });

  it('sits above the cookie banner via --fc-consent-h', () => {
    render(<Page />);
    expect(bar().style.bottom).toContain('var(--fc-consent-h');
  });
});

describe('LandingStoreLink cookie-free tap count', () => {
  it('sends Store Tap to Vercel Web Analytics with no consent cookie at all, with exactly the original campaign/store/placement (no tagged)', () => {
    render(<Page />);
    const link = screen.getByTestId('lp-store-app_store-hero');
    link.addEventListener('click', (e) => e.preventDefault());
    fireEvent.click(link);
    expect(vercelTrack).toHaveBeenCalledTimes(1);
    const [name, props] = vercelTrack.mock.calls[0];
    expect(name).toBe('Store Tap');
    expect(props).toEqual({ campaign: 'chatgpt_newyear', store: 'app_store', placement: 'hero' });
  });

  it('never puts a query value into the Store Tap, even with identifier-like UTMs on the page', () => {
    window.history.replaceState(null, '', '/new-year?utm_source=jane%40example.com&utm_campaign=chatgpt_newyear&oppref=gAAAsecret');
    render(<Page />);
    const link = screen.getByTestId('lp-store-app_store-hero');
    link.addEventListener('click', (e) => e.preventDefault());
    fireEvent.click(link);
    const json = JSON.stringify(vercelTrack.mock.calls[0]);
    expect(json).not.toContain('jane');
    expect(json).not.toContain('gAAAsecret');
  });
});
