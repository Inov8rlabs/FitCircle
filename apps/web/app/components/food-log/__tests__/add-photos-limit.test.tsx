/**
 * "Add to this meal" in the meal detail dialog and free scans (docs/CONVERSION_SPRINT_SPEC.md §8.1,
 * §8.4): with none left no picker opens and nothing is uploaded, a refusal never repeats the server's
 * trial sentence, and a scan updates every meter. The store and the nutrition client are the real
 * ones over a `fetch` double.
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({ usePathname: () => '/food-log', useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }));
vi.mock('@/lib/supabase', () => ({ supabase: {} }));
vi.mock('@/stores/auth-store', async () => {
  const { create } = await import('zustand');
  return { useAuthStore: create(() => ({ user: { id: 'user-a' }, token: 'tok' })) };
});
vi.mock('@/lib/analytics', async (original) => ({
  ...(await original<typeof AnalyticsModule>()),
  analytics: { track: vi.fn(), setUserProperties: vi.fn() },
}));
vi.mock('@/lib/utils/image-compression', () => ({ compressImagesForUpload: async (files: File[]) => files }));

import { NutritionDetailDialog } from '@/components/food-log/nutrition-detail-dialog';
import {
  allowance,
  callsTo,
  entitlementsOf,
  envelope,
  exhaustedAllowance,
  fakeServer,
  fetchOver,
  json,
  memoryStorage,
  settle,
  type FakeServer,
} from '@/components/nutrition/__tests__/conversion-test-kit';
import { FoodScanMeter, resetFoodScanGateForTests } from '@/components/nutrition/food-scan-meter';
import { resetEntitlementsStoreForTests } from '@/hooks/useEntitlements';
import type * as AnalyticsModule from '@/lib/analytics';

const PHOTO_PARSE = '/api/mobile/food/photo-parse';
const entry = { id: 'e1', entry_type: 'food', title: 'Pasta', is_private: true, visibility: 'private', nutrition_data: { calories: 600 } };

let server: FakeServer;
let fetchMock: ReturnType<typeof fetchOver>;
let picker: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  resetEntitlementsStoreForTests();
  resetFoodScanGateForTests();
  server = fakeServer();
  fetchMock = fetchOver(server);
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('localStorage', memoryStorage());
  URL.createObjectURL = vi.fn(() => 'blob:preview');
  URL.revokeObjectURL = vi.fn();
});
afterEach(() => {
  picker?.mockRestore();
  vi.unstubAllGlobals();
});

async function open() {
  render(
    <>
      <FoodScanMeter surface="web_food_log_new" />
      <NutritionDetailDialog entry={entry}>
        <button type="button">open</button>
      </NutritionDetailDialog>
    </>
  );
  fireEvent.click(screen.getByRole('button', { name: 'open' }));
  await screen.findByRole('dialog');
  await settle();
  picker = vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(() => {});
}
const add = () => screen.getByRole('button', { name: /Add to this meal/ });
const pick = () => fireEvent.change(document.querySelector('input[type="file"]') as HTMLInputElement, { target: { files: [new File(['x'], 'p.jpg', { type: 'image/jpeg' })] } });

describe('NutritionDetailDialog: add photos and the free scans', () => {
  it('with none left no picker opens and nothing is uploaded; the prompt links to /upgrade?source=food_scan_limit', async () => {
    server.entitlements = () => envelope(entitlementsOf({ foodScans: exhaustedAllowance() }));
    await open();
    fireEvent.click(add());
    const prompt = await screen.findByTestId('food-scan-limit');
    await settle();
    expect(picker).not.toHaveBeenCalled();
    expect(within(prompt).getByRole('link', { name: 'Go Pro' })).toHaveAttribute('href', '/upgrade?source=food_scan_limit');
    pick();
    await settle();
    expect(callsTo(fetchMock, PHOTO_PARSE)).toHaveLength(0);
  });

  it('a refusal shows the prompt without the trial the web does not confirm', async () => {
    server.entitlements = () => envelope(entitlementsOf({ foodScans: allowance({ remaining: 1 }) }));
    server.routes[PHOTO_PARSE] = () =>
      json(402, {
        success: false,
        data: null,
        error: {
          code: 'UPGRADE_REQUIRED',
          message: "You've used your 5 free AI food analyses. Start your free 7-day trial to keep logging with AI.",
          details: { feature: 'food_ai', used: 5, limit: 5, allowance: exhaustedAllowance() },
        },
      });
    await open();
    pick();
    const prompt = await screen.findByTestId('food-scan-limit');
    await settle();
    expect(prompt).toHaveTextContent("You've used your 5 free AI food analyses.");
    expect(screen.getByRole('dialog').textContent).not.toMatch(/trial/i);
  });

  it('a scan updates the meter on the page, also when no food was found', async () => {
    server.entitlements = () => envelope(entitlementsOf({ foodScans: allowance({ remaining: 3, starterTotal: 5 }) }));
    server.routes[PHOTO_PARSE] = () =>
      envelope({ items: [], overallConfidence: 0, notes: null, inputMethod: 'photo', nutritionSource: 'llm_vision', model: 'm', cached: false, totals: { calories: 0, proteinG: 0, carbsG: 0, fatG: 0 }, allowance: allowance({ remaining: 2, starterRemaining: 2, starterTotal: 5 }) });
    await open();
    pick();
    await waitFor(() => expect(screen.getByTestId('food-scan-meter')).toHaveTextContent('2 of 5 free scans left'));
    expect(callsTo(fetchMock, '/api/entitlements')).toHaveLength(1);
  });
});
