/**
 * Ad landing "Start free" → web sign-up → /welcome/app (docs/CHATGPT_ADS_WEB_SIGNUP.md).
 *  - The tap and the sign-up are counted only with analytics consent, as categories only.
 *  - OpenAI's registration_completed is sent only with marketing consent, only on /welcome/app,
 *    once (the one-shot sessionStorage note), and never without the note.
 */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const vercelTrack = vi.fn();
vi.mock('@vercel/analytics', () => ({ track: (...a: unknown[]) => vercelTrack(...a) }));
const track = vi.fn();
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

import { OPENAI_PIXEL_SRC } from '@/lib/ad-landing/openai-pixel';
import { SIGNUP_HANDOFF_KEY } from '@/lib/ad-landing/signup-handoff';
import type * as AnalyticsModule from '@/lib/analytics';
import { announceConsentChange } from '@/lib/analytics';

import { LandingRegistrationPixel } from '../LandingRegistrationPixel';
import { LandingSignupLink, VERCEL_SIGNUP_TAP_EVENT } from '../LandingSignupLink';
import { reportLandingSignup, VERCEL_LANDING_SIGNUP_EVENT } from '../report-landing-signup';

type W = Window & { oaiq?: { q?: ArrayLike<unknown>[] } };
const pixelScripts = () => document.querySelectorAll(`script[src="${OPENAI_PIXEL_SRC}"]`);
const queued = () => ((window as W).oaiq?.q ?? []).map((args) => Array.from(args));
const registrations = () => queued().filter((a) => a[0] === 'measure' && a[1] === 'registration_completed');

function consent({ analytics, marketing }: { analytics: boolean; marketing: boolean }) {
  document.cookie = `fc_consent=${encodeURIComponent(JSON.stringify({ essential: true, analytics, marketing }))};path=/`;
  facadeConsent = analytics;
}
function noConsentCookie() {
  document.cookie = 'fc_consent=;max-age=0;path=/';
  facadeConsent = false;
}

beforeEach(() => {
  vercelTrack.mockClear();
  track.mockClear();
  sessionStorage.clear();
  noConsentCookie();
  delete (window as W).oaiq;
  pixelScripts().forEach((s) => s.remove());
  window.history.replaceState(null, '', '/photo-food-log');
});
afterEach(() => {
  vi.unstubAllEnvs();
  noConsentCookie();
});

describe('LandingSignupLink ("Start free")', () => {
  const click = (el: HTMLElement) => {
    el.addEventListener('click', (e) => e.preventDefault()); // jsdom can't navigate
    fireEvent.click(el);
  };

  it('is a plain link to /register with the page key (and lpt=1 for a tagged visit)', () => {
    render(
      <>
        <LandingSignupLink page="food_log" tagged placement="hero">
          Start free
        </LandingSignupLink>
        <LandingSignupLink page="food_log" tagged={false} placement="final">
          Start free
        </LandingSignupLink>
      </>
    );
    expect(screen.getByTestId('lp-signup-hero')).toHaveAttribute('href', '/register?lp=food_log&lpt=1');
    expect(screen.getByTestId('lp-signup-final')).toHaveAttribute('href', '/register?lp=food_log');
  });

  it('denied / no choice: the link works and nothing is sent', () => {
    render(
      <LandingSignupLink page="food_log" tagged placement="hero">
        Start free
      </LandingSignupLink>
    );
    click(screen.getByTestId('lp-signup-hero'));
    consent({ analytics: false, marketing: true });
    click(screen.getByTestId('lp-signup-hero'));
    expect(vercelTrack).not.toHaveBeenCalled();
    expect(track).not.toHaveBeenCalled();
  });

  it('granted: one Signup Tap (campaign, placement, tagged) and one Amplitude event with categories only', () => {
    window.history.replaceState(null, '', '/photo-food-log?utm_source=jane%40example.com&utm_medium=cpc&utm_campaign=chatgpt_photofoodlog&utm_content=ad_77&oppref=gAAAsecret');
    consent({ analytics: true, marketing: false });
    render(
      <LandingSignupLink page="food_log" tagged placement="sticky">
        Start free
      </LandingSignupLink>
    );
    click(screen.getByTestId('lp-signup-sticky'));
    expect(vercelTrack).toHaveBeenCalledTimes(1);
    expect(vercelTrack).toHaveBeenCalledWith(VERCEL_SIGNUP_TAP_EVENT, { campaign: 'chatgpt_photofoodlog', placement: 'sticky', tagged: true });
    expect(track).toHaveBeenCalledTimes(1);
    const payload = track.mock.calls[0][0];
    expect(payload.name).toBe('Ad Landing Signup Clicked');
    expect(payload.properties).toEqual({
      campaign: 'chatgpt_photofoodlog',
      landing_page: 'food_log',
      placement: 'sticky',
      chatgpt_tagged: true,
      has_oppref: true,
      utm_source_class: 'other',
      utm_medium_class: 'cpc',
      utm_campaign_class: 'chatgpt_photofoodlog',
      device_platform: 'desktop',
    });
    const sent = JSON.stringify([vercelTrack.mock.calls, track.mock.calls]);
    for (const raw of ['jane', 'example.com', 'gAAAsecret', 'ad_77']) expect(sent).not.toContain(raw);
  });

  it('withdrawn on the page: nothing more is sent', () => {
    consent({ analytics: true, marketing: false });
    render(
      <LandingSignupLink page="food_log" tagged={false} placement="hero">
        Start free
      </LandingSignupLink>
    );
    consent({ analytics: false, marketing: false });
    act(() => announceConsentChange({ essential: true, analytics: false, marketing: false }));
    click(screen.getByTestId('lp-signup-hero'));
    expect(vercelTrack).not.toHaveBeenCalled();
    expect(track).not.toHaveBeenCalled();
  });
});

describe('reportLandingSignup (after a successful sign-up)', () => {
  it.each([
    { analytics: false, marketing: false, handoff: false, counted: false },
    { analytics: false, marketing: true, handoff: true, counted: false },
    { analytics: true, marketing: false, handoff: false, counted: true },
    { analytics: true, marketing: true, handoff: true, counted: true },
  ])('analytics=$analytics marketing=$marketing → handoff=$handoff, counted=$counted', ({ analytics, marketing, handoff, counted }) => {
    consent({ analytics, marketing });
    expect(reportLandingSignup('new_year', true)).toEqual({ handoff, counted });
    expect(sessionStorage.getItem(SIGNUP_HANDOFF_KEY) !== null).toBe(handoff);
    if (counted) expect(vercelTrack).toHaveBeenCalledWith(VERCEL_LANDING_SIGNUP_EVENT, { campaign: 'chatgpt_newyear', tagged: true });
    else expect(vercelTrack).not.toHaveBeenCalled();
    // Never the pixel on the sign-up page itself.
    expect(pixelScripts()).toHaveLength(0);
  });
});

describe('LandingRegistrationPixel (/welcome/app)', () => {
  function signedUpFromLanding() {
    sessionStorage.setItem(SIGNUP_HANDOFF_KEY, JSON.stringify({ page: 'food_log', at: Date.now() }));
  }

  it('no note (an ordinary sign-up, or a reload): no pixel', () => {
    vi.stubEnv('NEXT_PUBLIC_OPENAI_ADS_PIXEL_ID', 'px_test');
    consent({ analytics: true, marketing: true });
    render(<LandingRegistrationPixel />);
    expect(pixelScripts()).toHaveLength(0);
  });

  it('note but marketing consent withdrawn since: no pixel, and the note is used up', () => {
    vi.stubEnv('NEXT_PUBLIC_OPENAI_ADS_PIXEL_ID', 'px_test');
    signedUpFromLanding();
    consent({ analytics: true, marketing: false });
    render(<LandingRegistrationPixel />);
    expect(pixelScripts()).toHaveLength(0);
    expect(sessionStorage.getItem(SIGNUP_HANDOFF_KEY)).toBeNull();
  });

  it('note, marketing consent, but no pixel id configured: nothing loaded', () => {
    vi.stubEnv('NEXT_PUBLIC_OPENAI_ADS_PIXEL_ID', '');
    signedUpFromLanding();
    consent({ analytics: false, marketing: true });
    render(<LandingRegistrationPixel />);
    expect(pixelScripts()).toHaveLength(0);
  });

  it('note + marketing consent: loads the pixel and sends registration_completed once; a reload sends nothing', () => {
    vi.stubEnv('NEXT_PUBLIC_OPENAI_ADS_PIXEL_ID', 'px_test');
    signedUpFromLanding();
    consent({ analytics: false, marketing: true });
    const first = render(<LandingRegistrationPixel />);
    expect(pixelScripts()).toHaveLength(1);
    expect(queued()).toContainEqual(['init', { pixelId: 'px_test' }]);
    expect(registrations()).toEqual([['measure', 'registration_completed', { type: 'customer_action' }, { event_id: expect.any(String) }]]);
    expect(sessionStorage.getItem(SIGNUP_HANDOFF_KEY)).toBeNull();
    // Only the standard event: no page view, no store tap, nothing about the person.
    expect(queued().filter((a) => a[0] === 'measure')).toHaveLength(1);

    first.unmount();
    render(<LandingRegistrationPixel />); // reload
    expect(registrations()).toHaveLength(1);
  });

  it('withdrawing marketing consent on the page stops the pixel', () => {
    vi.stubEnv('NEXT_PUBLIC_OPENAI_ADS_PIXEL_ID', 'px_test');
    signedUpFromLanding();
    consent({ analytics: false, marketing: true });
    render(<LandingRegistrationPixel />);
    consent({ analytics: false, marketing: false });
    act(() => announceConsentChange({ essential: true, analytics: false, marketing: false }));
    expect(queued().at(-1)).toEqual(['consent', false]);
  });
});
