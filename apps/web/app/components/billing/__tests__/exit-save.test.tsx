/**
 * The web exit-save offer (docs/PAYWALL_DEFAULT_PLAN.md §6): the modal, the two triggers on
 * /upgrade, the per-browser cooldown and the analytics around it.
 *
 * The page shows the offer only when GET /api/billing/offer carries `exitSave`; every figure in the
 * modal comes from that payload. Network, analytics and toasts are mocked.
 *
 * The same modal in timed mode is the comeback offer (docs/CONVERSION_SPRINT_SPEC.md §4.8): opened
 * on /upgrade?source=trial_comeback by the person's offer, with the figures of the same payload.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { COMEBACK_CLAIM_FAILED, EXIT_SAVE_CLAIM_TIMEOUT_MS, type ComebackShowing, type ExitSaveShowing } from '@/hooks/useExitSaveOffer';
import type * as AnalyticsModule from '@/lib/analytics';
import type { ComebackOffer } from '@/lib/api/offers-client';
import { claimExitSaveShowing, exitSaveCooldownAllows, exitSaveCooldownKey } from '@/lib/billing/exit-save-cooldown';
import type { WebExitSaveOffer, WebOfferDto } from '@/lib/billing/offer-dto';
import { claimOfferBodySchema, offerEventBodySchema, openOfferBodySchema } from '@/lib/conversion/offers/http';

const track = vi.fn();
vi.mock('@/lib/analytics', async (orig) => {
  const actual = await orig<typeof AnalyticsModule>();
  return { ...actual, analytics: { ...actual.analytics, track: (...a: unknown[]) => track(...a) } };
});

const toast = vi.hoisted(() => ({ info: vi.fn(), error: vi.fn(), success: vi.fn() }));
vi.mock('sonner', () => ({ toast }));

const entitlementsState = {
  entitlements: { subscriptionsEnabled: true } as Record<string, unknown> | null,
  isPro: false,
  isLoading: false,
  refresh: vi.fn(async () => null),
  // `clientConfig.conversion` and `proPass.keepPro` as the shared store hands them on; null = the server sent none.
  conversion: null as Record<string, unknown> | null,
  keepPro: null as { showFrom: string; serverTime: string } | null,
};
vi.mock('@/hooks/useEntitlements', () => ({ useEntitlements: () => entitlementsState }));
// The person's comeback offer comes from this hook (its own tests cover it). Here it holds what a
// test puts in; `open` and `report` are the hook's actions, and the claim goes through the real
// offers client (a fetch the test answers).
const comeback = vi.hoisted(() => ({
  /** How many times a component asked the hook (mounting it is what asks the server for the offer). */
  uses: 0,
  offer: null as unknown,
  loading: false,
  open: vi.fn(),
  report: vi.fn(),
  refresh: vi.fn(),
  claim: vi.fn(),
}));
vi.mock('@/hooks/useComebackOffer', () => ({
  useComebackOffer: () => ({
    uses: (comeback.uses += 1),
    offer: comeback.offer,
    loading: comeback.loading,
    serverNow: () => null,
    refresh: comeback.refresh,
    open: comeback.open,
    claim: comeback.claim,
    report: comeback.report,
  }),
}));
vi.mock('@/components/layout/navbar', () => ({ Navbar: () => null }));
// The page reads only the signed-in user id from the auth store.
const authState = vi.hoisted(() => ({ user: null as { id: string } | null }));
vi.mock('@/stores/auth-store', () => ({
  useAuthStore: (selector: (state: { user: { id: string } | null }) => unknown) => selector(authState),
}));

import UpgradePage from '../../../upgrade/page';
import { COMEBACK_MODAL_COPY, ExitSaveModal, comebackDeadlineWhen, comebackModalCopy } from '../ExitSaveModal';

// Test inputs shaped like the documented offer body; not store prices.
const EXIT_SAVE: WebExitSaveOffer = {
  amount: 2999,
  interval: 'year',
  trialDays: 3,
  perMonthAmount: 249,
  referenceAmount: 3999,
  savedAmount: 1000,
  percent: 25,
  triggerOnCancel: true,
  cooldownDays: 30,
};
const OFFER: WebOfferDto = {
  currency: 'usd',
  defaultPlan: 'annual',
  plans: {
    monthly: { amount: 999, interval: 'month', trialDays: 7 },
    annual: { amount: 3999, interval: 'year', trialDays: 7, perMonthAmount: 333, launchDiscount: false },
  },
  anchor: { mode: 'monthly_12x', referenceAmount: 11988, savedAmount: 7989, percent: 66 },
  exitSave: EXIT_SAVE,
};

/** Strings the offer must never show: it can return after the cooldown, and nothing is a former price. */
const FORBIDDEN = [/one-time/i, /last chance/i, /limited time/i, /expires/i, /\bwas\b/i, /regular price/i, /original price/i, /best price we offer/i, /adaptive workouts/i, /\d+:\d{2}/];

const DAY_MS = 86_400_000;
const USER_ID = 'AAAAAAAA-1111-4222-8333-BBBBBBBBBBBB';
const COOLDOWN_KEY = 'fc_exit_save_shown_at_aaaaaaaa-1111-4222-8333-bbbbbbbbbbbb';

/** A working localStorage for the test (the runtime's own may be unavailable), with optional failures. */
function installLocalStorage(fail: { read?: boolean; write?: boolean } = {}) {
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => {
      if (fail.read) throw new Error('blocked');
      return values.has(key) ? values.get(key)! : null;
    },
    setItem: (key: string, value: string) => {
      if (fail.write) throw new Error('quota');
      values.set(key, String(value));
    },
    removeItem: (key: string) => void values.delete(key),
    clear: () => values.clear(),
    get length() {
      return values.size;
    },
  };
  Object.defineProperty(window, 'localStorage', { value: storage, configurable: true, writable: true });
  return { storage, fail };
}

const json = (body: unknown, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const eventsNamed = (name: string) => track.mock.calls.map((c) => c[0] as { name: string; properties: Record<string, unknown> }).filter((e) => e.name === name);
const exitEvents = () => track.mock.calls.map((c) => (c[0] as { name: string }).name).filter((n) => n.startsWith('Paywall Exit Offer'));

// ------------------------------------------------------------------------------------ the modal

describe('ExitSaveModal', () => {
  const showing = (over: Partial<ExitSaveShowing> = {}): ExitSaveShowing => ({ trigger: 'checkout_cancelled', exitSave: EXIT_SAVE, currency: 'usd', ...over });
  const noop = () => {};

  it('renders nothing while no offer is showing', () => {
    render(<ExitSaveModal showing={null} claiming={false} onClaim={noop} onDismiss={noop} />);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('trial variant after a cancelled checkout: every string of the copy deck, every figure from the payload', () => {
    render(<ExitSaveModal showing={showing()} claiming={false} onClaim={noop} onDismiss={noop} />);
    const dialog = screen.getByRole('dialog');
    expect(screen.getByTestId('exit-save-pill')).toHaveTextContent('SPECIAL OFFER · SAVE 25%');
    expect(screen.getByTestId('exit-save-title')).toHaveTextContent('A lower annual price');
    expect(screen.getByTestId('exit-save-subtitle')).toHaveTextContent('FitCircle Pro for $29.99/year.');
    expect(dialog).toHaveTextContent('Scan every meal, Fitzy as your AI coach, weekly plans and no ads.');
    const card = screen.getByTestId('exit-save-card');
    expect(card).toHaveTextContent('Annual plan');
    expect(screen.getByTestId('exit-save-reference')).toHaveTextContent('$39.99/year');
    expect(screen.getByTestId('exit-save-reference').tagName).toBe('S');
    expect(card).toHaveTextContent('This offer');
    expect(screen.getByTestId('exit-save-price')).toHaveTextContent('$29.99/year');
    expect(screen.getByTestId('exit-save-saving')).toHaveTextContent('You save $10.00 a year');
    expect(screen.getByTestId('exit-save-per-month')).toHaveTextContent('$2.49/mo, billed yearly');
    expect(screen.getByTestId('exit-save-claim')).toHaveTextContent('Start 3-day free trial');
    expect(screen.getByTestId('exit-save-claim-detail')).toHaveTextContent('$0 today, then $29.99/year after your 3-day trial.');
    expect(screen.getByTestId('exit-save-dismiss')).toHaveTextContent('Back to plans');
    expect(screen.getByTestId('exit-save-disclosure')).toHaveTextContent(
      "3-day free trial, then $29.99/year. Renews automatically every year at $29.99 until you cancel. Cancel anytime in Settings → Billing; cancel before the trial ends and you won't be charged."
    );
    expect(within(dialog).getByRole('link', { name: 'Terms' })).toHaveAttribute('href', '/terms');
    expect(within(dialog).getByRole('link', { name: 'Privacy' })).toHaveAttribute('href', '/privacy');
  });

  it('price-only variant on exit intent: no trial words anywhere', () => {
    render(<ExitSaveModal showing={showing({ trigger: 'exit_intent', exitSave: { ...EXIT_SAVE, trialDays: 0 } })} claiming={false} onClaim={noop} onDismiss={noop} />);
    const dialog = screen.getByRole('dialog');
    expect(screen.getByTestId('exit-save-title')).toHaveTextContent('Before you go');
    expect(screen.getByTestId('exit-save-claim')).toHaveTextContent('Get Pro for $29.99/year');
    expect(screen.getByTestId('exit-save-claim-detail')).toHaveTextContent('$29.99 due today');
    expect(screen.getByTestId('exit-save-dismiss')).toHaveTextContent('No thanks');
    expect(screen.getByTestId('exit-save-disclosure')).toHaveTextContent(
      '$29.99/year, charged today. Renews automatically every year at $29.99 until you cancel. Cancel anytime in Settings → Billing.'
    );
    expect(dialog.textContent).not.toMatch(/trial|free|\$0 today/i);
  });

  it('the trial length is whatever the payload says', () => {
    render(<ExitSaveModal showing={showing({ exitSave: { ...EXIT_SAVE, trialDays: 2 } })} claiming={false} onClaim={noop} onDismiss={noop} />);
    expect(screen.getByTestId('exit-save-claim')).toHaveTextContent('Start 2-day free trial');
    expect(screen.getByTestId('exit-save-disclosure')).toHaveTextContent('2-day free trial, then $29.99/year.');
  });

  it('announces as a modal dialog labelled by its title, and focus lands on the title', async () => {
    render(<ExitSaveModal showing={showing()} claiming={false} onClaim={noop} onDismiss={noop} />);
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    const title = screen.getByTestId('exit-save-title');
    expect(dialog.getAttribute('aria-labelledby')).toBe(title.id);
    expect(dialog.getAttribute('aria-describedby')).toBe(screen.getByTestId('exit-save-subtitle').id);
    await waitFor(() => expect(title).toHaveFocus());
  });

  it('screen readers get whole sentences; the struck figure and the pill glyphs are hidden from them', () => {
    render(<ExitSaveModal showing={showing()} claiming={false} onClaim={noop} onDismiss={noop} />);
    const dialog = screen.getByRole('dialog');
    const spoken = Array.from(dialog.querySelectorAll('.sr-only')).map((el) => el.textContent);
    expect(spoken).toContain('Special offer. Save 25 percent compared with the annual plan.');
    expect(spoken).toContain('Annual plan: $39.99 a year. This offer: $29.99 a year. You save $10.00 a year.');
    expect(spoken).toContain('$2.49 a month, billed yearly as $29.99.');
    expect(screen.getByTestId('exit-save-pill')).toHaveAttribute('aria-hidden', 'true');
    expect(screen.getByTestId('exit-save-reference').closest('[aria-hidden="true"]')).not.toBeNull();
    expect(screen.getByTestId('exit-save-per-month')).toHaveAttribute('aria-hidden', 'true');
  });

  it('the billed yearly price is the largest figure; the per-month figure is smaller', () => {
    render(<ExitSaveModal showing={showing()} claiming={false} onClaim={noop} onDismiss={noop} />);
    expect(screen.getByTestId('exit-save-price')).toHaveClass('text-title1');
    expect(screen.getByTestId('exit-save-per-month').parentElement).toHaveClass('text-footnote');
    expect(screen.getByTestId('exit-save-reference').closest('p')).toHaveClass('text-subhead');
  });

  it('says nothing that is not literally true (no scarcity, no former price, no countdown)', () => {
    for (const trialDays of [3, 0]) {
      for (const trigger of ['checkout_cancelled', 'exit_intent'] as const) {
        const { unmount } = render(<ExitSaveModal showing={showing({ trigger, exitSave: { ...EXIT_SAVE, trialDays } })} claiming={false} onClaim={noop} onDismiss={noop} />);
        const text = screen.getByRole('dialog').textContent ?? '';
        for (const pattern of FORBIDDEN) expect(text).not.toMatch(pattern);
        // Nothing about Circles here: they stay free, and the offer never suggests otherwise.
        expect(text).not.toMatch(/\bcircles?\b/i);
        unmount();
      }
    }
  });

  it('prints another currency as that currency', () => {
    const exitSave: WebExitSaveOffer = { ...EXIT_SAVE, amount: 4400, referenceAmount: 5800, savedAmount: 1400, percent: 24, perMonthAmount: 366 };
    render(<ExitSaveModal showing={showing({ exitSave, currency: 'jpy' })} claiming={false} onClaim={noop} onDismiss={noop} />);
    const dialog = screen.getByRole('dialog');
    expect(screen.getByTestId('exit-save-price')).toHaveTextContent('¥4,400/year');
    expect(screen.getByTestId('exit-save-reference')).toHaveTextContent('¥5,800/year');
    expect(screen.getByTestId('exit-save-saving')).toHaveTextContent('You save ¥1,400 a year');
    expect(screen.getByTestId('exit-save-per-month')).toHaveTextContent('¥366/mo, billed yearly');
    expect(screen.getByTestId('exit-save-claim-detail')).toHaveTextContent('¥0 today, then ¥4,400/year after your 3-day trial.');
    expect(dialog.textContent).not.toContain('$');
  });

  it('both buttons are disabled while the claim is in flight', () => {
    render(<ExitSaveModal showing={showing()} claiming onClaim={noop} onDismiss={noop} />);
    expect(screen.getByTestId('exit-save-claim')).toBeDisabled();
    expect(screen.getByTestId('exit-save-claim')).toHaveTextContent('Opening checkout…');
    expect(screen.getByTestId('exit-save-dismiss')).toBeDisabled();
  });

  it('the secondary button, Esc and the close button all call onDismiss; the primary calls onClaim', async () => {
    const user = userEvent.setup();
    const onDismiss = vi.fn();
    const onClaim = vi.fn();
    render(<ExitSaveModal showing={showing()} claiming={false} onClaim={onClaim} onDismiss={onDismiss} />);
    await user.click(screen.getByTestId('exit-save-dismiss'));
    expect(onDismiss).toHaveBeenCalledTimes(1);
    await user.keyboard('{Escape}');
    expect(onDismiss).toHaveBeenCalledTimes(2);
    await user.click(screen.getByRole('button', { name: 'Close' }));
    expect(onDismiss).toHaveBeenCalledTimes(3);
    await user.click(screen.getByTestId('exit-save-claim'));
    expect(onClaim).toHaveBeenCalledTimes(1);
  });
});

// ------------------------------------------------------------------------------------ cooldown

describe('exit-save cooldown (per person, per browser)', () => {
  const NOW = Date.UTC(2026, 11, 24, 12);
  let local: ReturnType<typeof installLocalStorage>;
  beforeEach(() => {
    local = installLocalStorage();
  });

  it('the key is the lower-cased user id', () => {
    expect(exitSaveCooldownKey(USER_ID)).toBe(COOLDOWN_KEY);
  });

  it('allows a first showing, refuses inside the cooldown, allows again at exactly the cooldown', () => {
    expect(exitSaveCooldownAllows(null, NOW, 30)).toBe(true);
    expect(exitSaveCooldownAllows(String(NOW - 1), NOW, 30)).toBe(false);
    expect(exitSaveCooldownAllows(String(NOW - 30 * DAY_MS + 1), NOW, 30)).toBe(false);
    expect(exitSaveCooldownAllows(String(NOW - 30 * DAY_MS), NOW, 30)).toBe(true);
    expect(exitSaveCooldownAllows(String(NOW - 7 * DAY_MS), NOW, 7)).toBe(true);
  });

  it('refuses a time in the future, a value that is not a time, and a cooldown that is not a positive whole number', () => {
    expect(exitSaveCooldownAllows(String(NOW + 1), NOW, 30)).toBe(false);
    for (const junk of ['', 'yesterday', '12.5', '-5', 'NaN', '1e3', ' 1 ']) expect(exitSaveCooldownAllows(junk, NOW, 30)).toBe(false);
    for (const days of [0, -1, 1.5, Number.NaN]) expect(exitSaveCooldownAllows(null, NOW, days)).toBe(false);
  });

  it('claimExitSaveShowing records the time before anything is shown, and only once per cooldown', () => {
    expect(claimExitSaveShowing(USER_ID, 30, NOW)).toBe(true);
    expect(window.localStorage.getItem(COOLDOWN_KEY)).toBe(String(NOW));
    expect(claimExitSaveShowing(USER_ID, 30, NOW + DAY_MS)).toBe(false);
    expect(window.localStorage.getItem(COOLDOWN_KEY)).toBe(String(NOW));
    expect(claimExitSaveShowing(USER_ID.toLowerCase(), 30, NOW + 30 * DAY_MS)).toBe(true);
    expect(window.localStorage.getItem(COOLDOWN_KEY)).toBe(String(NOW + 30 * DAY_MS));
  });

  it('is per person: another account on the same browser has its own clock', () => {
    expect(claimExitSaveShowing(USER_ID, 30, NOW)).toBe(true);
    expect(claimExitSaveShowing('cccccccc-1111-4222-8333-dddddddddddd', 30, NOW)).toBe(true);
  });

  it('no user id, or storage that throws on read or on write: not allowed', () => {
    expect(claimExitSaveShowing(null, 30, NOW)).toBe(false);
    expect(claimExitSaveShowing('', 30, NOW)).toBe(false);
    local.fail.read = true;
    expect(claimExitSaveShowing(USER_ID, 30, NOW)).toBe(false);
    local.fail.read = false;
    local.fail.write = true;
    expect(claimExitSaveShowing(USER_ID, 30, NOW)).toBe(false);
    local.fail.write = false;
    expect(window.localStorage.length).toBe(0);
    expect(claimExitSaveShowing(USER_ID, 30, NOW)).toBe(true);
  });
});

// ------------------------------------------------------------------------------------ the page

describe('/upgrade exit-save triggers', () => {
  const originalLocation = window.location;
  const assign = vi.fn();
  let replaceState: ReturnType<typeof vi.spyOn>;
  let offerBody: unknown;
  let checkoutResponse: ReturnType<typeof json> | Promise<ReturnType<typeof json>>;
  let fetchMock: ReturnType<typeof vi.fn>;
  let now: number;
  let finePointer: boolean;
  let visibility: DocumentVisibilityState;
  let local: ReturnType<typeof installLocalStorage>;

  const setUrl = (search: string) => {
    Object.defineProperty(window, 'location', { configurable: true, value: { pathname: '/upgrade', search, assign } });
  };
  const offerCalls = () => fetchMock.mock.calls.filter(([url]) => String(url).startsWith('/api/billing/offer')).length;
  const checkoutCalls = () => fetchMock.mock.calls.filter(([url]) => String(url).startsWith('/api/billing/checkout'));
  const leaveThroughTheTop = (init: MouseEventInit = {}) =>
    act(() => {
      fireEvent.mouseOut(document.documentElement, { relatedTarget: null, clientY: 0, ...init });
    });
  /**
   * React runs the page's effects (the cancel-return decision, the exit-intent listener) a moment
   * after the plans are drawn. An empty async act waits for them, so a test never fires an event
   * before the listener exists, and "nothing opened" is asserted after the page had its chance.
   */
  const settle = () => act(async () => {});
  const renderPage = async () => {
    render(<UpgradePage />);
    await screen.findByTestId('plan-annual');
    await settle();
  };
  const advance = (ms: number) => {
    now += ms;
  };

  beforeEach(() => {
    track.mockReset();
    toast.info.mockReset();
    toast.error.mockReset();
    assign.mockReset();
    local = installLocalStorage();
    sessionStorage.clear();
    entitlementsState.entitlements = { subscriptionsEnabled: true };
    entitlementsState.isPro = false;
    entitlementsState.isLoading = false;
    entitlementsState.conversion = null;
    entitlementsState.keepPro = null;
    entitlementsState.refresh.mockClear();
    // No comeback offer unless a test holds one.
    comeback.uses = 0;
    comeback.offer = null;
    comeback.loading = false;
    for (const fn of [comeback.open, comeback.report, comeback.refresh, comeback.claim]) fn.mockReset();
    comeback.report.mockResolvedValue({ ok: true, data: null });
    authState.user = { id: USER_ID };
    offerBody = OFFER;
    checkoutResponse = json({ url: 'https://checkout.stripe.test/s' });
    fetchMock = vi.fn(async (url: string) => {
      if (String(url).startsWith('/api/billing/offer')) return json(offerBody);
      if (String(url).startsWith('/api/billing/checkout')) return checkoutResponse;
      return json({});
    });
    global.fetch = fetchMock as unknown as typeof fetch;
    now = Date.UTC(2026, 11, 24, 12);
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    finePointer = false;
    vi.mocked(window.matchMedia).mockImplementation(
      (query: string) =>
        ({
          matches: finePointer && query === '(hover: hover) and (pointer: fine)',
          media: query,
          onchange: null,
          addListener: vi.fn(),
          removeListener: vi.fn(),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          dispatchEvent: vi.fn(),
        }) as unknown as MediaQueryList
    );
    visibility = 'visible';
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
    replaceState = vi.spyOn(window.history, 'replaceState').mockImplementation(() => {});
    setUrl('');
  });
  afterEach(() => {
    // Unmount first, while the test doubles are still in place: an effect that is still pending
    // must not run against a restored (empty) matchMedia.
    cleanup();
    Object.defineProperty(window, 'location', { configurable: true, value: originalLocation });
    delete (document as unknown as Record<string, unknown>).visibilityState;
    authState.user = null;
    vi.restoreAllMocks();
  });

  describe('trigger 1: back from a cancelled Stripe checkout', () => {
    it('opens for plan=annual with triggerOnCancel, after the plan was captured and the query stripped', async () => {
      setUrl('?checkout=cancelled&plan=annual');
      sessionStorage.setItem('fc_checkout_context', JSON.stringify({ plan: 'annual', source: 'streak_shield', at: now }));
      render(<UpgradePage />);
      expect(await screen.findByTestId('exit-save-modal')).toBeInTheDocument();
      expect(screen.getByTestId('exit-save-title')).toHaveTextContent('A lower annual price');
      expect(screen.getByTestId('exit-save-dismiss')).toHaveTextContent('Back to plans');
      expect(replaceState).toHaveBeenCalledWith(null, '', '/upgrade');

      // The cancel itself is still reported as before.
      expect(eventsNamed('Purchase Cancelled')).toEqual([
        { name: 'Purchase Cancelled', properties: { source: 'streak_shield', store: 'stripe', plan: 'annual', product_id: 'stripe_pro_annual' } },
      ]);
      // Shown once: the time is recorded under the lower-cased user id, and Viewed fired once.
      expect(window.localStorage.getItem(COOLDOWN_KEY)).toBe(String(now));
      expect(eventsNamed('Paywall Exit Offer Viewed')).toEqual([
        {
          name: 'Paywall Exit Offer Viewed',
          properties: {
            source: 'streak_shield',
            trigger: 'checkout_cancelled',
            exit_offering_id: 'stripe_pro_annual_save',
            discount_percent: 25,
            is_hard: false,
            primary_offering_id: 'stripe_pro_annual',
            trial_eligible: true,
            trial_days_offered: 3,
          },
        },
      ]);
    });

    it.each(['annual_save', 'monthly', 'lifetime', 'ANNUAL', ''])('never opens for plan=%s', async (plan) => {
      setUrl(`?checkout=cancelled&plan=${plan}`);
      await renderPage();
      expect(screen.queryByTestId('exit-save-modal')).toBeNull();
      expect(exitEvents()).toEqual([]);
      expect(window.localStorage.getItem(COOLDOWN_KEY)).toBeNull();
    });

    it('the first offer read fails and "Try again" succeeds: the offer still opens, exactly once', async () => {
      let offerReads = 0;
      fetchMock.mockImplementation(async (url: string) => {
        if (String(url).startsWith('/api/billing/offer')) return ++offerReads === 1 ? json({ error: 'boom' }, 500) : json(offerBody);
        if (String(url).startsWith('/api/billing/checkout')) return checkoutResponse;
        return json({});
      });
      const user = userEvent.setup();
      setUrl('?checkout=cancelled&plan=annual');
      render(<UpgradePage />);
      // "Pricing unavailable" is not an answer about the offer: nothing is decided, stored or reported yet.
      await screen.findByTestId('pricing-unavailable');
      await settle();
      expect(screen.queryByTestId('exit-save-modal')).toBeNull();
      expect(window.localStorage.length).toBe(0);
      expect(exitEvents()).toEqual([]);

      await user.click(screen.getByRole('button', { name: 'Try again' }));
      expect(await screen.findByTestId('exit-save-modal')).toBeInTheDocument();
      expect(screen.getByTestId('exit-save-title')).toHaveTextContent('A lower annual price');
      expect(eventsNamed('Paywall Exit Offer Viewed').map((e) => e.properties.trigger)).toEqual(['checkout_cancelled']);
      expect(window.localStorage.getItem(COOLDOWN_KEY)).toBe(String(now));
    });

    it('a real offer without exitSave closes the decision: a later offer that carries it does not open on this page', async () => {
      let offerReads = 0;
      fetchMock.mockImplementation(async (url: string) => {
        if (String(url).startsWith('/api/billing/offer')) return json(++offerReads === 1 ? { ...OFFER, exitSave: undefined } : offerBody);
        if (String(url).startsWith('/api/billing/checkout')) return json({ error: 'PRICE_CHANGED', message: 'Prices were updated. Reload this page to continue.' }, 409);
        return json({});
      });
      const user = userEvent.setup();
      setUrl('?checkout=cancelled&plan=annual');
      await renderPage();
      expect(screen.queryByTestId('exit-save-modal')).toBeNull();
      // A refetch (after PRICE_CHANGED) now brings exitSave: the cancel return was already answered.
      await user.click(screen.getByTestId('checkout-button'));
      await waitFor(() => expect(offerReads).toBe(2));
      await settle();
      expect(screen.queryByTestId('exit-save-modal')).toBeNull();
      expect(exitEvents()).toEqual([]);
    });

    it('never opens without the plan parameter, or on a normal visit', async () => {
      setUrl('?checkout=cancelled');
      await renderPage();
      expect(screen.queryByTestId('exit-save-modal')).toBeNull();
      expect(window.localStorage.getItem(COOLDOWN_KEY)).toBeNull();
    });

    it('a cancelled exit-save checkout reports its own product and shows no modal', async () => {
      setUrl('?checkout=cancelled&plan=annual_save');
      await renderPage();
      expect(eventsNamed('Purchase Cancelled')).toEqual([
        { name: 'Purchase Cancelled', properties: { source: 'pricing_page', store: 'stripe', plan: 'annual', product_id: 'stripe_pro_annual_save' } },
      ]);
      expect(screen.queryByTestId('exit-save-modal')).toBeNull();
    });

    it('needs triggerOnCancel', async () => {
      offerBody = { ...OFFER, exitSave: { ...EXIT_SAVE, triggerOnCancel: false } };
      setUrl('?checkout=cancelled&plan=annual');
      await renderPage();
      expect(screen.queryByTestId('exit-save-modal')).toBeNull();
      expect(window.localStorage.getItem(COOLDOWN_KEY)).toBeNull();
      expect(exitEvents()).toEqual([]);
    });

    it('kill switch: no exitSave in the payload means no modal, no storage write and no event', async () => {
      offerBody = { ...OFFER, exitSave: undefined };
      finePointer = true;
      setUrl('?checkout=cancelled&plan=annual');
      await renderPage();
      advance(60_000);
      leaveThroughTheTop();
      expect(screen.queryByTestId('exit-save-modal')).toBeNull();
      expect(exitEvents()).toEqual([]);
      expect(window.localStorage.length).toBe(0);
    });

    it('an exit offer whose reference is not the annual price on the page is dropped', async () => {
      offerBody = { ...OFFER, exitSave: { ...EXIT_SAVE, referenceAmount: 5999 } };
      setUrl('?checkout=cancelled&plan=annual');
      await renderPage();
      expect(screen.queryByTestId('exit-save-modal')).toBeNull();
      expect(window.localStorage.length).toBe(0);
    });

    it('never opens for a Pro member', async () => {
      entitlementsState.isPro = true;
      setUrl('?checkout=cancelled&plan=annual');
      render(<UpgradePage />);
      await screen.findByText(/already Pro/);
      await waitFor(() => expect(offerCalls()).toBe(1));
      await settle();
      expect(screen.queryByTestId('exit-save-modal')).toBeNull();
      expect(window.localStorage.length).toBe(0);
    });

    it('never opens for a rewarded-pass holder who is shown the plans to keep Pro (the server does not sell them this price)', async () => {
      const keepPro = { showFrom: '2027-01-08T12:00:00.000Z', serverTime: '2027-01-08T13:00:00.000Z' };
      entitlementsState.isPro = true;
      entitlementsState.entitlements = { subscriptionsEnabled: true, subscription: { source: 'rewarded_pass' }, proPass: { active: true, keepPro } };
      entitlementsState.keepPro = keepPro;
      finePointer = true;
      sessionStorage.setItem('fc_checkout_context', JSON.stringify({ plan: 'annual', source: 'pass_keep_pro', flow: 'keep_pro', at: now }));
      setUrl('?checkout=cancelled&plan=annual');
      await renderPage();
      // The plans are on screen (not the already-Pro state), and neither trigger opens the offer.
      expect(screen.queryByText(/already Pro/)).toBeNull();
      advance(60_000);
      leaveThroughTheTop();
      await settle();
      expect(screen.queryByTestId('exit-save-modal')).toBeNull();
      expect(exitEvents()).toEqual([]);
      expect(window.localStorage.getItem(COOLDOWN_KEY)).toBeNull();
      expect(comeback.open).not.toHaveBeenCalled();
    });

    it('never opens when the signed-in user id is unknown', async () => {
      authState.user = null;
      setUrl('?checkout=cancelled&plan=annual');
      await renderPage();
      expect(screen.queryByTestId('exit-save-modal')).toBeNull();
      expect(window.localStorage.length).toBe(0);
      expect(exitEvents()).toEqual([]);
    });

    it('price-only variant for someone who is not trial-eligible: trial_eligible false and no trial_days_offered', async () => {
      offerBody = { ...OFFER, exitSave: { ...EXIT_SAVE, trialDays: 0 } };
      setUrl('?checkout=cancelled&plan=annual');
      render(<UpgradePage />);
      expect(await screen.findByTestId('exit-save-claim')).toHaveTextContent('Get Pro for $29.99/year');
      const [viewed] = eventsNamed('Paywall Exit Offer Viewed');
      expect(viewed.properties).toEqual({
        source: 'pricing_page',
        trigger: 'checkout_cancelled',
        exit_offering_id: 'stripe_pro_annual_save',
        discount_percent: 25,
        is_hard: false,
        primary_offering_id: 'stripe_pro_annual',
        trial_eligible: false,
      });
    });
  });

  describe('cooldown', () => {
    const cancelled = async () => {
      setUrl('?checkout=cancelled&plan=annual');
      await renderPage();
    };

    it('does not show again inside the cooldown', async () => {
      window.localStorage.setItem(COOLDOWN_KEY, String(now - 29 * DAY_MS));
      await cancelled();
      expect(screen.queryByTestId('exit-save-modal')).toBeNull();
      expect(exitEvents()).toEqual([]);
      expect(window.localStorage.getItem(COOLDOWN_KEY)).toBe(String(now - 29 * DAY_MS));
    });

    it('shows again once the cooldown has passed, and restarts the clock', async () => {
      window.localStorage.setItem(COOLDOWN_KEY, String(now - 30 * DAY_MS));
      setUrl('?checkout=cancelled&plan=annual');
      render(<UpgradePage />);
      expect(await screen.findByTestId('exit-save-modal')).toBeInTheDocument();
      expect(window.localStorage.getItem(COOLDOWN_KEY)).toBe(String(now));
    });

    it('uses the cooldown the server sent', async () => {
      offerBody = { ...OFFER, exitSave: { ...EXIT_SAVE, cooldownDays: 7 } };
      window.localStorage.setItem(COOLDOWN_KEY, String(now - 8 * DAY_MS));
      setUrl('?checkout=cancelled&plan=annual');
      render(<UpgradePage />);
      expect(await screen.findByTestId('exit-save-modal')).toBeInTheDocument();
    });

    it('a stored time in the future, or a value that is not a time, shows nothing', async () => {
      window.localStorage.setItem(COOLDOWN_KEY, String(now + DAY_MS));
      await cancelled();
      expect(screen.queryByTestId('exit-save-modal')).toBeNull();
    });

    it('a value that is not a time shows nothing', async () => {
      window.localStorage.setItem(COOLDOWN_KEY, 'soon');
      await cancelled();
      expect(screen.queryByTestId('exit-save-modal')).toBeNull();
      expect(exitEvents()).toEqual([]);
    });

    it('localStorage throwing on read shows nothing and fires nothing', async () => {
      local.fail.read = true;
      await cancelled();
      expect(screen.queryByTestId('exit-save-modal')).toBeNull();
      expect(exitEvents()).toEqual([]);
    });

    it('localStorage throwing on write shows nothing and fires nothing', async () => {
      local.fail.write = true;
      await cancelled();
      expect(screen.queryByTestId('exit-save-modal')).toBeNull();
      expect(exitEvents()).toEqual([]);
    });
  });

  describe('trigger 2: exit intent (desktop pointers only)', () => {
    it('opens when the pointer leaves through the top, at least five seconds after the plans appeared', async () => {
      finePointer = true;
      setUrl('?source=landing');
      await renderPage();

      advance(4999);
      leaveThroughTheTop();
      expect(screen.queryByTestId('exit-save-modal')).toBeNull();

      advance(1);
      leaveThroughTheTop();
      expect(await screen.findByTestId('exit-save-modal')).toBeInTheDocument();
      expect(screen.getByTestId('exit-save-title')).toHaveTextContent('Before you go');
      expect(screen.getByTestId('exit-save-dismiss')).toHaveTextContent('No thanks');
      expect(window.localStorage.getItem(COOLDOWN_KEY)).toBe(String(now));
      expect(eventsNamed('Paywall Exit Offer Viewed').map((e) => e.properties)).toEqual([
        {
          source: 'landing',
          trigger: 'exit_intent',
          exit_offering_id: 'stripe_pro_annual_save',
          discount_percent: 25,
          is_hard: false,
          primary_offering_id: 'stripe_pro_annual',
          trial_eligible: true,
          trial_days_offered: 3,
        },
      ]);
    });

    it('never on a touch or coarse pointer', async () => {
      finePointer = false;
      await renderPage();
      advance(60_000);
      leaveThroughTheTop();
      expect(screen.queryByTestId('exit-save-modal')).toBeNull();
      expect(window.localStorage.length).toBe(0);
    });

    it('only for a real exit through the top: not into another element, not below the top edge', async () => {
      finePointer = true;
      await renderPage();
      advance(60_000);
      leaveThroughTheTop({ relatedTarget: document.body });
      leaveThroughTheTop({ clientY: 12 });
      expect(screen.queryByTestId('exit-save-modal')).toBeNull();
      leaveThroughTheTop({ clientY: -3 });
      expect(await screen.findByTestId('exit-save-modal')).toBeInTheDocument();
    });

    it('not while the tab is hidden', async () => {
      finePointer = true;
      await renderPage();
      advance(60_000);
      visibility = 'hidden';
      leaveThroughTheTop();
      expect(screen.queryByTestId('exit-save-modal')).toBeNull();
      expect(window.localStorage.length).toBe(0);
    });

    it('not after a checkout was started in this page load', async () => {
      finePointer = true;
      const user = userEvent.setup();
      checkoutResponse = json({ error: 'Could not start checkout' }, 500);
      await renderPage();
      await user.click(screen.getByTestId('checkout-button'));
      await waitFor(() => expect(toast.error).toHaveBeenCalled());
      advance(60_000);
      leaveThroughTheTop();
      expect(screen.queryByTestId('exit-save-modal')).toBeNull();
      expect(exitEvents()).toEqual([]);
    });

    it('respects the cooldown', async () => {
      finePointer = true;
      window.localStorage.setItem(COOLDOWN_KEY, String(now - DAY_MS));
      await renderPage();
      advance(60_000);
      leaveThroughTheTop();
      expect(screen.queryByTestId('exit-save-modal')).toBeNull();
    });
  });

  describe('once per page load', () => {
    it('after it was dismissed, nothing brings it back on this page, even with the stored time gone', async () => {
      finePointer = true;
      const user = userEvent.setup();
      setUrl('?checkout=cancelled&plan=annual');
      render(<UpgradePage />);
      await user.click(await screen.findByTestId('exit-save-dismiss'));
      await waitFor(() => expect(screen.queryByTestId('exit-save-modal')).toBeNull());

      window.localStorage.clear();
      advance(60_000);
      leaveThroughTheTop();
      leaveThroughTheTop();
      expect(screen.queryByTestId('exit-save-modal')).toBeNull();
      expect(eventsNamed('Paywall Exit Offer Viewed')).toHaveLength(1);
      expect(window.localStorage.length).toBe(0);
    });

    it('a second exit intent while it is open does nothing', async () => {
      finePointer = true;
      await renderPage();
      advance(5000);
      leaveThroughTheTop();
      await screen.findByTestId('exit-save-modal');
      leaveThroughTheTop();
      expect(eventsNamed('Paywall Exit Offer Viewed')).toHaveLength(1);
      expect(screen.getAllByTestId('exit-save-modal')).toHaveLength(1);
    });
  });

  describe('dismiss', () => {
    const open = async () => {
      setUrl('?checkout=cancelled&plan=annual');
      render(<UpgradePage />);
      await screen.findByTestId('exit-save-modal');
    };
    const expectDismissedOnce = async () => {
      await waitFor(() => expect(screen.queryByTestId('exit-save-modal')).toBeNull());
      const viewed = eventsNamed('Paywall Exit Offer Viewed');
      const dismissed = eventsNamed('Paywall Exit Offer Dismissed');
      expect(dismissed).toHaveLength(1);
      // The follow-up event repeats the properties fixed when the offer was shown.
      expect(dismissed[0].properties).toEqual(viewed[0].properties);
      expect(eventsNamed('Paywall Exit Offer Claimed')).toHaveLength(0);
      expect(checkoutCalls()).toHaveLength(0);
      // Still on the pricing page.
      expect(screen.getByTestId('plan-annual')).toBeInTheDocument();
      expect(assign).not.toHaveBeenCalled();
    };

    it('the secondary button', async () => {
      const user = userEvent.setup();
      await open();
      await user.click(screen.getByTestId('exit-save-dismiss'));
      await expectDismissedOnce();
    });

    it('Esc', async () => {
      const user = userEvent.setup();
      await open();
      await user.keyboard('{Escape}');
      await expectDismissedOnce();
    });

    it('the close button', async () => {
      const user = userEvent.setup();
      await open();
      await user.click(screen.getByRole('button', { name: 'Close' }));
      await expectDismissedOnce();
    });

    it('a click on the backdrop', async () => {
      await open();
      const backdrop = document.querySelector('[data-state="open"].fixed.inset-0');
      expect(backdrop).not.toBeNull();
      await act(async () => {
        fireEvent.pointerDown(backdrop!, { button: 0, ctrlKey: false, pointerType: 'mouse' });
      });
      await expectDismissedOnce();
    });
  });

  describe('claim', () => {
    const open = async () => {
      // The entry point was remembered when the annual checkout started (Stripe's cancel URL has no source).
      sessionStorage.setItem('fc_checkout_context', JSON.stringify({ plan: 'annual', source: 'streak_shield', at: now }));
      setUrl('?checkout=cancelled&plan=annual');
      render(<UpgradePage />);
      await screen.findByTestId('exit-save-modal');
    };

    it('posts annual_save with what the modal showed, reports the claim, remembers the checkout and goes to Stripe', async () => {
      const user = userEvent.setup();
      await open();
      await user.click(screen.getByTestId('exit-save-claim'));
      await waitFor(() => expect(assign).toHaveBeenCalledWith('https://checkout.stripe.test/s'));

      expect(checkoutCalls()).toHaveLength(1);
      // The request carries exactly this, plus the abort signal of the claim's time limit.
      const { signal, ...sent } = checkoutCalls()[0][1] as RequestInit;
      expect(sent).toEqual({
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-client-timezone': Intl.DateTimeFormat().resolvedOptions().timeZone },
        body: JSON.stringify({ plan: 'annual_save', expect: { amount: 2999, currency: 'usd', trialDays: 3 } }),
      });
      expect(signal).toBeInstanceOf(AbortSignal);
      expect(signal?.aborted).toBe(false);

      const viewed = eventsNamed('Paywall Exit Offer Viewed');
      const claimed = eventsNamed('Paywall Exit Offer Claimed');
      expect(claimed).toHaveLength(1);
      expect(claimed[0].properties).toEqual(viewed[0].properties);
      expect(claimed[0].properties).toMatchObject({ source: 'streak_shield', trigger: 'checkout_cancelled' });
      expect(eventsNamed('Paywall Exit Offer Dismissed')).toHaveLength(0);
      expect(eventsNamed('Purchase Started')).toEqual([
        { name: 'Purchase Started', properties: { source: 'streak_shield', plan: 'annual', product_id: 'stripe_pro_annual_save', store: 'stripe' } },
      ]);
      // Claimed is reported before the purchase starts.
      const order = track.mock.calls.map((c) => (c[0] as { name: string }).name);
      expect(order.indexOf('Paywall Exit Offer Claimed')).toBeLessThan(order.indexOf('Purchase Started'));

      // The Stripe return pages will read this back.
      expect(JSON.parse(sessionStorage.getItem('fc_checkout_context') ?? '{}')).toMatchObject({ plan: 'annual_save', source: 'streak_shield' });
      await waitFor(() => expect(screen.queryByTestId('exit-save-modal')).toBeNull());
    });

    it('carries only the tracking-plan properties (nothing about the person, no amounts)', async () => {
      const user = userEvent.setup();
      await open();
      await user.click(screen.getByTestId('exit-save-claim'));
      await waitFor(() => expect(assign).toHaveBeenCalled());
      const allowed = ['source', 'trigger', 'exit_offering_id', 'discount_percent', 'is_hard', 'primary_offering_id', 'trial_eligible', 'trial_days_offered'];
      for (const name of ['Paywall Exit Offer Viewed', 'Paywall Exit Offer Claimed']) {
        for (const event of eventsNamed(name)) {
          expect(Object.keys(event.properties).every((key) => allowed.includes(key))).toBe(true);
          expect(JSON.stringify(event.properties)).not.toContain(USER_ID.toLowerCase());
        }
      }
    });

    it.each([
      ['403 OFFER_UNAVAILABLE', json({ error: 'OFFER_UNAVAILABLE', message: 'This offer is not available.' }, 403), 'This offer is not available.', 'forbidden'],
      ['409 PRICE_CHANGED', json({ error: 'PRICE_CHANGED', message: 'Prices were updated. Reload this page to continue.' }, 409), 'Prices were updated. Reload this page to continue.', 'validation'],
    ])('a refused claim (%s) closes the modal, shows the server message, reports the failure and refetches', async (_label, response, message, errorKind) => {
      checkoutResponse = response;
      const user = userEvent.setup();
      await open();
      expect(offerCalls()).toBe(1);
      await user.click(screen.getByTestId('exit-save-claim'));
      await waitFor(() => expect(screen.queryByTestId('exit-save-modal')).toBeNull());
      expect(toast.info).toHaveBeenCalledWith(message);
      expect(eventsNamed('Purchase Failed')).toEqual([
        { name: 'Purchase Failed', properties: { source: 'streak_shield', plan: 'annual', product_id: 'stripe_pro_annual_save', store: 'stripe', error_kind: errorKind } },
      ]);
      await waitFor(() => expect(offerCalls()).toBe(2));
      // A refusal is not a dismissal, and nobody is sent anywhere.
      expect(eventsNamed('Paywall Exit Offer Dismissed')).toHaveLength(0);
      expect(eventsNamed('Paywall Exit Offer Claimed')).toHaveLength(1);
      expect(assign).not.toHaveBeenCalled();
      expect(sessionStorage.getItem('fc_checkout_context')).toBeNull();
    });

    it('a network failure closes the modal with the generic message and refetches', async () => {
      fetchMock.mockImplementation(async (url: string) => {
        if (String(url).startsWith('/api/billing/offer')) return json(offerBody);
        if (String(url).startsWith('/api/billing/checkout')) throw new Error('Failed to fetch');
        return json({});
      });
      const user = userEvent.setup();
      await open();
      await user.click(screen.getByTestId('exit-save-claim'));
      await waitFor(() => expect(screen.queryByTestId('exit-save-modal')).toBeNull());
      // The showing was recorded when the modal opened, so the offer does not return before the
      // cooldown has passed: the message must not ask the person to try it again.
      expect(toast.error).toHaveBeenCalledWith('Could not start checkout for this offer.');
      expect(toast.error).not.toHaveBeenCalledWith(expect.stringMatching(/try again/i));
      expect(eventsNamed('Purchase Failed')).toHaveLength(1);
      await waitFor(() => expect(offerCalls()).toBe(2));
      expect(assign).not.toHaveBeenCalled();
    });

    it('after a refused claim the page shows what the server offers now, and the offer does not reopen', async () => {
      checkoutResponse = json({ error: 'OFFER_UNAVAILABLE', message: 'This offer is not available.' }, 403);
      finePointer = true;
      const user = userEvent.setup();
      await open();
      offerBody = { ...OFFER, exitSave: undefined, plans: { ...OFFER.plans!, annual: { ...OFFER.plans!.annual, amount: 4999, perMonthAmount: 416 } } };
      await user.click(screen.getByTestId('exit-save-claim'));
      await waitFor(() => expect(screen.getByTestId('plan-annual')).toHaveTextContent('$49.99/yr'));
      advance(60_000);
      leaveThroughTheTop();
      expect(screen.queryByTestId('exit-save-modal')).toBeNull();
    });

    it('a claim that gets no answer in time gives the page back: closed through the failure path, and a late answer is not followed', async () => {
      let release: (value: ReturnType<typeof json>) => void = () => {};
      checkoutResponse = new Promise((resolve) => {
        release = resolve;
      });
      await open();
      expect(offerCalls()).toBe(1);

      // Only the claim's own timer is faked, and only from here on.
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        fireEvent.click(screen.getByTestId('exit-save-claim'));
        await act(async () => {});
        expect(screen.getByTestId('exit-save-claim')).toBeDisabled();
        const signal = (checkoutCalls()[0][1] as RequestInit).signal!;

        // One millisecond short: still waiting, still not dismissible.
        await act(async () => {
          vi.advanceTimersByTime(EXIT_SAVE_CLAIM_TIMEOUT_MS - 1);
        });
        fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
        expect(screen.getByTestId('exit-save-modal')).toBeInTheDocument();
        expect(signal.aborted).toBe(false);

        await act(async () => {
          vi.advanceTimersByTime(1);
        });
        expect(signal.aborted).toBe(true);
      } finally {
        vi.useRealTimers();
      }

      await waitFor(() => expect(screen.queryByTestId('exit-save-modal')).toBeNull());
      // The showing was recorded when the modal opened, so the offer does not return before the
      // cooldown has passed: the message must not ask the person to try it again.
      expect(toast.error).toHaveBeenCalledWith('Could not start checkout for this offer.');
      expect(toast.error).not.toHaveBeenCalledWith(expect.stringMatching(/try again/i));
      expect(eventsNamed('Purchase Failed')).toEqual([
        { name: 'Purchase Failed', properties: { source: 'streak_shield', plan: 'annual', product_id: 'stripe_pro_annual_save', store: 'stripe', error_kind: 'network' } },
      ]);
      await waitFor(() => expect(offerCalls()).toBe(2));
      // Still exactly one Claimed for the one Viewed, and no Dismissed.
      expect(eventsNamed('Paywall Exit Offer Viewed')).toHaveLength(1);
      expect(eventsNamed('Paywall Exit Offer Claimed')).toHaveLength(1);
      expect(eventsNamed('Paywall Exit Offer Dismissed')).toHaveLength(0);
      // The plan cards work again.
      expect(screen.getByTestId('checkout-button')).not.toBeDisabled();

      // The answer arrives after all: nobody is redirected, nothing more is reported.
      await act(async () => {
        release(json({ url: 'https://checkout.stripe.test/late' }));
      });
      await settle();
      expect(assign).not.toHaveBeenCalled();
      expect(sessionStorage.getItem('fc_checkout_context') ?? '').not.toContain('annual_save');
      expect(eventsNamed('Purchase Failed')).toHaveLength(1);
      expect(toast.error).toHaveBeenCalledTimes(1);
    });

    it('an answer inside the time limit clears the timer: nothing fires later', async () => {
      const user = userEvent.setup();
      const clear = vi.spyOn(globalThis, 'clearTimeout');
      await open();
      await user.click(screen.getByTestId('exit-save-claim'));
      await waitFor(() => expect(assign).toHaveBeenCalledTimes(1));
      expect(clear).toHaveBeenCalled();
      expect(toast.error).not.toHaveBeenCalled();
      expect(eventsNamed('Purchase Failed')).toHaveLength(0);
    });

    it('while the claim is in flight the offer cannot be dismissed or claimed twice', async () => {
      let release: (value: ReturnType<typeof json>) => void = () => {};
      checkoutResponse = new Promise((resolve) => {
        release = resolve;
      });
      const user = userEvent.setup();
      await open();
      await user.click(screen.getByTestId('exit-save-claim'));
      await waitFor(() => expect(screen.getByTestId('exit-save-claim')).toHaveTextContent('Opening checkout…'));
      expect(screen.getByTestId('exit-save-claim')).toBeDisabled();

      await user.keyboard('{Escape}');
      await user.click(screen.getByRole('button', { name: 'Close' }));
      expect(screen.getByTestId('exit-save-modal')).toBeInTheDocument();
      expect(eventsNamed('Paywall Exit Offer Dismissed')).toHaveLength(0);
      expect(checkoutCalls()).toHaveLength(1);

      await act(async () => {
        release(json({ url: 'https://checkout.stripe.test/s' }));
      });
      await waitFor(() => expect(assign).toHaveBeenCalledTimes(1));
      expect(eventsNamed('Paywall Exit Offer Claimed')).toHaveLength(1);
    });
  });

  // ------------------------------------------------------- the comeback offer (timed mode, §4.8)

  describe('comeback offer: /upgrade?source=trial_comeback opens the modal in timed mode', () => {
    type Answer = ReturnType<typeof json>;
    let claimAnswer: Answer | Promise<Answer> | Error;
    /** Set to make the checkout request itself fail (no answer). */
    let checkoutFailure: Error | null;
    const CLAIM_URL = `/api/mobile/offers/${OFFER_ID}/claim`;
    const claimCalls = () => fetchMock.mock.calls.filter(([url]) => String(url) === CLAIM_URL);
    const callIndex = (prefix: string) => fetchMock.mock.calls.findIndex(([url]) => String(url).startsWith(prefix));
    const comebackEvents = () =>
      track.mock.calls.map((c) => c[0] as { name: string; properties: Record<string, unknown> }).filter((e) => e.name.startsWith('Comeback Offer'));
    const reports = () => comeback.report.mock.calls.map((c) => c[0] as Record<string, unknown>);
    const modalState = () => screen.getByTestId('exit-save-modal').getAttribute('data-comeback-state');
    const openComeback = async () => {
      const view = render(<UpgradePage />);
      await screen.findByTestId('exit-save-modal');
      await settle();
      return view;
    };
    /** Lets a chain of answered requests run on until `done` (timers may be faked, so no waitFor). */
    const flushUntil = async (done: () => boolean) => {
      for (let i = 0; i < 500 && !done(); i += 1) {
        await act(async () => {
          await Promise.resolve();
        });
      }
    };

    beforeEach(() => {
      entitlementsState.conversion = { trialComeback: true };
      comeback.offer = comebackOffer();
      comeback.open.mockResolvedValue(openedAnswer());
      claimAnswer = json({ success: true, error: null, data: { ok: true, expiresAt: EXPIRES_AT, serverNow: SERVER_NOW } });
      checkoutFailure = null;
      fetchMock.mockImplementation(async (url: string) => {
        const path = String(url);
        if (path.startsWith('/api/billing/offer')) return json(offerBody);
        if (path.startsWith('/api/billing/checkout')) {
          if (checkoutFailure) throw checkoutFailure;
          return checkoutResponse;
        }
        if (path === CLAIM_URL) {
          if (claimAnswer instanceof Error) throw claimAnswer;
          return claimAnswer;
        }
        return json({});
      });
      setUrl('?source=trial_comeback');
    });

    describe('first view', () => {
      it('asks for the first view once, then shows the offer with the figures of the web quote', async () => {
        await openComeback();
        expect(modalState()).toBe('offer');
        expect(comeback.open).toHaveBeenCalledTimes(1);
        expect(comeback.open).toHaveBeenCalledWith('upgrade_page');
        // The request the hook makes for it is one the route accepts.
        expect(openOfferBodySchema.strict().parse({ surface: comeback.open.mock.calls[0][0] as unknown })).toEqual({ surface: 'upgrade_page' });

        const dialog = screen.getByRole('dialog');
        expect(screen.getByTestId('exit-save-title')).toHaveTextContent('Your Week 2 plan is waiting');
        expect(screen.getByTestId('exit-save-subtitle')).toHaveTextContent('Pick up Day B where you left off.');
        expect(screen.getByTestId('exit-save-offer-line')).toHaveTextContent('FitCircle Pro for $29.99/year.');
        expect(screen.getByTestId('exit-save-pill')).toHaveTextContent('SPECIAL OFFER · SAVE 25%');
        expect(screen.getByTestId('exit-save-reference')).toHaveTextContent('$39.99/year');
        expect(screen.getByTestId('exit-save-price')).toHaveTextContent('$29.99/year');
        expect(screen.getByTestId('exit-save-saving')).toHaveTextContent('You save $10.00 a year');
        expect(screen.getByTestId('exit-save-per-month')).toHaveTextContent('$2.49/mo, billed yearly');
        expect(screen.getByTestId('exit-save-claim')).toHaveTextContent('Start 3-day free trial');
        expect(screen.getByTestId('exit-save-dismiss')).toHaveTextContent('Not now');
        expect(within(dialog).getByRole('button', { name: 'See all plans' })).toBeInTheDocument();
        // deadlineCopy is false for this person: no date, no clock, no countdown.
        expect(screen.queryByTestId('exit-save-deadline')).toBeNull();
        for (const pattern of [...FORBIDDEN, ...NEVER_SAID]) expect(dialog.textContent ?? '').not.toMatch(pattern);
        // The page behind greets the person; the exit-save wording is not used.
        expect(screen.getByTestId('paywall-headline')).toHaveTextContent('Welcome back');
        expect(dialog).not.toHaveTextContent('Before you go');
        expect(dialog).not.toHaveTextContent('A lower annual price');
      });

      it('reports the view to the server and to analytics, with counts, booleans and enums only', async () => {
        await openComeback();
        expect(reports()).toEqual([{ event: 'viewed', surface: 'upgrade_page' }]);
        for (const report of reports()) expect(() => offerEventBodySchema.strict().parse(report)).not.toThrow();
        expect(comebackEvents()).toEqual([
          {
            name: 'Comeback Offer Viewed',
            properties: { variant: 'saved_plan', surface: 'upgrade_page', deadline_shown: false, percent_off: 25, hours_left: 47, trial_offered: true },
          },
        ]);
        // Nothing of the person's plan, and no identifier, reaches analytics.
        const sent = JSON.stringify(track.mock.calls);
        for (const secret of ['Full Body', 'Day B', OFFER_ID, USER_ID, USER_ID.toLowerCase()]) expect(sent).not.toContain(secret);
        // It is not the pricing build's exit offer.
        expect(exitEvents()).toEqual([]);
      });

      it.each([
        ['deadlineCopy true and an expiresAt', { deadlineCopy: true, expiresAt: EXPIRES_AT }, true],
        ['deadlineCopy false', { deadlineCopy: false, expiresAt: EXPIRES_AT }, false],
        ['deadlineCopy true without an expiresAt', { deadlineCopy: true, expiresAt: null }, false],
        ['deadlineCopy true and an expiresAt that is not a date', { deadlineCopy: true, expiresAt: 'soon' }, false],
      ])('the deadline sentence with %s', async (_label, stamps, shown) => {
        comeback.open.mockResolvedValue(openedAnswer(stamps));
        await openComeback();
        if (shown) {
          expect(screen.getByTestId('exit-save-deadline')).toHaveTextContent(deadlineSentence(new Date(EXPIRES_AT)));
        } else {
          expect(screen.queryByTestId('exit-save-deadline')).toBeNull();
          expect(screen.getByRole('dialog')).not.toHaveTextContent(/available to you until/i);
        }
        expect(comebackEvents()[0].properties.deadline_shown).toBe(shown);
      });

      it('trial words only when the annual_save quote carries a trial', async () => {
        offerBody = { ...OFFER, exitSave: { ...EXIT_SAVE, trialDays: 0 } };
        await openComeback();
        const dialog = screen.getByRole('dialog');
        expect(screen.getByTestId('exit-save-claim')).toHaveTextContent('Get Pro for $29.99/year');
        expect(screen.getByTestId('exit-save-claim-detail')).toHaveTextContent('$29.99 due today');
        expect(dialog.textContent ?? '').not.toMatch(/trial/i);
        expect(dialog.textContent ?? '').not.toMatch(/free/i);
        expect(comebackEvents()[0].properties.trial_offered).toBe(false);
      });

      it('every figure is the quote\'s: another quote, other figures', async () => {
        offerBody = {
          ...OFFER,
          currency: 'eur',
          plans: { ...OFFER.plans!, annual: { ...OFFER.plans!.annual, amount: 4499 } },
          exitSave: { ...EXIT_SAVE, amount: 2499, perMonthAmount: 208, referenceAmount: 4499, savedAmount: 2000, percent: 44, trialDays: 5 },
        };
        await openComeback();
        expect(screen.getByTestId('exit-save-pill')).toHaveTextContent('SAVE 44%');
        expect(screen.getByTestId('exit-save-reference')).toHaveTextContent('€44.99/year');
        expect(screen.getByTestId('exit-save-price')).toHaveTextContent('€24.99/year');
        expect(screen.getByTestId('exit-save-saving')).toHaveTextContent('You save €20.00 a year');
        expect(screen.getByTestId('exit-save-claim')).toHaveTextContent('Start 5-day free trial');
        expect(screen.getByRole('dialog')).not.toHaveTextContent('$');
        expect(comebackEvents()[0].properties).toMatchObject({ percent_off: 44, trial_offered: true });
      });

      it('the offer ended before the first view: "This offer has ended", no figure, and nothing recorded as a showing', async () => {
        comeback.open.mockResolvedValue({ ok: false, reason: 'expired', status: 410, code: 'OFFER_EXPIRED' });
        await openComeback();
        expect(modalState()).toBe('ended');
        expect(screen.getByTestId('exit-save-title')).toHaveTextContent('This offer has ended');
        expect(screen.getByRole('dialog').textContent ?? '').not.toMatch(/[$%\d]/);
        expect(window.localStorage.getItem(COOLDOWN_KEY)).toBeNull();
        expect(comebackEvents()).toEqual([]);
        expect(reports()).toEqual([]);
      });

      it('the server refuses the offer (403): "not available", no figure', async () => {
        comeback.open.mockResolvedValue({ ok: false, reason: 'unavailable', status: 403, code: 'OFFER_UNAVAILABLE' });
        await openComeback();
        expect(modalState()).toBe('unavailable');
        expect(screen.getByTestId('exit-save-title')).toHaveTextContent('This offer is not available on this device right now.');
        expect(screen.getByRole('dialog').textContent ?? '').not.toMatch(/[$%\d]/);
        expect(window.localStorage.getItem(COOLDOWN_KEY)).toBeNull();
      });

      it('the window closes while the modal is open: it switches to the ended state by itself', async () => {
        // The window has 300 ms left on the server's clock.
        comeback.open.mockResolvedValue(openedAnswer({ expiresAt: new Date(Date.parse(SERVER_NOW) + 300).toISOString() }));
        const user = userEvent.setup();
        await openComeback();
        await waitFor(() => expect(modalState()).toBe('ended'));
        expect(screen.getByTestId('exit-save-title')).toHaveTextContent('This offer has ended');
        expect(screen.queryByTestId('exit-save-price')).toBeNull();
        expect(screen.queryByTestId('exit-save-claim')).toBeNull();
        expect(comebackEvents()[0].properties.hours_left).toBe(0);
        await user.click(screen.getByTestId('exit-save-see-plans'));
        await waitFor(() => expect(screen.queryByTestId('exit-save-modal')).toBeNull());
        expect(comebackEvents().at(-1)).toEqual({
          name: 'Comeback Offer Dismissed',
          properties: { variant: 'saved_plan', surface: 'upgrade_page', reason: 'expired' },
        });
      });
    });

    describe('when there is nothing to show, the page is the normal pricing page', () => {
      const normalPage = () => {
        expect(screen.queryByTestId('exit-save-modal')).toBeNull();
        expect(screen.queryByRole('dialog')).toBeNull();
        expect(screen.getByTestId('plan-annual')).toHaveTextContent('$39.99/yr');
        expect(screen.getByTestId('plan-monthly')).toHaveTextContent('$9.99/mo');
        expect(screen.getByTestId('checkout-button')).not.toBeDisabled();
        expect(screen.getByTestId('paywall-headline')).toHaveTextContent('Try Pro free for 7 days');
        expect(comebackEvents().filter((e) => e.name === 'Comeback Offer Viewed')).toEqual([]);
      };

      it('the web quote has no exitSave: no modal, no first view, no storage write', async () => {
        const { exitSave: _none, ...withoutExitSave } = OFFER;
        offerBody = withoutExitSave;
        await renderPage();
        normalPage();
        // The window is not started for a price that cannot be shown.
        expect(comeback.open).not.toHaveBeenCalled();
        expect(window.localStorage.getItem(COOLDOWN_KEY)).toBeNull();
        // Reported once, with a reason that holds nothing back.
        expect(reports()).toEqual([{ event: 'unavailable', reason: 'store_unavailable', surface: 'upgrade_page' }]);
        expect(() => offerEventBodySchema.strict().parse(reports()[0])).not.toThrow();
        expect(comebackEvents()).toEqual([{ name: 'Comeback Offer Unavailable', properties: { reason: 'store_unavailable' } }]);
      });

      it('no live offer: no modal, and the exit-save rules are the pricing build\'s again', async () => {
        comeback.offer = null;
        finePointer = true;
        await renderPage();
        normalPage();
        expect(comeback.open).not.toHaveBeenCalled();
        expect(reports()).toEqual([]);
        advance(5000);
        leaveThroughTheTop();
        expect(await screen.findByTestId('exit-save-modal')).not.toHaveAttribute('data-comeback-state');
        expect(screen.getByTestId('exit-save-title')).toHaveTextContent('Before you go');
      });

      it('the offer is on hold for the web: no modal', async () => {
        comeback.offer = comebackOffer({ platformHold: true });
        await renderPage();
        normalPage();
        expect(comeback.open).not.toHaveBeenCalled();
      });

      it('the offer is not this person\'s any more (404 on the first view): no modal', async () => {
        comeback.open.mockResolvedValue({ ok: false, reason: 'not_found', status: 404, code: 'OFFER_NOT_FOUND' });
        await renderPage();
        normalPage();
      });

      it('a Pro member sees the already-Pro state and is asked nothing', async () => {
        entitlementsState.isPro = true;
        render(<UpgradePage />);
        expect(await screen.findByText(/already Pro/)).toBeInTheDocument();
        await settle();
        expect(screen.queryByTestId('exit-save-modal')).toBeNull();
        expect(comeback.open).not.toHaveBeenCalled();
      });

      it('the server says the person has Pro now (409 on the first view): no modal, entitlements are read again', async () => {
        comeback.open.mockResolvedValue({ ok: false, reason: 'already_pro', status: 409, code: 'ALREADY_PRO' });
        await renderPage();
        expect(screen.queryByTestId('exit-save-modal')).toBeNull();
        expect(entitlementsState.refresh).toHaveBeenCalledTimes(1);
      });

      it('any other /upgrade visit never asks for the offer', async () => {
        setUrl('?source=landing');
        await renderPage();
        // The hook is not even mounted, so no request for the offer leaves this page.
        expect(comeback.uses).toBe(0);
        expect(comeback.open).not.toHaveBeenCalled();
        expect(screen.queryByTestId('exit-save-modal')).toBeNull();
        expect(screen.getByTestId('paywall-headline')).not.toHaveTextContent('Welcome back');
      });

      it('no answer to the first view: nothing is shown, and the next read of the offer asks again', async () => {
        comeback.open.mockResolvedValueOnce({ ok: false, reason: 'network', status: 0, code: null });
        const view = render(<UpgradePage />);
        await screen.findByTestId('plan-annual');
        await settle();
        expect(screen.queryByTestId('exit-save-modal')).toBeNull();
        expect(comeback.open).toHaveBeenCalledTimes(1);
        // The person comes back to the tab: the hook hands on a fresh read of the offer.
        comeback.offer = comebackOffer();
        view.rerender(<UpgradePage />);
        expect(await screen.findByTestId('exit-save-modal')).toHaveAttribute('data-comeback-state', 'offer');
        expect(comeback.open).toHaveBeenCalledTimes(2);
      });
    });

    describe('seam with the exit-save offer (same price, same modal)', () => {
      it('marks the exit-save cooldown, so the exit-save modal does not follow in the same visit', async () => {
        finePointer = true;
        const user = userEvent.setup();
        await openComeback();
        // Recorded as the pricing build records its own showing: same key, same value.
        expect(window.localStorage.getItem(COOLDOWN_KEY)).toBe(String(now));
        expect(exitSaveCooldownAllows(window.localStorage.getItem(COOLDOWN_KEY), now, EXIT_SAVE.cooldownDays)).toBe(false);

        await user.click(screen.getByTestId('exit-save-dismiss'));
        await waitFor(() => expect(screen.queryByTestId('exit-save-modal')).toBeNull());
        advance(60_000);
        leaveThroughTheTop();
        await settle();
        expect(screen.queryByTestId('exit-save-modal')).toBeNull();
        // Not even with the stored time gone: on this page the comeback offer was the showing.
        window.localStorage.removeItem(COOLDOWN_KEY);
        leaveThroughTheTop();
        await settle();
        expect(screen.queryByTestId('exit-save-modal')).toBeNull();
        expect(exitEvents()).toEqual([]);
        expect(comeback.open).toHaveBeenCalledTimes(1);
      });

      it('a later visit inside the cooldown shows no exit-save modal either; after the cooldown it can return', async () => {
        finePointer = true;
        const user = userEvent.setup();
        await openComeback();
        await user.click(screen.getByTestId('exit-save-dismiss'));
        cleanup();

        // The same person opens the pricing page again, not for the offer.
        setUrl('?source=landing');
        advance(DAY_MS);
        await renderPage();
        advance(5000);
        leaveThroughTheTop();
        await settle();
        expect(screen.queryByTestId('exit-save-modal')).toBeNull();
        expect(exitEvents()).toEqual([]);
        cleanup();

        advance(EXIT_SAVE.cooldownDays * DAY_MS);
        await renderPage();
        advance(5000);
        leaveThroughTheTop();
        expect(await screen.findByTestId('exit-save-title')).toHaveTextContent('Before you go');
      });

      it('is opened by the offer, not by the cooldown: an exit-save showing yesterday does not stop it, and the clock restarts', async () => {
        window.localStorage.setItem(COOLDOWN_KEY, String(now - DAY_MS));
        await openComeback();
        expect(modalState()).toBe('offer');
        expect(window.localStorage.getItem(COOLDOWN_KEY)).toBe(String(now));
      });

      it('blocked storage does not stop the offer, and the exit-save modal still stays closed on this page', async () => {
        local.fail.write = true;
        local.fail.read = true;
        finePointer = true;
        const user = userEvent.setup();
        await openComeback();
        expect(modalState()).toBe('offer');
        await user.click(screen.getByTestId('exit-save-dismiss'));
        advance(60_000);
        leaveThroughTheTop();
        await settle();
        expect(screen.queryByTestId('exit-save-modal')).toBeNull();
      });

      it('while the first view is still on its way, an exit intent opens nothing', async () => {
        finePointer = true;
        comeback.open.mockReturnValue(new Promise(() => {}));
        await renderPage();
        advance(60_000);
        leaveThroughTheTop();
        await settle();
        expect(screen.queryByTestId('exit-save-modal')).toBeNull();
        expect(exitEvents()).toEqual([]);
        expect(window.localStorage.getItem(COOLDOWN_KEY)).toBeNull();
      });

      it('an exit intent while the comeback modal is open does nothing', async () => {
        finePointer = true;
        await openComeback();
        advance(60_000);
        leaveThroughTheTop();
        await settle();
        expect(screen.getAllByRole('dialog')).toHaveLength(1);
        expect(modalState()).toBe('offer');
        expect(exitEvents()).toEqual([]);
      });

      it('back from the offer\'s own cancelled checkout: the offer is shown again, and the exit-save trigger stays quiet', async () => {
        sessionStorage.setItem('fc_checkout_context', JSON.stringify({ plan: 'annual_save', source: 'trial_comeback', flow: 'comeback', at: now }));
        setUrl('?checkout=cancelled&plan=annual_save');
        await openComeback();
        expect(modalState()).toBe('offer');
        expect(replaceState).toHaveBeenCalledWith(null, '', '/upgrade');
        expect(eventsNamed('Purchase Cancelled')).toEqual([
          { name: 'Purchase Cancelled', properties: { source: 'trial_comeback', store: 'stripe', plan: 'annual', product_id: 'stripe_pro_annual_save' } },
        ]);
        expect(exitEvents()).toEqual([]);
      });

      it('a stored checkout that is too old says nothing about the flow: no first view on its account', async () => {
        // Older than the six hours a stored checkout is trusted for.
        sessionStorage.setItem('fc_checkout_context', JSON.stringify({ plan: 'annual_save', source: 'trial_comeback', flow: 'comeback', at: now - 7 * 3_600_000 }));
        setUrl('?checkout=cancelled&plan=annual_save');
        await renderPage();
        expect(comeback.open).not.toHaveBeenCalled();
        expect(screen.queryByTestId('exit-save-modal')).toBeNull();
        // The cancel is still reported, with the default source of an unknown checkout.
        expect(eventsNamed('Purchase Cancelled').map((e) => e.properties.source)).toEqual(['pricing_page']);
      });

      it('back from a cancelled plan checkout that started on the comeback page: a normal cancel return, no second first view', async () => {
        // The comeback modal was shown earlier in this visit, so the cooldown is running.
        window.localStorage.setItem(COOLDOWN_KEY, String(now - 60_000));
        sessionStorage.setItem('fc_checkout_context', JSON.stringify({ plan: 'annual', source: 'trial_comeback', at: now }));
        setUrl('?checkout=cancelled&plan=annual');
        await renderPage();
        expect(comeback.open).not.toHaveBeenCalled();
        expect(screen.queryByTestId('exit-save-modal')).toBeNull();
        expect(eventsNamed('Purchase Cancelled')).toHaveLength(1);
      });
    });

    describe('closing', () => {
      it.each([
        ['"Not now"', async (user: ReturnType<typeof userEvent.setup>) => user.click(screen.getByTestId('exit-save-dismiss')), 'not_now'],
        ['Esc', async (user: ReturnType<typeof userEvent.setup>) => user.keyboard('{Escape}'), 'not_now'],
        ['the close button', async (user: ReturnType<typeof userEvent.setup>) => user.click(screen.getByRole('button', { name: 'Close' })), 'not_now'],
        ['"See all plans"', async (user: ReturnType<typeof userEvent.setup>) => user.click(screen.getByTestId('exit-save-see-plans')), 'see_all_plans'],
      ])('%s closes it, reports the dismissal and leaves the normal plans', async (_label, close, reason) => {
        const user = userEvent.setup();
        await openComeback();
        await close(user);
        await waitFor(() => expect(screen.queryByTestId('exit-save-modal')).toBeNull());
        expect(comebackEvents().at(-1)).toEqual({ name: 'Comeback Offer Dismissed', properties: { variant: 'saved_plan', surface: 'upgrade_page', reason } });
        expect(reports()).toEqual([
          { event: 'viewed', surface: 'upgrade_page' },
          { event: 'dismissed', surface: 'upgrade_page' },
        ]);
        expect(() => offerEventBodySchema.strict().parse(reports()[1])).not.toThrow();
        expect(screen.getByTestId('plan-annual')).toBeInTheDocument();
        expect(screen.getByTestId('checkout-button')).not.toBeDisabled();
        // Once per page load: nothing brings it back.
        await settle();
        expect(screen.queryByTestId('exit-save-modal')).toBeNull();
        expect(comeback.open).toHaveBeenCalledTimes(1);
        expect(claimCalls()).toHaveLength(0);
        expect(checkoutCalls()).toHaveLength(0);
      });
    });

    describe('claim', () => {
      it('claims the offer, then starts checkout for annual_save with the shown figures and the offer id', async () => {
        const user = userEvent.setup();
        await openComeback();
        await user.click(screen.getByTestId('exit-save-claim'));
        await waitFor(() => expect(assign).toHaveBeenCalledWith('https://checkout.stripe.test/s'));

        // 1. The claim, as the web platform, with the web's headers (never the exit-save token).
        expect(claimCalls()).toHaveLength(1);
        const claimInit = claimCalls()[0][1] as RequestInit & { headers: Record<string, string> };
        expect(claimInit.method).toBe('POST');
        expect(claimOfferBodySchema.strict().parse(JSON.parse(claimInit.body as string))).toEqual({ platform: 'web' });
        expect(claimInit.headers['X-Client-Features']).toContain('conversion@1');
        expect(claimInit.headers['X-Client-Features']).not.toContain('paywall_exit_save');
        expect(claimInit.headers['X-App-Platform']).toBe('web');

        // 2. Checkout, after the claim.
        expect(checkoutCalls()).toHaveLength(1);
        expect(callIndex(CLAIM_URL)).toBeLessThan(callIndex('/api/billing/checkout'));
        const { signal, ...sent } = checkoutCalls()[0][1] as RequestInit;
        expect(signal).toBeInstanceOf(AbortSignal);
        expect(sent).toEqual({
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-client-timezone': Intl.DateTimeFormat().resolvedOptions().timeZone },
          body: JSON.stringify({ plan: 'annual_save', expect: { amount: 2999, currency: 'usd', trialDays: 3 }, offerId: OFFER_ID }),
        });

        expect(comebackEvents().map((e) => e.name)).toEqual(['Comeback Offer Viewed', 'Comeback Offer Claimed']);
        expect(comebackEvents()[1].properties).toEqual({ variant: 'saved_plan', surface: 'upgrade_page', trial_offered: true });
        expect(eventsNamed('Purchase Started')).toEqual([
          { name: 'Purchase Started', properties: { source: 'trial_comeback', plan: 'annual', product_id: 'stripe_pro_annual_save', store: 'stripe' } },
        ]);
        const order = track.mock.calls.map((c) => (c[0] as { name: string }).name);
        expect(order.indexOf('Comeback Offer Claimed')).toBeLessThan(order.indexOf('Purchase Started'));
        expect(eventsNamed('Purchase Failed')).toEqual([]);
        expect(exitEvents()).toEqual([]);

        // The return pages read the flow back.
        expect(JSON.parse(sessionStorage.getItem('fc_checkout_context') ?? '{}')).toMatchObject({ plan: 'annual_save', source: 'trial_comeback', flow: 'comeback' });
        await waitFor(() => expect(screen.queryByTestId('exit-save-modal')).toBeNull());
      });

      it('a 410 from checkout shows "This offer has ended" with a button to the normal plans', async () => {
        checkoutResponse = json({ error: 'OFFER_EXPIRED', message: 'This offer has ended.' }, 410);
        const user = userEvent.setup();
        await openComeback();
        await user.click(screen.getByTestId('exit-save-claim'));
        await waitFor(() => expect(modalState()).toBe('ended'));

        const dialog = screen.getByRole('dialog');
        expect(screen.getByTestId('exit-save-title')).toHaveTextContent('This offer has ended');
        expect(screen.getByTestId('exit-save-subtitle')).toHaveTextContent('You can still go Pro at the standard price.');
        // One way on (besides the dialog's own close control).
        expect(within(dialog).getByRole('button', { name: 'See all plans' })).toBeInTheDocument();
        expect(within(dialog).getAllByRole('button')).toHaveLength(2);
        // Nothing of the offer stays on screen.
        expect(dialog.textContent ?? '').not.toMatch(/[$%\d]/);
        expect(screen.queryByTestId('exit-save-claim')).toBeNull();
        expect(assign).not.toHaveBeenCalled();
        expect(sessionStorage.getItem('fc_checkout_context')).toBeNull();
        expect(toast.error).not.toHaveBeenCalled();
        expect(eventsNamed('Purchase Failed')).toHaveLength(1);
        // The page behind shows what the server offers now.
        await waitFor(() => expect(offerCalls()).toBe(2));

        await user.click(screen.getByTestId('exit-save-see-plans'));
        await waitFor(() => expect(screen.queryByTestId('exit-save-modal')).toBeNull());
        expect(screen.getByTestId('plan-annual')).toHaveTextContent('$39.99/yr');
        expect(screen.getByTestId('checkout-button')).not.toBeDisabled();
        expect(comebackEvents().at(-1)).toEqual({
          name: 'Comeback Offer Dismissed',
          properties: { variant: 'saved_plan', surface: 'upgrade_page', reason: 'expired' },
        });
        // An ended offer gets no dismissal report (the server would refuse it).
        expect(reports()).toEqual([{ event: 'viewed', surface: 'upgrade_page' }]);
      });

      it('a 410 from the claim: ended, and no checkout is started', async () => {
        claimAnswer = json({ success: false, data: null, error: { code: 'OFFER_EXPIRED', message: 'This offer has ended.' } }, 410);
        const user = userEvent.setup();
        await openComeback();
        await user.click(screen.getByTestId('exit-save-claim'));
        await waitFor(() => expect(modalState()).toBe('ended'));
        expect(checkoutCalls()).toHaveLength(0);
        expect(assign).not.toHaveBeenCalled();
        expect(comebackEvents().map((e) => e.name)).toEqual(['Comeback Offer Viewed']);
        expect(eventsNamed('Purchase Started')).toEqual([]);
      });

      it.each([
        ['the claim', () => (claimAnswer = json({ success: false, data: null, error: { code: 'OFFER_UNAVAILABLE', message: 'x' } }, 403)), 0],
        ['checkout', () => (checkoutResponse = json({ error: 'OFFER_UNAVAILABLE', message: 'x' }, 403)), 1],
      ])('a 403 from %s: "not available", with a button to the normal plans', async (_label, arrange, checkouts) => {
        arrange();
        const user = userEvent.setup();
        await openComeback();
        await user.click(screen.getByTestId('exit-save-claim'));
        await waitFor(() => expect(modalState()).toBe('unavailable'));
        expect(screen.getByTestId('exit-save-title')).toHaveTextContent('This offer is not available on this device right now.');
        expect(screen.getByRole('dialog').textContent ?? '').not.toMatch(/[$%\d]/);
        expect(checkoutCalls()).toHaveLength(checkouts);
        expect(assign).not.toHaveBeenCalled();
        await user.click(screen.getByTestId('exit-save-see-plans'));
        await waitFor(() => expect(screen.queryByTestId('exit-save-modal')).toBeNull());
        expect(comebackEvents().at(-1)?.properties).toEqual({ variant: 'saved_plan', surface: 'upgrade_page', reason: 'unavailable' });
      });

      it.each([
        ['no answer', () => (claimAnswer = new TypeError('Failed to fetch'))],
        ['a server error', () => (claimAnswer = json({ success: false, data: null, error: { code: 'INTERNAL_ERROR', message: 'x' } }, 500))],
        ['an answer that is not the contract', () => (claimAnswer = json({}))],
      ])('claim failed (%s): the modal stays with "Check your connection and try again." and no checkout is started', async (_label, arrange) => {
        arrange();
        const user = userEvent.setup();
        await openComeback();
        await user.click(screen.getByTestId('exit-save-claim'));
        expect(await screen.findByRole('alert')).toHaveTextContent(COMEBACK_CLAIM_FAILED);
        expect(COMEBACK_CLAIM_FAILED).toBe('Check your connection and try again.');
        expect(modalState()).toBe('offer');
        expect(screen.getByTestId('exit-save-price')).toHaveTextContent('$29.99/year');
        expect(checkoutCalls()).toHaveLength(0);
        expect(assign).not.toHaveBeenCalled();
        expect(comebackEvents().map((e) => e.name)).toEqual(['Comeback Offer Viewed']);
        expect(eventsNamed('Purchase Started')).toEqual([]);

        // The offer is still the person's: the same button tries again.
        claimAnswer = json({ success: true, error: null, data: { ok: true, expiresAt: EXPIRES_AT, serverNow: SERVER_NOW } });
        await waitFor(() => expect(screen.getByTestId('exit-save-claim')).not.toBeDisabled());
        await user.click(screen.getByTestId('exit-save-claim'));
        await waitFor(() => expect(assign).toHaveBeenCalledTimes(1));
        expect(claimCalls()).toHaveLength(2);
        expect(checkoutCalls()).toHaveLength(1);
      });

      it.each([
        ['a server error without words', () => (checkoutResponse = json({ error: 'Internal server error' }, 500)), COMEBACK_CLAIM_FAILED, 'server'],
        ['"checkout unavailable"', () => (checkoutResponse = json({ error: 'CHECKOUT_UNAVAILABLE', message: 'Checkout is unavailable right now.' }, 503)), 'Checkout is unavailable right now.', 'server'],
        ['an answer without a URL', () => (checkoutResponse = json({})), COMEBACK_CLAIM_FAILED, 'server'],
        ['no answer', () => (checkoutFailure = new TypeError('Failed to fetch')), COMEBACK_CLAIM_FAILED, 'network'],
      ])('checkout failed (%s): the modal stays, says so, and nobody is redirected', async (_label, arrange, words, errorKind) => {
        arrange();
        const user = userEvent.setup();
        await openComeback();
        await user.click(screen.getByTestId('exit-save-claim'));
        expect(await screen.findByRole('alert')).toHaveTextContent(words);
        expect(modalState()).toBe('offer');
        expect(assign).not.toHaveBeenCalled();
        expect(sessionStorage.getItem('fc_checkout_context')).toBeNull();
        expect(eventsNamed('Purchase Failed')).toEqual([
          { name: 'Purchase Failed', properties: { source: 'trial_comeback', plan: 'annual', product_id: 'stripe_pro_annual_save', store: 'stripe', error_kind: errorKind } },
        ]);
        await waitFor(() => expect(screen.getByTestId('exit-save-claim')).not.toBeDisabled());
      });

      it.each([
        ['the price changed', { error: 'PRICE_CHANGED', message: 'Prices were updated. Review the plans and try again.' }, 0],
        ['the person is subscribed already', { error: 'Already subscribed', message: 'You already have FitCircle Pro.' }, 1],
      ])('a 409 from checkout (%s): closed with the server\'s message and a fresh quote', async (_label, body, entitlementReads) => {
        checkoutResponse = json(body, 409);
        const user = userEvent.setup();
        await openComeback();
        await user.click(screen.getByTestId('exit-save-claim'));
        await waitFor(() => expect(screen.queryByTestId('exit-save-modal')).toBeNull());
        expect(toast.info).toHaveBeenCalledWith(body.message);
        expect(assign).not.toHaveBeenCalled();
        expect(eventsNamed('Purchase Failed').map((e) => e.properties.error_kind)).toEqual(['validation']);
        await waitFor(() => expect(offerCalls()).toBe(2));
        expect(entitlementsState.refresh).toHaveBeenCalledTimes(entitlementReads);
        // A refused claim is not a dismissal.
        expect(comebackEvents().map((e) => e.name)).not.toContain('Comeback Offer Dismissed');
      });

      it('checkout gets no answer in time: the wait ends, the modal says so, and a late answer is not followed', async () => {
        let release: (value: Answer) => void = () => {};
        checkoutResponse = new Promise((resolve) => {
          release = resolve;
        });
        await openComeback();

        // Only the request timers are faked, and only from here on.
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        try {
          fireEvent.click(screen.getByTestId('exit-save-claim'));
          await flushUntil(() => checkoutCalls().length > 0);
          expect(claimCalls()).toHaveLength(1);
          expect(checkoutCalls()).toHaveLength(1);
          const signal = (checkoutCalls()[0][1] as RequestInit).signal!;

          // One millisecond short: still waiting, still not dismissible.
          await act(async () => {
            vi.advanceTimersByTime(EXIT_SAVE_CLAIM_TIMEOUT_MS - 1);
          });
          fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
          expect(screen.getByTestId('exit-save-claim')).toBeDisabled();
          expect(signal.aborted).toBe(false);

          await act(async () => {
            vi.advanceTimersByTime(1);
          });
          expect(signal.aborted).toBe(true);
        } finally {
          vi.useRealTimers();
        }

        expect(await screen.findByRole('alert')).toHaveTextContent(COMEBACK_CLAIM_FAILED);
        expect(modalState()).toBe('offer');
        expect(screen.getByTestId('exit-save-claim')).not.toBeDisabled();
        expect(eventsNamed('Purchase Failed')).toEqual([
          { name: 'Purchase Failed', properties: { source: 'trial_comeback', plan: 'annual', product_id: 'stripe_pro_annual_save', store: 'stripe', error_kind: 'network' } },
        ]);

        // The answer arrives after all: nobody is redirected, nothing more is reported.
        await act(async () => {
          release(json({ url: 'https://checkout.stripe.test/late' }));
        });
        await settle();
        expect(assign).not.toHaveBeenCalled();
        expect(sessionStorage.getItem('fc_checkout_context')).toBeNull();
        expect(eventsNamed('Purchase Failed')).toHaveLength(1);
      });

      it('while the claim is in flight the offer cannot be dismissed or claimed twice', async () => {
        let release: (value: Answer) => void = () => {};
        claimAnswer = new Promise((resolve) => {
          release = resolve;
        });
        const user = userEvent.setup();
        await openComeback();
        await user.click(screen.getByTestId('exit-save-claim'));
        await waitFor(() => expect(screen.getByTestId('exit-save-claim')).toHaveTextContent('Opening checkout…'));
        expect(screen.getByTestId('exit-save-claim')).toBeDisabled();
        expect(screen.getByTestId('exit-save-dismiss')).toBeDisabled();
        expect(screen.getByTestId('exit-save-see-plans')).toBeDisabled();

        await user.keyboard('{Escape}');
        await user.click(screen.getByRole('button', { name: 'Close' }));
        expect(screen.getByTestId('exit-save-modal')).toBeInTheDocument();
        expect(comebackEvents().map((e) => e.name)).toEqual(['Comeback Offer Viewed']);
        expect(claimCalls()).toHaveLength(1);

        await act(async () => {
          release(json({ success: true, error: null, data: { ok: true, expiresAt: EXPIRES_AT, serverNow: SERVER_NOW } }));
        });
        await waitFor(() => expect(assign).toHaveBeenCalledTimes(1));
        expect(checkoutCalls()).toHaveLength(1);
      });
    });
  });
});

// ------------------------------------------------------------- the comeback offer: fixtures

/** The example id of the offers contract (docs/CONVERSION_SPRINT_SPEC.md §4.3); not a person. */
const OFFER_ID = '6f1c2a0e-3b7d-4c55-9d0a-2f6f8d1c4e11';
const SERVER_NOW = '2027-01-08T15:00:00.000Z';
/** 47 hours 30 minutes after SERVER_NOW. */
const EXPIRES_AT = '2027-01-10T14:30:00.000Z';

/** Words spec §1.2 rules out, beyond the pricing list above. */
const NEVER_SAID = [/first year/i, /only today/i, /hurry/i, /\blimited\b/i, /unlimited/i];

function comebackOffer(over: Partial<ComebackOffer> = {}): ComebackOffer {
  return {
    id: OFFER_ID,
    kind: 'trial_comeback',
    status: 'ready',
    variant: 'saved_plan',
    hero: { kind: 'saved_plan', planName: 'Full Body 3x', weekNumber: 2, nextDayName: 'Day B' },
    windowHours: 48,
    openBy: '2027-01-21T14:00:00.000Z',
    openedAt: null,
    expiresAt: null,
    deadlineCopy: false,
    autoPresent: false,
    platformHold: false,
    ...over,
  };
}
/** The offer after its first view: the window is stamped. */
const openedOffer = (over: Partial<ComebackOffer> = {}): ComebackOffer =>
  comebackOffer({ status: 'open', openedAt: SERVER_NOW, expiresAt: EXPIRES_AT, ...over });
/** What the hook's `open` resolves with when the server accepted the first view. */
const openedAnswer = (over: Partial<ComebackOffer> = {}) => ({ ok: true as const, data: { offer: openedOffer(over), serverNow: SERVER_NOW } });

/** The deadline sentence for a date, built without the code under test (the browser's own zone). */
function deadlineSentence(date: Date): string {
  const weekday = date.toLocaleDateString('en-US', { weekday: 'long' });
  const month = date.toLocaleDateString('en-US', { month: 'long' });
  const hour = date.getHours();
  const minute = String(date.getMinutes()).padStart(2, '0');
  return `This price is available to you until ${weekday}, ${month} ${date.getDate()} at ${hour % 12 === 0 ? 12 : hour % 12}:${minute} ${hour < 12 ? 'AM' : 'PM'}.`;
}

// ------------------------------------------------------------- the modal in timed mode

describe('ExitSaveModal in timed mode (the comeback offer, CONVERSION_SPRINT_SPEC §4.8)', () => {
  const noop = () => {};
  const timed = (over: Partial<ComebackShowing['timed']> = {}, rest: Partial<Omit<ComebackShowing, 'timed'>> = {}): ComebackShowing => ({
    timed: { state: 'offer', offer: openedOffer(), deadline: null, notice: null, ...over },
    exitSave: EXIT_SAVE,
    currency: 'usd',
    ...rest,
  });
  const show = (showing: ComebackShowing, handlers: { onClaim?: () => void; onDismiss?: () => void; onSeeAllPlans?: () => void } = {}) =>
    render(
      <ExitSaveModal
        showing={showing}
        claiming={false}
        onClaim={handlers.onClaim ?? noop}
        onDismiss={handlers.onDismiss ?? noop}
        {...(handlers.onSeeAllPlans ? { onSeeAllPlans: handlers.onSeeAllPlans } : {})}
      />
    );

  describe('the offer', () => {
    it('saved plan: the title and the line under it come from the person\'s plan; the price card is the exit-save card', () => {
      show(timed());
      const dialog = screen.getByRole('dialog');
      expect(dialog).toHaveAttribute('data-comeback-state', 'offer');
      expect(screen.getByTestId('exit-save-title')).toHaveTextContent('Your Week 2 plan is waiting');
      expect(screen.getByTestId('exit-save-subtitle')).toHaveTextContent('Pick up Day B where you left off.');
      expect(screen.getByTestId('exit-save-offer-line')).toHaveTextContent('FitCircle Pro for $29.99/year.');
      expect(screen.getByTestId('exit-save-pill')).toHaveTextContent('SPECIAL OFFER · SAVE 25%');
      expect(screen.getByTestId('exit-save-card')).toHaveTextContent('Annual plan$39.99/year');
      expect(screen.getByTestId('exit-save-card')).toHaveTextContent('This offer$29.99/year');
      expect(screen.getByTestId('exit-save-saving')).toHaveTextContent('You save $10.00 a year');
      expect(screen.getByTestId('exit-save-per-month')).toHaveTextContent('$2.49/mo, billed yearly');
      expect(screen.getByTestId('exit-save-disclosure')).toHaveTextContent(
        "3-day free trial, then $29.99/year. Renews automatically every year at $29.99 until you cancel. Cancel anytime in Settings → Billing; cancel before the trial ends and you won't be charged."
      );
      expect(screen.getByTestId('exit-save-claim')).toHaveTextContent('Start 3-day free trial');
      expect(screen.getByTestId('exit-save-claim-detail')).toHaveTextContent('$0 today, then $29.99/year after your 3-day trial.');
      expect(screen.getByTestId('exit-save-dismiss')).toHaveTextContent('Not now');
      expect(screen.getByTestId('exit-save-see-plans')).toHaveTextContent('See all plans');
      // The plan name is not repeated in the modal, and the exit-save titles are not used.
      expect(dialog).not.toHaveTextContent('Full Body 3x');
      expect(dialog).not.toHaveTextContent('Before you go');
      expect(dialog).not.toHaveTextContent('Back to plans');
      expect(dialog).not.toHaveTextContent('No thanks');
    });

    it('the person\'s own facts are kept out of session replay', () => {
      show(timed());
      expect(screen.getByTestId('exit-save-title')).toHaveClass('amp-block');
      expect(screen.getByTestId('exit-save-subtitle')).toHaveClass('amp-block');
    });

    it.each([
      ['a plan with no next day', comebackOffer({ hero: { kind: 'saved_plan', planName: 'Full Body 3x', weekNumber: 3, nextDayName: null } }), 'Your Week 3 plan is waiting', 'Pick up where you left off.'],
      [
        'trial activity',
        comebackOffer({ variant: 'trial_activity', hero: { kind: 'trial_activity', mealsLogged: 4, workoutsCompleted: 2 } }),
        'Welcome back',
        'In your trial: 4 meals logged · 2 workouts done.',
      ],
      [
        'one of each',
        comebackOffer({ variant: 'trial_activity', hero: { kind: 'trial_activity', mealsLogged: 1, workoutsCompleted: 1 } }),
        'Welcome back',
        'In your trial: 1 meal logged · 1 workout done.',
      ],
      [
        'a count the server left out (zero) is not shown',
        comebackOffer({ variant: 'trial_activity', hero: { kind: 'trial_activity', mealsLogged: null, workoutsCompleted: 5 } }),
        'Welcome back',
        'In your trial: 5 workouts done.',
      ],
      ['generic', comebackOffer({ variant: 'generic', hero: null }), 'Welcome back', 'Pro is ready when you are.'],
    ])('%s', (_label, offer, title, subtitle) => {
      show(timed({ offer }));
      expect(screen.getByTestId('exit-save-title')).toHaveTextContent(title);
      expect(screen.getByTestId('exit-save-subtitle')).toHaveTextContent(subtitle);
      expect(comebackModalCopy(offer)).toEqual({ title, subtitle });
    });

    it('facts that cannot be shown read as the generic greeting; nothing is filled in', () => {
      const generic = { title: 'Welcome back', subtitle: 'Pro is ready when you are.' };
      expect(comebackModalCopy({ variant: 'saved_plan', hero: null })).toEqual(generic);
      expect(comebackModalCopy({ variant: 'saved_plan', hero: { kind: 'saved_plan', planName: 'P', weekNumber: 0, nextDayName: 'Day A' } })).toEqual(generic);
      expect(comebackModalCopy({ variant: 'trial_activity', hero: { kind: 'trial_activity', mealsLogged: null, workoutsCompleted: null } })).toEqual(generic);
      expect(comebackModalCopy({ variant: 'trial_activity', hero: { kind: 'trial_activity', mealsLogged: 0, workoutsCompleted: 0 } })).toEqual(generic);
      // A variant and a hero that do not belong together.
      expect(comebackModalCopy({ variant: 'generic', hero: { kind: 'saved_plan', planName: 'P', weekNumber: 2, nextDayName: 'Day A' } })).toEqual(generic);
      // A day name too long to repeat, or one that is only control characters.
      const day = (nextDayName: string) => comebackModalCopy({ variant: 'saved_plan', hero: { kind: 'saved_plan', planName: 'P', weekNumber: 2, nextDayName } });
      expect(day('x'.repeat(41)).subtitle).toBe('Pick up where you left off.');
      expect(day('\u0007\n').subtitle).toBe('Pick up where you left off.');
      expect(day(' Day\n B ').subtitle).toBe('Pick up Day B where you left off.');
    });

    it('the deadline sentence is drawn only when the showing carries a date', () => {
      const date = new Date(EXPIRES_AT);
      const { unmount } = show(timed({ deadline: date }));
      expect(screen.getByTestId('exit-save-deadline')).toHaveTextContent(deadlineSentence(date));
      expect(screen.getByTestId('exit-save-deadline').textContent).toMatch(
        /^This price is available to you until [A-Z][a-z]+day, [A-Z][a-z]+ \d{1,2} at \d{1,2}:\d{2} (AM|PM)\.$/
      );
      expect(COMEBACK_MODAL_COPY.deadline(comebackDeadlineWhen(date) ?? '')).toBe(deadlineSentence(date));
      unmount();

      show(timed({ deadline: null }));
      expect(screen.queryByTestId('exit-save-deadline')).toBeNull();
      expect(screen.getByRole('dialog')).not.toHaveTextContent(/available to you until/i);
    });

    it('a date that cannot be written draws no sentence', () => {
      expect(comebackDeadlineWhen(new Date('nope'))).toBeNull();
      show(timed({ deadline: new Date('nope') }));
      expect(screen.queryByTestId('exit-save-deadline')).toBeNull();
    });

    it('trial words only when the quote carries a trial', () => {
      show(timed({}, { exitSave: { ...EXIT_SAVE, trialDays: 0 } }));
      const dialog = screen.getByRole('dialog');
      expect(screen.getByTestId('exit-save-claim')).toHaveTextContent('Get Pro for $29.99/year');
      expect(screen.getByTestId('exit-save-claim-detail')).toHaveTextContent('$29.99 due today');
      expect(screen.getByTestId('exit-save-disclosure')).toHaveTextContent(
        '$29.99/year, charged today. Renews automatically every year at $29.99 until you cancel. Cancel anytime in Settings → Billing.'
      );
      expect(dialog.textContent ?? '').not.toMatch(/trial/i);
      expect(dialog.textContent ?? '').not.toMatch(/free/i);
    });

    it('every figure follows the quote, in its currency', () => {
      show(timed({}, { currency: 'gbp', exitSave: { ...EXIT_SAVE, amount: 1999, perMonthAmount: 166, referenceAmount: 3499, savedAmount: 1500, percent: 42, trialDays: 14 } }));
      expect(screen.getByTestId('exit-save-pill')).toHaveTextContent('SAVE 42%');
      expect(screen.getByTestId('exit-save-reference')).toHaveTextContent('£34.99/year');
      expect(screen.getByTestId('exit-save-price')).toHaveTextContent('£19.99/year');
      expect(screen.getByTestId('exit-save-saving')).toHaveTextContent('You save £15.00 a year');
      expect(screen.getByTestId('exit-save-per-month')).toHaveTextContent('£1.66/mo, billed yearly');
      expect(screen.getByTestId('exit-save-offer-line')).toHaveTextContent('FitCircle Pro for £19.99/year.');
      expect(screen.getByTestId('exit-save-claim')).toHaveTextContent('Start 14-day free trial');
      expect(screen.getByRole('dialog')).not.toHaveTextContent('$');
    });

    it('says nothing that is not literally true: no scarcity, no former price, no countdown', () => {
      const { unmount } = show(timed());
      let text = screen.getByRole('dialog').textContent ?? '';
      for (const pattern of [...FORBIDDEN, ...NEVER_SAID]) expect(text).not.toMatch(pattern);
      unmount();
      // With the date: the same, except that the sentence names a time of day.
      show(timed({ deadline: new Date(EXPIRES_AT) }));
      text = screen.getByRole('dialog').textContent ?? '';
      for (const pattern of [...FORBIDDEN.filter((p) => p.source !== '\\d+:\\d{2}'), ...NEVER_SAID]) expect(text).not.toMatch(pattern);
      expect(text).not.toMatch(/hours? left|minutes? left|ends in/i);
    });

    it('a failed claim shows its message as an alert, above the button', () => {
      show(timed({ notice: 'Check your connection and try again.' }));
      expect(screen.getByRole('alert')).toHaveTextContent('Check your connection and try again.');
      expect(screen.getByTestId('exit-save-claim')).not.toBeDisabled();
    });

    it('"Not now", Esc and the close button dismiss; "See all plans" has its own handler; the primary claims', async () => {
      const onClaim = vi.fn();
      const onDismiss = vi.fn();
      const onSeeAllPlans = vi.fn();
      const user = userEvent.setup();
      show(timed(), { onClaim, onDismiss, onSeeAllPlans });
      await user.click(screen.getByTestId('exit-save-claim'));
      expect(onClaim).toHaveBeenCalledTimes(1);
      await user.click(screen.getByTestId('exit-save-dismiss'));
      await user.keyboard('{Escape}');
      await user.click(screen.getByRole('button', { name: 'Close' }));
      expect(onDismiss).toHaveBeenCalledTimes(3);
      await user.click(screen.getByTestId('exit-save-see-plans'));
      expect(onSeeAllPlans).toHaveBeenCalledTimes(1);
      expect(onDismiss).toHaveBeenCalledTimes(3);
    });

    it('without its own handler, "See all plans" closes like the secondary button', async () => {
      const onDismiss = vi.fn();
      const user = userEvent.setup();
      show(timed(), { onDismiss });
      await user.click(screen.getByTestId('exit-save-see-plans'));
      expect(onDismiss).toHaveBeenCalledTimes(1);
    });

    it('every control is disabled while the claim is in flight', () => {
      render(<ExitSaveModal showing={timed()} claiming onClaim={noop} onDismiss={noop} />);
      expect(screen.getByTestId('exit-save-claim')).toBeDisabled();
      expect(screen.getByTestId('exit-save-claim')).toHaveTextContent('Opening checkout…');
      expect(screen.getByTestId('exit-save-dismiss')).toBeDisabled();
      expect(screen.getByTestId('exit-save-see-plans')).toBeDisabled();
    });

    it('announces as a modal dialog labelled by its title, and focus lands on the title', async () => {
      show(timed());
      const dialog = screen.getByRole('dialog', { name: 'Your Week 2 plan is waiting' });
      expect(dialog).toHaveAttribute('aria-modal', 'true');
      await waitFor(() => expect(screen.getByTestId('exit-save-title')).toHaveFocus());
    });
  });

  describe('after the offer', () => {
    it('ended: "This offer has ended", one sentence, one button to the normal plans, and no figure', async () => {
      const onSeeAllPlans = vi.fn();
      const onClaim = vi.fn();
      const user = userEvent.setup();
      show(timed({ state: 'ended' }), { onSeeAllPlans, onClaim });
      const dialog = screen.getByRole('dialog', { name: 'This offer has ended' });
      expect(dialog).toHaveAttribute('data-comeback-state', 'ended');
      expect(screen.getByTestId('exit-save-subtitle')).toHaveTextContent('You can still go Pro at the standard price.');
      expect(dialog.textContent ?? '').not.toMatch(/[$%\d]/);
      for (const gone of ['exit-save-pill', 'exit-save-card', 'exit-save-price', 'exit-save-claim', 'exit-save-dismiss', 'exit-save-disclosure', 'exit-save-deadline']) {
        expect(screen.queryByTestId(gone)).toBeNull();
      }
      await user.click(within(dialog).getByRole('button', { name: 'See all plans' }));
      expect(onSeeAllPlans).toHaveBeenCalledTimes(1);
      expect(onClaim).not.toHaveBeenCalled();
    });

    it('not available: the sentence, one button to the normal plans, and no figure', async () => {
      const onSeeAllPlans = vi.fn();
      const user = userEvent.setup();
      show(timed({ state: 'unavailable' }), { onSeeAllPlans });
      const dialog = screen.getByRole('dialog', { name: 'This offer is not available on this device right now.' });
      expect(dialog).toHaveAttribute('data-comeback-state', 'unavailable');
      expect(dialog.textContent ?? '').not.toMatch(/[$%\d]/);
      expect(screen.queryByTestId('exit-save-claim')).toBeNull();
      await user.click(within(dialog).getByRole('button', { name: 'See all plans' }));
      expect(onSeeAllPlans).toHaveBeenCalledTimes(1);
    });

    it('a deadline left on an ended showing is not drawn', () => {
      show(timed({ state: 'ended', deadline: new Date(EXPIRES_AT), notice: 'x' }));
      expect(screen.queryByTestId('exit-save-deadline')).toBeNull();
      expect(screen.queryByRole('alert')).toBeNull();
    });

    it('when the offer ends while the modal is open, focus moves to the new title', async () => {
      const { rerender } = show(timed());
      await waitFor(() => expect(screen.getByTestId('exit-save-title')).toHaveFocus());
      screen.getByTestId('exit-save-claim').focus();
      rerender(<ExitSaveModal showing={timed({ state: 'ended' })} claiming={false} onClaim={noop} onDismiss={noop} />);
      await waitFor(() => expect(screen.getByTestId('exit-save-title')).toHaveFocus());
      expect(screen.getByTestId('exit-save-title')).toHaveTextContent('This offer has ended');
    });
  });

  it('the exit-save showing is untouched by timed mode: its own titles, buttons and no "See all plans"', () => {
    render(<ExitSaveModal showing={{ trigger: 'exit_intent', exitSave: EXIT_SAVE, currency: 'usd' }} claiming={false} onClaim={noop} onDismiss={noop} />);
    const dialog = screen.getByRole('dialog');
    expect(dialog).not.toHaveAttribute('data-comeback-state');
    expect(screen.getByTestId('exit-save-title')).toHaveTextContent('Before you go');
    expect(screen.getByTestId('exit-save-title')).not.toHaveClass('amp-block');
    expect(screen.getByTestId('exit-save-subtitle')).toHaveTextContent('FitCircle Pro for $29.99/year.');
    expect(screen.getByTestId('exit-save-dismiss')).toHaveTextContent('No thanks');
    expect(screen.queryByTestId('exit-save-see-plans')).toBeNull();
    expect(screen.queryByTestId('exit-save-offer-line')).toBeNull();
    expect(screen.queryByTestId('exit-save-deadline')).toBeNull();
  });
});
