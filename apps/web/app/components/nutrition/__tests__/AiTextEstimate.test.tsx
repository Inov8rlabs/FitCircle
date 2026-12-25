import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AiEstimateNote, EstimateWithAi, NO_AMOUNT_HINT } from '@/components/nutrition/AiTextEstimate';
import { FoodScanMeter, resetFoodScanGateForTests } from '@/components/nutrition/food-scan-meter';
import { resetEntitlementsStoreForTests } from '@/hooks/useEntitlements';
import type * as AnalyticsModule from '@/lib/analytics';
import { ApiError, nutritionClient, type NutritionDraft } from '@/lib/api/nutrition-client';

import {
  allowance,
  callsTo,
  entitlementsOf,
  envelope,
  exhaustedAllowance,
  fakeServer,
  fetchOver,
  json,
  settle,
  webOfferBody,
  type FakeServer,
} from './conversion-test-kit';

const track = vi.fn();
vi.mock('@/lib/analytics', async (importOriginal) => {
  const actual = await importOriginal<typeof AnalyticsModule>();
  // setUserProperties: the shared entitlements store reports the plan when it loads.
  return { ...actual, analytics: { ...actual.analytics, track: (...args: unknown[]) => track(...args), setUserProperties: () => {} } };
});
// A signed-in person: the limit prompt reads the shared entitlements store, which is scoped to the user.
vi.mock('@/stores/auth-store', async () => {
  const { create } = await import('zustand');
  return { useAuthStore: create(() => ({ user: { id: 'user-a' }, token: 'tok' })) };
});

/** The server behind the limit prompt (entitlements and the web quote). Nothing leaves the test. */
let server: FakeServer;
let fetchMock: ReturnType<typeof fetchOver>;

const draft: NutritionDraft = {
  items: [
    {
      name: 'Scrambled eggs',
      quantity: 2,
      quantityRange: null,
      servingUnit: 'egg',
      grams: 100,
      calories: 182,
      proteinG: 13,
      carbsG: 2,
      fatG: 14,
      confidence: 0.9,
    },
  ],
  overallConfidence: 0.85,
  notes: null,
  inputMethod: 'voice',
  nutritionSource: 'llm_voice',
  model: 'm',
  cached: false,
  totals: { calories: 182, proteinG: 13, carbsG: 2, fatG: 14 },
  assumptions: ['2 large eggs', 'Scrambled in 1 tsp butter'],
};

beforeEach(() => {
  track.mockClear();
  vi.restoreAllMocks();
  resetEntitlementsStoreForTests();
  resetFoodScanGateForTests();
  server = fakeServer();
  fetchMock = fetchOver(server);
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('EstimateWithAi', () => {

  it('is disabled until there is text, and hints when no amount was given', () => {
    const { rerender } = render(<EstimateWithAi text="  " onEstimate={() => {}} />);
    expect(screen.getByRole('button', { name: /Estimate with AI/ })).toBeDisabled();
    expect(screen.queryByText(NO_AMOUNT_HINT)).toBeNull();

    rerender(<EstimateWithAi text="chicken biryani" onEstimate={() => {}} />);
    expect(screen.getByRole('button', { name: /Estimate with AI/ })).toBeEnabled();
    expect(screen.getByText(NO_AMOUNT_HINT)).toBeInTheDocument();

    rerender(<EstimateWithAi text="2 eggs" onEstimate={() => {}} />);
    expect(screen.queryByText(NO_AMOUNT_HINT)).toBeNull();
  });

  it('sends the text with source "text" + no fallback save and hands back the draft', async () => {
    server.routes['/api/mobile/food/voice-parse'] = () => envelope(draft);
    const onEstimate = vi.fn();
    render(<EstimateWithAi text="2 eggs" existingEntryId="3f2b8c1e-9a4d-4c6b-8e21-5d7f0a9b1c23" onEstimate={onEstimate} />);
    fireEvent.click(screen.getByRole('button', { name: /Estimate with AI/ }));
    await waitFor(() => expect(onEstimate).toHaveBeenCalledWith(draft));
    const calls = callsTo(fetchMock, '/api/mobile/food/voice-parse');
    expect(calls).toHaveLength(1);
    const [, init] = calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toEqual({
      transcript: '2 eggs',
      source: 'text',
      skip_fallback_save: true,
      existing_entry_id: '3f2b8c1e-9a4d-4c6b-8e21-5d7f0a9b1c23',
    });
  });

  it('shows the server message inline on the AI limit and tracks it; the text is untouched', async () => {
    vi.spyOn(nutritionClient, 'textParse').mockRejectedValue(
      new ApiError("You've used your 3 free AI logs today — go Pro for unlimited.", 'UPGRADE_REQUIRED', { limit: 3 }),
    );
    const onEstimate = vi.fn();
    render(<EstimateWithAi text="latte" surface="manual_form" onEstimate={onEstimate} />);
    fireEvent.click(screen.getByRole('button', { name: /Estimate with AI/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent('go Pro for unlimited');
    expect(onEstimate).not.toHaveBeenCalled();
    expect(track).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'AI Limit Reached', properties: { feature: 'voice_log', source: 'manual_form' } }),
    );
  });

  it('the limit prompt links to /upgrade?source=food_scan_limit and drops the server trial sentence', async () => {
    vi.spyOn(nutritionClient, 'textParse').mockRejectedValue(
      new ApiError("You've used your 5 free AI food analyses. Start your free 7-day trial to keep logging with AI.", 'UPGRADE_REQUIRED', {
        feature: 'food_ai',
        used: 5,
        limit: 5,
      }),
    );
    const onEstimate = vi.fn();
    render(<EstimateWithAi text="latte" surface="manual_form" onEstimate={onEstimate} />);
    fireEvent.click(screen.getByRole('button', { name: /Estimate with AI/ }));

    const prompt = await screen.findByTestId('food-scan-limit');
    await settle();
    expect(prompt).toHaveTextContent("You've used your 5 free AI food analyses.");
    // The web quote has no trial for this person: the word does not appear at all.
    expect(prompt.textContent).not.toMatch(/trial/i);
    expect(within(prompt).getByRole('link', { name: 'Go Pro' })).toHaveAttribute('href', '/upgrade?source=food_scan_limit');
    expect(onEstimate).not.toHaveBeenCalled();
    // The typed text is kept: the button is still there to try again.
    expect(screen.getByRole('button', { name: /Estimate with AI/ })).toBeEnabled();
  });

  it('the trial wording of the prompt comes from the web quote, never from the server sentence', async () => {
    server.webOffer = () => json(200, webOfferBody({ trialDays: 3 }));
    vi.spyOn(nutritionClient, 'textParse').mockRejectedValue(
      new ApiError("You've used your 5 free AI food analyses. Start your free 7-day trial to keep logging with AI.", 'UPGRADE_REQUIRED', null),
    );
    render(<EstimateWithAi text="latte" onEstimate={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: /Estimate with AI/ }));

    const prompt = await screen.findByTestId('food-scan-limit');
    await settle();
    expect(within(prompt).getByRole('link', { name: 'Start 3-day free trial' })).toHaveAttribute('href', '/upgrade?source=food_scan_limit');
    expect(prompt.textContent).not.toMatch(/7-day/);
  });

  it('with the scan-meter switch off the limit is the plain sentence: no link, and still no trial promise', async () => {
    server.entitlements = () => envelope(entitlementsOf({ conversion: null }));
    vi.spyOn(nutritionClient, 'textParse').mockRejectedValue(
      new ApiError("You've used your 5 free AI food analyses. Start your free 7-day trial to keep logging with AI.", 'UPGRADE_REQUIRED', null),
    );
    render(<EstimateWithAi text="latte" onEstimate={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: /Estimate with AI/ }));

    const alert = await screen.findByRole('alert');
    await settle();
    expect(alert).toHaveTextContent("You've used your 5 free AI food analyses.");
    expect(alert.textContent).not.toMatch(/trial/i);
    expect(screen.queryByRole('link')).toBeNull();
    expect(callsTo(fetchMock, '/api/billing/offer')).toHaveLength(0);
  });

  it('with no scan left nothing is sent, and the prompt links to /upgrade?source=food_scan_limit', async () => {
    server.entitlements = () => envelope(entitlementsOf({ foodScans: exhaustedAllowance() }));
    const textParse = vi.spyOn(nutritionClient, 'textParse').mockResolvedValue(draft);
    const onEstimate = vi.fn();
    render(<EstimateWithAi text="2 eggs" onEstimate={onEstimate} />);
    await settle();
    fireEvent.click(screen.getByRole('button', { name: /Estimate with AI/ }));
    const prompt = await screen.findByTestId('food-scan-limit');
    await settle();
    expect(within(prompt).getByRole('link', { name: 'Go Pro' })).toHaveAttribute('href', '/upgrade?source=food_scan_limit');
    expect(textParse).not.toHaveBeenCalled();
    expect(onEstimate).not.toHaveBeenCalled();
  });

  it('the web quote is not read until a limit is hit', async () => {
    vi.spyOn(nutritionClient, 'textParse').mockResolvedValue(draft);
    const onEstimate = vi.fn();
    render(<EstimateWithAi text="2 eggs" onEstimate={onEstimate} />);
    fireEvent.click(screen.getByRole('button', { name: /Estimate with AI/ }));
    await waitFor(() => expect(onEstimate).toHaveBeenCalledWith(draft));
    expect(callsTo(fetchMock, '/api/billing/offer')).toHaveLength(0);
  });

  it('the allowance of an estimate, or of a refusal, goes to every meter on the page with no further request', async () => {
    server.entitlements = () => envelope(entitlementsOf({ foodScans: allowance({ remaining: 2, starterTotal: 5, dailyLimit: 0 }) }));
    const textParse = vi.spyOn(nutritionClient, 'textParse').mockResolvedValue({ ...draft, allowance: allowance({ remaining: 1, starterRemaining: 1, dailyLimit: 0 }) });
    const onEstimate = vi.fn();
    render(
      <>
        <FoodScanMeter surface="web_food_log_new" />
        <EstimateWithAi text="2 eggs" onEstimate={onEstimate} />
      </>,
    );
    await settle();
    expect(screen.getByTestId('food-scan-meter')).toHaveTextContent('2 of 5 free scans left');

    fireEvent.click(screen.getByRole('button', { name: /Estimate with AI/ }));
    await waitFor(() => expect(onEstimate).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId('food-scan-meter')).toHaveTextContent('Last free scan');

    textParse.mockRejectedValue(new ApiError("You've used your 5 free AI food analyses.", 'UPGRADE_REQUIRED', { allowance: exhaustedAllowance() }));
    fireEvent.click(screen.getByRole('button', { name: /Estimate with AI/ }));
    await screen.findByTestId('food-scan-limit');
    expect(screen.getByTestId('food-scan-meter')).toHaveTextContent('No free scans left');
    expect(callsTo(fetchMock, '/api/entitlements')).toHaveLength(1);
  });

  it('treats a draft with no foods as an inline error, not an estimate', async () => {
    vi.spyOn(nutritionClient, 'textParse').mockResolvedValue({ ...draft, items: [] });
    const onEstimate = vi.fn();
    render(<EstimateWithAi text="hello there" onEstimate={onEstimate} />);
    fireEvent.click(screen.getByRole('button', { name: /Estimate with AI/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/couldn't find a food/i);
    expect(onEstimate).not.toHaveBeenCalled();
  });
});

describe('AiEstimateNote', () => {
  it('lists the assumptions under an "AI estimate" label', () => {
    render(<AiEstimateNote assumptions={['2 large eggs', 'Scrambled in 1 tsp butter']} />);
    expect(screen.getByText(/AI estimate/)).toBeInTheDocument();
    expect(screen.getByText('2 large eggs')).toBeInTheDocument();
    expect(screen.getByText('Scrambled in 1 tsp butter')).toBeInTheDocument();
  });

  it('shows just the label when nothing was assumed', () => {
    render(<AiEstimateNote assumptions={[]} />);
    expect(screen.getByText(/AI estimate/)).toBeInTheDocument();
    expect(screen.queryByText('We assumed:')).toBeNull();
  });
});
