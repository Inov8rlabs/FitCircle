/**
 * Shared fixtures for the web conversion-surface tests (scan meter, limit prompt, last free scan,
 * Keep Pro and comeback banners). Payload builders, a `fetch` double and a settle helper only: each
 * test file declares its own `vi.mock` calls. Nothing here reaches the network.
 */
import { act } from '@testing-library/react';
import { vi } from 'vitest';

import type { EntitlementsConversionConfig, EntitlementsResponse } from '@/lib/types/body-composition';
import type { FoodScanAllowance } from '@/lib/usage/allowance';

/** A placeholder id, not a real account. */
export const TEST_USER_ID = 'user-a';

export const allowance = (over: Partial<FoodScanAllowance> = {}): FoodScanAllowance => ({
  mode: 'starter',
  remaining: 3,
  starterTotal: 5,
  starterRemaining: 3,
  dailyLimit: 2,
  dailyRemaining: null,
  resetsAt: null,
  timezone: 'America/New_York',
  ...over,
});

/** A daily allowance whose reset is still ahead. */
export const dailyAllowance = (remaining: number, over: Partial<FoodScanAllowance> = {}): FoodScanAllowance =>
  allowance({
    mode: 'daily',
    remaining,
    starterRemaining: 0,
    dailyRemaining: remaining,
    resetsAt: new Date(Date.now() + 6 * 3_600_000).toISOString(),
    ...over,
  });

export const exhaustedAllowance = (): FoodScanAllowance =>
  allowance({ mode: 'exhausted', remaining: 0, starterRemaining: 0, dailyLimit: 0, dailyRemaining: 0 });

export const conversionConfig = (over: Partial<EntitlementsConversionConfig> = {}): EntitlementsConversionConfig => ({
  scanMeterSurfaces: 'all',
  triggerHeroes: true,
  firstMealResult: { enabled: true, waitSeconds: 20 },
  trialComeback: false,
  fitzyTile: true,
  webFunnel: false,
  ...over,
});

export interface EntitlementsFixture {
  /** `clientConfig.conversion`; null = the server left it out (every feature off). */
  conversion?: EntitlementsConversionConfig | null;
  foodScans?: FoodScanAllowance;
  tier?: EntitlementsResponse['tier'];
  subscriptionsEnabled?: boolean;
  proPass?: EntitlementsResponse['proPass'];
  subscription?: Partial<NonNullable<EntitlementsResponse['subscription']>>;
  workoutsAccess?: Record<string, unknown>;
  features?: EntitlementsResponse['features'];
}

/** GET /api/entitlements `data` for a free person with the sprint on, unless told otherwise. */
export function entitlementsOf(f: EntitlementsFixture = {}): EntitlementsResponse {
  const conversion = f.conversion === undefined ? conversionConfig() : f.conversion;
  return {
    tier: f.tier ?? 'free',
    features: f.features ?? {},
    subscriptionsEnabled: f.subscriptionsEnabled ?? true,
    allowances: {
      foodScans: f.foodScans ?? allowance(),
      fitzy: { mode: 'unlimited', limit: null, used: 0, remaining: null, resetsAt: null, timezone: 'America/New_York' },
    },
    clientConfig: { mealSharePrompt: true, streakSaveOffer: false, ...(conversion ? { conversion } : {}) },
    proPass: f.proPass ?? { active: false },
    subscription: {
      status: null,
      platform: null,
      productId: null,
      expiresAt: null,
      willRenew: false,
      source: null,
      ...f.subscription,
    },
    ...(f.workoutsAccess ? { workouts_access: f.workoutsAccess } : {}),
  } as unknown as EntitlementsResponse;
}

/** GET /api/billing/offer body. Amounts are fixture numbers in minor units. */
export function webOfferBody(o: { trialDays?: number; exitSave?: boolean; defaultPlan?: 'annual' | 'monthly'; annualTrialDays?: number } = {}) {
  const trialDays = o.trialDays ?? 0;
  return {
    currency: 'usd',
    defaultPlan: o.defaultPlan ?? 'annual',
    plans: {
      monthly: { amount: 999, interval: 'month', trialDays },
      annual: { amount: 3999, interval: 'year', trialDays: o.annualTrialDays ?? trialDays, perMonthAmount: 333, launchDiscount: false },
    },
    anchor: null,
    ...(o.exitSave
      ? {
          exitSave: {
            amount: 2999,
            interval: 'year',
            trialDays: 0,
            perMonthAmount: 249,
            referenceAmount: 3999,
            savedAmount: 1000,
            percent: 25,
            triggerOnCancel: true,
            cooldownDays: 30,
          },
        }
      : {}),
  };
}

export const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
export const envelope = (data: unknown) => json(200, { success: true, error: null, data });

/** What the fake server answers. Tests replace the parts they are about. */
export interface FakeServer {
  entitlements: () => Response | Promise<Response>;
  /** GET /api/billing/offer. */
  webOffer: () => Response | Promise<Response>;
  /** Any other URL, by prefix. */
  routes: Record<string, (url: string, init?: RequestInit) => Response | Promise<Response>>;
}

export function fakeServer(): FakeServer {
  return {
    entitlements: () => envelope(entitlementsOf()),
    webOffer: () => json(200, webOfferBody()),
    routes: {},
  };
}

/**
 * A `fetch` double over a FakeServer. An unexpected URL rejects, so a request the test did not plan
 * for cannot pass unnoticed where the code reports failures, and is visible in `mock.calls` always.
 */
export function fetchOver(server: FakeServer) {
  return vi.fn((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input.toString();
    if (url === '/api/entitlements') return Promise.resolve(server.entitlements());
    if (url === '/api/billing/offer') return Promise.resolve(server.webOffer());
    const prefix = Object.keys(server.routes).find((p) => url.startsWith(p));
    if (prefix) return Promise.resolve(server.routes[prefix](url, init));
    return Promise.reject(new Error(`unexpected request ${url}`));
  });
}

export const callsTo = (fetchMock: ReturnType<typeof fetchOver>, prefix: string) =>
  fetchMock.mock.calls.filter(([input]) => (typeof input === 'string' ? input : input.toString()).startsWith(prefix));

/** Lets every pending answer be applied. */
export const settle = () =>
  act(async () => {
    for (let i = 0; i < 8; i += 1) await new Promise((r) => setTimeout(r, 0));
  });

/** An in-memory Storage that really stores (the global one may be stubbed by other suites). */
export function memoryStorage(seed: Record<string, string> = {}) {
  const data = new Map<string, string>(Object.entries(seed));
  return {
    getItem: vi.fn((key: string) => (data.has(key) ? (data.get(key) as string) : null)),
    setItem: vi.fn((key: string, value: string) => {
      data.set(key, String(value));
    }),
    removeItem: vi.fn((key: string) => {
      data.delete(key);
    }),
    clear: vi.fn(() => data.clear()),
    key: vi.fn((i: number) => [...data.keys()][i] ?? null),
    get length() {
      return data.size;
    },
    /** Test access to what is stored. */
    dump: () => Object.fromEntries(data),
  };
}
