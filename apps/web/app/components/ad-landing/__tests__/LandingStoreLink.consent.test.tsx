/**
 * The campaign store link (App Store `pt` + `ct`, Play `utm_source=chatgpt`) is attribution: it may
 * be in the anchor's href only for a ChatGPT-tagged visit while analytics consent is granted.
 * Server render, before consent, after denial and after withdrawal: the untagged link. Every way of
 * using the link re-checks consent first. Store Tap (Vercel, cookie-free) is unchanged.
 */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as AnalyticsModule from '@/lib/analytics';

const vercelTrack = vi.fn();
vi.mock('@vercel/analytics', () => ({ track: (...a: unknown[]) => vercelTrack(...a) }));
const track = vi.fn();
/** Analytics consent as this page's facade reports it. */
let facadeConsent = false;
vi.mock('@/lib/analytics', async (importOriginal) => {
  const actual = await importOriginal<typeof AnalyticsModule>();
  return {
    ...actual,
    analytics: {
      track: (...a: unknown[]) => track(...a),
      get hasConsent() {
        return facadeConsent;
      },
    },
  };
});

import { announceConsentChange } from '@/lib/analytics';

import { LandingStoreLink, VERCEL_STORE_TAP_EVENT } from '../LandingStoreLink';

const UNTAGGED = 'https://apps.apple.com/app/id6811432467';
const CAMPAIGN = 'https://apps.apple.com/app/apple-store/id6811432467?pt=128939460&ct=chatgpt_newyear&mt=8';
const PLAY_UNTAGGED = 'https://play.google.com/store/apps/details?id=com.inov8rlabs.apps.fitcircle';

function cookie(analytics: boolean | null) {
  document.cookie =
    analytics === null
      ? 'fc_consent=;max-age=0;path=/'
      : `fc_consent=${encodeURIComponent(JSON.stringify({ essential: true, analytics, marketing: false }))};path=/`;
}
/** Grant or withdraw the way the cookie banner does: cookie, then facade, then announce. */
function choose(analytics: boolean) {
  cookie(analytics);
  facadeConsent = analytics;
  act(() => announceConsentChange({ essential: true, analytics, marketing: false }));
}
function Links({ tagged = true }: { tagged?: boolean }) {
  return (
    <>
      <LandingStoreLink page="new_year" tagged={tagged} store="app_store" placement="hero" href={UNTAGGED}>
        App Store
      </LandingStoreLink>
      <LandingStoreLink page="new_year" tagged={tagged} store="play_store" placement="hero" href={PLAY_UNTAGGED}>
        Google Play
      </LandingStoreLink>
    </>
  );
}
const appLink = () => screen.getByTestId('lp-store-app_store-hero');
const playLink = () => screen.getByTestId('lp-store-play_store-hero');
const playUtmSource = () => new URLSearchParams(new URL(playLink().getAttribute('href')!).searchParams.get('referrer') ?? '').get('utm_source');
const stayOnPage = (el: HTMLElement) => el.addEventListener('click', (e) => e.preventDefault());

beforeEach(() => {
  vi.stubEnv('NEXT_PUBLIC_ASC_PROVIDER_TOKEN', '128939460');
  vercelTrack.mockClear();
  track.mockClear();
  facadeConsent = false;
  cookie(null);
  window.history.replaceState(null, '', '/new-year?utm_source=chatgpt&utm_medium=cpc&utm_campaign=chatgpt_newyear');
});
afterEach(() => {
  vi.unstubAllEnvs();
  cookie(null);
});

describe('server render (and JavaScript disabled)', () => {
  it('is untagged even for a tagged visit with analytics consent', () => {
    facadeConsent = true;
    cookie(true);
    const html = renderToString(<Links />);
    expect(html).toContain(`href="${UNTAGGED}"`);
    expect(html).not.toContain('ct=');
    expect(html).not.toContain('pt=');
    expect(html).not.toContain('utm_source%3Dchatgpt');
    expect(html).not.toContain('utm_source=chatgpt');
  });
});

describe('client: the campaign link only while analytics consent is granted', () => {
  it('no choice yet: untagged', () => {
    render(<Links />);
    expect(appLink()).toHaveAttribute('href', UNTAGGED);
    expect(playUtmSource()).not.toBe('chatgpt');
  });

  it('consent already granted: campaign App Store link and ChatGPT Play referrer after mount', () => {
    facadeConsent = true;
    cookie(true);
    render(<Links />);
    expect(appLink()).toHaveAttribute('href', CAMPAIGN);
    expect(playUtmSource()).toBe('chatgpt');
  });

  it('untagged visit with consent: untagged (consent alone never adds a campaign)', () => {
    facadeConsent = true;
    cookie(true);
    render(<Links tagged={false} />);
    expect(appLink()).toHaveAttribute('href', UNTAGGED);
    expect(playUtmSource()).not.toBe('chatgpt');
  });

  it('denied: untagged', () => {
    render(<Links />);
    choose(false);
    expect(appLink()).toHaveAttribute('href', UNTAGGED);
  });

  it('granted later in the banner: switches at that moment', () => {
    render(<Links />);
    expect(appLink()).toHaveAttribute('href', UNTAGGED);
    choose(true);
    expect(appLink()).toHaveAttribute('href', CAMPAIGN);
  });

  it('withdrawn: the href itself reverts at once, before any tap', () => {
    facadeConsent = true;
    cookie(true);
    render(<Links />);
    expect(appLink()).toHaveAttribute('href', CAMPAIGN);
    choose(false);
    expect(appLink()).toHaveAttribute('href', UNTAGGED);
    expect(playUtmSource()).not.toBe('chatgpt');
  });

  it('facade says granted but the stored cookie no longer does (another tab): untagged when the page is focused or shown again', () => {
    facadeConsent = true;
    cookie(true);
    render(<Links />);
    cookie(false);
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    expect(appLink()).toHaveAttribute('href', UNTAGGED);
    cookie(true);
    act(() => {
      window.dispatchEvent(new Event('pageshow'));
    });
    expect(appLink()).toHaveAttribute('href', CAMPAIGN);
  });

  it.each([
    ['click / tap / Enter', 'click', (el: HTMLElement) => fireEvent.click(el)],
    ['middle-click', 'auxclick', (el: HTMLElement) => fireEvent(el, new MouseEvent('auxclick', { bubbles: true, button: 1 }))],
    ['context menu / long-press', 'contextmenu', (el: HTMLElement) => fireEvent.contextMenu(el)],
    ['pointer down', 'pointerdown', (el: HTMLElement) => fireEvent.pointerDown(el)],
    ['keyboard focus', 'focusin', (el: HTMLElement) => fireEvent.focus(el)],
    ['drag', 'dragstart', (el: HTMLElement) => fireEvent.dragStart(el)],
  ])('withdrawn with no event this page saw: %s corrects the href before the browser uses it', (_label, type, use) => {
    facadeConsent = true;
    cookie(true);
    render(<Links />);
    expect(appLink()).toHaveAttribute('href', CAMPAIGN);
    cookie(false); // withdrawn elsewhere; nothing announced here
    const link = appLink();
    // A document listener runs after React's root handler (bubble phase): it sees the href the
    // browser's default action will read. It must fire, or the case fails.
    const seen: Array<string | null> = [];
    const read = () => seen.push(link.getAttribute('href'));
    document.addEventListener(type, read);
    stayOnPage(link);
    act(() => use(link));
    document.removeEventListener(type, read);
    expect(seen).toEqual([UNTAGGED]);
    expect(link).toHaveAttribute('href', UNTAGGED);
  });

  it('a click with consent still granted navigates to the campaign link', () => {
    facadeConsent = true;
    cookie(true);
    render(<Links />);
    const link = appLink();
    let href: string | null = null;
    document.addEventListener('click', () => (href = link.getAttribute('href')), { once: true });
    stayOnPage(link);
    fireEvent.click(link);
    expect(href).toBe(CAMPAIGN);
  });

  it('reload after withdrawal (fresh mount): untagged; after granting again: campaign', () => {
    facadeConsent = true;
    cookie(true);
    const first = render(<Links />);
    choose(false);
    first.unmount();
    render(<Links />);
    expect(appLink()).toHaveAttribute('href', UNTAGGED);
    choose(true);
    expect(appLink()).toHaveAttribute('href', CAMPAIGN);
  });
});

describe('Store Tap: the original event for everyone; `tagged` only with analytics consent', () => {
  const ORIGINAL = { campaign: 'chatgpt_newyear', store: 'app_store', placement: 'hero' };
  const tap = () => {
    const link = appLink();
    stayOnPage(link);
    fireEvent.click(link);
  };

  it.each([
    ['no choice', null, ORIGINAL],
    ['denied', false, ORIGINAL],
    ['granted', true, { ...ORIGINAL, tagged: true }],
  ] as const)('%s: one Store Tap on click with exactly %j; none on middle-click or context menu', (_l, choice, expected) => {
    if (choice !== null) {
      facadeConsent = choice;
      cookie(choice);
    }
    render(<Links />);
    const link = appLink();
    stayOnPage(link);
    fireEvent(link, new MouseEvent('auxclick', { bubbles: true, button: 1 }));
    fireEvent.contextMenu(link);
    expect(vercelTrack).not.toHaveBeenCalled();
    fireEvent.click(link);
    expect(vercelTrack).toHaveBeenCalledTimes(1);
    expect(vercelTrack.mock.calls[0]).toEqual([VERCEL_STORE_TAP_EVENT, expected]);
  });

  it('untagged visit with consent: tagged=false (consent adds the property, not a campaign)', () => {
    facadeConsent = true;
    cookie(true);
    render(<Links tagged={false} />);
    tap();
    expect(vercelTrack.mock.calls[0]).toEqual([VERCEL_STORE_TAP_EVENT, { ...ORIGINAL, tagged: false }]);
  });

  it('granted later in the banner: the next tap carries tagged', () => {
    render(<Links />);
    tap();
    choose(true);
    tap();
    expect(vercelTrack.mock.calls.map((c) => c[1])).toEqual([ORIGINAL, { ...ORIGINAL, tagged: true }]);
  });

  it('withdrawn (announced, or in another tab with nothing announced): the next tap is the original event', () => {
    facadeConsent = true;
    cookie(true);
    render(<Links />);
    tap();
    choose(false);
    tap();
    choose(true);
    cookie(false); // withdrawn elsewhere
    tap();
    expect(vercelTrack.mock.calls.map((c) => c[1])).toEqual([{ ...ORIGINAL, tagged: true }, ORIGINAL, ORIGINAL]);
  });

  it('reload after withdrawal: original event; granted again and reloaded: tagged again', () => {
    facadeConsent = true;
    cookie(true);
    const first = render(<Links />);
    choose(false);
    first.unmount();
    const second = render(<Links />);
    tap();
    second.unmount();
    choose(true);
    render(<Links />);
    tap();
    expect(vercelTrack.mock.calls.map((c) => c[1])).toEqual([ORIGINAL, { ...ORIGINAL, tagged: true }]);
  });

  it('never carries a query value, click id or URL, with or without consent', () => {
    window.history.replaceState(null, '', '/new-year?utm_source=chatgpt&utm_medium=cpc&utm_campaign=chatgpt_newyear&utm_content=jane%40example.com&oppref=gAAAsecret');
    render(<Links />);
    tap();
    choose(true);
    tap();
    const json = JSON.stringify(vercelTrack.mock.calls);
    for (const bad of ['jane', 'example.com', 'gAAAsecret', 'utm_', 'http', '?']) expect(json).not.toContain(bad);
  });
});
