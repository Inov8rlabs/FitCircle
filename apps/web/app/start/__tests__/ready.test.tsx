/**
 * /start/ready: the field-free page right after a funnel sign-up (docs/CONVERSION_SPRINT_SPEC.md
 * §5.4, §5.9). The registration conversion is reported here exactly once, whether or not the
 * person later reaches /welcome/app, and only with marketing consent.
 */
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  rc: { values: {} as Record<string, unknown>, calls: [] as Array<{ key: string; ctx: unknown }> },
  track: vi.fn(),
}));

vi.mock('next/image', () => ({
  // eslint-disable-next-line @next/next/no-img-element
  default: (p: Record<string, unknown>) => <img src={String(p.src)} alt={String(p.alt ?? '')} />,
}));
vi.mock('next/navigation', async () => {
  const { redirectDouble } = await import('./funnel-test-kit');
  return { useRouter: () => ({}), usePathname: () => '/start/ready', useSearchParams: () => new URLSearchParams(), redirect: redirectDouble };
});
vi.mock('next/headers', () => ({ headers: () => Promise.resolve(new Headers()) }));
vi.mock('@vercel/analytics', () => ({ track: vi.fn() }));
vi.mock('@/lib/supabase-server', () => ({ createServerSupabase: () => Promise.reject(new Error('not read here')) }));
vi.mock('@/lib/supabase-admin', () => ({ createAdminSupabase: () => ({}) }));
vi.mock('@/lib/remote-config', async (original) => {
  const { remoteConfigDouble } = await import('./funnel-test-kit');
  return remoteConfigDouble(await original<typeof RemoteConfigModule>(), h.rc);
});
vi.mock('@/lib/analytics', async (original) => ({
  ...(await original<typeof AnalyticsModule>()),
  analytics: { track: h.track, setUserProperties: vi.fn() },
}));

import { LandingRegistrationPixel } from '@/components/ad-landing/LandingRegistrationPixel';
import { reportLandingSignup } from '@/components/ad-landing/report-landing-signup';
import { OPENAI_PIXEL_SRC } from '@/lib/ad-landing/openai-pixel';
import { SIGNUP_HANDOFF_KEY } from '@/lib/ad-landing/signup-handoff';
import type * as AnalyticsModule from '@/lib/analytics';
import type * as RemoteConfigModule from '@/lib/remote-config';

import StartReadyPage from '../ready/page';

import { cookieConsent, formFields, FUNNEL_ON, links, pixelCalls, pixelScripts, resetPixel } from './funnel-test-kit';

const renderReady = async () => render(await StartReadyPage({ searchParams: Promise.resolve({}) }));
const registrations = () => pixelCalls().filter((c) => c[0] === 'measure' && c[1] === 'registration_completed');

beforeEach(() => {
  h.rc.values = { ...FUNNEL_ON };
  h.track.mockClear();
  window.sessionStorage.clear();
  cookieConsent(null);
  resetPixel(OPENAI_PIXEL_SRC);
  vi.stubEnv('NEXT_PUBLIC_OPENAI_ADS_PIXEL_ID', 'px_test');
});
afterEach(() => {
  vi.unstubAllEnvs();
  cookieConsent(null);
});

describe('/start/ready', () => {
  it('says the account is ready, does not say anything was saved, and has no form field', async () => {
    await renderReady();
    expect(screen.getByTestId('ready-title').textContent).toBe('Your account is ready');
    expect(document.body.textContent).toContain('One more step and your 21-day Blueprint is set.');
    expect(document.body.textContent).not.toMatch(/\bsaved\b/i);
    expect(formFields()).toHaveLength(0);
    expect(screen.queryAllByRole('button')).toHaveLength(0);
  });

  it('leaves by a plain anchor to /start/finish: the click is not taken over by the page', async () => {
    await renderReady();
    const go = screen.getByTestId('ready-continue');
    expect(go.tagName).toBe('A');
    expect(go.getAttribute('href')).toBe('/start/finish');
    expect(go.textContent).toBe('Continue');
    expect(links()).toEqual(['/', '/start/finish']);
    // next/link and router handlers call preventDefault; a plain anchor does not.
    for (const anchor of Array.from(document.querySelectorAll('a'))) {
      let prevented = true;
      const probe = (e: Event) => {
        prevented = e.defaultPrevented;
        e.preventDefault(); // jsdom cannot navigate
      };
      window.addEventListener('click', probe, { once: true });
      anchor.click();
      expect(prevented).toBe(false);
    }
  });

  it('reports the registration once for a sign-up from a landing page, and not again on /welcome/app', async () => {
    cookieConsent({ analytics: false, marketing: true });
    expect(reportLandingSignup('food_log', true).handoff).toBe(true); // what /register does
    expect(pixelScripts(OPENAI_PIXEL_SRC)).toHaveLength(0);

    await renderReady();
    expect(pixelScripts(OPENAI_PIXEL_SRC)).toHaveLength(1);
    expect(registrations()).toEqual([['measure', 'registration_completed', { type: 'customer_action' }, { event_id: expect.any(String) as string }]]);
    expect(window.sessionStorage.getItem(SIGNUP_HANDOFF_KEY)).toBeNull();

    // A full page load later: /welcome/app mounts the same component.
    cleanup();
    resetPixel(OPENAI_PIXEL_SRC);
    render(<LandingRegistrationPixel />);
    expect(registrations()).toHaveLength(0);
    expect(pixelScripts(OPENAI_PIXEL_SRC)).toHaveLength(0);

    // And a reload of /start/ready reports nothing either.
    cleanup();
    await renderReady();
    expect(registrations()).toHaveLength(0);
  });

  it('without marketing consent no pixel is loaded and the note is used up', async () => {
    cookieConsent({ analytics: true, marketing: false });
    window.sessionStorage.setItem(SIGNUP_HANDOFF_KEY, JSON.stringify({ page: 'food_log', at: Date.now() }));
    await renderReady();
    expect(pixelScripts(OPENAI_PIXEL_SRC)).toHaveLength(0);
    expect(window.sessionStorage.getItem(SIGNUP_HANDOFF_KEY)).toBeNull();
  });

  it('a funnel sign-up that did not start on a landing page loads no pixel', async () => {
    cookieConsent({ analytics: true, marketing: true });
    await renderReady();
    expect(pixelScripts(OPENAI_PIXEL_SRC)).toHaveLength(0);
  });

  it('reports the step', async () => {
    await renderReady();
    expect(h.track.mock.calls.map(([e]) => e as unknown)).toEqual([expect.objectContaining({ name: 'Web Funnel Step Viewed', properties: { step: 'ready', tagged: false } })]);
  });
});
