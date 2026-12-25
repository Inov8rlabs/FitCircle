/**
 * The web paywall: plan rows and /upgrade. Every figure comes from a mocked offer payload
 * (GET /api/billing/offer); the components hold no price of their own.
 *
 * Conversion sprint (docs/CONVERSION_SPRINT_SPEC.md §6.2, §8.2, §8.6): the headline map, the
 * "Tell Fitzy what changed" entry, the copy corrections and the Keep Pro sale are at the end.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as AnalyticsModule from '@/lib/analytics';
import type { WebOfferDto } from '@/lib/billing/offer-dto';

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
// No comeback offer in this file (exit-save.test.tsx covers it); the hook is never asked here.
const comebackOpen = vi.hoisted(() => vi.fn());
vi.mock('@/hooks/useComebackOffer', () => ({
  useComebackOffer: () => ({ offer: null, loading: false, serverNow: () => null, refresh: vi.fn(), open: comebackOpen, claim: vi.fn(), report: vi.fn() }),
}));
vi.mock('@/components/layout/navbar', () => ({ Navbar: () => null }));

import UpgradePage from '../../../upgrade/page';
import { CHECKOUT_REDIRECT_GRACE_MS, PricingCards, trialCtaCopy } from '../PricingCards';

// Test inputs, shaped like the two documented bodies of GET /api/billing/offer.
const DEFAULT_OFFER: WebOfferDto = {
  currency: 'usd',
  defaultPlan: 'monthly',
  plans: {
    monthly: { amount: 999, interval: 'month', trialDays: 0 },
    annual: { amount: 2999, interval: 'year', trialDays: 0, perMonthAmount: 249, launchDiscount: false },
  },
  anchor: null,
};
const TIERED_OFFER: WebOfferDto = {
  currency: 'usd',
  defaultPlan: 'annual',
  plans: {
    monthly: { amount: 999, interval: 'month', trialDays: 7 },
    annual: { amount: 3999, interval: 'year', trialDays: 7, perMonthAmount: 333, launchDiscount: false },
  },
  anchor: { mode: 'monthly_12x', referenceAmount: 11988, savedAmount: 7989, percent: 66 },
};
const UNAVAILABLE: WebOfferDto = { currency: null, defaultPlan: 'monthly', plans: null, anchor: null };
const withTrial = (offer: WebOfferDto, days: number): WebOfferDto => ({
  ...offer,
  plans: offer.plans && {
    ...offer.plans,
    monthly: { ...offer.plans.monthly, trialDays: days },
    annual: { ...offer.plans.annual, trialDays: days },
  },
});

/** Strings no pricing surface may show (the offer can return; nothing here is a former price). */
const FORBIDDEN = [/one-time offer/i, /last chance/i, /limited time/i, /expires/i, /\bwas\b/i, /regular price/i, /original price/i, /best price we offer/i, /adaptive workouts/i];

const json = (body: unknown, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

describe('PricingCards', () => {
  const assign = vi.fn();
  const originalLocation = window.location;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    track.mockReset();
    assign.mockReset();
    toast.info.mockReset();
    toast.error.mockReset();
    sessionStorage.clear();
    Object.defineProperty(window, 'location', { configurable: true, value: { ...originalLocation, assign } });
    fetchMock = vi.fn().mockResolvedValue(json({ url: 'https://checkout.stripe.test/s' }));
    global.fetch = fetchMock as unknown as typeof fetch;
  });
  afterEach(() => {
    Object.defineProperty(window, 'location', { configurable: true, value: originalLocation });
    vi.restoreAllMocks();
  });

  const postedBody = () => JSON.parse(fetchMock.mock.calls.at(-1)![1].body as string);
  /** The browser's Back button from Stripe: the page is shown again from the back-forward cache. */
  const backFromStripe = () =>
    act(() => {
      window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
    });

  describe('default state: what the page showed before, with every figure from the offer', () => {
    it('pre-selects monthly and shows the amounts from the offer', () => {
      render(<PricingCards source="test" offer={DEFAULT_OFFER} />);
      expect(screen.getByTestId('plan-monthly')).toHaveAttribute('aria-pressed', 'true');
      expect(screen.getByTestId('plan-annual')).toHaveAttribute('aria-pressed', 'false');
      expect(screen.getByTestId('plan-annual')).toHaveTextContent('$29.99/yr');
      expect(screen.getByTestId('plan-monthly')).toHaveTextContent('$9.99/mo');
      expect(screen.getByTestId('plan-monthly')).toHaveTextContent('Billed monthly. Renews automatically; cancel any time to stop the next renewal.');
    });

    it('shows BEST VALUE, no struck figure and no saving chip', () => {
      const { container } = render(<PricingCards source="test" offer={DEFAULT_OFFER} />);
      expect(screen.getByTestId('plan-annual')).toHaveTextContent('BEST VALUE');
      expect(container.querySelector('s')).toBeNull();
      expect(screen.queryByTestId('annual-anchor')).toBeNull();
      expect(screen.getByTestId('plan-annual')).not.toHaveTextContent(/Save \d+%/);
    });

    it('the per-month figure is rounded down and sits under the billed yearly amount', () => {
      render(<PricingCards source="test" offer={DEFAULT_OFFER} />);
      expect(screen.getByTestId('plan-annual')).toHaveTextContent('$2.49/mo, billed yearly. Renews automatically; cancel any time to stop the next renewal.');
      expect(screen.getByTestId('plan-annual')).not.toHaveTextContent('$2.50');
    });

    it('names the currency under the cards', () => {
      render(<PricingCards source="test" offer={DEFAULT_OFFER} />);
      expect(screen.getByTestId('pricing-currency')).toHaveTextContent('Prices in USD.');
    });

    it('no lifetime card unless the offer carries one', () => {
      const { rerender } = render(<PricingCards source="test" offer={DEFAULT_OFFER} />);
      expect(screen.queryByTestId('plan-lifetime')).toBeNull();
      rerender(
        <PricingCards source="test" offer={{ ...DEFAULT_OFFER, plans: { ...DEFAULT_OFFER.plans!, lifetime: { amount: 17999, interval: null, trialDays: 0 } } }} />
      );
      expect(screen.getByTestId('plan-lifetime')).toHaveTextContent('$179.99');
    });

    it('the lifetime card claims no scarcity: no LIMITED badge and no launch-window sentence (CONVERSION_SPRINT_SPEC §8.6)', () => {
      render(
        <PricingCards source="test" offer={{ ...DEFAULT_OFFER, plans: { ...DEFAULT_OFFER.plans!, lifetime: { amount: 17999, interval: null, trialDays: 0 } } }} />
      );
      const card = screen.getByTestId('plan-lifetime');
      expect(card).toHaveTextContent('Lifetime');
      expect(card).toHaveTextContent('$179.99');
      expect(card).toHaveTextContent('One-time payment, Pro forever.');
      // No end date is enforced anywhere, so none is implied.
      expect(card.textContent ?? '').not.toMatch(/limited/i);
      expect(card.textContent ?? '').not.toMatch(/launch/i);
      expect(card.textContent ?? '').not.toMatch(/window|only|hurry|last chance|ends/i);
      // The card has no badge at all; the annual card keeps its computed one.
      expect(card.querySelectorAll('.rounded-full.px-2')).toHaveLength(0);
      expect(screen.getByTestId('plan-annual')).toHaveTextContent('BEST VALUE');
    });

    it('without a trial the button is the plain checkout button', () => {
      render(<PricingCards source="test" offer={DEFAULT_OFFER} />);
      expect(screen.getByTestId('checkout-button')).toHaveTextContent('Continue to checkout');
      expect(screen.queryByTestId('trial-terms')).toBeNull();
    });
  });

  describe('tiered state (the offer carries defaultPlan annual and an anchor)', () => {
    it('pre-selects annual', () => {
      render(<PricingCards source="test" offer={TIERED_OFFER} />);
      expect(screen.getByTestId('plan-annual')).toHaveAttribute('aria-pressed', 'true');
      expect(screen.getByTestId('plan-monthly')).toHaveAttribute('aria-pressed', 'false');
      expect(screen.getByTestId('plan-annual')).toHaveTextContent('$39.99/yr');
      expect(screen.getByTestId('plan-annual')).toHaveTextContent('$3.33/mo, billed yearly.');
    });

    it('shows the monthly comparison, labelled, with only the amount struck through', () => {
      render(<PricingCards source="test" offer={TIERED_OFFER} />);
      const anchor = screen.getByTestId('annual-anchor');
      expect(anchor).toHaveTextContent('$119.88 if paid monthly');
      expect(anchor).toHaveAttribute('aria-hidden', 'true');
      const struck = anchor.querySelectorAll('s');
      expect(struck).toHaveLength(1);
      expect(struck[0].textContent).toBe('$119.88');
    });

    it('shows the saving chip computed by the server', () => {
      render(<PricingCards source="test" offer={TIERED_OFFER} />);
      expect(within(screen.getByTestId('plan-annual')).getByText('Save 66%')).toBeInTheDocument();
      expect(screen.getByTestId('plan-annual')).toHaveTextContent('BEST VALUE');
    });

    it('carries the comparison as one hidden sentence for screen readers', () => {
      render(<PricingCards source="test" offer={TIERED_OFFER} />);
      const spoken = screen.getByTestId('annual-anchor-spoken');
      expect(spoken).toHaveTextContent('Paying monthly for a year costs $119.88. Annual plan: $39.99 a year. You save 66 percent.');
      expect(spoken).toHaveClass('sr-only');
    });

    it('says nothing that is not literally true', () => {
      const { container } = render(<PricingCards source="test" offer={TIERED_OFFER} />);
      for (const pattern of FORBIDDEN) expect(container.textContent).not.toMatch(pattern);
    });

    it('the trial button uses the live price and the trial days of the selected plan', async () => {
      const user = userEvent.setup();
      render(<PricingCards source="test" offer={TIERED_OFFER} />);
      expect(screen.getByTestId('checkout-button')).toHaveTextContent('Start free trial — $0 today, then $39.99/year after your 7-day trial. Cancel anytime.');
      await user.click(screen.getByTestId('plan-monthly'));
      expect(screen.getByTestId('checkout-button')).toHaveTextContent('Start free trial — $0 today, then $9.99/month after your 7-day trial. Cancel anytime.');
      expect(screen.getByTestId('trial-terms')).toHaveTextContent("Cancel anytime before the trial ends and you won't be charged.");
    });
  });

  describe('computed, never assumed', () => {
    it('no BEST VALUE when a month of annual does not cost less than monthly', () => {
      const offer: WebOfferDto = {
        ...DEFAULT_OFFER,
        plans: { ...DEFAULT_OFFER.plans!, annual: { amount: 11988, interval: 'year', trialDays: 0, perMonthAmount: 999, launchDiscount: false } },
      };
      render(<PricingCards source="test" offer={offer} />);
      expect(screen.getByTestId('plan-annual')).not.toHaveTextContent('BEST VALUE');
      expect(screen.getByTestId('plan-annual')).toHaveTextContent('$119.88/yr');
    });

    it('another currency is printed as that currency, in every figure', () => {
      const offer: WebOfferDto = {
        currency: 'jpy',
        defaultPlan: 'annual',
        plans: {
          monthly: { amount: 1500, interval: 'month', trialDays: 3 },
          annual: { amount: 5800, interval: 'year', trialDays: 3, perMonthAmount: 483, launchDiscount: false },
        },
        anchor: { mode: 'monthly_12x', referenceAmount: 18000, savedAmount: 12200, percent: 67 },
      };
      const { container } = render(<PricingCards source="test" offer={offer} />);
      expect(screen.getByTestId('plan-annual')).toHaveTextContent('¥5,800/yr');
      expect(screen.getByTestId('plan-annual')).toHaveTextContent('¥483/mo, billed yearly.');
      expect(screen.getByTestId('annual-anchor')).toHaveTextContent('¥18,000 if paid monthly');
      expect(screen.getByTestId('plan-monthly')).toHaveTextContent('¥1,500/mo');
      expect(screen.getByTestId('checkout-button')).toHaveTextContent('¥0 today, then ¥5,800/year after your 3-day trial.');
      expect(screen.getByTestId('pricing-currency')).toHaveTextContent('Prices in JPY.');
      expect(container.textContent).not.toContain('$');
    });

    it('trialCtaCopy builds the sentence from what it is given', () => {
      expect(trialCtaCopy({ interval: 'year', price: '$39.99', zero: '$0', trialDays: 14 })).toEqual({
        label: 'Start free trial',
        detail: '$0 today, then $39.99/year after your 14-day trial. Cancel anytime.',
      });
    });
  });

  describe('launch discount', () => {
    const offer: WebOfferDto = {
      ...TIERED_OFFER,
      anchor: null,
      plans: {
        monthly: { amount: 999, interval: 'month', trialDays: 0 },
        annual: { amount: 3999, interval: 'year', trialDays: 0, perMonthAmount: 333, launchDiscount: true },
      },
    };

    it('shows one neutral caption: no struck figure and no discounted amount', () => {
      const { container } = render(<PricingCards source="test" offer={offer} />);
      expect(screen.getByTestId('plan-annual')).toHaveTextContent('A launch discount is applied at checkout. Renews at $39.99/yr.');
      expect(container.querySelector('s')).toBeNull();
      // The only amounts on the annual row are the list price (twice: price and caption).
      expect(screen.getByTestId('plan-annual').textContent?.match(/\$\d+\.\d{2}/g)).toEqual(['$39.99', '$39.99']);
    });

    it('is not shown when the flag is false', () => {
      render(<PricingCards source="test" offer={TIERED_OFFER} />);
      expect(screen.getByTestId('plan-annual')).not.toHaveTextContent('launch discount');
    });
  });

  describe('pricing unavailable', () => {
    it('shows the notice, no plan, no figure and no checkout button', () => {
      const { container } = render(<PricingCards source="test" offer={UNAVAILABLE} />);
      expect(screen.getByTestId('pricing-unavailable')).toHaveTextContent('Pricing is unavailable right now. Please try again in a moment.');
      expect(screen.queryByTestId('plan-annual')).toBeNull();
      expect(screen.queryByTestId('plan-monthly')).toBeNull();
      expect(screen.queryByTestId('checkout-button')).toBeNull();
      expect(container.textContent).not.toMatch(/[$¥£€]\s?\d/);
    });

    it('"Try again" asks for a fresh offer', async () => {
      const onRefetch = vi.fn();
      const user = userEvent.setup();
      render(<PricingCards source="test" offer={UNAVAILABLE} onRefetch={onRefetch} />);
      await user.click(screen.getByRole('button', { name: 'Try again' }));
      expect(onRefetch).toHaveBeenCalledTimes(1);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('a currency that cannot be printed is treated as unavailable', () => {
      render(<PricingCards source="test" offer={{ ...DEFAULT_OFFER, currency: 'not-a-code' }} />);
      expect(screen.getByTestId('pricing-unavailable')).toBeInTheDocument();
      expect(screen.queryByTestId('checkout-button')).toBeNull();
    });
  });

  describe('checkout', () => {
    it('posts the selected plan with what the page showed for it (expect) and redirects to Stripe', async () => {
      const user = userEvent.setup();
      const onCheckoutStart = vi.fn();
      const onCheckoutEnd = vi.fn();
      render(<PricingCards source="test" offer={withTrial(DEFAULT_OFFER, 7)} onCheckoutStart={onCheckoutStart} onCheckoutEnd={onCheckoutEnd} />);
      await user.click(screen.getByTestId('plan-monthly'));
      await user.click(screen.getByTestId('checkout-button'));
      await waitFor(() => expect(assign).toHaveBeenCalledWith('https://checkout.stripe.test/s'));
      expect(fetchMock).toHaveBeenCalledWith('/api/billing/checkout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-client-timezone': Intl.DateTimeFormat().resolvedOptions().timeZone },
        body: JSON.stringify({ plan: 'monthly', expect: { amount: 999, currency: 'usd', trialDays: 7 } }),
      });
      const names = track.mock.calls.map((c) => (c[0] as { name: string }).name);
      expect(names).toContain('Paywall Plan Selected');
      expect(names).toContain('Purchase Started');
      expect(onCheckoutStart).toHaveBeenCalledTimes(1);
      expect(onCheckoutEnd).toHaveBeenCalledTimes(1);
    });

    it('the annual and lifetime plans echo their own amount and trial', async () => {
      const user = userEvent.setup();
      const offer: WebOfferDto = { ...TIERED_OFFER, plans: { ...TIERED_OFFER.plans!, lifetime: { amount: 17999, interval: null, trialDays: 0 } } };
      render(<PricingCards source="test" offer={offer} />);
      await user.click(screen.getByTestId('checkout-button'));
      await waitFor(() => expect(assign).toHaveBeenCalledTimes(1));
      expect(postedBody()).toEqual({ plan: 'annual', expect: { amount: 3999, currency: 'usd', trialDays: 7 } });

      // Back from Stripe with the browser's Back button (the page comes out of the back-forward cache).
      backFromStripe();
      await user.click(screen.getByTestId('plan-lifetime'));
      expect(screen.getByTestId('checkout-button')).toHaveTextContent('Get Pro forever');
      await user.click(screen.getByTestId('checkout-button'));
      await waitFor(() => expect(assign).toHaveBeenCalledTimes(2));
      expect(postedBody()).toEqual({ plan: 'lifetime', expect: { amount: 17999, currency: 'usd', trialDays: 0 } });
    });

    describe('one checkout at a time', () => {
      it('after a successful answer the button stays busy: a second click sends no second request', async () => {
        const user = userEvent.setup();
        const onCheckoutEnd = vi.fn();
        render(<PricingCards source="test" offer={TIERED_OFFER} onCheckoutEnd={onCheckoutEnd} />);
        await user.click(screen.getByTestId('checkout-button'));
        await waitFor(() => expect(assign).toHaveBeenCalledTimes(1));
        expect(onCheckoutEnd).toHaveBeenCalledTimes(1); // the request was answered
        const button = screen.getByTestId('checkout-button');
        expect(button).toBeDisabled();
        expect(button).toHaveTextContent('Opening checkout…');

        await user.click(button);
        fireEvent.click(button);
        await act(async () => {});
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(assign).toHaveBeenCalledTimes(1);
        expect(track.mock.calls.filter((c) => (c[0] as { name: string }).name === 'Purchase Started')).toHaveLength(1);
      });

      it('two clicks before the first answer send one request', async () => {
        let release: (value: ReturnType<typeof json>) => void = () => {};
        fetchMock.mockReturnValue(
          new Promise((resolve) => {
            release = resolve;
          })
        );
        render(<PricingCards source="test" offer={TIERED_OFFER} />);
        const button = screen.getByTestId('checkout-button');
        // Same tick: the second click arrives before React has re-rendered the disabled button.
        act(() => {
          button.click();
          button.click();
        });
        expect(fetchMock).toHaveBeenCalledTimes(1);
        await act(async () => {
          release(json({ url: 'https://checkout.stripe.test/s' }));
        });
        await waitFor(() => expect(assign).toHaveBeenCalledTimes(1));
        expect(fetchMock).toHaveBeenCalledTimes(1);
      });

      it('back from Stripe through the back-forward cache: the button works again at once', async () => {
        const user = userEvent.setup();
        render(<PricingCards source="test" offer={TIERED_OFFER} />);
        await user.click(screen.getByTestId('checkout-button'));
        await waitFor(() => expect(assign).toHaveBeenCalledTimes(1));
        expect(screen.getByTestId('checkout-button')).toBeDisabled();
        // An ordinary pageshow (not from the cache) changes nothing.
        act(() => {
          window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: false }));
        });
        expect(screen.getByTestId('checkout-button')).toBeDisabled();
        backFromStripe();
        expect(screen.getByTestId('checkout-button')).not.toBeDisabled();
        await user.click(screen.getByTestId('checkout-button'));
        await waitFor(() => expect(assign).toHaveBeenCalledTimes(2));
      });

      it('if the page is still here after the grace period (navigation stopped), the button works again', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        try {
          render(<PricingCards source="test" offer={TIERED_OFFER} />);
          fireEvent.click(screen.getByTestId('checkout-button'));
          await act(async () => {});
          await act(async () => {});
          expect(assign).toHaveBeenCalledTimes(1);
          expect(screen.getByTestId('checkout-button')).toBeDisabled();
          act(() => {
            vi.advanceTimersByTime(CHECKOUT_REDIRECT_GRACE_MS - 1);
          });
          expect(screen.getByTestId('checkout-button')).toBeDisabled();
          act(() => {
            vi.advanceTimersByTime(1);
          });
          expect(screen.getByTestId('checkout-button')).not.toBeDisabled();
        } finally {
          vi.useRealTimers();
        }
      });

      it('a failed request frees the button at once', async () => {
        fetchMock.mockResolvedValueOnce(json({ error: 'Could not start checkout' }, 500));
        const user = userEvent.setup();
        render(<PricingCards source="test" offer={TIERED_OFFER} />);
        await user.click(screen.getByTestId('checkout-button'));
        await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Could not start checkout — please try again.'));
        expect(screen.getByTestId('checkout-button')).not.toBeDisabled();
        await user.click(screen.getByTestId('checkout-button'));
        await waitFor(() => expect(assign).toHaveBeenCalledTimes(1));
        expect(fetchMock).toHaveBeenCalledTimes(2);
      });
    });

    it('PRICE_CHANGED: shows the server message, asks for a fresh offer and does not redirect', async () => {
      fetchMock.mockResolvedValue(json({ error: 'PRICE_CHANGED', message: 'Prices were updated. Reload this page to continue.' }, 409));
      const onRefetch = vi.fn();
      const user = userEvent.setup();
      render(<PricingCards source="test" offer={TIERED_OFFER} onRefetch={onRefetch} />);
      await user.click(screen.getByTestId('checkout-button'));
      await waitFor(() => expect(toast.info).toHaveBeenCalledWith('Prices were updated. Reload this page to continue.'));
      expect(onRefetch).toHaveBeenCalledTimes(1);
      expect(assign).not.toHaveBeenCalled();
      expect(sessionStorage.getItem('fc_checkout_context')).toBeNull();
      expect(track).toHaveBeenCalledWith({
        name: 'Purchase Failed',
        properties: { source: 'test', plan: 'annual', product_id: 'stripe_pro_annual', store: 'stripe', error_kind: 'validation' },
      });
    });

    it('already subscribed (the other 409) keeps its message and does not refetch', async () => {
      fetchMock.mockResolvedValue(json({ error: 'Already subscribed', platform: 'stripe', message: 'You already have FitCircle Pro. Manage it from Settings → Billing.' }, 409));
      const onRefetch = vi.fn();
      const user = userEvent.setup();
      render(<PricingCards source="test" offer={TIERED_OFFER} onRefetch={onRefetch} />);
      await user.click(screen.getByTestId('checkout-button'));
      await waitFor(() => expect(toast.info).toHaveBeenCalledWith('You already have FitCircle Pro. Manage it from Settings → Billing.'));
      expect(onRefetch).not.toHaveBeenCalled();
      expect(assign).not.toHaveBeenCalled();
    });

    it('a plan the person picked survives a refetch; an untouched selection follows the server default', async () => {
      const user = userEvent.setup();
      const { rerender } = render(<PricingCards source="test" offer={DEFAULT_OFFER} />);
      expect(screen.getByTestId('plan-monthly')).toHaveAttribute('aria-pressed', 'true');
      rerender(<PricingCards source="test" offer={TIERED_OFFER} />);
      expect(screen.getByTestId('plan-annual')).toHaveAttribute('aria-pressed', 'true');
      await user.click(screen.getByTestId('plan-monthly'));
      rerender(<PricingCards source="test" offer={{ ...TIERED_OFFER, plans: { ...TIERED_OFFER.plans!, monthly: { amount: 1299, interval: 'month', trialDays: 7 } } }} />);
      expect(screen.getByTestId('plan-monthly')).toHaveAttribute('aria-pressed', 'true');
      expect(screen.getByTestId('plan-annual')).toHaveAttribute('aria-pressed', 'false');
    });

    it('after a refetch the next checkout echoes the new figures', async () => {
      const user = userEvent.setup();
      const { rerender } = render(<PricingCards source="test" offer={DEFAULT_OFFER} />);
      const repriced: WebOfferDto = { ...DEFAULT_OFFER, plans: { ...DEFAULT_OFFER.plans!, monthly: { amount: 1299, interval: 'month', trialDays: 0 } } };
      rerender(<PricingCards source="test" offer={repriced} />);
      expect(screen.getByTestId('plan-monthly')).toHaveTextContent('$12.99/mo');
      await user.click(screen.getByTestId('checkout-button'));
      await waitFor(() => expect(assign).toHaveBeenCalled());
      expect(postedBody()).toEqual({ plan: 'monthly', expect: { amount: 1299, currency: 'usd', trialDays: 0 } });
    });
  });
});

describe('/upgrade paywall layout', () => {
  let offerBody: unknown;
  let offerStatus: number;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    entitlementsState.entitlements = { subscriptionsEnabled: true };
    entitlementsState.isPro = false;
    entitlementsState.isLoading = false;
    entitlementsState.conversion = null;
    entitlementsState.keepPro = null;
    offerBody = DEFAULT_OFFER;
    offerStatus = 200;
    fetchMock = vi.fn(async (url: string) => (String(url).startsWith('/api/billing/offer') ? json(offerBody, offerStatus) : json({})));
    global.fetch = fetchMock as unknown as typeof fetch;
  });
  afterEach(() => vi.restoreAllMocks());

  it('trial-first (TRIAL_FIRST_SPEC §7): "Try Pro free for 7 days" + Cancel anytime + the trial CTA (monthly pre-selected) when checkout would carry the trial', async () => {
    offerBody = withTrial(DEFAULT_OFFER, 7);
    const user = userEvent.setup();
    render(<UpgradePage />);
    expect(await screen.findByText('Try Pro free for 7 days')).toBeInTheDocument();
    expect(screen.getByTestId('paywall-cancel-anytime')).toHaveTextContent('Cancel anytime');
    expect(screen.getByTestId('plan-monthly')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('checkout-button')).toHaveTextContent('Start free trial — $0 today, then $9.99/month after your 7-day trial. Cancel anytime.');
    expect(screen.getByTestId('trial-terms')).toHaveTextContent("Cancel anytime before the trial ends and you won't be charged.");
    await user.click(screen.getByTestId('plan-annual'));
    expect(screen.getByTestId('checkout-button')).toHaveTextContent('Start free trial — $0 today, then $29.99/year after your 7-day trial. Cancel anytime.');
    expect(fetchMock).toHaveBeenCalledWith('/api/billing/offer', { cache: 'no-store' });
    // One read drives the page: the separate trial route is not needed here any more.
    expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith('/api/billing/trial'))).toBe(false);
    expect(fetchMock.mock.calls.filter(([url]) => String(url).startsWith('/api/billing/offer'))).toHaveLength(1);
  });

  it('the trial length in the CTA is whatever the server says (single source of truth)', async () => {
    offerBody = withTrial(DEFAULT_OFFER, 14);
    render(<UpgradePage />);
    expect(await screen.findByText('Try Pro free for 14 days')).toBeInTheDocument();
    expect(screen.getByTestId('checkout-button')).toHaveTextContent('then $9.99/month after your 14-day trial');
  });

  it('no trial → classic headline and checkout CTA (never promises a trial checkout will not give)', async () => {
    render(<UpgradePage />);
    expect(await screen.findByTestId('paywall-headline')).toHaveTextContent('Unlock FitCircle Pro');
    expect(await screen.findByTestId('checkout-button')).toHaveTextContent('Continue to checkout');
    expect(screen.queryByTestId('paywall-cancel-anytime')).toBeNull();
  });

  it('shows the iOS paywall header, feature list, plans and comparison', async () => {
    render(<UpgradePage />);
    expect(await screen.findByTestId('paywall-header')).toHaveTextContent('Unlock FitCircle Pro');
    expect(screen.getByTestId('paywall-features')).toHaveTextContent('Scan every meal');
    expect(screen.getByTestId('paywall-features')).not.toHaveTextContent('Unlimited AI logging');
    expect(await screen.findByTestId('plan-annual')).toBeInTheDocument();
    expect(screen.getByTestId('plan-comparison')).toBeInTheDocument();
    // Free shields row: rule copy from the shield economy defaults, never "Earn with XP".
    expect(screen.getByTestId('plan-comparison')).toHaveTextContent('Earn 1 every 7 days of streak · bank up to 3');
    expect(screen.getByTestId('plan-comparison')).not.toHaveTextContent('Earn with XP');
  });

  it('renders no plan until the offer has arrived, then the server-chosen plan is selected from the first paint', async () => {
    let release: (value: unknown) => void = () => {};
    fetchMock.mockImplementation((url: string) =>
      String(url).startsWith('/api/billing/offer') ? new Promise((resolve) => (release = resolve)) : Promise.resolve(json({}))
    );
    render(<UpgradePage />);
    expect(await screen.findByTestId('pricing-loading')).toBeInTheDocument();
    expect(screen.queryByTestId('plan-annual')).toBeNull();
    expect(screen.queryByTestId('checkout-button')).toBeNull();

    release(json(TIERED_OFFER));
    expect(await screen.findByTestId('plan-annual')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('plan-monthly')).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByTestId('annual-anchor')).toHaveTextContent('$119.88 if paid monthly');
    expect(screen.queryByTestId('pricing-loading')).toBeNull();
  });

  it.each([
    ['the server says pricing is unavailable', () => (offerBody = UNAVAILABLE)],
    ['the request fails', () => (offerStatus = 500)],
    ['the body is not an offer', () => (offerBody = { plans: { monthly: { amount: '9.99' } } })],
    ['an amount is not a whole number of minor units', () => (offerBody = { ...DEFAULT_OFFER, plans: { ...DEFAULT_OFFER.plans!, annual: { ...DEFAULT_OFFER.plans!.annual, amount: 29.99 } } })],
  ])('when %s the page shows no figure and no checkout button', async (_label, arrange) => {
    arrange();
    render(<UpgradePage />);
    expect(await screen.findByTestId('pricing-unavailable')).toHaveTextContent('Pricing is unavailable right now. Please try again in a moment.');
    expect(screen.queryByTestId('checkout-button')).toBeNull();
    expect(screen.queryByTestId('plan-annual')).toBeNull();
    expect(screen.getByTestId('paywall-headline')).toHaveTextContent('Unlock FitCircle Pro');
  });

  it('"Try again" reads the offer again', async () => {
    offerBody = UNAVAILABLE;
    const user = userEvent.setup();
    render(<UpgradePage />);
    await screen.findByTestId('pricing-unavailable');
    offerBody = DEFAULT_OFFER;
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByTestId('plan-annual')).toHaveTextContent('$29.99/yr');
    expect(fetchMock.mock.calls.filter(([url]) => String(url).startsWith('/api/billing/offer'))).toHaveLength(2);
  });

  it('when the plans only arrive with a later read, the server-chosen plan is still the one selected', async () => {
    offerBody = UNAVAILABLE;
    const user = userEvent.setup();
    render(<UpgradePage />);
    await screen.findByTestId('pricing-unavailable');
    offerBody = TIERED_OFFER;
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByTestId('plan-annual')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('plan-monthly')).toHaveAttribute('aria-pressed', 'false');
  });

  it('never opens an exit offer when the payload has none', async () => {
    render(<UpgradePage />);
    await screen.findByTestId('plan-annual');
    expect(screen.queryByTestId('exit-save-modal')).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('tells Pro members they are already Pro instead of showing plans', async () => {
    entitlementsState.isPro = true;
    offerBody = withTrial(DEFAULT_OFFER, 7);
    render(<UpgradePage />);
    expect(await screen.findByText(/already Pro/)).toBeInTheDocument();
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(screen.queryByTestId('plan-annual')).toBeNull();
    // A member is never promised a trial.
    expect(screen.getByTestId('paywall-headline')).toHaveTextContent('Unlock FitCircle Pro');
  });

  it('shows coming soon when subscriptions are off', async () => {
    entitlementsState.entitlements = { subscriptionsEnabled: false };
    offerBody = UNAVAILABLE; // what the server answers while subscriptions are off
    render(<UpgradePage />);
    expect(await screen.findByText('FitCircle Pro is coming soon')).toBeInTheDocument();
    await waitFor(() => expect(fetchMock.mock.results.length).toBeGreaterThan(0));
    await Promise.all(fetchMock.mock.results.map((result) => result.value));
    await act(async () => {});
    expect(screen.queryByTestId('plan-annual')).toBeNull();
    expect(screen.queryByTestId('pricing-unavailable')).toBeNull();
  });
});

// --------------------------------------------------------------- conversion sprint on /upgrade

describe('/upgrade: headline map, "Tell Fitzy what changed", copy corrections and Keep Pro (CONVERSION_SPRINT_SPEC §6.2, §8.2, §8.6)', () => {
  const originalLocation = window.location;
  const assign = vi.fn();
  let offerBody: unknown;
  let fetchMock: ReturnType<typeof vi.fn>;

  const LIFETIME = { amount: 17999, interval: null, trialDays: 0 } as const;
  const WITH_LIFETIME: WebOfferDto = { ...TIERED_OFFER, plans: { ...TIERED_OFFER.plans!, lifetime: LIFETIME } };

  const setUrl = (search: string) => {
    Object.defineProperty(window, 'location', { configurable: true, value: { pathname: '/upgrade', search, assign } });
  };
  const checkoutCalls = () => fetchMock.mock.calls.filter(([url]) => String(url).startsWith('/api/billing/checkout'));
  const eventsNamed = (name: string) =>
    track.mock.calls.map((c) => c[0] as { name: string; properties: Record<string, unknown> }).filter((e) => e.name === name);
  const headline = () => screen.getByTestId('paywall-headline').textContent;
  const featureTitles = () => Array.from(screen.getByTestId('paywall-features').querySelectorAll('p.text-headline')).map((p) => p.textContent);
  /** Every piece of text on the page, one entry per text node. */
  const textNodes = () => {
    const out: string[] = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) out.push(walker.currentNode.textContent ?? '');
    return out;
  };
  /** The keys of the checkout context kept for the Stripe return pages. */
  const storedContextKeys = () => Object.keys(JSON.parse(sessionStorage.getItem('fc_checkout_context') ?? '{}') as Record<string, unknown>).sort();
  const renderPage = async () => {
    render(<UpgradePage />);
    await screen.findByTestId('plan-annual');
    await act(async () => {});
  };

  beforeEach(() => {
    track.mockReset();
    toast.info.mockReset();
    toast.error.mockReset();
    assign.mockReset();
    comebackOpen.mockReset();
    sessionStorage.clear();
    entitlementsState.entitlements = { subscriptionsEnabled: true };
    entitlementsState.isPro = false;
    entitlementsState.isLoading = false;
    entitlementsState.conversion = null;
    entitlementsState.keepPro = null;
    offerBody = DEFAULT_OFFER;
    fetchMock = vi.fn(async (url: string) => {
      if (String(url).startsWith('/api/billing/offer')) return json(offerBody);
      if (String(url).startsWith('/api/billing/checkout')) return json({ url: 'https://checkout.stripe.test/s' });
      return json({});
    });
    global.fetch = fetchMock as unknown as typeof fetch;
    setUrl('');
  });
  afterEach(() => {
    cleanup();
    Object.defineProperty(window, 'location', { configurable: true, value: originalLocation });
    vi.restoreAllMocks();
  });

  describe('headline map: the gate the person came from, only with clientConfig.conversion.triggerHeroes', () => {
    it.each([
      ['food_scan_limit', 'Scan every meal'],
      ['food_ai', 'Scan every meal'],
      ['fitzy_send', 'Ask Fitzy anything'],
      ['fitzy_weekly_limit', 'Ask Fitzy anything'],
    ])('source %s shows "%s"', async (source, expected) => {
      entitlementsState.conversion = { triggerHeroes: true };
      setUrl(`?source=${source}`);
      await renderPage();
      expect(headline()).toBe(expected);
      // Prices, plan rows and the button are the same as on any visit.
      expect(screen.getByTestId('plan-annual')).toHaveTextContent('$29.99/yr');
      expect(screen.getByTestId('plan-monthly')).toHaveTextContent('$9.99/mo');
      expect(screen.getByTestId('checkout-button')).toHaveTextContent('Continue to checkout');
      expect(screen.queryByTestId('paywall-cancel-anytime')).toBeNull();
      expect(eventsNamed('Paywall Viewed').map((e) => e.properties.source)).toEqual([source]);
    });

    it('both Fitzy gates share one headline, whichever of the two the live config sends people through', async () => {
      entitlementsState.conversion = { triggerHeroes: true };
      setUrl('?source=fitzy_send');
      await renderPage();
      const first = headline();
      cleanup();
      setUrl('?source=fitzy_weekly_limit');
      await renderPage();
      expect(headline()).toBe(first);
      expect(first).toBe('Ask Fitzy anything');
    });

    it('the trial line and the trial button still follow the quote', async () => {
      entitlementsState.conversion = { triggerHeroes: true };
      offerBody = withTrial(DEFAULT_OFFER, 7);
      setUrl('?source=food_scan_limit');
      await renderPage();
      expect(headline()).toBe('Scan every meal');
      expect(screen.getByTestId('paywall-cancel-anytime')).toHaveTextContent('Cancel anytime');
      expect(screen.getByTestId('checkout-button')).toHaveTextContent('Start free trial — $0 today, then $9.99/month after your 7-day trial. Cancel anytime.');
    });

    it.each([
      ['the server sent no conversion block', null],
      ['the block has no triggerHeroes', {}],
      ['triggerHeroes is false', { triggerHeroes: false }],
      ['triggerHeroes is not the boolean true', { triggerHeroes: 'true' }],
    ])("when %s the headline is today's", async (_label, conversion) => {
      entitlementsState.conversion = conversion;
      offerBody = withTrial(DEFAULT_OFFER, 7);
      setUrl('?source=fitzy_send');
      await renderPage();
      expect(headline()).toBe('Try Pro free for 7 days');
      cleanup();
      setUrl('?source=food_scan_limit');
      await renderPage();
      expect(headline()).toBe('Try Pro free for 7 days');
    });

    it("a source with no entry keeps today's headline, and the workouts sources keep theirs", async () => {
      entitlementsState.conversion = { triggerHeroes: true };
      setUrl('?source=landing');
      await renderPage();
      expect(headline()).toBe('Unlock FitCircle Pro');
      cleanup();
      setUrl('?source=workout_start');
      await renderPage();
      expect(headline()).toBe('Start training with FitCircle Pro');
    });

    it('a Pro member is not sold to: the classic headline and the already-Pro state', async () => {
      entitlementsState.conversion = { triggerHeroes: true };
      entitlementsState.isPro = true;
      setUrl('?source=food_scan_limit');
      render(<UpgradePage />);
      expect(await screen.findByText(/already Pro/)).toBeInTheDocument();
      expect(headline()).toBe('Unlock FitCircle Pro');
    });

    it("source trial_comeback without an offer: today's page and headline, and no first view is asked", async () => {
      entitlementsState.conversion = { triggerHeroes: true, trialComeback: true };
      setUrl('?source=trial_comeback');
      await renderPage();
      expect(headline()).toBe('Unlock FitCircle Pro');
      expect(comebackOpen).not.toHaveBeenCalled();
      expect(screen.queryByRole('dialog')).toBeNull();
    });

    it('source pass_keep_pro for someone who holds no pass: nothing is said about a pass', async () => {
      entitlementsState.conversion = { triggerHeroes: true };
      setUrl('?source=pass_keep_pro');
      await renderPage();
      expect(headline()).toBe('Unlock FitCircle Pro');
      expect(document.body.textContent ?? '').not.toMatch(/your pass/i);
    });
  });

  describe('"Tell Fitzy what changed": only with clientConfig.conversion.fitzyTile', () => {
    const BASE = ['Guided workouts & progression', 'Scan every meal', 'Your full history', 'Unlimited circles & no ads'];

    it('is listed, with the copy of the spec, when the server says so', async () => {
      entitlementsState.conversion = { fitzyTile: true };
      await renderPage();
      expect(featureTitles()).toEqual([...BASE, 'Tell Fitzy what changed']);
      expect(screen.getByTestId('paywall-features')).toHaveTextContent('Type "hotel gym, only dumbbells, 3 days this week" and Fitzy rebuilds your plan.');
      expect(eventsNamed('Paywall Viewed').map((e) => e.properties)).toEqual([{ source: 'pricing_page', fitzy_tile_shown: true }]);
    });

    it.each([
      ['fitzyTile is false', { fitzyTile: false }],
      ['the block has no fitzyTile', { triggerHeroes: true }],
      ['fitzyTile is not the boolean true', { fitzyTile: 'true' }],
    ])('is not listed when %s', async (_label, conversion) => {
      entitlementsState.conversion = conversion;
      await renderPage();
      expect(featureTitles()).toEqual(BASE);
      expect(screen.getByTestId('paywall-features')).not.toHaveTextContent(/Tell Fitzy/);
      expect(eventsNamed('Paywall Viewed').map((e) => e.properties)).toEqual([{ source: 'pricing_page', fitzy_tile_shown: false }]);
    });

    it('is not listed when the server sent no conversion block, and the event says nothing about it', async () => {
      await renderPage();
      expect(featureTitles()).toEqual(BASE);
      expect(eventsNamed('Paywall Viewed').map((e) => e.properties)).toEqual([{ source: 'pricing_page' }]);
    });
  });

  describe('copy corrections', () => {
    it('the feature list says "Scan every meal", and nothing on the page says unlimited about scans', async () => {
      entitlementsState.conversion = { fitzyTile: true, triggerHeroes: true };
      offerBody = WITH_LIFETIME;
      setUrl('?source=food_scan_limit');
      await renderPage();
      expect(featureTitles()).toContain('Scan every meal');
      expect(featureTitles()).not.toContain('Unlimited AI logging');
      const unlimited = textNodes().filter((text) => /unlimited/i.test(text));
      // "Unlimited" is still said about circles, chat and shields; never about scans, meals or logging.
      expect(unlimited.length).toBeGreaterThan(0);
      for (const text of unlimited) expect(text).not.toMatch(/scan|meal|food|logging|analys/i);
    });

    it('the lifetime card on the page has no LIMITED badge and no launch-window sentence', async () => {
      offerBody = WITH_LIFETIME;
      await renderPage();
      const card = screen.getByTestId('plan-lifetime');
      expect(card).toHaveTextContent('$179.99');
      expect(card.textContent ?? '').not.toMatch(/limited|launch/i);
      expect(textNodes().some((text) => /^LIMITED$/.test(text.trim()) || /launch-window/i.test(text))).toBe(false);
    });
  });

  describe('Keep Pro: /upgrade?source=pass_keep_pro', () => {
    const KEEP_PRO = { showFrom: '2027-01-08T12:00:00.000Z', serverTime: '2027-01-08T13:00:00.000Z' };
    /** Pro that comes only from the rewarded pass, as the entitlements answer describes it. */
    const proFrom = (source: string | null, keepPro: typeof KEEP_PRO | null = null) => {
      entitlementsState.isPro = true;
      entitlementsState.entitlements = {
        subscriptionsEnabled: true,
        tier: 'premium',
        subscription: { source },
        ...(source === 'rewarded_pass' ? { proPass: { active: true, expiresAt: '2027-01-08T16:00:00.000Z', ...(keepPro ? { keepPro } : {}) } } : {}),
      };
      entitlementsState.keepPro = keepPro;
    };

    beforeEach(() => {
      offerBody = WITH_LIFETIME;
      setUrl('?source=pass_keep_pro');
    });

    it.each([
      ['monthly', 999],
      ['annual', 3999],
    ] as const)('a rewarded-pass holder sees the plans and can start a %s checkout', async (plan, amount) => {
      proFrom('rewarded_pass', KEEP_PRO);
      const user = userEvent.setup();
      await renderPage();
      expect(screen.queryByText(/already Pro/)).toBeNull();
      expect(screen.getByTestId('plan-annual')).toHaveTextContent('$39.99/yr');
      expect(screen.getByTestId('plan-monthly')).toHaveTextContent('$9.99/mo');

      await user.click(screen.getByTestId(`plan-${plan}`));
      await user.click(screen.getByTestId('checkout-button'));
      await waitFor(() => expect(assign).toHaveBeenCalledWith('https://checkout.stripe.test/s'));
      // The request is the plain /upgrade one; the server names the flow of the session itself.
      expect(checkoutCalls()).toHaveLength(1);
      expect(checkoutCalls()[0][1]).toEqual({
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-client-timezone': Intl.DateTimeFormat().resolvedOptions().timeZone },
        body: JSON.stringify({ plan, expect: { amount, currency: 'usd', trialDays: 7 } }),
      });
      // The return pages can tell the flow; analytics tell it by the source.
      expect(JSON.parse(sessionStorage.getItem('fc_checkout_context') ?? '{}')).toMatchObject({ plan, source: 'pass_keep_pro', flow: 'keep_pro' });
      expect(eventsNamed('Paywall Viewed').map((e) => e.properties.source)).toEqual(['pass_keep_pro']);
      expect(eventsNamed('Purchase Started').map((e) => e.properties)).toEqual([
        { source: 'pass_keep_pro', plan, product_id: `stripe_pro_${plan}`, store: 'stripe' },
      ]);
    });

    it('the lifetime card is not drawn for them: the server sells a pass holder monthly and annual only', async () => {
      proFrom('rewarded_pass', KEEP_PRO);
      await renderPage();
      expect(screen.queryByTestId('plan-lifetime')).toBeNull();
      expect(screen.getByTestId('plan-annual')).toHaveAttribute('aria-pressed', 'true');
    });

    it('headline "Keep Pro after your pass ends" with triggerHeroes; without it, today\'s', async () => {
      proFrom('rewarded_pass', KEEP_PRO);
      entitlementsState.conversion = { triggerHeroes: true };
      await renderPage();
      expect(headline()).toBe('Keep Pro after your pass ends');
      cleanup();
      entitlementsState.conversion = null;
      await renderPage();
      expect(headline()).toBe('Try Pro free for 7 days');
    });

    it.each([['referral'], ['complimentary'], ['store'], [null]])('Pro from %s still sees the already-Pro state', async (source) => {
      // Even if a keepPro block were present, only pass-only Pro is sold to.
      proFrom(source, KEEP_PRO);
      entitlementsState.conversion = { triggerHeroes: true };
      render(<UpgradePage />);
      expect(await screen.findByText(/already Pro/)).toBeInTheDocument();
      await waitFor(() => expect(fetchMock).toHaveBeenCalled());
      await act(async () => {});
      expect(screen.queryByTestId('plan-annual')).toBeNull();
      expect(screen.queryByTestId('checkout-button')).toBeNull();
      expect(headline()).toBe('Unlock FitCircle Pro');
      expect(eventsNamed('Paywall Viewed')).toEqual([]);
    });

    it('kill switch: a pass holder whose entitlements carry no keepPro sees the already-Pro state', async () => {
      proFrom('rewarded_pass', null);
      render(<UpgradePage />);
      expect(await screen.findByText(/already Pro/)).toBeInTheDocument();
      await act(async () => {});
      expect(screen.queryByTestId('plan-annual')).toBeNull();
    });

    it('a pass holder on any other source sees the already-Pro state', async () => {
      proFrom('rewarded_pass', KEEP_PRO);
      setUrl('?source=landing');
      render(<UpgradePage />);
      expect(await screen.findByText(/already Pro/)).toBeInTheDocument();
      await act(async () => {});
      expect(screen.queryByTestId('plan-annual')).toBeNull();
    });

    it('a free person on this source gets the normal page, lifetime included', async () => {
      await renderPage();
      expect(screen.getByTestId('plan-lifetime')).toHaveTextContent('$179.99');
      const user = userEvent.setup();
      await user.click(screen.getByTestId('checkout-button'));
      await waitFor(() => expect(assign).toHaveBeenCalledTimes(1));
      // Not a pass holder: the stored context is the plain one.
      expect(storedContextKeys()).toEqual(['at', 'plan', 'source']);
    });
  });

  describe('PricingCards flow', () => {
    it('keep_pro: no lifetime card even when the quote has one; a lifetime pick made before falls back to the server default', async () => {
      const user = userEvent.setup();
      const { rerender } = render(<PricingCards source="pass_keep_pro" offer={WITH_LIFETIME} />);
      await user.click(screen.getByTestId('plan-lifetime'));
      expect(screen.getByTestId('checkout-button')).toHaveTextContent('Get Pro forever');
      rerender(<PricingCards source="pass_keep_pro" offer={WITH_LIFETIME} flow="keep_pro" />);
      expect(screen.queryByTestId('plan-lifetime')).toBeNull();
      expect(screen.getByTestId('plan-annual')).toHaveAttribute('aria-pressed', 'true');
      await user.click(screen.getByTestId('checkout-button'));
      await waitFor(() => expect(assign).toHaveBeenCalledTimes(1));
      expect(JSON.parse((checkoutCalls()[0][1] as RequestInit).body as string)).toEqual({ plan: 'annual', expect: { amount: 3999, currency: 'usd', trialDays: 7 } });
      expect(JSON.parse(sessionStorage.getItem('fc_checkout_context') ?? '{}')).toMatchObject({ plan: 'annual', source: 'pass_keep_pro', flow: 'keep_pro' });
    });

    it('without a flow, or with the plain one, the stored context is exactly plan, source and time', async () => {
      const user = userEvent.setup();
      const { unmount } = render(<PricingCards source="test" offer={DEFAULT_OFFER} />);
      await user.click(screen.getByTestId('checkout-button'));
      await waitFor(() => expect(assign).toHaveBeenCalledTimes(1));
      expect(storedContextKeys()).toEqual(['at', 'plan', 'source']);
      unmount();
      sessionStorage.clear();
      render(<PricingCards source="test" offer={DEFAULT_OFFER} flow="upgrade" />);
      await user.click(screen.getByTestId('checkout-button'));
      await waitFor(() => expect(assign).toHaveBeenCalledTimes(2));
      expect(storedContextKeys()).toEqual(['at', 'plan', 'source']);
    });
  });
});
