/**
 * /upgrade/success: says only what is true. A checkout that starts a free trial has taken no
 * money yet, so the page says "Checkout complete", never that a payment was received. A purchase
 * of the exit-save offer is reported as the annual plan with its own product id.
 */
import { act, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as AnalyticsModule from '@/lib/analytics';

const track = vi.fn();
const setUserProperties = vi.fn();
vi.mock('@/lib/analytics', async (orig) => {
  const actual = await orig<typeof AnalyticsModule>();
  return {
    ...actual,
    analytics: { ...actual.analytics, track: (...a: unknown[]) => track(...a), setUserProperties: (...a: unknown[]) => setUserProperties(...a) },
  };
});

const entitlements = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock('@/hooks/useEntitlements', () => ({ useEntitlements: () => ({ refresh: entitlements.refresh }) }));
vi.mock('@/components/layout/navbar', () => ({ Navbar: () => null }));

import UpgradeSuccessPage from '../../../upgrade/success/page';

const EMOJI = /\p{Extended_Pictographic}/u;

describe('/upgrade/success', () => {
  const originalLocation = window.location;
  const setUrl = (search: string) =>
    Object.defineProperty(window, 'location', { configurable: true, value: { pathname: '/upgrade/success', search } });

  beforeEach(() => {
    track.mockReset();
    setUserProperties.mockReset();
    entitlements.refresh.mockReset();
    sessionStorage.clear();
  });
  afterEach(() => {
    Object.defineProperty(window, 'location', { configurable: true, value: originalLocation });
    vi.useRealTimers();
  });

  it('while the membership is syncing it says "Checkout complete", not that a payment was received', async () => {
    entitlements.refresh.mockReturnValue(new Promise(() => {})); // still syncing
    setUrl('?session_id=cs_test_1&plan=annual');
    render(<UpgradeSuccessPage />);
    expect(await screen.findByText(/Checkout complete — syncing your account\. This usually takes a few seconds\./)).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/payment received|charged|paid/i);
    expect(document.body.textContent).not.toMatch(EMOJI);
  });

  it('once Pro is active it welcomes the person without an emoji', async () => {
    entitlements.refresh.mockResolvedValue({ tier: 'premium' });
    setUrl('?session_id=cs_test_2&plan=monthly');
    render(<UpgradeSuccessPage />);
    const heading = await screen.findByRole('heading', { name: 'Welcome to Pro' });
    expect(heading.textContent).toBe('Welcome to Pro');
    expect(document.body.textContent).not.toMatch(EMOJI);
    expect(document.body.textContent).not.toMatch(/payment received/i);
  });

  it('when syncing takes too long the heading is "Checkout complete"', async () => {
    vi.useFakeTimers();
    entitlements.refresh.mockResolvedValue({ tier: 'free' });
    setUrl('?session_id=cs_test_3&plan=annual');
    render(<UpgradeSuccessPage />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15 * 2000 + 100);
    });
    vi.useRealTimers();
    expect(await screen.findByRole('heading', { name: 'Checkout complete' })).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/payment received/i);
  });

  it('an exit-save purchase is reported as plan annual with the exit-save product id, once per Stripe session', async () => {
    entitlements.refresh.mockReturnValue(new Promise(() => {}));
    sessionStorage.setItem('fc_checkout_context', JSON.stringify({ plan: 'annual_save', source: 'streak_shield', at: Date.now() }));
    setUrl('?session_id=cs_test_4&plan=annual_save');
    const first = render(<UpgradeSuccessPage />);
    await waitFor(() =>
      expect(track).toHaveBeenCalledWith({
        name: 'Purchase Completed',
        properties: { source: 'streak_shield', plan: 'annual', product_id: 'stripe_pro_annual_save', store: 'stripe' },
      })
    );
    expect(setUserProperties).toHaveBeenCalledWith({ plan: 'pro', pro_plan: 'annual' });

    // A reload of the same success URL does not count the purchase again.
    first.unmount();
    render(<UpgradeSuccessPage />);
    await screen.findByText(/Checkout complete/);
    expect(track.mock.calls.filter(([event]) => (event as { name: string }).name === 'Purchase Completed')).toHaveLength(1);
  });

  it('the other plans keep their own product ids', async () => {
    entitlements.refresh.mockReturnValue(new Promise(() => {}));
    setUrl('?session_id=cs_test_5&plan=annual');
    render(<UpgradeSuccessPage />);
    await waitFor(() =>
      expect(track).toHaveBeenCalledWith({
        name: 'Purchase Completed',
        properties: { source: 'pricing_page', plan: 'annual', product_id: 'stripe_pro_annual', store: 'stripe' },
      })
    );
  });
});
