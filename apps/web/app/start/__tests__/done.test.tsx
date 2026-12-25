/**
 * /start/done: what became of the checkout (docs/CONVERSION_SPRINT_SPEC.md §5.7, §5.9). The only
 * source is the status route; every sentence is checked against the fields it sent.
 */
import { act, cleanup, render, screen } from '@testing-library/react';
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
  return { useRouter: () => ({}), usePathname: () => '/start/done', useSearchParams: () => new URLSearchParams(), redirect: redirectDouble };
});
vi.mock('next/headers', () => ({ headers: () => Promise.resolve(new Headers()) }));
vi.mock('@/lib/supabase-server', () => ({ createServerSupabase: () => Promise.reject(new Error('not read here')) }));
vi.mock('@/lib/supabase-admin', () => ({ createAdminSupabase: () => ({}) }));
vi.mock('@/lib/supabase', () => ({ supabase: {} }));
vi.mock('@/stores/auth-store', async () => {
  const { create } = await import('zustand');
  return { useAuthStore: create(() => ({ user: { id: 'user-a' }, token: 'tok' })) };
});
vi.mock('@/lib/remote-config', async (original) => {
  const { remoteConfigDouble } = await import('./funnel-test-kit');
  return remoteConfigDouble(await original<typeof RemoteConfigModule>(), h.rc);
});
vi.mock('@/lib/analytics', async (original) => ({
  ...(await original<typeof AnalyticsModule>()),
  analytics: { track: h.track, setUserProperties: vi.fn() },
}));

import { DONE_NONE_ATTEMPTS, DONE_POLL_ATTEMPTS, DONE_POLL_INTERVAL_MS } from '@/components/funnel/DoneStep';
import { memoryStorage } from '@/components/nutrition/__tests__/conversion-test-kit';
import { resetEntitlementsStoreForTests } from '@/hooks/useEntitlements';
import { OPENAI_PIXEL_SRC } from '@/lib/ad-landing/openai-pixel';
import type * as AnalyticsModule from '@/lib/analytics';
import { formatMinor } from '@/lib/config/pricing';
import { dateLabel } from '@/lib/funnel/status';
import type * as RemoteConfigModule from '@/lib/remote-config';

import StartDonePage from '../done/page';

import {
  callsTo,
  consentsBody,
  cookieConsent,
  entitlementsOf,
  envelope,
  fakeServer,
  fetchOver,
  formFields,
  FUNNEL_ON,
  json,
  links,
  pixelCalls,
  pixelScripts,
  resetPixel,
  restoreLocation,
  stubLocation,
  type FakeServer,
} from './funnel-test-kit';

const STATUS = '/api/billing/checkout/status';
const SESSION = 'cs_test_a1B2c3D4e5F6';
const AMOUNT = 4321;
const TRIAL_ENDS = '2027-01-07T15:00:00.000Z';
const TRIAL = { state: 'trial_started', plan: 'annual', interval: 'year', currency: 'usd', trialEndsAt: TRIAL_ENDS, firstChargeAt: TRIAL_ENDS, firstAmount: AMOUNT, renewAmount: AMOUNT };

let server: FakeServer;
let fetchMock: ReturnType<typeof fetchOver>;
let nav: ReturnType<typeof stubLocation>;
let status: () => Response;
let consent: boolean | null;

const flush = (ms = 0) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
async function open(search = `?session_id=${SESSION}`) {
  nav = stubLocation('/start/done', search);
  render(await StartDonePage({ searchParams: Promise.resolve({}) }));
  await flush(10);
}
/** Until the page has stopped asking. */
const runOut = () => flush((DONE_POLL_ATTEMPTS + 2) * DONE_POLL_INTERVAL_MS);
const view = () => screen.getByTestId('done-view').getAttribute('data-state');
const title = () => screen.getByTestId('done-title').textContent;
const body = () => screen.getByTestId('done-body').textContent;
const returned = () =>
  h.track.mock.calls.map(([e]) => e as { name: string; properties: Record<string, unknown> }).filter((e) => e.name === 'Web Funnel Checkout Returned').map((e) => e.properties);

beforeEach(() => {
  vi.useFakeTimers();
  resetEntitlementsStoreForTests();
  h.rc.values = { ...FUNNEL_ON };
  h.track.mockClear();
  window.sessionStorage.clear();
  cookieConsent(null);
  resetPixel(OPENAI_PIXEL_SRC);
  consent = null;
  status = () => json(200, TRIAL);
  server = fakeServer();
  server.entitlements = () => envelope(entitlementsOf({ tier: 'premium' }));
  server.routes['/api/consents'] = () => json(200, consentsBody(consent));
  server.routes[STATUS] = () => status();
  fetchMock = fetchOver(server);
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('localStorage', memoryStorage());
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  restoreLocation();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  cookieConsent(null);
});

describe('the strict states', () => {
  it('trial_started: end date, first charge and its date, all from the route', async () => {
    await open();
    const date = dateLabel(TRIAL_ENDS);
    expect(view()).toBe('trial_started');
    expect(title()).toBe('Your free trial has started');
    expect(body()).toBe(`Pro is on until ${date}. Your card will be charged ${formatMinor(AMOUNT, 'usd')} on ${date} unless you cancel first. Manage or cancel anytime in Settings, Billing.`);
    expect(callsTo(fetchMock, STATUS)[0][0]).toBe(`${STATUS}?session_id=${SESSION}`);
  });

  it('trial_started without an amount: the neutral sentence, and never another amount', async () => {
    status = () => json(200, { state: 'trial_started', plan: 'annual', interval: 'year', currency: 'usd', trialEndsAt: TRIAL_ENDS, renewAmount: AMOUNT });
    await open();
    expect(body()).toBe('Pro is on for this account. Your first charge date and amount are in Settings, Billing.');
  });

  it('active: charged today, renews at the renewal amount', async () => {
    status = () => json(200, { state: 'active', plan: 'monthly', interval: 'month', currency: 'usd', firstChargeAt: new Date().toISOString(), firstAmount: 321, renewAmount: 876 });
    await open();
    expect(title()).toBe('FitCircle Pro is active');
    expect(body()).toBe(`You were charged ${formatMinor(321, 'usd')} today. It renews at ${formatMinor(876, 'usd')} every month until you cancel.`);
    expect(document.body.textContent).not.toMatch(/trial/i);
  });

  it('failed: not charged, try again or the free plan', async () => {
    status = () => json(200, { state: 'failed' });
    server.entitlements = () => envelope(entitlementsOf());
    await open();
    expect(view()).toBe('failed');
    expect(title()).toBe('Your plan was not started');
    expect(body()).toBe('You were not charged. You can try again or continue with the free plan.');
    expect(screen.getByTestId('done-try-again').getAttribute('href')).toBe('/start/checkout');
    expect(screen.getByTestId('done-free').getAttribute('href')).toBe('/welcome/app?next=%2Fonboarding');
  });

  it('processing: asked 15 times, 2 s apart, then "still confirming" with no promise of an email', async () => {
    status = () => json(200, { state: 'processing' });
    server.entitlements = () => envelope(entitlementsOf());
    await open();
    expect(view()).toBe('confirming');
    await flush(DONE_POLL_INTERVAL_MS * (DONE_POLL_ATTEMPTS - 1));
    expect(callsTo(fetchMock, STATUS)).toHaveLength(15);
    expect(view()).toBe('confirming');
    await runOut();
    expect(callsTo(fetchMock, STATUS)).toHaveLength(15);
    expect(title()).toBe('We are still confirming your plan');
    expect(body()).toBe('This can take a minute. You can leave this page. Your plan will show in Settings, Billing as soon as it is confirmed.');
    expect(document.body.textContent).not.toMatch(/not charged|e-?mail/i);
    expect(returned()).toEqual([{ state: 'processing' }]);
  });

  it('a premium account never turns processing into a success', async () => {
    status = () => json(200, { state: 'processing' });
    await open();
    await runOut();
    expect(view()).toBe('processing');
  });

  it.each([
    ['a server error', () => json(500, { error: 'x' })],
    ['an unknown state', () => json(200, { state: 'paid' })],
  ])('%s is "not known yet", never a failure', async (_what, answer) => {
    status = answer;
    await open();
    expect(view()).toBe('confirming');
    await runOut();
    expect(view()).toBe('processing');
  });

  it('the webhook is late: the page changes when the route does', async () => {
    let done = false;
    status = () => json(200, done ? TRIAL : { state: 'processing' });
    await open();
    expect(view()).toBe('confirming');
    done = true;
    await flush(DONE_POLL_INTERVAL_MS);
    expect(view()).toBe('trial_started');
    expect(returned()).toEqual([{ state: 'trial_started' }]);
  });

  it('a session this account has no checkout for: back to the plan choice at once', async () => {
    status = () => json(404, { error: 'SESSION_NOT_FOUND' });
    await open();
    expect(nav.replace).toHaveBeenCalledWith('/start/checkout');
    expect(returned()).toEqual([]);
  });

  it('no session id, and the checkout completes while the page waits: the trial shows, never the plans', async () => {
    let done = false;
    status = () => json(200, done ? TRIAL : { state: 'none' });
    await open('');
    expect(nav.replace).not.toHaveBeenCalled();
    done = true;
    await flush(DONE_POLL_INTERVAL_MS);
    expect(view()).toBe('trial_started');
    expect(nav.replace).not.toHaveBeenCalled();
  });

  it('no session id and no recent checkout after a few tries: back to the plan choice', async () => {
    status = () => json(200, { state: 'none' });
    await open('');
    expect(nav.replace).not.toHaveBeenCalled();
    await flush(DONE_NONE_ATTEMPTS * DONE_POLL_INTERVAL_MS);
    expect(nav.replace).toHaveBeenCalledWith('/start/checkout');
    expect(returned()).toEqual([]);
  });
});

describe('the page', () => {
  it('takes the session id out of the address and still knows it after a reload', async () => {
    const replaceState = vi.spyOn(window.history, 'replaceState');
    await open();
    expect(replaceState).toHaveBeenCalledWith(null, '', '/start/done');
    cleanup();
    resetEntitlementsStoreForTests();
    fetchMock.mockClear();
    await open('');
    expect(callsTo(fetchMock, STATUS)[0][0]).toBe(`${STATUS}?session_id=${SESSION}`);
    // The return is counted once per session.
    expect(returned()).toEqual([{ state: 'trial_started' }]);
    replaceState.mockRestore();
  });

  it('"Get the app" follows the next rule; no form field; the plan sentence is kept out of replay', async () => {
    consent = true;
    await open();
    expect(screen.getByTestId('done-get-app').textContent).toBe('Get the app');
    expect(links()).toEqual(['/', '/welcome/app?next=%2Fdashboard', '/settings/billing']);
    expect(formFields()).toHaveLength(0);
    expect(screen.getByTestId('done-body').className).toContain('amp-block');
  });

  it('analytics carry the state only: no amount, plan or session id', async () => {
    await open();
    expect(h.track.mock.calls.map(([e]) => (e as { properties: unknown }).properties)).toEqual([{ step: 'done', tagged: false }, { state: 'trial_started' }]);
  });
});

describe('the trial pixel', () => {
  const measures = () => pixelCalls().filter((c) => c[0] === 'measure');
  beforeEach(() => {
    vi.stubEnv('NEXT_PUBLIC_OPENAI_ADS_PIXEL_ID', 'px_test');
    vi.stubEnv('NEXT_PUBLIC_OPENAI_TRIAL_EVENT', 'trial_started');
    cookieConsent({ analytics: true, marketing: true });
  });

  it('fires once for the session, across a reload', async () => {
    await open();
    expect(measures()).toEqual([['measure', 'trial_started', { type: 'customer_action' }, { event_id: expect.any(String) as string }]]);
    cleanup();
    resetPixel(OPENAI_PIXEL_SRC);
    resetEntitlementsStoreForTests();
    await open('');
    expect(view()).toBe('trial_started');
    expect(pixelScripts(OPENAI_PIXEL_SRC)).toHaveLength(0);
  });

  it.each([
    ['NEXT_PUBLIC_OPENAI_TRIAL_EVENT is unset', () => void vi.stubEnv('NEXT_PUBLIC_OPENAI_TRIAL_EVENT', '')],
    ['marketing consent is missing', () => cookieConsent({ analytics: true, marketing: false })],
    ['the checkout failed', () => void (status = () => json(200, { state: 'failed' }))],
    ['the checkout is still processing', () => void (status = () => json(200, { state: 'processing' }))],
  ])('is not loaded when %s', async (_why, arrange) => {
    arrange();
    await open();
    await runOut();
    expect(pixelScripts(OPENAI_PIXEL_SRC)).toHaveLength(0);
    expect(pixelCalls()).toEqual([]);
  });
});
