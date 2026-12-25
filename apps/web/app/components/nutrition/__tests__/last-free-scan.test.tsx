/**
 * "That was your last free scan" on the web (docs/CONVERSION_SPRINT_SPEC.md §8.2): decided from the
 * mode of the allowance on a successful parse response, capped per person, inline only.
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

import {
  LAST_FREE_SCAN_COPY,
  LAST_FREE_SCAN_DAILY_GAP_DAYS,
  LastFreeScanPrompt,
  claimLastFreeScan,
  lastFreeScanAllows,
  lastFreeScanKey,
  lastFreeScanMomentOf,
} from '@/components/nutrition/last-free-scan';
import { NutritionConfirm } from '@/components/nutrition/NutritionConfirm';
import { resetEntitlementsStoreForTests } from '@/hooks/useEntitlements';
import type * as AnalyticsModule from '@/lib/analytics';
import type { NutritionDraft } from '@/lib/api/nutrition-client';
import { __resetMealSharingDefaultCache } from '@/lib/food-sharing';
import type { FoodScanAllowance } from '@/lib/usage/allowance';
import { useAuthStore } from '@/stores/auth-store';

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
  type FakeServer,
} from './conversion-test-kit';

const DAY = 86_400_000;
const authStore = useAuthStore as unknown as { setState: (s: { user: { id: string } | null; token: string | null }) => void };

let server: FakeServer;
let fetchMock: ReturnType<typeof fetchOver>;
let storage: ReturnType<typeof memoryStorage>;

const events = (name: string) => track.mock.calls.map(([e]) => e as { name: string; properties: Record<string, unknown> }).filter((e) => e.name === name);
const card = () => screen.queryByTestId('last-free-scan-prompt');

beforeEach(() => {
  resetEntitlementsStoreForTests();
  __resetMealSharingDefaultCache();
  track.mockClear();
  authStore.setState({ user: { id: 'user-a' }, token: 'tok' });
  server = fakeServer();
  server.routes['/api/mobile/food-log/sharing'] = () => envelope({ share_meals_with_circles: false });
  storage = memoryStorage();
  fetchMock = fetchOver(server);
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('localStorage', storage);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('lastFreeScanMomentOf: from the mode of the response, never from starterRemaining', () => {
  it('exhausted is the "last free scan" moment', () => {
    expect(lastFreeScanMomentOf(exhaustedAllowance())).toBe('exhausted');
  });

  it('daily with none left is the "today" moment', () => {
    expect(lastFreeScanMomentOf(dailyAllowance(0))).toBe('daily');
  });

  it('daily with scans left is nothing, also right after the starter scans ran out', () => {
    expect(lastFreeScanMomentOf(dailyAllowance(1))).toBeNull();
    // The starter-to-daily boundary: the last starter scan was just used and the daily ones begin.
    expect(lastFreeScanMomentOf(dailyAllowance(2, { starterRemaining: 0, dailyLimit: 2 }))).toBeNull();
  });

  it('starterRemaining decides nothing', () => {
    expect(lastFreeScanMomentOf(allowance({ mode: 'starter', remaining: 1, starterRemaining: 0 }))).toBeNull();
    expect(lastFreeScanMomentOf(allowance({ mode: 'starter', remaining: 0, starterRemaining: 0 }))).toBeNull();
    // ... and a daily response with starter scans reported as left is still judged by mode and remaining.
    expect(lastFreeScanMomentOf(dailyAllowance(0, { starterRemaining: 3 }))).toBe('daily');
  });

  it('unlimited, legacy and a missing allowance are nothing', () => {
    expect(lastFreeScanMomentOf(allowance({ mode: 'unlimited', remaining: null }))).toBeNull();
    expect(lastFreeScanMomentOf(allowance({ mode: 'legacy', remaining: 0 }))).toBeNull();
    expect(lastFreeScanMomentOf(null)).toBeNull();
    expect(lastFreeScanMomentOf(undefined)).toBeNull();
  });
});

describe('the caps', () => {
  const now = Date.parse('2027-01-08T12:00:00.000Z');

  it('exhausted: once ever', () => {
    expect(lastFreeScanAllows('exhausted', null, now)).toBe(true);
    expect(lastFreeScanAllows('exhausted', String(now - 400 * DAY), now)).toBe(false);
    expect(lastFreeScanAllows('exhausted', 'anything', now)).toBe(false);
  });

  it(`daily: at most once in ${LAST_FREE_SCAN_DAILY_GAP_DAYS} days`, () => {
    expect(lastFreeScanAllows('daily', null, now)).toBe(true);
    expect(lastFreeScanAllows('daily', String(now - DAY), now)).toBe(false);
    expect(lastFreeScanAllows('daily', String(now - 7 * DAY + 1), now)).toBe(false);
    expect(lastFreeScanAllows('daily', String(now - 7 * DAY), now)).toBe(true);
  });

  it('daily fails closed on a value it cannot read, a clock that moved back and an unreadable time', () => {
    expect(lastFreeScanAllows('daily', 'yesterday', now)).toBe(false);
    expect(lastFreeScanAllows('daily', '', now)).toBe(false);
    expect(lastFreeScanAllows('daily', String(now + DAY), now)).toBe(false);
    expect(lastFreeScanAllows('daily', null, Number.NaN)).toBe(false);
  });

  it('the two moments have their own key per person', () => {
    expect(lastFreeScanKey('exhausted', 'User-A')).toBe('fc_last_free_scan_shown_user-a');
    expect(lastFreeScanKey('daily', 'User-A')).toBe('fc_last_free_scan_today_at_user-a');
  });

  it('claim records the showing before it happens and refuses the next one', () => {
    expect(claimLastFreeScan('exhausted', 'user-a', now)).toBe(true);
    expect(storage.dump()).toEqual({ 'fc_last_free_scan_shown_user-a': String(now) });
    expect(claimLastFreeScan('exhausted', 'user-a', now + 30 * DAY)).toBe(false);
    // Another person on this browser has their own cap.
    expect(claimLastFreeScan('exhausted', 'user-b', now)).toBe(true);
    // The daily form is capped separately.
    expect(claimLastFreeScan('daily', 'user-a', now)).toBe(true);
    expect(claimLastFreeScan('daily', 'user-a', now + 6 * DAY)).toBe(false);
    expect(claimLastFreeScan('daily', 'user-a', now + 7 * DAY)).toBe(true);
  });

  it('a showing that cannot be recorded does not happen', () => {
    expect(claimLastFreeScan('exhausted', null, now)).toBe(false);
    expect(claimLastFreeScan('exhausted', '', now)).toBe(false);
    storage.setItem.mockImplementation(() => {
      throw new Error('blocked');
    });
    expect(claimLastFreeScan('exhausted', 'user-a', now)).toBe(false);
    storage.getItem.mockImplementation(() => {
      throw new Error('blocked');
    });
    expect(claimLastFreeScan('daily', 'user-a', now)).toBe(false);
  });
});

describe('<LastFreeScanPrompt>', () => {
  it('exhausted: shows once ever, inline, with the paywall link and one event', async () => {
    const first = render(<LastFreeScanPrompt allowance={exhaustedAllowance()} />);
    await settle();

    const shown = screen.getByTestId('last-free-scan-prompt');
    expect(shown).toHaveTextContent(LAST_FREE_SCAN_COPY.exhausted);
    expect(shown).not.toHaveTextContent('today');
    expect(shown).toHaveAttribute('data-mode', 'exhausted');
    expect(within(shown).getByRole('link', { name: LAST_FREE_SCAN_COPY.button })).toHaveAttribute('href', '/upgrade?source=food_scan_last');
    // Kept out of session replay: it sits on a meal result.
    expect(shown).toHaveClass('amp-block');
    expect(events('Last Free Scan Prompt Viewed')).toEqual([{ name: 'Last Free Scan Prompt Viewed', properties: { mode: 'exhausted', surface: 'inline' } }]);

    // Re-rendering the same result keeps the card and counts nothing twice.
    first.rerender(<LastFreeScanPrompt allowance={exhaustedAllowance()} />);
    expect(card()).not.toBeNull();
    expect(events('Last Free Scan Prompt Viewed')).toHaveLength(1);

    // A later result in the same state: never again.
    first.unmount();
    render(<LastFreeScanPrompt allowance={exhaustedAllowance()} />);
    await settle();
    expect(card()).toBeNull();
    expect(events('Last Free Scan Prompt Viewed')).toHaveLength(1);
  });

  it('daily with remaining 0: the "today" form', async () => {
    render(<LastFreeScanPrompt allowance={dailyAllowance(0)} />);
    await settle();

    expect(screen.getByTestId('last-free-scan-prompt')).toHaveTextContent(LAST_FREE_SCAN_COPY.daily);
    expect(screen.getByTestId('last-free-scan-prompt')).toHaveAttribute('data-mode', 'daily');
    expect(events('Last Free Scan Prompt Viewed')).toEqual([{ name: 'Last Free Scan Prompt Viewed', properties: { mode: 'daily', surface: 'inline' } }]);
  });

  it('daily: not again within 7 days, again after them', async () => {
    storage.setItem('fc_last_free_scan_today_at_user-a', String(Date.now() - 2 * DAY));
    const recent = render(<LastFreeScanPrompt allowance={dailyAllowance(0)} />);
    await settle();
    expect(card()).toBeNull();
    recent.unmount();

    storage.setItem('fc_last_free_scan_today_at_user-a', String(Date.now() - 8 * DAY));
    render(<LastFreeScanPrompt allowance={dailyAllowance(0)} />);
    await settle();
    expect(card()).not.toBeNull();
  });

  it('the daily form having shown does not use up the once-ever one', async () => {
    const daily = render(<LastFreeScanPrompt allowance={dailyAllowance(0)} />);
    await settle();
    expect(card()).toHaveAttribute('data-mode', 'daily');
    daily.unmount();

    render(<LastFreeScanPrompt allowance={exhaustedAllowance()} />);
    await settle();
    expect(card()).toHaveAttribute('data-mode', 'exhausted');
  });

  it.each([
    ['daily with scans left', dailyAllowance(1)],
    ['the starter-to-daily boundary', dailyAllowance(2, { starterRemaining: 0 })],
    ['the last starter scan', allowance({ mode: 'starter', remaining: 1, starterRemaining: 1 })],
    ['starter with starterRemaining 0', allowance({ mode: 'starter', remaining: 0, starterRemaining: 0 })],
    ['unlimited', allowance({ mode: 'unlimited', remaining: null })],
    ['legacy', allowance({ mode: 'legacy', remaining: 0 })],
    ['no allowance on the response', undefined],
  ])('never shows for %s', async (_label, scan) => {
    render(<LastFreeScanPrompt allowance={scan} />);
    await settle();
    expect(card()).toBeNull();
    expect(events('Last Free Scan Prompt Viewed')).toHaveLength(0);
    expect(storage.dump()).toEqual({});
  });

  it.each([
    ['triggerHeroes is false', entitlementsOf({ conversion: conversionConfig({ triggerHeroes: false }) })],
    ['clientConfig.conversion is absent', entitlementsOf({ conversion: null })],
    ['subscriptions are switched off', entitlementsOf({ subscriptionsEnabled: false })],
  ])('shows nothing, and uses up no cap, when %s', async (_label, data) => {
    server.entitlements = () => envelope(data);
    render(<LastFreeScanPrompt allowance={exhaustedAllowance()} />);
    await settle();
    expect(card()).toBeNull();
    expect(events('Last Free Scan Prompt Viewed')).toHaveLength(0);
    expect(storage.dump()).toEqual({});
  });

  it('shows nothing when the showing cannot be recorded', async () => {
    storage.setItem.mockImplementation(() => {
      throw new Error('blocked');
    });
    render(<LastFreeScanPrompt allowance={exhaustedAllowance()} />);
    await settle();
    expect(card()).toBeNull();
    expect(events('Last Free Scan Prompt Viewed')).toHaveLength(0);
  });

  it('is capped per person, and leaves the screen on sign-out', async () => {
    const a = render(<LastFreeScanPrompt allowance={exhaustedAllowance()} />);
    await settle();
    expect(card()).not.toBeNull();

    act(() => authStore.setState({ user: null, token: null }));
    expect(card()).toBeNull();
    a.unmount();

    act(() => authStore.setState({ user: { id: 'user-b' }, token: 'tok' }));
    render(<LastFreeScanPrompt allowance={exhaustedAllowance()} />);
    await settle();
    expect(card()).not.toBeNull();
    expect(Object.keys(storage.dump()).sort()).toEqual(['fc_last_free_scan_shown_user-a', 'fc_last_free_scan_shown_user-b']);
  });
});

describe('the meal review (NutritionConfirm)', () => {
  const draftOf = (scan?: FoodScanAllowance): NutritionDraft =>
    ({
      items: [{ name: 'Lentil soup', quantity: 1, quantityRange: null, servingUnit: 'bowl', grams: 300, calories: 240, proteinG: 16, carbsG: 36, fatG: 4, confidence: 0.9 }],
      overallConfidence: 0.9,
      notes: null,
      inputMethod: 'photo',
      nutritionSource: 'llm_vision',
      model: 'm',
      cached: false,
      totals: { calories: 240, proteinG: 16, carbsG: 36, fatG: 4 },
      ...(scan ? { allowance: scan } : {}),
    }) as NutritionDraft;

  it('shows the card under the result of the scan that used the last free one', async () => {
    render(<NutritionConfirm draft={draftOf(exhaustedAllowance())} method="photo_library" />);
    await settle();
    expect(screen.getByText('Lentil soup')).toBeInTheDocument();
    expect(screen.getByTestId('last-free-scan-prompt')).toHaveTextContent(LAST_FREE_SCAN_COPY.exhausted);
  });

  it('shows the "today" form for a response that is daily with none left', async () => {
    render(<NutritionConfirm draft={draftOf(dailyAllowance(0))} method="photo_library" />);
    await settle();
    expect(screen.getByTestId('last-free-scan-prompt')).toHaveTextContent(LAST_FREE_SCAN_COPY.daily);
  });

  it.each([
    ['daily with scans left', draftOf(dailyAllowance(1))],
    ['the starter-to-daily boundary', draftOf(dailyAllowance(2, { starterRemaining: 0 }))],
    ['a response without an allowance', draftOf()],
  ])('shows nothing for %s', async (_label, draft) => {
    render(<NutritionConfirm draft={draft} method="photo_library" />);
    await settle();
    expect(screen.getByText('Lentil soup')).toBeInTheDocument();
    expect(card()).toBeNull();
    expect(storage.dump()).toEqual({});
  });

  it('a manual entry (no parse response) shows nothing even when the store says no scan is left', async () => {
    server.entitlements = () => envelope(entitlementsOf({ foodScans: exhaustedAllowance() }));
    render(<NutritionConfirm draft={null} method="manual" scanBlocked />);
    await settle();
    expect(card()).toBeNull();
  });

  // --- "Reanalyze nutrition" on one ingredient is an AI call too --------------------------
  const ESTIMATE = '/api/mobile/food/estimate-item';
  const estimated = (scan?: FoodScanAllowance) => ({
    name: 'Lentil soup',
    quantity: 1,
    quantityRange: null,
    servingUnit: 'bowl',
    grams: 320,
    gramsPerUnit: 320,
    calories: 255,
    proteinG: 17,
    carbsG: 38,
    fatG: 4,
    confidence: 0.9,
    ...(scan ? { allowance: scan } : {}),
  });
  const reanalyze = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.click(screen.getByRole('button', { name: /Lentil soup/ }));
    await user.click(screen.getByRole('button', { name: /Reanalyze nutrition/ }));
  };

  it('a reanalyze that uses the last free scan shows the card for that response', async () => {
    server.routes[ESTIMATE] = () => envelope(estimated(exhaustedAllowance()));
    const user = userEvent.setup();
    render(<NutritionConfirm draft={draftOf(allowance({ remaining: 1, dailyLimit: 0 }))} method="photo_library" />);
    await settle();
    expect(card()).toBeNull();

    await reanalyze(user);
    await waitFor(() => expect(screen.getByTestId('last-free-scan-prompt')).toHaveTextContent(LAST_FREE_SCAN_COPY.exhausted));
    expect(callsTo(fetchMock, ESTIMATE)).toHaveLength(1);
  });

  it('with no scan left a reanalyze sends nothing and shows the limit prompt', async () => {
    server.entitlements = () => envelope(entitlementsOf({ foodScans: exhaustedAllowance() }));
    const user = userEvent.setup();
    render(<NutritionConfirm draft={draftOf()} method="photo_library" scanBlocked />);
    await settle();

    await reanalyze(user);
    await settle();

    expect(callsTo(fetchMock, ESTIMATE)).toHaveLength(0);
    const prompt = screen.getByTestId('food-scan-limit');
    expect(prompt).toHaveTextContent('No free scans left');
    expect(within(prompt).getByRole('link')).toHaveAttribute('href', '/upgrade?source=food_scan_limit');
    expect(events('AI Limit Reached')).toEqual([
      { name: 'AI Limit Reached', properties: { feature: 'voice_log', source: 'meal_review_reanalyze', allowance_mode: 'exhausted', blocked_before_upload: true } },
    ]);
  });

  it('a reanalyze the server refuses shows the limit prompt without the trial sentence', async () => {
    server.routes[ESTIMATE] = () =>
      json(402, {
        success: false,
        data: null,
        error: {
          code: 'UPGRADE_REQUIRED',
          message: "You've used your 5 free AI food analyses. Start your free 7-day trial to keep logging with AI.",
          details: { allowance: exhaustedAllowance() },
        },
      });
    const user = userEvent.setup();
    render(<NutritionConfirm draft={draftOf()} method="photo_library" />);
    await settle();

    await reanalyze(user);
    const prompt = await screen.findByTestId('food-scan-limit');
    await settle();

    expect(prompt).toHaveTextContent("You've used your 5 free AI food analyses.");
    expect(prompt.textContent).not.toMatch(/trial/i);
    expect(within(prompt).getByRole('link', { name: 'Go Pro' })).toHaveAttribute('href', '/upgrade?source=food_scan_limit');
    expect(events('AI Limit Reached')).toEqual([{ name: 'AI Limit Reached', properties: { feature: 'voice_log', source: 'meal_review_reanalyze' } }]);
    // A refusal is not a successful scan: no "last free scan" card.
    expect(card()).toBeNull();
  });
});
