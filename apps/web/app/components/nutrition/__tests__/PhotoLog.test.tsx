/**
 * PhotoLog and free scans on the web (docs/CONVERSION_SPRINT_SPEC.md §8.1, §8.4): the meter follows
 * each parse response, with no scan left nothing is uploaded, and every limit path shows the prompt
 * linking to /upgrade?source=food_scan_limit. The entitlements store and the nutrition client are
 * the real ones over a `fetch` double.
 */
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({
  usePathname: () => '/food-log',
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}));
vi.mock('@/stores/auth-store', async () => {
  const { create } = await import('zustand');
  return { useAuthStore: create(() => ({ user: { id: 'user-a' }, token: 'tok' })) };
});
const track = vi.hoisted(() => vi.fn());
vi.mock('@/lib/analytics', async (original) => ({
  ...(await original<typeof AnalyticsModule>()),
  analytics: { track, setUserProperties: vi.fn() },
}));
vi.mock('@/hooks/useAiConsent', () => ({ useAiConsent: () => ({ ensure: async () => true, invalidate: vi.fn(), dialog: null }) }));
vi.mock('@/lib/utils/image-compression', () => ({ compressImagesForUpload: async (files: File[]) => files }));

import { resetFoodScanGateForTests } from '@/components/nutrition/food-scan-meter';
import { PhotoLog } from '@/components/nutrition/PhotoLog';
import { applyFoodScanAllowance, resetEntitlementsStoreForTests } from '@/hooks/useEntitlements';
import type * as AnalyticsModule from '@/lib/analytics';
import type { NutritionDraft } from '@/lib/api/nutrition-client';
import { __resetMealSharingDefaultCache } from '@/lib/food-sharing';
import type { FoodScanAllowance } from '@/lib/usage/allowance';

import {
  allowance,
  callsTo,
  conversionConfig,
  dailyAllowance,
  entitlementsOf,
  envelope,
  exhaustedAllowance,
  fakeServer,
  fetchOver,
  json,
  memoryStorage,
  settle,
  webOfferBody,
  type FakeServer,
} from './conversion-test-kit';

const PHOTO_PARSE = '/api/mobile/food/photo-parse';
const SERVER_REFUSAL = "You've used your 5 free AI food analyses. Start your free 7-day trial to keep logging with AI.";

const draftOf = (scan?: FoodScanAllowance): NutritionDraft =>
  ({
    items: [
      { name: 'Grilled chicken', quantity: 1, quantityRange: null, servingUnit: 'serving', grams: 150, calories: 248, proteinG: 46, carbsG: 0, fatG: 5, confidence: 0.92 },
    ],
    overallConfidence: 0.9,
    notes: null,
    inputMethod: 'photo',
    nutritionSource: 'llm_vision',
    model: 'm',
    cached: false,
    totals: { calories: 248, proteinG: 46, carbsG: 0, fatG: 5 },
    ...(scan ? { allowance: scan } : {}),
  }) as NutritionDraft;

const refusal = (scan?: FoodScanAllowance, extra: Record<string, unknown> = {}) =>
  json(402, {
    success: false,
    data: null,
    error: { code: 'UPGRADE_REQUIRED', message: SERVER_REFUSAL, details: { feature: 'food_ai', used: 5, limit: 5, ...(scan ? { allowance: scan } : {}), ...extra } },
  });

let server: FakeServer;
let fetchMock: ReturnType<typeof fetchOver>;
let pickerOpened: ReturnType<typeof vi.spyOn>;

const events = (name: string) => track.mock.calls.map(([e]) => e as { name: string; properties: Record<string, unknown> }).filter((e) => e.name === name);
const meterText = () => screen.queryByTestId('food-scan-meter')?.textContent ?? null;
const photo = (name = 'plate.jpg') => new File(['x'], name, { type: 'image/jpeg' });
const fileInput = (container: HTMLElement) => container.querySelector('input[type="file"]') as HTMLInputElement;

/** Picks one photo and taps Analyze. */
async function analyze(user: ReturnType<typeof userEvent.setup>, container: HTMLElement) {
  await user.upload(fileInput(container), photo());
  await user.click(await screen.findByRole('button', { name: 'Analyze' }));
}

beforeEach(() => {
  resetEntitlementsStoreForTests();
  resetFoodScanGateForTests();
  __resetMealSharingDefaultCache();
  track.mockClear();
  server = fakeServer();
  server.routes['/api/mobile/food-log/sharing'] = () => envelope({ share_meals_with_circles: false });
  fetchMock = fetchOver(server);
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('localStorage', memoryStorage());
  URL.createObjectURL = vi.fn(() => 'blob:preview');
  URL.revokeObjectURL = vi.fn();
  pickerOpened = vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(() => {});
});
afterEach(() => {
  pickerOpened.mockRestore();
  vi.unstubAllGlobals();
});

describe('PhotoLog: the meter', () => {
  it('shows what is left and follows the allowance of the parse response, with no second entitlements request', async () => {
    server.entitlements = () => envelope(entitlementsOf({ foodScans: allowance({ remaining: 3, starterTotal: 5 }) }));
    server.routes[PHOTO_PARSE] = () => envelope(draftOf(allowance({ remaining: 2, starterRemaining: 2, starterTotal: 5 })));
    const user = userEvent.setup();
    const { container } = render(
      <>
        <PhotoLog />
        {/* A second meter elsewhere on the page follows the same response. */}
        <div data-testid="elsewhere">
          <PhotoLog />
        </div>
      </>
    );
    await settle();
    expect(screen.getAllByTestId('food-scan-meter').map((m) => m.textContent)).toEqual(['3 of 5 free scans left', '3 of 5 free scans left']);

    await analyze(user, container);
    await waitFor(() => expect(screen.getByText('Grilled chicken')).toBeInTheDocument());

    expect(callsTo(fetchMock, PHOTO_PARSE)).toHaveLength(1);
    expect(within(screen.getByTestId('elsewhere')).getByTestId('food-scan-meter')).toHaveTextContent('2 of 5 free scans left');
    expect(callsTo(fetchMock, '/api/entitlements')).toHaveLength(1);
  });

  it('declares conversion@1 on the upload, so the server sends the allowance back', async () => {
    server.routes[PHOTO_PARSE] = () => envelope(draftOf(allowance({ remaining: 2 })));
    const user = userEvent.setup();
    const { container } = render(<PhotoLog />);
    await settle();
    await analyze(user, container);
    await waitFor(() => expect(callsTo(fetchMock, PHOTO_PARSE)).toHaveLength(1));

    const [, init] = callsTo(fetchMock, PHOTO_PARSE)[0] as [string, RequestInit];
    const headers = init.headers as Record<string, string>;
    expect(headers['X-Client-Features'].split(',')).toContain('conversion@1');
    expect(headers['X-App-Platform']).toBe('web');
    expect(init.body).toBeInstanceOf(FormData);
  });

  it('draws no meter of its own when the parent draws one', async () => {
    render(<PhotoLog meter={false} />);
    await settle();
    expect(meterText()).toBeNull();
  });

  it.each([
    ['Pro (unlimited)', entitlementsOf({ tier: 'premium', foodScans: allowance({ mode: 'unlimited', remaining: null }) })],
    ['the legacy mode', entitlementsOf({ foodScans: allowance({ mode: 'legacy', remaining: 0 }) })],
    ['scanMeterSurfaces "legacy"', entitlementsOf({ conversion: conversionConfig({ scanMeterSurfaces: 'legacy' }), foodScans: exhaustedAllowance() })],
    ['no clientConfig.conversion', entitlementsOf({ conversion: null, foodScans: exhaustedAllowance() })],
  ])('with %s there is no meter and nothing is stopped before the upload', async (_label, data) => {
    server.entitlements = () => envelope(data);
    server.routes[PHOTO_PARSE] = () => envelope(draftOf());
    const user = userEvent.setup();
    const { container } = render(<PhotoLog />);
    await settle();
    expect(meterText()).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Log from photo' }));
    expect(pickerOpened).toHaveBeenCalledTimes(1);
    await analyze(user, container);
    await waitFor(() => expect(callsTo(fetchMock, PHOTO_PARSE)).toHaveLength(1));
    expect(screen.queryByTestId('food-scan-limit')).toBeNull();
  });
});

describe('PhotoLog: no scan left', () => {
  it.each([
    ['exhausted', exhaustedAllowance(), 'No free scans left'],
    ['daily with none left', dailyAllowance(0), 'No free scans left today · resets at midnight'],
  ])('%s: the picker does not open, nothing is uploaded, and the prompt links to the paywall', async (_label, foodScans, line) => {
    server.entitlements = () => envelope(entitlementsOf({ foodScans }));
    const user = userEvent.setup();
    render(<PhotoLog surface="food_log" />);
    await settle();
    expect(meterText()).toBe(line);

    await user.click(screen.getByRole('button', { name: 'Log from photo' }));
    await settle();

    expect(pickerOpened).not.toHaveBeenCalled();
    expect(callsTo(fetchMock, PHOTO_PARSE)).toHaveLength(0);
    const prompt = screen.getByTestId('food-scan-limit');
    expect(prompt).toHaveTextContent(line);
    expect(within(prompt).getByRole('link')).toHaveAttribute('href', '/upgrade?source=food_scan_limit');
    expect(events('AI Limit Reached')).toEqual([
      { name: 'AI Limit Reached', properties: { feature: 'photo_log', source: 'food_log', allowance_mode: foodScans.mode, blocked_before_upload: true } },
    ]);
  });

  it('photos already picked are not uploaded once the count reaches zero', async () => {
    let left = 1;
    server.entitlements = () => envelope(entitlementsOf({ foodScans: dailyAllowance(left) }));
    const user = userEvent.setup();
    const { container } = render(<PhotoLog />);
    await settle();
    await user.upload(fileInput(container), photo());
    await screen.findByRole('button', { name: 'Analyze' });

    // The last scan of the day was used elsewhere on the page (the server agrees when asked again).
    left = 0;
    act(() => applyFoodScanAllowance(dailyAllowance(0)));
    await user.click(screen.getByRole('button', { name: 'Analyze' }));
    await settle();

    expect(callsTo(fetchMock, PHOTO_PARSE)).toHaveLength(0);
    expect(within(screen.getByTestId('food-scan-limit')).getByRole('link')).toHaveAttribute('href', '/upgrade?source=food_scan_limit');
  });

  it('a page left open past the daily reset does not stop the next tap', async () => {
    // None left today, and the reset is a moment away.
    server.entitlements = () => envelope(entitlementsOf({ foodScans: dailyAllowance(0, { resetsAt: new Date(Date.now() + 150).toISOString() }) }));
    const user = userEvent.setup();
    render(<PhotoLog />);
    await settle();
    expect(meterText()).toBe('No free scans left today · resets at midnight');

    await new Promise((r) => setTimeout(r, 200)); // the reset passes; nothing re-rendered the page
    await user.click(screen.getByRole('button', { name: 'Log from photo' }));

    expect(pickerOpened).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('food-scan-limit')).toBeNull();
    expect(events('AI Limit Reached')).toHaveLength(0);
  });

  it('a stopped tap re-reads the entitlements, and a person who upgraded meanwhile can scan again', async () => {
    let pro = false;
    server.entitlements = () =>
      envelope(pro ? entitlementsOf({ tier: 'premium', foodScans: allowance({ mode: 'unlimited', remaining: null }) }) : entitlementsOf({ foodScans: exhaustedAllowance() }));
    server.routes[PHOTO_PARSE] = () => envelope(draftOf());
    const user = userEvent.setup();
    render(<PhotoLog />);
    await settle();

    pro = true; // upgraded in another tab
    await user.click(screen.getByRole('button', { name: 'Log from photo' }));
    await settle();

    expect(callsTo(fetchMock, '/api/entitlements')).toHaveLength(2);
    // The stop lasted only while no scan was left.
    expect(screen.queryByTestId('food-scan-limit')).toBeNull();
    expect(meterText()).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Log from photo' }));
    expect(pickerOpened).toHaveBeenCalledTimes(1);
  });

  it('a refusal by the server shows the prompt without the trial sentence and sets every meter to the server count', async () => {
    // The store still believes one scan is left; the server knows better.
    server.entitlements = () => envelope(entitlementsOf({ foodScans: allowance({ remaining: 1, dailyLimit: 0 }) }));
    server.routes[PHOTO_PARSE] = () => refusal(exhaustedAllowance());
    const user = userEvent.setup();
    const { container } = render(<PhotoLog surface="food_log" />);
    await settle();
    expect(meterText()).toBe('Last free scan');

    await analyze(user, container);
    await waitFor(() => expect(screen.getByTestId('food-scan-limit')).toBeInTheDocument());
    await settle();

    const prompt = screen.getByTestId('food-scan-limit');
    expect(prompt).toHaveTextContent("You've used your 5 free AI food analyses.");
    expect(prompt.textContent).not.toMatch(/trial/i);
    expect(within(prompt).getByRole('link', { name: 'Go Pro' })).toHaveAttribute('href', '/upgrade?source=food_scan_limit');
    expect(meterText()).toBe('No free scans left');
    // One limit event, from the request; the prompt adds none.
    expect(events('AI Limit Reached')).toEqual([{ name: 'AI Limit Reached', properties: { feature: 'photo_log', source: 'food_log' } }]);
    // The plain error line is not shown beside the prompt.
    expect(screen.getAllByText(/free AI food analyses/)).toHaveLength(1);
  });

  it('the prompt words a trial only when the web quote confirms one', async () => {
    server.entitlements = () => envelope(entitlementsOf({ foodScans: allowance({ remaining: 1 }) }));
    server.webOffer = () => json(200, webOfferBody({ trialDays: 7 }));
    server.routes[PHOTO_PARSE] = () => refusal(exhaustedAllowance());
    const user = userEvent.setup();
    const { container } = render(<PhotoLog />);
    await settle();
    await analyze(user, container);
    await waitFor(() => expect(screen.getByTestId('food-scan-limit')).toBeInTheDocument());
    await settle();

    expect(within(screen.getByTestId('food-scan-limit')).getByRole('link', { name: 'Start 7-day free trial' })).toHaveAttribute(
      'href',
      '/upgrade?source=food_scan_limit'
    );
  });

  it('a refusal that saved the photo still refreshes the log and keeps that sentence', async () => {
    server.entitlements = () => envelope(entitlementsOf({ foodScans: allowance({ remaining: 1 }) }));
    server.routes[PHOTO_PARSE] = () =>
      json(402, {
        success: false,
        data: null,
        error: {
          code: 'UPGRADE_REQUIRED',
          message: `${SERVER_REFUSAL} We saved your photo so you can add the details.`,
          details: { allowance: exhaustedAllowance(), savedEntryId: 'entry-1' },
        },
      });
    const onLogged = vi.fn();
    const user = userEvent.setup();
    const { container } = render(<PhotoLog onLogged={onLogged} />);
    await settle();
    await analyze(user, container);
    await waitFor(() => expect(onLogged).toHaveBeenCalledTimes(1));

    const prompt = screen.getByTestId('food-scan-limit');
    expect(prompt).toHaveTextContent("You've used your 5 free AI food analyses. We saved your photo so you can add the details.");
    expect(prompt.textContent).not.toMatch(/trial/i);
  });

  it('with the switch off a refusal is the plain sentence: no link, and still no trial promise', async () => {
    server.entitlements = () => envelope(entitlementsOf({ conversion: null, foodScans: exhaustedAllowance() }));
    server.routes[PHOTO_PARSE] = () => refusal();
    const user = userEvent.setup();
    const { container } = render(<PhotoLog />);
    await settle();
    await analyze(user, container);
    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument());

    expect(screen.getByRole('alert')).toHaveTextContent("You've used your 5 free AI food analyses.");
    expect(screen.getByRole('alert').textContent).not.toMatch(/trial/i);
    expect(screen.queryByRole('link')).toBeNull();
    expect(callsTo(fetchMock, '/api/billing/offer')).toHaveLength(0);
  });

  it('any other failure is still the plain error line', async () => {
    server.routes[PHOTO_PARSE] = () => json(500, { success: false, data: null, error: { code: 'SERVER_ERROR', message: 'Could not read that photo.' } });
    const user = userEvent.setup();
    const { container } = render(<PhotoLog />);
    await settle();
    await analyze(user, container);

    await waitFor(() => expect(screen.getByText('Could not read that photo.')).toBeInTheDocument());
    expect(screen.queryByTestId('food-scan-limit')).toBeNull();
  });
});

describe('PhotoLog: the meal review after the last scan', () => {
  it('"Add another photo" and "Reanalyze" send nothing once no scan is left', async () => {
    server.entitlements = () => envelope(entitlementsOf({ foodScans: dailyAllowance(1) }));
    server.routes[PHOTO_PARSE] = () => envelope(draftOf(dailyAllowance(0)));
    const user = userEvent.setup();
    const { container } = render(<PhotoLog />);
    await settle();
    await analyze(user, container);
    await waitFor(() => expect(screen.getByText('Grilled chicken')).toBeInTheDocument());
    pickerOpened.mockClear();

    await user.click(screen.getByRole('button', { name: 'Add another photo' }));
    await settle();

    expect(pickerOpened).not.toHaveBeenCalled();
    expect(callsTo(fetchMock, PHOTO_PARSE)).toHaveLength(1); // only the first scan
    expect(callsTo(fetchMock, '/api/mobile/food/estimate-item')).toHaveLength(0);
    const prompt = screen.getByTestId('food-scan-limit');
    expect(prompt).toHaveTextContent('No free scans left today · resets at midnight');
    expect(within(prompt).getByRole('link')).toHaveAttribute('href', '/upgrade?source=food_scan_limit');
  });
});
