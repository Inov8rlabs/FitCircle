/**
 * The two inline banners at the top of the web dashboard (docs/CONVERSION_SPRINT_SPEC.md §8.3, §4.8):
 * Keep Pro in the last hours of a rewarded pass, and the door to a comeback offer. The entitlements
 * store, the offers hook and the web quote hook are the real ones over a `fetch` double.
 */
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({
  usePathname: () => '/dashboard',
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
}));
vi.mock('@/stores/auth-store', async () => {
  const { create } = await import('zustand');
  return { useAuthStore: create(() => ({ user: { id: 'user-a', name: 'Sam Lee' }, token: 'tok' })) };
});
const track = vi.hoisted(() => vi.fn());
vi.mock('@/lib/analytics', async (original) => ({
  ...(await original<typeof AnalyticsModule>()),
  analytics: { track, setUserProperties: vi.fn() },
}));

// --- the dashboard's other cards are not under test ------------------------------------
const { fetchHomeFeed, stub } = vi.hoisted(() => ({
  fetchHomeFeed: vi.fn(async () => null),
  stub: (name: string) => () => <div data-stub={name}>{name}</div>,
}));
vi.mock('@/lib/home-feed/feed-layout', async (orig) => ({ ...(await orig<Record<string, unknown>>()), fetchHomeFeed: () => fetchHomeFeed() }));
vi.mock('@/components/layout/navbar', () => ({ Navbar: () => null }));
vi.mock('@/components/nutrition/FitzyLauncher', () => ({ FitzyLauncher: () => null }));
vi.mock('@/components/campaigns/DashboardCampaignCard', () => ({ DashboardCampaignCard: stub('campaign') }));
vi.mock('@/components/body-composition/dashboard-card', () => ({ BodyCompDashboardCard: stub('body_comp') }));
vi.mock('@/components/home/ExtraCards', () => ({
  FitzyFocusCard: stub('fitzy_focus'),
  ReferralHomeCard: () => null,
  ProUpsellCard: stub('pro_upsell'),
  PastDateRow: stub('past_date_log'),
}));
vi.mock('@/components/home/HydrationCard', () => ({ HydrationCard: stub('hydration'), HydrationCardSkeleton: stub('hydration_skeleton') }));
vi.mock('@/components/home/StreakCard', () => ({ StreakCard: stub('streak') }));
vi.mock('@/components/home/WeekStepsCard', () => ({ WeekStepsCard: stub('week') }));
vi.mock('@/components/home/ProgressCards', () => ({ ProgressCards: stub('progress') }));
vi.mock('@/components/home/TrendsCard', () => ({ WeightTrendCard: stub('trend') }));
vi.mock('@/components/activity', () => ({ CheckInHistoryList: stub('recent') }));
vi.mock('@/components/home/QuickLogSheet', () => ({ QuickLogSheet: () => null }));
vi.mock('@/components/vitals/BmiScaleCard', () => ({ BmiScaleCard: stub('vitals') }));
vi.mock('@/components/vitals/VitalsGoalDialog', () => ({ VitalsGoalDialog: () => null }));
vi.mock('@/components/vitals/useVitals', () => ({
  useVitals: () => ({ summary: { water: {} }, loading: false, error: null, refresh: vi.fn(), saveGoals: vi.fn(), logWater: vi.fn() }),
}));
vi.mock('@/components/home/useTracking', () => ({
  isoDay: () => '2027-01-08',
  useTracking: () => ({ rows: [], goals: { stepsGoal: 10000 }, loading: false, reload: vi.fn(), saveDay: vi.fn(), today: undefined, latestWeight: undefined }),
}));
vi.mock('@/hooks/useUnitPreference', () => ({ useUnitPreference: () => ({ unitSystem: 'metric', setUnitSystem: vi.fn(), isLoading: false }) }));
vi.mock('@/lib/supabase', () => ({ supabase: {} }));

import {
  COMEBACK_BANNER_COPY,
  COMEBACK_BANNER_HREF,
  ComebackOfferBanner,
  comebackBannerCopy,
} from '@/components/billing/ComebackOfferBanner';
import {
  KEEP_PRO_COPY,
  KEEP_PRO_HREF,
  KeepProBanner,
  keepProDismissalKey,
  keepProPassOf,
  resetKeepProBannerForTests,
} from '@/components/billing/KeepProBanner';
import DashboardPage from '@/dashboard/page';
import { resetComebackOfferStoreForTests } from '@/hooks/useComebackOffer';
import { keepProOf, resetEntitlementsStoreForTests } from '@/hooks/useEntitlements';
import type * as AnalyticsModule from '@/lib/analytics';
import type { ComebackOffer } from '@/lib/api/offers-client';
import { TRIAL_COMEBACK_COPY, trialComebackCardCopy } from '@/lib/promos/conversion-promos';
import BillingSettingsPage from '@/settings/billing/page';
import { useAuthStore } from '@/stores/auth-store';

import {
  allowance,
  callsTo,
  conversionConfig,
  entitlementsOf,
  envelope,
  fakeServer,
  fetchOver,
  json,
  memoryStorage,
  settle,
  webOfferBody,
  type EntitlementsFixture,
  type FakeServer,
} from '../../nutrition/__tests__/conversion-test-kit';

const authStore = useAuthStore as unknown as { setState: (s: { user: { id: string; name?: string } | null; token: string | null }) => void };
const HOUR = 3_600_000;

let server: FakeServer;
let fetchMock: ReturnType<typeof fetchOver>;
let storage: ReturnType<typeof memoryStorage>;

const events = (name: string) => track.mock.calls.map(([e]) => e as { name: string; properties: Record<string, unknown> }).filter((e) => e.name === name);

beforeEach(() => {
  resetEntitlementsStoreForTests();
  resetComebackOfferStoreForTests();
  resetKeepProBannerForTests();
  track.mockClear();
  fetchHomeFeed.mockClear();
  authStore.setState({ user: { id: 'user-a', name: 'Sam Lee' }, token: 'tok' });
  server = fakeServer();
  fetchMock = fetchOver(server);
  storage = memoryStorage();
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('localStorage', storage);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

// =============================================================================================
// Keep Pro
// =============================================================================================

/** An active rewarded pass. Times are offsets from the server's clock, in hours. */
function passEntitlements(o: { serverTime?: string; showFromIn?: number; expiresIn?: number; keepPro?: boolean } & EntitlementsFixture = {}) {
  const { serverTime = '2027-01-08T15:00:00.000Z', showFromIn = -1, expiresIn = 1, keepPro = true, ...rest } = o;
  const server0 = Date.parse(serverTime);
  const expiresAt = new Date(server0 + expiresIn * HOUR).toISOString();
  return entitlementsOf({
    tier: 'premium',
    proPass: { active: true, expiresAt, ...(keepPro ? { keepPro: { showFrom: new Date(server0 + showFromIn * HOUR).toISOString(), serverTime } } : {}) },
    subscription: { status: 'active', platform: 'promotional', expiresAt, source: 'rewarded_pass' },
    ...rest,
  });
}
const keepProBanner = () => screen.queryByTestId('keep-pro-banner');
/** Properties of every Keep Pro Banner Viewed event. */
const viewedEvents = () => events('Keep Pro Banner Viewed').map((e) => e.properties);

describe('<KeepProBanner>: when it shows', () => {
  it('shows nothing without proPass.keepPro, even in the last hour of the pass', async () => {
    server.entitlements = () => envelope(passEntitlements({ keepPro: false, expiresIn: 0.5 }));
    render(<KeepProBanner />);
    await settle();
    expect(keepProBanner()).toBeNull();
    expect(callsTo(fetchMock, '/api/billing/offer')).toHaveLength(0);
    expect(events('Keep Pro Banner Viewed')).toHaveLength(0);
  });

  it('shows nothing before showFrom on the server clock', async () => {
    server.entitlements = () => envelope(passEntitlements({ showFromIn: 2, expiresIn: 5 }));
    render(<KeepProBanner />);
    await settle();
    expect(keepProBanner()).toBeNull();
    expect(callsTo(fetchMock, '/api/billing/offer')).toHaveLength(0);
  });

  it('shows from showFrom on: the end time, no price, and the link to the paywall', async () => {
    server.entitlements = () => envelope(passEntitlements({ showFromIn: 0, expiresIn: 3 }));
    render(<KeepProBanner />);
    await settle();

    const banner = screen.getByTestId('keep-pro-banner');
    const ends = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(new Date('2027-01-08T18:00:00.000Z'));
    expect(within(banner).getByRole('heading')).toHaveTextContent(KEEP_PRO_COPY.title(ends));
    expect(banner).toHaveTextContent(KEEP_PRO_COPY.body);
    expect(within(banner).getByRole('link', { name: 'Keep Pro' })).toHaveAttribute('href', '/upgrade?source=pass_keep_pro');
    expect(KEEP_PRO_HREF).toBe('/upgrade?source=pass_keep_pro');
    // No trial for this person in the web quote: no trial wording, and never a price.
    expect(banner.textContent).not.toMatch(/trial/i);
    expect(banner.textContent).not.toMatch(/[$€£%]|39\.99|29\.99|9\.99/);
    // Whole minutes on the server clock, a moment after the server's reading: 3 hours, rounded down.
    expect(viewedEvents()).toEqual([{ surface: 'web_dashboard', minutes_left: expect.any(Number), trial_offered: false }]);
    expect([179, 180]).toContain(viewedEvents()[0].minutes_left);
  });

  it('follows the server clock, not the device clock', async () => {
    // The device clock (today) is years before this pass: by the device the window has not opened.
    server.entitlements = () => envelope(passEntitlements({ serverTime: '2031-03-01T10:00:00.000Z', showFromIn: -1, expiresIn: 2 }));
    const late = render(<KeepProBanner />);
    await settle();
    expect(keepProBanner()).not.toBeNull();
    late.unmount();

    // ... and here the device clock sits inside the window, while the server says it has not opened.
    resetEntitlementsStoreForTests();
    resetKeepProBannerForTests();
    const now = Date.now();
    server.entitlements = () =>
      envelope(
        entitlementsOf({
          tier: 'premium',
          proPass: {
            active: true,
            expiresAt: new Date(now + 2 * HOUR).toISOString(),
            keepPro: { showFrom: new Date(now - HOUR).toISOString(), serverTime: new Date(now - 3 * HOUR).toISOString() },
          },
          subscription: { source: 'rewarded_pass' },
        })
      );
    render(<KeepProBanner />);
    await settle();
    expect(keepProBanner()).toBeNull();
  });

  it('appears when the window opens on an open page and leaves when the pass ends', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
    const flush = () =>
      act(async () => {
        await vi.advanceTimersByTimeAsync(5);
      });
    server.entitlements = () => envelope(passEntitlements({ showFromIn: 1, expiresIn: 3 }));
    render(<KeepProBanner />);
    await flush();
    expect(keepProBanner()).toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(HOUR - 1000);
    });
    expect(keepProBanner()).toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    await flush();
    expect(keepProBanner()).not.toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2 * HOUR);
    });
    await flush();
    expect(keepProBanner()).toBeNull();
  });

  it.each([
    ['Pro now comes from a store or Stripe subscription', passEntitlements({ subscription: { source: 'store', status: 'active', platform: 'stripe' } })],
    ['subscriptions are switched off', passEntitlements({ subscriptionsEnabled: false })],
    ['the pass is not active', entitlementsOf({ proPass: { active: false, keepPro: { showFrom: '2027-01-08T14:00:00.000Z', serverTime: '2027-01-08T15:00:00.000Z' } } })],
    ['the pass has already ended on the server clock', passEntitlements({ showFromIn: -3, expiresIn: -1 })],
  ])('shows nothing when %s', async (_label, data) => {
    server.entitlements = () => envelope(data);
    render(<KeepProBanner />);
    await settle();
    expect(keepProBanner()).toBeNull();
  });

  it('shows nothing when entitlements cannot be read', async () => {
    server.entitlements = () => json(500, { success: false, data: null, error: { code: 'X' } });
    render(<KeepProBanner />);
    await settle();
    expect(keepProBanner()).toBeNull();
  });

  it('keepProPassOf reads only what the server sent', () => {
    const data = passEntitlements({ showFromIn: -1, expiresIn: 1 });
    expect(keepProPassOf(data, keepProOf(data))).toMatchObject({ expiresAt: '2027-01-08T16:00:00.000Z' });
    expect(keepProPassOf(data, null)).toBeNull();
    expect(keepProPassOf(null, keepProOf(data))).toBeNull();
    // A window that would open at or after the end is not a window.
    const inverted = passEntitlements({ showFromIn: 2, expiresIn: 1 });
    expect(keepProPassOf(inverted, keepProOf(inverted))).toBeNull();
  });
});

describe('<KeepProBanner>: trial wording comes from the web quote only', () => {
  it('names the trial when the quote confirms one on the pre-selected plan', async () => {
    server.entitlements = () => envelope(passEntitlements());
    server.webOffer = () => json(200, webOfferBody({ trialDays: 7 }));
    render(<KeepProBanner />);
    await settle();

    const banner = screen.getByTestId('keep-pro-banner');
    expect(banner).toHaveTextContent('Keep Pro with a 7-day free trial. Price and terms are on the next screen.');
    expect(viewedEvents()).toEqual([{ surface: 'web_dashboard', minutes_left: expect.any(Number), trial_offered: true }]);
    expect([59, 60]).toContain(viewedEvents()[0].minutes_left);
  });

  it('uses the length the quote gives, not a constant', async () => {
    server.entitlements = () => envelope(passEntitlements());
    server.webOffer = () => json(200, webOfferBody({ trialDays: 3 }));
    render(<KeepProBanner />);
    await settle();
    expect(screen.getByTestId('keep-pro-banner')).toHaveTextContent('Keep Pro with a 3-day free trial.');
  });

  it.each([
    ['the quote has no trial', () => json(200, webOfferBody({ trialDays: 0 }))],
    ['only the plan that is not pre-selected has a trial', () => json(200, webOfferBody({ defaultPlan: 'annual', trialDays: 7, annualTrialDays: 0 }))],
    ['pricing is unavailable', () => json(200, { currency: null, defaultPlan: 'monthly', plans: null, anchor: null })],
    ['the quote cannot be read', () => json(500, {})],
  ])('makes no trial promise when %s', async (_label, webOffer) => {
    server.entitlements = () => envelope(passEntitlements());
    server.webOffer = webOffer;
    render(<KeepProBanner />);
    await settle();

    const banner = screen.getByTestId('keep-pro-banner');
    expect(banner).toHaveTextContent(KEEP_PRO_COPY.body);
    expect(banner.textContent).not.toMatch(/trial/i);
    expect(events('Keep Pro Banner Viewed')[0]?.properties.trial_offered).toBe(false);
  });
});

describe('<KeepProBanner>: dismissal', () => {
  const EXPIRES = '2027-01-08T16:00:00.000Z';

  it('is stored keyed to the pass expiresAt and outlives a reload', async () => {
    server.entitlements = () => envelope(passEntitlements());
    const user = userEvent.setup();
    const first = render(<KeepProBanner />);
    await settle();

    await user.click(screen.getByRole('button', { name: 'Dismiss' }));

    expect(keepProBanner()).toBeNull();
    expect(storage.dump()).toEqual({ [keepProDismissalKey('user-a')]: EXPIRES });
    expect(keepProDismissalKey('User-A')).toBe('fc_keep_pro_dismissed_user-a');
    expect(events('Keep Pro Banner Dismissed')).toEqual([{ name: 'Keep Pro Banner Dismissed', properties: { surface: 'web_dashboard' } }]);

    // A reload: fresh page state, same storage.
    first.unmount();
    resetEntitlementsStoreForTests();
    resetKeepProBannerForTests();
    render(<KeepProBanner />);
    await settle();
    expect(keepProBanner()).toBeNull();
  });

  it('a new pass (another expiresAt) shows the banner again', async () => {
    storage.setItem(keepProDismissalKey('user-a'), EXPIRES);
    server.entitlements = () => envelope(passEntitlements({ serverTime: '2027-01-12T15:00:00.000Z' }));
    render(<KeepProBanner />);
    await settle();
    expect(keepProBanner()).not.toBeNull();
  });

  it('still closes for this pass when storage is blocked', async () => {
    storage.setItem.mockImplementation(() => {
      throw new Error('blocked');
    });
    server.entitlements = () => envelope(passEntitlements());
    const user = userEvent.setup();
    render(<KeepProBanner />);
    await settle();
    await user.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(keepProBanner()).toBeNull();
  });

  it('belongs to one person, and is removed when they sign out', async () => {
    server.entitlements = () => envelope(passEntitlements());
    const user = userEvent.setup();
    const first = render(<KeepProBanner />);
    await settle();
    await user.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(storage.dump()).toHaveProperty(keepProDismissalKey('user-a'));

    act(() => authStore.setState({ user: null, token: null }));
    expect(storage.dump()).toEqual({});
    first.unmount();

    // Another person on this browser sees their own banner.
    resetEntitlementsStoreForTests();
    act(() => authStore.setState({ user: { id: 'user-b' }, token: 'tok' }));
    render(<KeepProBanner />);
    await settle();
    expect(keepProBanner()).not.toBeNull();
  });

  it('the button reports the tap with whole minutes left and nothing else', async () => {
    server.entitlements = () => envelope(passEntitlements({ expiresIn: 0.75 }));
    const user = userEvent.setup();
    render(<KeepProBanner />);
    await settle();
    const link = screen.getByRole('link', { name: 'Keep Pro' });
    link.addEventListener('click', (e) => e.preventDefault()); // jsdom does not navigate
    await user.click(link);
    const [tapped] = events('Keep Pro Banner Tapped');
    expect(Object.keys(tapped.properties).sort()).toEqual(['minutes_left', 'surface']);
    expect(tapped.properties.surface).toBe('web_dashboard');
    expect(tapped.properties.minutes_left).toBeGreaterThanOrEqual(44);
    expect(tapped.properties.minutes_left).toBeLessThanOrEqual(45);
  });
});

// =============================================================================================
// Comeback offer
// =============================================================================================

const OFFER_ID = '6f1c2a0e-3b7d-4c55-9d0a-2f6f8d1c4e11';
const SERVER_NOW = '2027-01-08T15:02:11.000Z';
const READY = {
  id: OFFER_ID,
  kind: 'trial_comeback',
  status: 'ready',
  variant: 'saved_plan',
  offeringId: 'q5_exit_save_2999',
  compareOfferingId: 'q5_annual_3999_7d',
  windowHours: 48,
  openBy: '2027-01-21T14:00:00.000Z',
  openedAt: null,
  expiresAt: null,
  deadlineCopy: false,
  autoPresent: true,
  hero: { kind: 'saved_plan', planName: 'Full Body 3x', weekNumber: 2, nextDayName: 'Day B' },
};
/** An offer whose window is running and whose deadline sentence the server allows. */
const OPEN = { ...READY, status: 'open', autoPresent: false, openedAt: SERVER_NOW, expiresAt: '2027-01-10T15:02:11.000Z', deadlineCopy: true };

const comeback = (over: EntitlementsFixture = {}) => entitlementsOf({ conversion: conversionConfig({ trialComeback: true }), ...over });
const offersAnswer = (offers: unknown[]) => () => envelope({ serverNow: SERVER_NOW, offers });
const comebackBanner = () => screen.queryByTestId('comeback-offer-banner');

/** A person with a live offer whom the web would sell the offer price to. */
function liveComeback(offer: unknown = READY) {
  server.entitlements = () => envelope(comeback());
  server.routes['/api/mobile/offers'] = offersAnswer([offer]);
  server.webOffer = () => json(200, webOfferBody({ exitSave: true }));
}

describe('<ComebackOfferBanner>: when it shows', () => {
  it('shows with a live offer and an exitSave in the web quote', async () => {
    liveComeback();
    render(<ComebackOfferBanner />);
    await settle();

    const banner = screen.getByTestId('comeback-offer-banner');
    expect(banner).toHaveTextContent('WELCOME BACK');
    expect(within(banner).getByRole('heading')).toHaveTextContent('Week 2 of Full Body 3x is ready');
    expect(banner).toHaveTextContent('Pick up Day B where you left off.');
    expect(within(banner).getByRole('link', { name: 'See my offer' })).toHaveAttribute('href', '/upgrade?source=trial_comeback');
    expect(COMEBACK_BANNER_HREF).toBe('/upgrade?source=trial_comeback');
    // The person's own plan name stays out of session replay.
    expect(within(banner).getByRole('heading').closest('.amp-block')).not.toBeNull();
  });

  it('goes away when the offer ends, on the server clock, while the page stays open', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
    liveComeback({ ...OPEN, expiresAt: new Date(Date.parse(SERVER_NOW) + 60_000).toISOString() });
    render(<ComebackOfferBanner />);
    await act(async () => void (await vi.advanceTimersByTimeAsync(1_000)));
    expect(comebackBanner()).not.toBeNull();
    await act(async () => void (await vi.advanceTimersByTimeAsync(61_000)));
    expect(comebackBanner()).toBeNull();
  });

  it('shows nothing when the quote has no exitSave', async () => {
    liveComeback();
    server.webOffer = () => json(200, webOfferBody({ exitSave: false }));
    render(<ComebackOfferBanner />);
    await settle();
    expect(callsTo(fetchMock, '/api/billing/offer')).toHaveLength(1);
    expect(comebackBanner()).toBeNull();
    expect(events('Comeback Offer Viewed')).toHaveLength(0);
  });

  it.each([
    ['pricing is unavailable', () => json(200, { currency: null, defaultPlan: 'monthly', plans: null, anchor: null })],
    ['the quote cannot be read', () => json(503, {})],
    ['the exitSave in the quote is malformed', () => json(200, { ...webOfferBody(), exitSave: { amount: 2999 } })],
  ])('shows nothing when %s', async (_label, webOffer) => {
    liveComeback();
    server.webOffer = webOffer;
    render(<ComebackOfferBanner />);
    await settle();
    expect(comebackBanner()).toBeNull();
  });

  it('shows nothing when the server has no offer, and does not ask for a quote', async () => {
    liveComeback();
    server.routes['/api/mobile/offers'] = offersAnswer([]);
    render(<ComebackOfferBanner />);
    await settle();
    expect(comebackBanner()).toBeNull();
    expect(callsTo(fetchMock, '/api/billing/offer')).toHaveLength(0);
  });

  it('shows nothing when the offers request fails', async () => {
    liveComeback();
    server.routes['/api/mobile/offers'] = () => json(500, { success: false, data: null, error: { code: 'X', message: 'x' } });
    render(<ComebackOfferBanner />);
    await settle();
    expect(comebackBanner()).toBeNull();
  });

  it.each([
    ['trialComeback is false', entitlementsOf({ conversion: conversionConfig({ trialComeback: false }) })],
    ['clientConfig.conversion is absent', entitlementsOf({ conversion: null })],
  ])('asks nothing and shows nothing when %s', async (_label, data) => {
    liveComeback();
    server.entitlements = () => envelope(data);
    render(<ComebackOfferBanner />);
    await settle();
    expect(comebackBanner()).toBeNull();
    expect(callsTo(fetchMock, '/api/mobile/offers')).toHaveLength(0);
    expect(callsTo(fetchMock, '/api/billing/offer')).toHaveLength(0);
  });

  it.each([
    ['the offer is on a platform hold', () => liveComeback({ ...READY, platformHold: true }), null],
    ['the person is Pro', () => liveComeback(), comeback({ tier: 'premium' })],
    ['subscriptions are switched off', () => liveComeback(), comeback({ subscriptionsEnabled: false })],
  ])('shows nothing when %s', async (_label, arrange, data) => {
    arrange();
    if (data) server.entitlements = () => envelope(data);
    render(<ComebackOfferBanner />);
    await settle();
    expect(comebackBanner()).toBeNull();
    expect(callsTo(fetchMock, '/api/billing/offer')).toHaveLength(0);
  });
});

describe('<ComebackOfferBanner>: what it carries', () => {
  it.each([
    ['a ready offer', READY],
    ['an open offer whose deadline sentence is allowed', OPEN],
  ])('no price, no percent, no deadline and no countdown for %s', async (_label, offer) => {
    liveComeback(offer);
    render(<ComebackOfferBanner />);
    await settle();

    const text = screen.getByTestId('comeback-offer-banner').textContent ?? '';
    // Every figure of the quote, in minor units and as money, and the percent.
    for (const figure of ['2999', '29.99', '3999', '39.99', '249', '2.49', '333', '3.33', '1000', '10.00', '999', '9.99', '25']) {
      expect(text).not.toContain(figure);
    }
    expect(text).not.toMatch(/[$€£%]/);
    expect(text).not.toMatch(/\b(save|off(er)? ends|ends|expires?|until|deadline|hours?|minutes?|days? left|today only|hurry|last chance)\b/i);
    // Neither date of the offer window.
    expect(text).not.toMatch(/2027|Jan|15:02|3:02/);
    // The only digits are the week number of the person's own plan.
    expect(text.match(/\d+/g)).toEqual(['2', '3']); // "Week 2", "Full Body 3x"
  });

  it('does not start the offer window and writes no server event: the first view is /upgrade', async () => {
    liveComeback();
    render(<ComebackOfferBanner />);
    await settle();
    expect(screen.getByTestId('comeback-offer-banner')).toBeInTheDocument();
    const offerCalls = callsTo(fetchMock, '/api/mobile/offers');
    expect(offerCalls).toHaveLength(1);
    expect(offerCalls[0][1]?.method ?? 'GET').toBe('GET');
    expect(offerCalls.some(([url]) => String(url).includes(`/${OFFER_ID}/`))).toBe(false);
  });

  it('reports the view with enums, booleans and counts only', async () => {
    liveComeback(OPEN);
    render(<ComebackOfferBanner />);
    await settle();
    const [viewed] = events('Comeback Offer Viewed');
    // 48 hours from the server's "now" to expiresAt, on the server clock.
    expect(viewed.properties).toEqual({ variant: 'saved_plan', surface: 'dashboard_banner', deadline_shown: false, hours_left: 47 });
    expect(events('Comeback Offer Viewed')).toHaveLength(1);
  });

  it('a ready offer has no hours_left to report', async () => {
    liveComeback();
    render(<ComebackOfferBanner />);
    await settle();
    expect(events('Comeback Offer Viewed')[0].properties).toEqual({ variant: 'saved_plan', surface: 'dashboard_banner', deadline_shown: false });
  });
});

describe('comebackBannerCopy: the Home card table (spec 4.7)', () => {
  const savedPlan = (hero: Record<string, unknown>) => ({ variant: 'saved_plan', hero: { kind: 'saved_plan', ...hero } }) as Pick<ComebackOffer, 'variant' | 'hero'>;
  const activity = (hero: Record<string, unknown>) => ({ variant: 'trial_activity', hero: { kind: 'trial_activity', ...hero } }) as Pick<ComebackOffer, 'variant' | 'hero'>;

  it('saved plan: names the week and the plan, then the next day', () => {
    expect(comebackBannerCopy(savedPlan({ planName: 'Full Body 3x', weekNumber: 2, nextDayName: 'Day B' }))).toEqual({
      variant: 'saved_plan',
      title: 'Week 2 of Full Body 3x is ready',
      body: 'Pick up Day B where you left off.',
    });
  });

  it('saved plan: a title that would not fit drops the plan name; no day drops the day', () => {
    const long = comebackBannerCopy(savedPlan({ planName: 'Upper Lower Push Pull Legs Hypertrophy Block', weekNumber: 3, nextDayName: null }));
    expect(long).toEqual({ variant: 'saved_plan', title: 'Your Week 3 plan is ready', body: 'Pick up where you left off.' });
    expect(comebackBannerCopy(savedPlan({ planName: 'Full Body 3x', weekNumber: 2, nextDayName: 'x'.repeat(41) })).body).toBe('Pick up where you left off.');
  });

  it('trial activity: counts that are zero or missing are left out, singular and plural', () => {
    expect(comebackBannerCopy(activity({ mealsLogged: 6, workoutsCompleted: 2 }))).toEqual({
      variant: 'trial_activity',
      title: 'Your progress is still here',
      body: 'In your trial: 6 meals logged · 2 workouts done.',
    });
    expect(comebackBannerCopy(activity({ mealsLogged: 1, workoutsCompleted: 0 })).body).toBe('In your trial: 1 meal logged.');
    expect(comebackBannerCopy(activity({ mealsLogged: null, workoutsCompleted: 1 })).body).toBe('In your trial: 1 workout done.');
  });

  it('anything that cannot be shown reads as the generic text, never an invented fact', () => {
    const generic = { variant: 'generic', title: 'Pick up where you left off', body: 'Pro is ready when you are.' };
    expect(comebackBannerCopy({ variant: 'generic', hero: null })).toEqual(generic);
    expect(comebackBannerCopy(activity({ mealsLogged: 0, workoutsCompleted: null }))).toEqual(generic);
    expect(comebackBannerCopy(savedPlan({ planName: 'Full Body 3x', weekNumber: 0, nextDayName: 'Day B' }))).toEqual(generic);
    expect(comebackBannerCopy({ variant: 'saved_plan', hero: null })).toEqual(generic);
    // A variant and a hero that disagree.
    expect(comebackBannerCopy({ variant: 'saved_plan', hero: { kind: 'trial_activity', mealsLogged: 4, workoutsCompleted: 1 } })).toEqual(generic);
  });

  it('reads exactly like the Home card the server builds', () => {
    expect(COMEBACK_BANNER_COPY.eyebrow).toBe(TRIAL_COMEBACK_COPY.eyebrow);
    expect(COMEBACK_BANNER_COPY.button).toBe(TRIAL_COMEBACK_COPY.button);
    const offers: Array<Pick<ComebackOffer, 'variant' | 'hero'>> = [
      savedPlan({ planName: 'Full Body 3x', weekNumber: 2, nextDayName: 'Day B' }),
      savedPlan({ planName: 'Upper Lower Push Pull Legs Hypertrophy Block', weekNumber: 12, nextDayName: 'Legs' }),
      savedPlan({ planName: '  <b>Plan</b>\n[x]  ', weekNumber: 1, nextDayName: '`Day`\tA' }),
      savedPlan({ planName: '', weekNumber: 4, nextDayName: '' }),
      savedPlan({ planName: 'Starter', weekNumber: 1, nextDayName: 'd'.repeat(40) }),
      savedPlan({ planName: 'Starter', weekNumber: 1, nextDayName: 'd'.repeat(41) }),
      savedPlan({ planName: 'Starter', weekNumber: 1.5, nextDayName: 'Day A' }),
      activity({ mealsLogged: 6, workoutsCompleted: 2 }),
      activity({ mealsLogged: 1, workoutsCompleted: 1 }),
      activity({ mealsLogged: 0, workoutsCompleted: 3 }),
      activity({ mealsLogged: null, workoutsCompleted: null }),
      { variant: 'generic', hero: null },
      { variant: 'trial_activity', hero: null },
    ];
    for (const offer of offers) {
      const card = trialComebackCardCopy(offer as Parameters<typeof trialComebackCardCopy>[0]);
      expect(comebackBannerCopy(offer)).toEqual({ variant: card.variant, title: card.title, body: card.body });
    }
  });
});

// =============================================================================================
// The dashboard mounts them above the feed
// =============================================================================================

describe('the dashboard', () => {
  it('shows neither banner, and asks for no offer, for a person the server marked for nothing', async () => {
    server.entitlements = () => envelope(entitlementsOf({ conversion: null }));
    render(<DashboardPage />);
    await settle();

    const row = screen.getByTestId('dashboard-banners');
    expect(row).toBeEmptyDOMElement();
    expect(row).toHaveClass('empty:hidden');
    expect(callsTo(fetchMock, '/api/mobile/offers')).toHaveLength(0);
    expect(callsTo(fetchMock, '/api/billing/offer')).toHaveLength(0);
  });

  it('shows the Keep Pro banner above the feed in the last hours of a pass', async () => {
    server.entitlements = () => envelope(passEntitlements());
    render(<DashboardPage />);
    await settle();

    const row = screen.getByTestId('dashboard-banners');
    expect(within(row).getByTestId('keep-pro-banner')).toBeInTheDocument();
    expect(row.compareDocumentPosition(screen.getByTestId('home-feed')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('shows the comeback banner above the feed for a person with a live offer', async () => {
    liveComeback();
    render(<DashboardPage />);

    await waitFor(() => expect(screen.getByTestId('comeback-offer-banner')).toBeInTheDocument());
    const row = screen.getByTestId('dashboard-banners');
    expect(within(row).getByRole('link', { name: 'See my offer' })).toHaveAttribute('href', '/upgrade?source=trial_comeback');
    expect(row.compareDocumentPosition(screen.getByTestId('home-feed')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

// =============================================================================================
// Settings, Billing: the free plan summary
// =============================================================================================

describe('settings billing: the free scans are the server count, never a literal', () => {
  const summary = () => screen.getByTestId('billing-free-plan-summary').textContent ?? '';

  it.each([
    [3, '3 free AI food analyses'],
    [8, '8 free AI food analyses'],
    [1, '1 free AI food analysis'],
  ])('starterTotal %i reads "%s"', async (starterTotal, clause) => {
    server.entitlements = () => envelope(entitlementsOf({ foodScans: allowance({ starterTotal, remaining: 1 }) }));
    render(<BillingSettingsPage />);
    await settle();
    expect(summary()).toContain(`free plan — ${clause}, unlimited manual logging`);
    if (starterTotal !== 5) expect(summary()).not.toMatch(/\b5 free/);
  });

  it.each([
    ['the server sent no total', allowance({ starterTotal: null })],
    ['the total is zero', allowance({ starterTotal: 0, remaining: 0 })],
  ])('leaves the clause out when %s', async (_label, foodScans) => {
    server.entitlements = () => envelope(entitlementsOf({ foodScans }));
    render(<BillingSettingsPage />);
    await settle();
    expect(summary()).toContain('free plan — unlimited manual logging');
    expect(summary()).not.toMatch(/AI food anal/);
  });
});
