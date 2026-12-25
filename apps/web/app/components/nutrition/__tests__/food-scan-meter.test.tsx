/**
 * The web free-scan meter and the food AI limit prompt (docs/CONVERSION_SPRINT_SPEC.md §8.1, §8.4).
 * The entitlements store is the real one; `fetch` is a double, so nothing leaves the test.
 */
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const nav = vi.hoisted(() => ({ pathname: '/food-log' }));
vi.mock('next/navigation', () => ({
  usePathname: () => nav.pathname,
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
vi.mock('@/components/nutrition/FoodSearch', () => ({ FoodSearch: () => null }));

import { FoodScanLimitPrompt, foodScanRefusalOf, withoutTrialPromise } from '@/components/nutrition/food-scan-limit';
import { FOOD_SCAN_METER_COPY, FoodScanMeter, foodScanMeterOf, resetFoodScanGateForTests } from '@/components/nutrition/food-scan-meter';
import { QuickLogPanel } from '@/components/nutrition/QuickLogPanel';
import { VoiceLog } from '@/components/nutrition/VoiceLog';
import { applyFoodScanAllowance, resetEntitlementsStoreForTests } from '@/hooks/useEntitlements';
import type * as AnalyticsModule from '@/lib/analytics';
import { ApiError } from '@/lib/api/nutrition-client';
import { __resetMealSharingDefaultCache } from '@/lib/food-sharing';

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
  settle,
  webOfferBody,
  type FakeServer,
} from './conversion-test-kit';

let server: FakeServer;
let fetchMock: ReturnType<typeof fetchOver>;

const events = (name: string) => track.mock.calls.map(([e]) => e as { name: string; properties: Record<string, unknown> }).filter((e) => e.name === name);
const meterText = () => screen.queryByTestId('food-scan-meter')?.textContent ?? null;

beforeEach(() => {
  resetEntitlementsStoreForTests();
  resetFoodScanGateForTests();
  nav.pathname = '/food-log';
  track.mockClear();
  server = fakeServer();
  fetchMock = fetchOver(server);
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('foodScanMeterOf: the copy table of ENGAGEMENT_115_SPEC §2.4', () => {
  it('starter with two or more left names the total the server sent', () => {
    expect(foodScanMeterOf(allowance({ remaining: 3, starterTotal: 5 }))).toEqual({ mode: 'starter', remaining: 3, text: '3 of 5 free scans left' });
    // The total is the server's, whatever it is: no literal.
    expect(foodScanMeterOf(allowance({ remaining: 6, starterTotal: 8 }))?.text).toBe('6 of 8 free scans left');
  });

  it('the last starter scan says what comes next, from dailyLimit', () => {
    expect(foodScanMeterOf(allowance({ remaining: 1, dailyLimit: 2 }))?.text).toBe('Last starter scan. After this you get 2 free scans a day.');
    expect(foodScanMeterOf(allowance({ remaining: 1, dailyLimit: 0 }))?.text).toBe('Last free scan');
    expect(foodScanMeterOf(allowance({ remaining: 1, dailyLimit: null }))?.text).toBe('Last free scan');
  });

  it('daily counts name the daily limit and the reset', () => {
    expect(foodScanMeterOf(dailyAllowance(2, { dailyLimit: 3 }))?.text).toBe('2 of 3 free scans today · resets at midnight');
    expect(foodScanMeterOf(dailyAllowance(1))?.text).toBe('Last free scan today · resets at midnight');
    expect(foodScanMeterOf(dailyAllowance(0))).toEqual({ mode: 'daily', remaining: 0, text: 'No free scans left today · resets at midnight' });
  });

  it('exhausted promises no reset', () => {
    expect(foodScanMeterOf(exhaustedAllowance())).toEqual({ mode: 'exhausted', remaining: 0, text: 'No free scans left' });
  });

  it('has no meter for unlimited, legacy and a missing allowance', () => {
    expect(foodScanMeterOf(allowance({ mode: 'unlimited', remaining: null }))).toBeNull();
    expect(foodScanMeterOf(allowance({ mode: 'legacy', remaining: 2 }))).toBeNull();
    expect(foodScanMeterOf(null)).toBeNull();
    expect(foodScanMeterOf(undefined)).toBeNull();
  });

  it('shows nothing rather than a number the server did not send', () => {
    expect(foodScanMeterOf(allowance({ remaining: 3, starterTotal: null }))).toBeNull();
    expect(foodScanMeterOf(dailyAllowance(2, { dailyLimit: null }))).toBeNull();
    expect(foodScanMeterOf(allowance({ remaining: null }))).toBeNull();
    // A total below the count would read "4 of 3".
    expect(foodScanMeterOf(allowance({ remaining: 4, starterTotal: 3 }))).toBeNull();
  });

  it('drops a daily count whose reset time has passed', () => {
    const now = Date.parse('2027-01-08T12:00:00.000Z');
    const stale = dailyAllowance(0, { resetsAt: '2027-01-08T05:00:00.000Z' });
    expect(foodScanMeterOf(stale, now)).toBeNull();
    expect(foodScanMeterOf({ ...stale, resetsAt: '2027-01-09T05:00:00.000Z' }, now)?.remaining).toBe(0);
  });

  it('never says "unlimited" and never names a total as a literal', () => {
    const lines = [
      FOOD_SCAN_METER_COPY.starterLeft(2, 4),
      FOOD_SCAN_METER_COPY.lastStarter(3),
      FOOD_SCAN_METER_COPY.lastFree,
      FOOD_SCAN_METER_COPY.dailyLeft(2, 4),
      FOOD_SCAN_METER_COPY.lastToday,
      FOOD_SCAN_METER_COPY.noneLeftToday,
      FOOD_SCAN_METER_COPY.noneLeft,
    ];
    for (const line of lines) expect(line).not.toMatch(/unlimited/i);
    // The fixed lines carry no digit at all; the others only the numbers they were given.
    for (const line of [FOOD_SCAN_METER_COPY.lastFree, FOOD_SCAN_METER_COPY.lastToday, FOOD_SCAN_METER_COPY.noneLeftToday, FOOD_SCAN_METER_COPY.noneLeft]) {
      expect(line).not.toMatch(/\d/);
    }
    expect(FOOD_SCAN_METER_COPY.starterLeft(2, 4).match(/\d+/g)).toEqual(['2', '4']);
    expect(FOOD_SCAN_METER_COPY.dailyLeft(2, 4).match(/\d+/g)).toEqual(['2', '4']);
    expect(FOOD_SCAN_METER_COPY.lastStarter(3).match(/\d+/g)).toEqual(['3']);
  });
});

describe('<FoodScanMeter>', () => {
  it('draws the line from allowances.foodScans and reports it with counts and enums only', async () => {
    server.entitlements = () => envelope(entitlementsOf({ foodScans: allowance({ remaining: 3, starterTotal: 7 }) }));
    render(<FoodScanMeter surface="web_photo_log" />);
    expect(meterText()).toBeNull(); // nothing before the server answers

    await settle();

    expect(meterText()).toBe('3 of 7 free scans left');
    expect(events('Food Scan Meter Viewed')).toEqual([
      { name: 'Food Scan Meter Viewed', properties: { mode: 'starter', remaining: 3, is_last: false, surface: 'web_photo_log' } },
    ]);
  });

  it.each([
    ['unlimited (Pro)', allowance({ mode: 'unlimited', remaining: null })],
    ['legacy', allowance({ mode: 'legacy', remaining: 2 })],
  ])('is hidden in %s mode', async (_label, foodScans) => {
    server.entitlements = () => envelope(entitlementsOf({ foodScans }));
    render(<FoodScanMeter surface="web_photo_log" />);
    await settle();
    expect(meterText()).toBeNull();
    expect(events('Food Scan Meter Viewed')).toHaveLength(0);
  });

  it.each([
    ['scanMeterSurfaces is "legacy"', conversionConfig({ scanMeterSurfaces: 'legacy' })],
    ['clientConfig.conversion is absent', null],
  ])('is hidden when %s', async (_label, conversion) => {
    server.entitlements = () => envelope(entitlementsOf({ conversion, foodScans: allowance({ remaining: 3 }) }));
    render(<FoodScanMeter surface="web_photo_log" />);
    await settle();
    expect(meterText()).toBeNull();
    expect(events('Food Scan Meter Viewed')).toHaveLength(0);
  });

  it('is hidden when entitlements cannot be read', async () => {
    server.entitlements = () => json(500, { success: false, data: null, error: { code: 'X' } });
    render(<FoodScanMeter surface="web_photo_log" />);
    await settle();
    expect(meterText()).toBeNull();
  });

  it('every mounted meter follows the allowance of a parse response, with no further request', async () => {
    server.entitlements = () => envelope(entitlementsOf({ foodScans: allowance({ remaining: 2, starterTotal: 5, dailyLimit: 2 }) }));
    render(
      <>
        <div data-testid="a">
          <FoodScanMeter surface="web_photo_log" />
        </div>
        <div data-testid="b">
          <FoodScanMeter surface="web_quick_log" />
        </div>
      </>
    );
    await settle();
    expect(callsTo(fetchMock, '/api/entitlements')).toHaveLength(1); // one request for both meters

    act(() => applyFoodScanAllowance(allowance({ remaining: 1, starterTotal: 5, dailyLimit: 2 })));

    for (const id of ['a', 'b']) {
      expect(within(screen.getByTestId(id)).getByTestId('food-scan-meter')).toHaveTextContent('Last starter scan. After this you get 2 free scans a day.');
    }
    expect(callsTo(fetchMock, '/api/entitlements')).toHaveLength(1);
    // The new line is reported once per meter, as the last one.
    expect(events('Food Scan Meter Viewed').filter((e) => e.properties.is_last === true)).toHaveLength(2);
  });
});

describe('<QuickLogPanel>', () => {
  it('draws one meter for the panel, reported as web_quick_log', async () => {
    server.entitlements = () => envelope(entitlementsOf({ foodScans: dailyAllowance(2, { dailyLimit: 2 }) }));
    render(<QuickLogPanel />);
    await settle();

    expect(screen.getAllByTestId('food-scan-meter')).toHaveLength(1);
    expect(meterText()).toBe('2 of 2 free scans today · resets at midnight');
    expect(events('Food Scan Meter Viewed').map((e) => e.properties.surface)).toEqual(['web_quick_log']);
  });

  it('on /food-log/new it is reported as web_food_log_new', async () => {
    nav.pathname = '/food-log/new';
    render(<QuickLogPanel />);
    await settle();

    expect(screen.getAllByTestId('food-scan-meter')).toHaveLength(1);
    expect(events('Food Scan Meter Viewed').map((e) => e.properties.surface)).toEqual(['web_food_log_new']);
  });
});

describe('withoutTrialPromise', () => {
  it('drops every sentence that promises a trial and keeps the rest as written', () => {
    expect(withoutTrialPromise("You've used your 5 free AI food analyses. Start your free 7-day trial to keep logging with AI.")).toBe(
      "You've used your 5 free AI food analyses."
    );
    expect(
      withoutTrialPromise(
        "You've used your 5 free AI food analyses. Start your free 7-day trial to keep logging with AI. We saved your photo so you can add the details."
      )
    ).toBe("You've used your 5 free AI food analyses. We saved your photo so you can add the details.");
    expect(withoutTrialPromise("You've used your 5 free AI food analyses. Upgrade to Pro to keep logging with AI.")).toBe(
      "You've used your 5 free AI food analyses. Upgrade to Pro to keep logging with AI."
    );
    expect(withoutTrialPromise("You've used today's 2 free AI scans.")).toBe("You've used today's 2 free AI scans.");
    expect(withoutTrialPromise('Start your free trial to keep going.')).toBe('');
    expect(withoutTrialPromise(null)).toBe('');
  });
});

describe('foodScanRefusalOf', () => {
  it('reads the free-tier refusal and nothing else', () => {
    const left = exhaustedAllowance();
    expect(foodScanRefusalOf(new ApiError('No scans.', 'UPGRADE_REQUIRED', { allowance: left, savedEntryId: 'e1' }))).toEqual({
      message: 'No scans.',
      allowance: left,
      saved: true,
    });
    expect(foodScanRefusalOf(new ApiError('Pro only.', 'PREMIUM_REQUIRED', null))).toEqual({ message: 'Pro only.', allowance: null, saved: false });
    expect(foodScanRefusalOf(new ApiError('Slow down.', 'RATE_LIMITED', null))).toBeNull();
    expect(foodScanRefusalOf(new Error('offline'))).toBeNull();
    expect(foodScanRefusalOf(null)).toBeNull();
  });
});

describe('<FoodScanLimitPrompt>', () => {
  const SERVER_SENTENCE = "You've used your 5 free AI food analyses. Start your free 7-day trial to keep logging with AI.";

  it('links to /upgrade?source=food_scan_limit and never repeats the server trial sentence', async () => {
    server.entitlements = () => envelope(entitlementsOf({ foodScans: exhaustedAllowance() }));
    render(<FoodScanLimitPrompt feature="photo_log" surface="food_log" serverMessage={SERVER_SENTENCE} />);
    await settle();

    const prompt = screen.getByTestId('food-scan-limit');
    expect(prompt).toHaveTextContent("You've used your 5 free AI food analyses.");
    // The web quote has no trial for this person: no trial wording anywhere.
    expect(prompt.textContent).not.toMatch(/trial/i);
    const link = within(prompt).getByRole('link', { name: 'Go Pro' });
    expect(link).toHaveAttribute('href', '/upgrade?source=food_scan_limit');
    expect(events('Pro Card Shown')).toEqual([{ name: 'Pro Card Shown', properties: { source: 'food_scan_limit' } }]);
    // A refusal by the server is tracked where the request is made, not here.
    expect(events('AI Limit Reached')).toHaveLength(0);
  });

  it('words the trial from the web quote, and only when the quote confirms one', async () => {
    server.entitlements = () => envelope(entitlementsOf({ foodScans: exhaustedAllowance() }));
    server.webOffer = () => json(200, webOfferBody({ trialDays: 3 }));
    render(<FoodScanLimitPrompt feature="photo_log" surface="food_log" serverMessage={SERVER_SENTENCE} />);
    await settle();

    const prompt = screen.getByTestId('food-scan-limit');
    // The quote's 3 days, not the 7 of the server sentence.
    expect(within(prompt).getByRole('link', { name: 'Start 3-day free trial' })).toHaveAttribute('href', '/upgrade?source=food_scan_limit');
    expect(prompt.textContent).not.toMatch(/7-day/);
  });

  it('makes no trial promise when the quote cannot be read', async () => {
    server.webOffer = () => json(500, {});
    render(<FoodScanLimitPrompt feature="photo_log" surface="food_log" serverMessage={SERVER_SENTENCE} />);
    await settle();
    expect(screen.getByTestId('food-scan-limit').textContent).not.toMatch(/trial/i);
    expect(screen.getByRole('link', { name: 'Go Pro' })).toBeInTheDocument();
  });

  it('a scan stopped here shows the meter line and is tracked as blocked before the upload', async () => {
    server.entitlements = () => envelope(entitlementsOf({ foodScans: dailyAllowance(0) }));
    render(<FoodScanLimitPrompt feature="photo_log" surface="first_log_prompt" serverMessage={null} />);
    await settle();

    expect(screen.getByTestId('food-scan-limit')).toHaveTextContent('No free scans left today · resets at midnight');
    expect(events('AI Limit Reached')).toEqual([
      { name: 'AI Limit Reached', properties: { feature: 'photo_log', source: 'first_log_prompt', allowance_mode: 'daily', blocked_before_upload: true } },
    ]);
  });

  it.each([
    ['scanMeterSurfaces is "legacy"', conversionConfig({ scanMeterSurfaces: 'legacy' })],
    ['clientConfig.conversion is absent', null],
  ])('when %s it is the plain sentence, with no link and no trial promise', async (_label, conversion) => {
    server.entitlements = () => envelope(entitlementsOf({ conversion, foodScans: exhaustedAllowance() }));
    render(<FoodScanLimitPrompt feature="voice_log" surface="manual_form" serverMessage={SERVER_SENTENCE} />);
    await settle();

    const prompt = screen.getByRole('alert');
    expect(prompt).toHaveTextContent("You've used your 5 free AI food analyses.");
    expect(prompt.textContent).not.toMatch(/trial/i);
    expect(screen.queryByRole('link')).toBeNull();
    expect(callsTo(fetchMock, '/api/billing/offer')).toHaveLength(0);
  });

  it('is the plain sentence while subscriptions are switched off', async () => {
    server.entitlements = () => envelope(entitlementsOf({ subscriptionsEnabled: false, foodScans: exhaustedAllowance() }));
    render(<FoodScanLimitPrompt feature="photo_log" surface="food_log" serverMessage={SERVER_SENTENCE} />);
    await settle();
    expect(screen.getByRole('alert')).toHaveTextContent("You've used your 5 free AI food analyses.");
    expect(screen.queryByRole('link')).toBeNull();
  });
});

describe('<VoiceLog>: a voice log counts as a scan', () => {
  const VOICE_PARSE = '/api/mobile/food/voice-parse';

  /** A stand-in for the browser's speech recognizer; the test speaks through `heard`. */
  class FakeRecognizer {
    static made: FakeRecognizer[] = [];
    lang = '';
    interimResults = false;
    continuous = false;
    onresult: ((e: unknown) => void) | null = null;
    onerror: ((e: unknown) => void) | null = null;
    onend: (() => void) | null = null;
    start = vi.fn();
    stop = vi.fn();
    constructor() {
      FakeRecognizer.made.push(this);
    }
    heard(text: string) {
      act(() => {
        this.onresult?.({ resultIndex: 0, results: [Object.assign([{ transcript: text }], { isFinal: true })] });
        this.onend?.();
      });
    }
  }
  const voiceDraft = (scan?: ReturnType<typeof allowance>) => ({
    items: [{ name: 'Scrambled eggs', quantity: 2, quantityRange: null, servingUnit: 'egg', grams: 100, calories: 182, proteinG: 13, carbsG: 2, fatG: 14, confidence: 0.9 }],
    overallConfidence: 0.85,
    notes: null,
    inputMethod: 'voice',
    nutritionSource: 'llm_voice',
    model: 'm',
    cached: false,
    totals: { calories: 182, proteinG: 13, carbsG: 2, fatG: 14 },
    ...(scan ? { allowance: scan } : {}),
  });

  beforeEach(() => {
    FakeRecognizer.made = [];
    __resetMealSharingDefaultCache();
    server.routes['/api/mobile/food-log/sharing'] = () => envelope({ share_meals_with_circles: false });
    vi.stubGlobal('SpeechRecognition', FakeRecognizer);
  });

  it('with no scan left the microphone does not start, nothing is sent, and the prompt links to the paywall', async () => {
    server.entitlements = () => envelope(entitlementsOf({ foodScans: dailyAllowance(0) }));
    const user = userEvent.setup();
    render(<VoiceLog surface="food_log" />);
    await settle();

    await user.click(screen.getByRole('button', { name: /Log by voice/ }));
    await settle();

    expect(FakeRecognizer.made).toHaveLength(0);
    expect(callsTo(fetchMock, VOICE_PARSE)).toHaveLength(0);
    const prompt = screen.getByTestId('food-scan-limit');
    expect(prompt).toHaveTextContent('No free scans left today · resets at midnight');
    expect(within(prompt).getByRole('link')).toHaveAttribute('href', '/upgrade?source=food_scan_limit');
    expect(events('AI Limit Reached')).toEqual([
      { name: 'AI Limit Reached', properties: { feature: 'voice_log', source: 'food_log', allowance_mode: 'daily', blocked_before_upload: true } },
    ]);
    expect(events('Meal Log Started')).toHaveLength(0);
  });

  it('a refusal by the server shows the prompt without the trial sentence', async () => {
    server.entitlements = () => envelope(entitlementsOf({ foodScans: allowance({ remaining: 1 }) }));
    server.routes[VOICE_PARSE] = () =>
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
    render(
      <>
        <FoodScanMeter surface="web_quick_log" />
        <VoiceLog surface="food_log" />
      </>
    );
    await settle();
    await user.click(screen.getByRole('button', { name: /Log by voice/ }));
    expect(FakeRecognizer.made).toHaveLength(1);
    FakeRecognizer.made[0].heard('two scrambled eggs');

    const prompt = await screen.findByTestId('food-scan-limit');
    await settle();
    expect(callsTo(fetchMock, VOICE_PARSE)).toHaveLength(1);
    expect(prompt).toHaveTextContent("You've used your 5 free AI food analyses.");
    expect(prompt.textContent).not.toMatch(/trial/i);
    expect(within(prompt).getByRole('link', { name: 'Go Pro' })).toHaveAttribute('href', '/upgrade?source=food_scan_limit');
    // The server's count reached the meter; the limit was tracked once, by the request.
    expect(meterText()).toBe('No free scans left');
    expect(events('AI Limit Reached')).toEqual([{ name: 'AI Limit Reached', properties: { feature: 'voice_log', source: 'food_log' } }]);
  });

  it('the meter follows the allowance of a voice parse response', async () => {
    server.entitlements = () => envelope(entitlementsOf({ foodScans: dailyAllowance(2, { dailyLimit: 2 }) }));
    server.routes[VOICE_PARSE] = () => envelope(voiceDraft(dailyAllowance(1, { dailyLimit: 2 })));
    const user = userEvent.setup();
    render(
      <>
        <FoodScanMeter surface="web_quick_log" />
        <VoiceLog />
      </>
    );
    await settle();
    expect(meterText()).toBe('2 of 2 free scans today · resets at midnight');

    await user.click(screen.getByRole('button', { name: /Log by voice/ }));
    FakeRecognizer.made[0].heard('two scrambled eggs');
    await waitFor(() => expect(screen.getByText('Scrambled eggs')).toBeInTheDocument());

    expect(meterText()).toBe('Last free scan today · resets at midnight');
    expect(callsTo(fetchMock, '/api/entitlements')).toHaveLength(1);
    const [, init] = callsTo(fetchMock, VOICE_PARSE)[0] as [string, RequestInit];
    expect((init.headers as Record<string, string>)['X-Client-Features'].split(',')).toContain('conversion@1');
  });
});
