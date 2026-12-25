/**
 * /start/checkout: the plan choice (docs/CONVERSION_SPRINT_SPEC.md §5.5). The server rule for the
 * paid step runs for real over a remote-config double; the page reads the live offer through the
 * real hook over a `fetch` double. No amount is typed: expected prices come from the fixture's
 * minor units through the same formatter the page uses.
 */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  rc: { values: {} as Record<string, unknown>, calls: [] as Array<{ key: string; ctx: unknown }> },
  headers: new Headers(),
  user: { id: 'user-a' } as { id: string } | null,
  track: vi.fn(),
}));

vi.mock('next/image', () => ({
  // eslint-disable-next-line @next/next/no-img-element
  default: (p: Record<string, unknown>) => <img src={String(p.src)} alt={String(p.alt ?? '')} />,
}));
vi.mock('next/navigation', async () => {
  const { redirectDouble } = await import('./funnel-test-kit');
  return { useRouter: () => ({}), usePathname: () => '/start/checkout', useSearchParams: () => new URLSearchParams(), redirect: redirectDouble };
});
vi.mock('next/headers', () => ({ headers: () => Promise.resolve(h.headers) }));
vi.mock('@/lib/supabase-server', () => ({ createServerSupabase: () => Promise.resolve({ auth: { getUser: () => Promise.resolve({ data: { user: h.user } }) } }) }));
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

import { resetEntitlementsStoreForTests } from '@/hooks/useEntitlements';
import { OPENAI_PIXEL_SRC } from '@/lib/ad-landing/openai-pixel';
import type * as AnalyticsModule from '@/lib/analytics';
import { webClientTimezone } from '@/lib/api/web-client-headers';
import { trialEndDateLabel } from '@/lib/billing/disclosure';
import { formatMinor } from '@/lib/config/pricing';
import { funnelPaidStep } from '@/lib/funnel/server';
import type * as RemoteConfigModule from '@/lib/remote-config';

import StartCheckoutPage from '../checkout/page';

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
  pixelScripts,
  resetPixel,
  restoreLocation,
  settle,
  stubLocation,
  webOfferBody,
  type FakeServer,
} from './funnel-test-kit';

/** Every switch the paid step needs, for a visitor in the US. */
const PAID_ON = { ...FUNNEL_ON, web_checkout_terms_consent: 'on', web_billing_v2: 'on', web_funnel_trial_countries: ['US'] };
const STRIPE_URL = 'https://checkout.stripe.test/c/pay/x';

let server: FakeServer;
let fetchMock: ReturnType<typeof fetchOver>;
let nav: ReturnType<typeof stubLocation>;
let consent: boolean | null;

const plans = webOfferBody().plans;
const annualPrice = formatMinor(plans.annual.amount, 'usd');
const monthlyPrice = formatMinor(plans.monthly.amount, 'usd');

async function open(search = '') {
  nav = stubLocation('/start/checkout', search);
  render(await StartCheckoutPage({ searchParams: Promise.resolve(Object.fromEntries(new URLSearchParams(search))) }));
  await settle();
}
const click = async (id: string) => {
  await act(async () => {
    fireEvent.click(screen.getByTestId(id));
    await Promise.resolve();
  });
  await settle();
};
const checkouts = () => callsTo(fetchMock, '/api/billing/checkout').map(([, init]) => ({ headers: init?.headers as Record<string, string>, body: JSON.parse(init?.body as string) as Record<string, unknown> }));
const chosen = () =>
  h.track.mock.calls.map(([e]) => e as { name: string; properties: Record<string, unknown> }).filter((e) => e.name === 'Web Funnel Plan Chosen').map((e) => e.properties);
const free = () => screen.getByTestId('funnel-free');
const disclosure = () => screen.getByTestId('funnel-disclosure').textContent;

function expectFreePathOnly() {
  expect(free().textContent).toBe('Continue with the free plan');
  expect(screen.queryByTestId('funnel-paid-step')).toBeNull();
  expect(screen.queryByTestId('funnel-pay')).toBeNull();
  expect(screen.queryByTestId('funnel-disclosure')).toBeNull();
  expect(document.body.textContent).not.toMatch(/trial|\$/i);
}

beforeEach(() => {
  resetEntitlementsStoreForTests();
  h.rc.values = { ...PAID_ON };
  h.rc.calls.length = 0;
  h.headers = new Headers({ 'x-vercel-ip-country': 'US' });
  h.user = { id: 'user-a' };
  h.track.mockClear();
  window.sessionStorage.clear();
  cookieConsent(null);
  resetPixel(OPENAI_PIXEL_SRC);
  consent = null;
  server = fakeServer();
  server.webOffer = () => json(200, webOfferBody({ trialDays: 7 }));
  server.routes['/api/consents'] = () => json(200, consentsBody(consent));
  server.routes['/api/billing/checkout'] = () => json(200, { url: STRIPE_URL });
  fetchMock = fetchOver(server);
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.useRealTimers();
  restoreLocation();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  cookieConsent(null);
});

describe('when the paid step may show (server rule)', () => {
  it('needs both billing switches, an offered country and a session', async () => {
    expect(await funnelPaidStep()).toEqual({ allowed: true });
    // The switches are read with the context the checkout route uses.
    expect(h.rc.calls.find((c) => c.key === 'web_billing_v2')?.ctx).toEqual({ userId: 'user-a', platform: 'web', appVersion: null, country: null });
  });

  it.each([
    ['web_checkout_terms_consent is at its default', () => void delete (h.rc.values).web_checkout_terms_consent, 'terms_consent_off'],
    ['web_checkout_terms_consent is off', () => void (h.rc.values.web_checkout_terms_consent = 'off'), 'terms_consent_off'],
    ['web_billing_v2 is off', () => void (h.rc.values.web_billing_v2 = 'off'), 'billing_v2_off'],
    ['the country is not offered', () => void (h.headers = new Headers({ 'x-vercel-ip-country': 'CA' })), 'country'],
    ['the country is unknown', () => void (h.headers = new Headers()), 'country'],
    ['the region gate applies', () => void (h.headers = new Headers({ 'x-vercel-ip-country': 'DE' })), 'region'],
    ['nobody is signed in', () => void (h.user = null), 'signed_out'],
  ])('%s: only the free path renders and the offer is not even read', async (_why, arrange, reason) => {
    arrange();
    expect(await funnelPaidStep()).toEqual({ allowed: false, reason });
    await open();
    expectFreePathOnly();
    expect(screen.getByTestId('funnel-plans-unavailable').textContent).toBe('Plans are not available here right now.');
    expect(callsTo(fetchMock, '/api/billing/offer')).toHaveLength(0);
  });
});

describe('the free path is on the page in every state', () => {
  it('while the offer is loading, next to no plan', async () => {
    server.webOffer = () => new Promise<Response>(() => undefined);
    await open();
    expectFreePathOnly();
    expect(screen.queryByTestId('funnel-plans-unavailable')).toBeNull();
  });

  it.each([
    ['plans are null', () => json(200, { currency: null, defaultPlan: 'monthly', plans: null, anchor: null })],
    ['the offer read fails', () => json(500, {})],
    ['an amount cannot be printed', () => json(200, { ...webOfferBody(), currency: '??' })],
  ])('when %s', async (_why, answer) => {
    server.webOffer = answer;
    await open();
    expectFreePathOnly();
    expect(screen.getByTestId('funnel-plans-unavailable')).toBeInTheDocument();
  });

  it('beside the paid step, full width and the size of the pay button', async () => {
    await open();
    expect(screen.getByTestId('funnel-pay')).toBeInTheDocument();
    for (const size of ['w-full', 'min-h-14', 'text-headline']) {
      expect(free().className.split(' ')).toContain(size);
      expect(screen.getByTestId('funnel-pay').className.split(' ')).toContain(size);
    }
  });

  it('while checkout is starting, and after it failed', async () => {
    let answer: (r: Response) => void = () => undefined;
    server.routes['/api/billing/checkout'] = () => new Promise<Response>((resolve) => (answer = resolve));
    await open();
    await click('funnel-pay');
    expect(screen.getByTestId('funnel-pay')).toBeDisabled();
    expect(free()).toBeInTheDocument();
    await act(async () => {
      answer(json(500, { error: 'x' }));
      await Promise.resolve();
    });
    await settle();
    expect(screen.getByTestId('funnel-checkout-message').textContent).toBe('Checkout could not be started. Please try again.');
    expect(screen.getByTestId('funnel-pay')).not.toBeDisabled();
    expect(free()).toBeInTheDocument();
  });

  it.each([
    [true, '/welcome/app?next=%2Fdashboard'],
    [false, '/welcome/app?next=%2Fonboarding'],
    [null, '/welcome/app?next=%2Fonboarding'],
  ])('leads to /welcome/app with next by the health-data consent (%s)', async (recorded, href) => {
    consent = recorded;
    await open();
    expect(free().getAttribute('href')).toBe(href);
  });

  it('a consent that cannot be read counts as not recorded', async () => {
    server.routes['/api/consents'] = () => json(500, { success: false });
    await open();
    expect(free().getAttribute('href')).toBe('/welcome/app?next=%2Fonboarding');
  });
});

describe('the plans', () => {
  it('annual pre-selected, then monthly; no lifetime, no struck price, live amounts', async () => {
    server.webOffer = () => json(200, { ...webOfferBody({ trialDays: 7 }), plans: { ...webOfferBody({ trialDays: 7 }).plans, lifetime: { amount: 88800, interval: null, trialDays: 0 } } });
    await open();
    const rows = Array.from(document.querySelectorAll('[data-testid^="funnel-plan-"][aria-pressed]'));
    expect(rows.map((r) => [r.getAttribute('data-testid'), r.getAttribute('aria-pressed')])).toEqual([
      ['funnel-plan-annual', 'true'],
      ['funnel-plan-monthly', 'false'],
    ]);
    expect(screen.getByTestId('funnel-plan-annual-price').textContent).toBe(annualPrice);
    expect(screen.getByTestId('funnel-plan-monthly-price').textContent).toBe(monthlyPrice);
    expect(document.body.textContent).not.toMatch(/lifetime|save|best|popular|%/i);
    expect(document.querySelector('s, del, .line-through')).toBeNull();
  });

  it('annual stays pre-selected whatever default /upgrade uses', async () => {
    server.webOffer = () => json(200, webOfferBody({ defaultPlan: 'monthly' }));
    await open();
    expect(screen.getByTestId('funnel-plan-annual').getAttribute('aria-pressed')).toBe('true');
  });
});

describe('the disclosure and the button', () => {
  it('trial: the exact sentence of the spec, with the date in the browser’s zone', async () => {
    await open();
    const date = trialEndDateLabel(new Date(), 7, webClientTimezone());
    expect(disclosure()).toBe(
      `$0 today. Your 7-day free trial ends on ${date}. On ${date} you will be charged ${annualPrice}, and then ${annualPrice} every year until you cancel. Cancel before ${date} in Settings, Billing and you will not be charged.`
    );
    expect(screen.getByTestId('funnel-pay').textContent).toBe('Start 7-day free trial');
    fireEvent.click(screen.getByTestId('funnel-plan-monthly'));
    expect(disclosure()).toContain(`you will be charged ${monthlyPrice}, and then ${monthlyPrice} every month until you cancel.`);
  });

  it('no trial: no trial wording anywhere on the page', async () => {
    server.webOffer = () => json(200, webOfferBody({ trialDays: 0 }));
    await open();
    expect(disclosure()).toBe(`You will be charged ${annualPrice} today, and then ${annualPrice} every year until you cancel. Cancel anytime in Settings, Billing.`);
    expect(screen.getByTestId('funnel-pay').textContent).toBe('Continue to payment');
    expect(document.body.textContent).not.toMatch(/trial/i);
  });

  it('a trial on one plan only: the button and the text follow the selected plan', async () => {
    server.webOffer = () => json(200, webOfferBody({ trialDays: 0, annualTrialDays: 7 }));
    await open();
    expect(screen.getByTestId('funnel-pay').textContent).toBe('Start 7-day free trial');
    fireEvent.click(screen.getByTestId('funnel-plan-monthly'));
    expect(screen.getByTestId('funnel-pay').textContent).toBe('Continue to payment');
    expect(disclosure()).not.toMatch(/trial/i);
    expect(screen.queryByTestId('funnel-plan-monthly-trial')).toBeNull();
  });

  it('launch discount: the caption stands in for the amount sentence, on annual only', async () => {
    const body = webOfferBody();
    server.webOffer = () => json(200, { ...body, plans: { ...body.plans, annual: { ...body.plans.annual, launchDiscount: true } } });
    await open();
    expect(disclosure()).toContain(`A launch discount is applied at checkout. Renews at ${annualPrice} every year until you cancel.`);
    expect(disclosure()).not.toContain('You will be charged');
    fireEvent.click(screen.getByTestId('funnel-plan-monthly'));
    expect(disclosure()).toContain(`You will be charged ${monthlyPrice} today`);
    expect(disclosure()).not.toContain('launch discount');
  });

  it('the date is recomputed when the tab regains focus', async () => {
    await open();
    const before = disclosure();
    const later = new Date(Date.now() + 3 * 86_400_000);
    vi.useFakeTimers({ toFake: ['Date'], now: later });
    act(() => void window.dispatchEvent(new Event('focus')));
    expect(disclosure()).not.toBe(before);
    expect(disclosure()).toContain(trialEndDateLabel(later, 7, webClientTimezone()));
  });

  it('the disclosure sits directly above the pay button, with the card note and both documents under it', async () => {
    await open();
    expect(screen.getByTestId('funnel-disclosure').nextElementSibling).toBe(screen.getByTestId('funnel-pay'));
    const note = screen.getByTestId('funnel-card-note');
    expect(note.textContent).toContain('Card required. Payment is handled by Stripe, where you confirm these subscription terms before you pay.');
    expect(Array.from(note.querySelectorAll('a')).map((a) => a.getAttribute('href'))).toEqual(['/terms', '/privacy']);
  });
});

describe('starting checkout', () => {
  it('echoes exactly what was shown and opens Stripe’s page', async () => {
    await open();
    await click('funnel-pay');
    expect(checkouts()).toHaveLength(1);
    expect(checkouts()[0].body).toEqual({ plan: 'annual', expect: { amount: plans.annual.amount, currency: 'usd', trialDays: 7 }, returnTo: 'funnel' });
    expect(checkouts()[0].headers['x-client-timezone']).toBe(webClientTimezone());
    expect(nav.assign).toHaveBeenCalledWith(STRIPE_URL);
    expect(chosen()).toEqual([{ choice: 'annual', trial_offered: true, trial_days: 7 }]);
  });

  it('a double click opens one session', async () => {
    await open();
    act(() => {
      fireEvent.click(screen.getByTestId('funnel-pay'));
      fireEvent.click(screen.getByTestId('funnel-pay'));
    });
    await settle();
    fireEvent.click(screen.getByTestId('funnel-pay'));
    await settle();
    expect(checkouts()).toHaveLength(1);
  });

  it('409 PRICE_CHANGED: the offer is read again and the route’s message is shown', async () => {
    const message = 'Prices were updated. Reload this page to continue.';
    server.routes['/api/billing/checkout'] = () => json(409, { error: 'PRICE_CHANGED', message });
    await open();
    server.webOffer = () => json(200, webOfferBody({ trialDays: 0 }));
    await click('funnel-pay');
    expect(screen.getByTestId('funnel-checkout-message').textContent).toBe(message);
    expect(callsTo(fetchMock, '/api/billing/offer')).toHaveLength(2);
    expect(screen.getByTestId('funnel-pay').textContent).toBe('Continue to payment');
    expect(nav.assign).not.toHaveBeenCalled();
  });

  it('409 CHECKOUT_PROCESSING: the message, and the person stays on the page', async () => {
    const message = 'We are still confirming your plan. This can take a minute.';
    server.routes['/api/billing/checkout'] = () => json(409, { error: 'CHECKOUT_PROCESSING', message });
    await open();
    await click('funnel-pay');
    expect(screen.getByTestId('funnel-checkout-message').textContent).toBe(message);
    expect(nav.replace).not.toHaveBeenCalled();
    expect(nav.assign).not.toHaveBeenCalled();
  });

  it('409 already subscribed: on to /welcome/app', async () => {
    server.routes['/api/billing/checkout'] = () => json(409, { error: 'Already subscribed' });
    await open();
    await click('funnel-pay');
    expect(nav.replace).toHaveBeenCalledWith('/welcome/app?next=%2Fonboarding');
  });

  it('503: the route’s own message', async () => {
    server.routes['/api/billing/checkout'] = () => json(503, { error: 'CHECKOUT_UNAVAILABLE', message: 'Checkout is not available right now.' });
    await open();
    await click('funnel-pay');
    expect(screen.getByTestId('funnel-checkout-message').textContent).toBe('Checkout is not available right now.');
  });

  it('a signed-out session goes to sign in and comes back', async () => {
    server.routes['/api/billing/checkout'] = () => json(401, { error: 'Unauthorized' });
    await open();
    await click('funnel-pay');
    expect(nav.assign).toHaveBeenCalledWith('/login?returnUrl=%2Fstart%2Fcheckout');
  });

  it('the free path is counted as a choice', async () => {
    await open();
    fireEvent.click(free());
    expect(chosen()).toEqual([{ choice: 'free', trial_offered: true, trial_days: 7 }]);
    expect(checkouts()).toHaveLength(0);
  });
});

describe('page rules', () => {
  it('returning with ?checkout=cancelled shows the same page and nothing more', async () => {
    await open();
    const plain = document.body.innerHTML;
    document.body.innerHTML = '';
    resetEntitlementsStoreForTests();
    await open('?checkout=cancelled');
    expect(document.body.innerHTML).toBe(plain);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('already Pro: redirected once, with the right next', async () => {
    consent = true;
    server.entitlements = () => envelope(entitlementsOf({ tier: 'premium', subscription: { status: 'active', source: 'web' as never } }));
    await open();
    expect(nav.replace).toHaveBeenCalledTimes(1);
    expect(nav.replace).toHaveBeenCalledWith('/welcome/app?next=%2Fdashboard');
  });

  it('a rewarded-pass holder may check out', async () => {
    server.entitlements = () => envelope(entitlementsOf({ tier: 'premium', subscription: { status: 'active', source: 'rewarded_pass' } }));
    await open();
    expect(nav.replace).not.toHaveBeenCalled();
    expect(screen.getByTestId('funnel-pay')).toBeInTheDocument();
  });

  it('no form field, and no pixel whatever is configured', async () => {
    vi.stubEnv('NEXT_PUBLIC_OPENAI_ADS_PIXEL_ID', 'px_test');
    vi.stubEnv('NEXT_PUBLIC_OPENAI_TRIAL_EVENT', 'trial_started');
    cookieConsent({ analytics: true, marketing: true });
    await open();
    expect(formFields()).toHaveLength(0);
    expect(pixelScripts(OPENAI_PIXEL_SRC)).toHaveLength(0);
  });
});
