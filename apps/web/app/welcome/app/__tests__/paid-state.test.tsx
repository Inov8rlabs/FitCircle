/**
 * /welcome/app paid state (docs/CONVERSION_SPRINT_SPEC.md §5.7): shown only for a completed web
 * checkout, as GET /api/billing/checkout/status?latest=1 reports it. In every other case the page
 * is exactly as before. The account's email address is never on the page.
 */
import { render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const EMAIL = 'someone@example.test';
const h = vi.hoisted(() => ({
  rc: { values: {} as Record<string, unknown>, calls: [] as Array<{ key: string; ctx: unknown }> },
  track: vi.fn(),
}));

vi.mock('next/image', () => ({
  // eslint-disable-next-line @next/next/no-img-element
  default: (p: Record<string, unknown>) => <img src={String(p.src)} alt={String(p.alt ?? '')} />,
}));
vi.mock('next/headers', () => ({ headers: () => Promise.resolve(new Headers({ 'user-agent': 'Mozilla/5.0 (Windows NT 10.0)' })) }));
vi.mock('@/lib/supabase-server', () => ({ createServerSupabase: () => Promise.reject(new Error('not read here')) }));
vi.mock('@/lib/supabase-admin', () => ({ createAdminSupabase: () => ({}) }));
vi.mock('@/lib/supabase', () => ({ supabase: {} }));
vi.mock('@/stores/auth-store', async () => {
  const { create } = await import('zustand');
  return { useAuthStore: create(() => ({ user: { id: 'user-a', email: 'someone@example.test', name: 'Sam Lee' }, token: 'tok' })) };
});
vi.mock('@/lib/remote-config', async (original) => {
  const { remoteConfigDouble } = await import('../../../start/__tests__/funnel-test-kit');
  return remoteConfigDouble(await original<typeof RemoteConfigModule>(), h.rc);
});
vi.mock('@/lib/analytics', async (original) => ({
  ...(await original<typeof AnalyticsModule>()),
  analytics: { track: h.track, setUserProperties: vi.fn() },
}));

import type * as AnalyticsModule from '@/lib/analytics';
import { formatMinor } from '@/lib/config/pricing';
import { dateLabel } from '@/lib/funnel/status';
import type * as RemoteConfigModule from '@/lib/remote-config';
import { callsTo, commitmentView, envelope, fakeServer, fetchOver, formFields, FUNNEL_ON, json, resolveServerTree, settle, type FakeServer } from '@/start/__tests__/funnel-test-kit';

import WelcomeAppPage from '../page';

const STATUS = '/api/billing/checkout/status';
const COMMITMENT = '/api/mobile/onboarding/commitment';
const TRIAL_ENDS = '2027-01-07T15:00:00.000Z';
const TRIAL = { state: 'trial_started', plan: 'annual', interval: 'year', currency: 'usd', trialEndsAt: TRIAL_ENDS, firstChargeAt: TRIAL_ENDS, firstAmount: 4321, renewAmount: 4321 };

let server: FakeServer;
let fetchMock: ReturnType<typeof fetchOver>;

async function open(query: Record<string, string> = {}) {
  const view = render(<>{await resolveServerTree(await WelcomeAppPage({ searchParams: Promise.resolve(query) }))}</>);
  await settle();
  return view;
}
const heading = () => screen.getByTestId('get-app-title').textContent;
const paidLine = () => screen.getByTestId('welcome-paid-line').textContent;

function expectTodayCopy() {
  expect(heading()).toBe("You're in. Now get the app.");
  expect(document.body.textContent).toContain('Sign in with the same email and everything you set up is already there.');
  expect(screen.queryByTestId('welcome-paid-title')).toBeNull();
  expect(document.body.textContent).not.toMatch(/Pro plan is active|trial/i);
}

beforeEach(() => {
  h.rc.values = { ...FUNNEL_ON };
  window.sessionStorage.clear();
  server = fakeServer();
  server.routes[STATUS] = () => json(200, TRIAL);
  server.routes[COMMITMENT] = () => envelope({ commitment: commitmentView() });
  fetchMock = fetchOver(server);
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  // Whatever the state: no address, no promise of an email, no form field.
  expect(document.body.innerHTML).not.toContain(EMAIL);
  expect(document.body.textContent).not.toMatch(/we(?: will|'ll) e-?mail/i);
  expect(formFields()).toHaveLength(0);
  vi.unstubAllGlobals();
});

describe('when it shows', () => {
  it.each(['trial_started', 'active'])('a completed web checkout (%s)', async (state) => {
    server.routes[STATUS] = () => json(200, { ...TRIAL, state });
    await open();
    expect(callsTo(fetchMock, STATUS).map(([url]) => url)).toEqual([`${STATUS}?latest=1`]);
    expect(heading()).toBe('Your Pro plan is active. Open the app to start Day 1.');
    expect(document.body.textContent).toContain('Sign in to the app with the email and password you just created.');
  });

  it.each([
    // Pro from a rewarded pass, a referral or a grant has no completed web checkout: the route says "none".
    ['no web checkout (rewarded pass, referral or complimentary Pro)', () => json(200, { state: 'none' })],
    ['a checkout still processing', () => json(200, { state: 'processing' })],
    ['a failed checkout', () => json(200, { state: 'failed' })],
    ['a signed-out visitor', () => json(401, { error: 'Unauthorized' })],
    ['a failed read', () => json(500, { error: 'x' })],
    ['a body that is not the documented one', () => json(200, { state: 'premium' })],
  ])('not for %s: the page is as before', async (_who, answer) => {
    server.routes[STATUS] = answer;
    server.entitlements = () => Promise.reject(new Error('entitlements must not decide this'));
    await open();
    expectTodayCopy();
    expect(callsTo(fetchMock, '/api/entitlements')).toHaveLength(0);
  });

  it('with web_funnel off nothing is asked and the page is as before', async () => {
    h.rc.values = {};
    await open();
    expectTodayCopy();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('the headline follows the 21 days', () => {
  it.each([
    ['on the start date', commitmentView({ dayNumber: 1 }), 'start Day 1.'],
    ['with no commitment', null, 'start Day 1.'],
    ['from the next local day on', commitmentView({ dayNumber: 2, daysRemaining: 19 }), 'continue Day 2 of 21.'],
    ['on the last day', commitmentView({ dayNumber: 21, daysRemaining: 0 }), 'continue Day 21 of 21.'],
  ])('%s', async (_when, commitment, ending) => {
    server.routes[COMMITMENT] = () => envelope({ commitment });
    await open();
    expect(heading()).toBe(`Your Pro plan is active. Open the app to ${ending}`);
  });

  it('a commitment that cannot be read names no day', async () => {
    server.routes[COMMITMENT] = () => json(500, { success: false });
    await open();
    expect(heading()).toBe('Your Pro plan is active. Open the app to get started.');
  });
});

describe('the line under it', () => {
  it('trial: end date, then the amount and the period from the route', async () => {
    await open();
    expect(paidLine()).toBe(`Free trial until ${dateLabel(TRIAL_ENDS)}. Then ${formatMinor(4321, 'usd')} every year unless you cancel in Settings, Billing.`);
    expect(screen.getByTestId('welcome-paid-line').className).toContain('amp-block');
  });

  it.each([
    ['no amount is known', { state: 'trial_started', plan: 'annual', interval: 'year', currency: 'usd', trialEndsAt: TRIAL_ENDS }],
    ['the first charge differs from the renewal', { ...TRIAL, firstAmount: 1000 }],
    ['there is no trial', { ...TRIAL, state: 'active', trialEndsAt: undefined }],
  ])('the neutral line when %s', async (_why, body) => {
    server.routes[STATUS] = () => json(200, body);
    await open();
    expect(paidLine()).toBe('Pro is on for this account.');
  });
});

describe('the continue link', () => {
  it.each([
    ['/onboarding', '/onboarding'],
    ['/dashboard', '/dashboard'],
    ['//elsewhere.test', '/dashboard'],
  ])('next=%s leads to %s by a plain anchor', async (next, href) => {
    await open({ next });
    const go = screen.getByTestId('get-app-continue');
    expect(go.tagName).toBe('A');
    expect(go.getAttribute('href')).toBe(href);
  });
});
