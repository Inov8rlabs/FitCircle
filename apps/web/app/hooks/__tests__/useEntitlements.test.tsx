/**
 * The shared entitlements store (docs/CONVERSION_SPRINT_SPEC.md §3.3, §8.4): one request per page
 * load however many components read it, `refresh()` reaching every mounted consumer, and the
 * conversion fields passed through untouched. `fetch` is stubbed: nothing leaves the test.
 */
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const nav = vi.hoisted(() => ({ pathname: '/dashboard' }));
vi.mock('next/navigation', () => ({ usePathname: () => nav.pathname }));

// The real auth store persists to localStorage; the hook only needs the signed-in user's id.
vi.mock('@/stores/auth-store', async () => {
  const { create } = await import('zustand');
  return { useAuthStore: create<{ user: { id: string } | null }>(() => ({ user: { id: 'user-a' } })) };
});

const analyticsMock = vi.hoisted(() => ({ setUserProperties: vi.fn() }));
vi.mock('@/lib/analytics', () => ({
  analytics: analyticsMock,
  proPlanOf: (pro: boolean, productId?: string | null) => (pro ? (productId ?? 'unknown') : null),
}));

import type { EntitlementsResponse } from '@/lib/types/body-composition';
import { useAuthStore } from '@/stores/auth-store';

import { applyFoodScanAllowance, conversionConfigOf, keepProOf, resetEntitlementsStoreForTests, useEntitlements } from '../useEntitlements';

const setUser = (id: string | null) => act(() => (useAuthStore as unknown as { setState: (s: unknown) => void }).setState({ user: id ? { id } : null }));

// --- payloads ----------------------------------------------------------------

const STARTER = { mode: 'starter', remaining: 3, starterTotal: 5, starterRemaining: 3, dailyLimit: null, dailyRemaining: null, resetsAt: null, timezone: 'America/Chicago' } as const;
const FITZY = { mode: 'locked', limit: 0, used: 0, remaining: 0, window: 'day', resetsAt: null } as const;

/** What a caller gets while the conversion master is off: no `conversion`, no `keepPro`. */
const FREE: EntitlementsResponse = {
  tier: 'free',
  features: { food_ai_unlimited: { allowed: false, requiredTier: 'premium' } },
  subscriptionsEnabled: true,
  allowances: { foodScans: { ...STARTER }, fitzy: { ...FITZY } },
  clientConfig: { mealSharePrompt: true, streakSaveOffer: false },
  proPass: { active: false },
};
const PRO: EntitlementsResponse = { ...FREE, tier: 'premium', subscription: { status: 'active', platform: 'stripe', productId: 'annual', expiresAt: null, willRenew: true } };
const CONVERSION = {
  scanMeterSurfaces: 'all',
  triggerHeroes: true,
  firstMealResult: { enabled: true, waitSeconds: 20 },
  trialComeback: false,
  fitzyTile: true,
  webFunnel: false,
} as const;
const KEEP_PRO = { showFrom: '2026-12-24T23:10:00.000Z', serverTime: '2026-12-24T22:41:07.000Z' };
const WITH_CONVERSION: EntitlementsResponse = {
  ...FREE,
  clientConfig: { mealSharePrompt: true, streakSaveOffer: false, conversion: { ...CONVERSION } },
  proPass: { active: true, expiresAt: '2026-12-25T02:10:00.000Z', keepPro: { ...KEEP_PRO } },
};

// --- fetch: every request waits until the test answers it -----------------------

interface PendingRequest {
  url: string;
  init: RequestInit & { headers?: Record<string, string> };
  resolve: (res: Response) => void;
  reject: (err: unknown) => void;
}
const requests: PendingRequest[] = [];
const fetchMock = vi.fn((url: string, init: RequestInit = {}) => new Promise<Response>((resolve, reject) => requests.push({ url, init: init as PendingRequest['init'], resolve, reject })));

const envelope = (data: unknown, status = 200) =>
  new Response(JSON.stringify({ success: status < 400, data, error: status < 400 ? null : { code: 'X', message: 'x' } }), { status });

/** Answers request number `n` (0-based) and lets the store apply it. */
async function answer(n: number, data: unknown, status = 200) {
  await act(async () => {
    requests[n].resolve(envelope(data, status));
    await new Promise((r) => setTimeout(r, 0));
  });
}
async function fail(n: number) {
  await act(async () => {
    requests[n].reject(new TypeError('Failed to fetch'));
    await new Promise((r) => setTimeout(r, 0));
  });
}

// --- consumers ---------------------------------------------------------------------

type HookValue = ReturnType<typeof useEntitlements>;
const seen: Record<string, HookValue> = {};
const history: Record<string, Array<Pick<HookValue, 'entitlements' | 'isLoading'>>> = {};

function Consumer({ id }: { id: string }) {
  const value = useEntitlements();
  seen[id] = value;
  (history[id] ??= []).push({ entitlements: value.entitlements, isLoading: value.isLoading });
  return null;
}

/** A layout consumer that stays mounted, and the consumers of the current page (remounted per page). */
function App({ page }: { page: string }) {
  return (
    <>
      <Consumer id="layout" />
      <Consumer key={page} id={`page:${page}`} />
    </>
  );
}

beforeEach(() => {
  resetEntitlementsStoreForTests();
  nav.pathname = '/dashboard';
  requests.length = 0;
  for (const key of Object.keys(seen)) delete seen[key];
  for (const key of Object.keys(history)) delete history[key];
  fetchMock.mockClear();
  analyticsMock.setUserProperties.mockClear();
  vi.stubGlobal('fetch', fetchMock);
  (useAuthStore as unknown as { setState: (s: unknown) => void }).setState({ user: { id: 'user-a' } });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('useEntitlements: one shared store', () => {
  it('three consumers on one page make one request, and all read the same answer', async () => {
    render(
      <>
        <Consumer id="navbar" />
        <Consumer id="bottom-nav" />
        <Consumer id="page" />
      </>
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    for (const id of ['navbar', 'bottom-nav', 'page']) {
      expect(seen[id]).toMatchObject({ entitlements: null, isPro: false, isLoading: true });
    }

    await answer(0, FREE);

    for (const id of ['navbar', 'bottom-nav', 'page']) {
      expect(seen[id].isLoading).toBe(false);
      expect(seen[id].isPro).toBe(false);
      expect(seen[id].entitlements).toEqual(FREE);
    }
    expect(seen.navbar.entitlements).toBe(seen.page.entitlements);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('asks as the web: platform, time zone and conversion@1, never cached', async () => {
    vi.spyOn(Intl, 'DateTimeFormat').mockImplementation((() => ({
      resolvedOptions: () => ({ timeZone: 'America/Chicago' }),
    })) as unknown as typeof Intl.DateTimeFormat);

    render(<Consumer id="page" />);

    expect(requests[0].url).toBe('/api/entitlements');
    expect(requests[0].init.cache).toBe('no-store');
    expect(requests[0].init.headers).toEqual({
      'X-Client-Features': 'consents_v1,conversion@1',
      'X-App-Platform': 'web',
      'x-client-timezone': 'America/Chicago',
    });
    await answer(0, FREE);
  });

  it('refresh() from one consumer updates every mounted consumer', async () => {
    render(
      <>
        <Consumer id="navbar" />
        <Consumer id="page" />
      </>
    );
    await answer(0, FREE);
    const refresh = seen.page.refresh;

    let resolved: EntitlementsResponse | null | undefined;
    act(() => {
      void seen.page.refresh().then((data) => {
        resolved = data;
      });
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // Nobody falls back to "loading" while a refresh runs.
    expect(seen.navbar).toMatchObject({ isLoading: false, isPro: false });

    await answer(1, PRO);

    expect(resolved).toEqual(PRO);
    expect(seen.navbar.isPro).toBe(true);
    expect(seen.page.isPro).toBe(true);
    expect(seen.navbar.entitlements).toBe(seen.page.entitlements);
    // Stable identity: an effect that depends on `refresh` (the /upgrade/success poll) does not restart.
    expect(seen.page.refresh).toBe(refresh);
    expect(seen.navbar.refresh).toBe(refresh);
  });

  it('a failed refresh resolves null and changes nothing', async () => {
    render(<Consumer id="page" />);
    await answer(0, PRO);

    let resolved: EntitlementsResponse | null | undefined;
    act(() => {
      void seen.page.refresh().then((data) => {
        resolved = data;
      });
    });
    await answer(1, null, 500);

    expect(resolved).toBeNull();
    expect(seen.page).toMatchObject({ isPro: true, isLoading: false });
  });

  it('a 401 (the session ended) drops the value for every consumer', async () => {
    render(
      <>
        <Consumer id="navbar" />
        <Consumer id="page" />
      </>
    );
    await answer(0, PRO);
    expect(seen.navbar.isPro).toBe(true);

    let resolved: EntitlementsResponse | null | undefined;
    act(() => {
      void seen.page.refresh().then((data) => {
        resolved = data;
      });
    });
    await answer(1, null, 401);

    expect(resolved).toBeNull();
    for (const id of ['navbar', 'page']) {
      expect(seen[id]).toMatchObject({ entitlements: null, isPro: false, isLoading: false, conversion: null, keepPro: null });
    }
  });

  it('a consumer that mounts later on the same page reads the answer at once, with no request', async () => {
    const view = render(<Consumer id="page" />);
    await answer(0, FREE);

    view.rerender(
      <>
        <Consumer id="page" />
        <Consumer id="drawer" />
      </>
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    // From its very first render.
    expect(history.drawer[0]).toEqual({ entitlements: FREE, isLoading: false });
    expect(seen.drawer.entitlements).toBe(seen.page.entitlements);
  });

  it('a consumer that mounts while the page request is still out waits for that same request', async () => {
    const view = render(<Consumer id="page" />);

    view.rerender(
      <>
        <Consumer id="page" />
        <Consumer id="drawer" />
      </>
    );
    expect(seen.drawer).toMatchObject({ entitlements: null, isLoading: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await answer(0, FREE);
    expect(seen.drawer).toMatchObject({ entitlements: FREE, isLoading: false });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('React strict mode (effects run twice) still makes one request', async () => {
    render(
      <StrictMode>
        <Consumer id="a" />
        <Consumer id="b" />
      </StrictMode>
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await answer(0, FREE);
    expect(seen.a.entitlements).toEqual(FREE);
    expect(seen.b.entitlements).toEqual(FREE);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('tells analytics the plan once per answer, not once per consumer', async () => {
    render(
      <>
        <Consumer id="a" />
        <Consumer id="b" />
        <Consumer id="c" />
      </>
    );
    await answer(0, FREE);
    expect(analyticsMock.setUserProperties).toHaveBeenCalledTimes(1);
    expect(analyticsMock.setUserProperties).toHaveBeenLastCalledWith({ plan: 'free', pro_plan: null });

    act(() => void seen.a.refresh());
    await answer(1, PRO);
    expect(analyticsMock.setUserProperties).toHaveBeenCalledTimes(2);
    expect(analyticsMock.setUserProperties).toHaveBeenLastCalledWith({ plan: 'pro', pro_plan: 'annual' });
  });
});

describe('useEntitlements: a client-side navigation is a new page', () => {
  it("one more request; the new page's consumers wait for it and never see the old answer; a consumer that stayed keeps its value", async () => {
    const view = render(<App page="/dashboard" />);
    await answer(0, FREE);
    expect(seen['page:/dashboard'].entitlements).toEqual(FREE);

    nav.pathname = '/exercise-log';
    view.rerender(<App page="/exercise-log" />);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(seen['page:/exercise-log']).toMatchObject({ entitlements: null, isLoading: true });
    // The layout consumer does not blink: it keeps the last answer until the new one arrives.
    expect(seen.layout).toMatchObject({ entitlements: FREE, isLoading: false });

    await answer(1, PRO);

    expect(seen['page:/exercise-log']).toMatchObject({ isPro: true, isLoading: false });
    expect(seen.layout.isPro).toBe(true);
    // At no render did the new page read the answer of the page before it.
    expect(history['page:/exercise-log'].every((h) => h.entitlements === null || h.entitlements.tier === 'premium')).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('coming back from a page that has no consumer loads again', async () => {
    const view = render(<Consumer id="page" />);
    await answer(0, FREE);
    // The next page reads no entitlements at all, so nothing tells the store about it.
    view.rerender(<main />);
    await act(async () => {});
    view.rerender(<Consumer id="page" />);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await answer(1, PRO);
    expect(seen.page.isPro).toBe(true);
  });

  it('going back to a page loads again (the answer may have changed meanwhile)', async () => {
    const view = render(<App page="/dashboard" />);
    await answer(0, FREE);

    nav.pathname = '/exercise-log';
    view.rerender(<App page="/exercise-log" />);
    await answer(1, FREE);

    nav.pathname = '/dashboard';
    view.rerender(<App page="/dashboard" />);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(seen['page:/dashboard']).toMatchObject({ entitlements: null, isLoading: true });
    await answer(2, PRO);
    expect(seen['page:/dashboard'].isPro).toBe(true);
  });

  it("when the new page's request fails, its consumers get null (fail closed) and stop loading; the one that stayed keeps what it had", async () => {
    const view = render(<App page="/dashboard" />);
    await answer(0, { ...FREE, subscriptionsEnabled: true });

    nav.pathname = '/upgrade';
    view.rerender(<App page="/upgrade" />);
    await answer(1, null, 500);

    expect(seen['page:/upgrade']).toMatchObject({ entitlements: null, isPro: false, isLoading: false, conversion: null, keepPro: null });
    expect(seen.layout).toMatchObject({ entitlements: FREE, isLoading: false });
  });

  it('a request that fails outright ends loading with null', async () => {
    render(<Consumer id="page" />);
    await fail(0);
    expect(seen.page).toMatchObject({ entitlements: null, isPro: false, isLoading: false });

    // A later refresh still works.
    act(() => void seen.page.refresh());
    await answer(1, PRO);
    expect(seen.page).toMatchObject({ isPro: true, isLoading: false });
  });

  it('answers are applied in request order: a slow older answer never replaces a newer one', async () => {
    render(<Consumer id="page" />);
    act(() => void seen.page.refresh());
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await answer(1, PRO); // the refresh, asked second, answers first
    expect(seen.page).toMatchObject({ isPro: true, isLoading: false });

    await answer(0, FREE); // the page's own request arrives late
    expect(seen.page.isPro).toBe(true);
  });

  it('an answer for the page before is not shown to the new page', async () => {
    const view = render(<App page="/dashboard" />);
    nav.pathname = '/exercise-log';
    view.rerender(<App page="/exercise-log" />);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await answer(0, FREE); // the old page's request lands after the navigation
    expect(seen['page:/exercise-log']).toMatchObject({ entitlements: null, isLoading: true });
    expect(seen.layout.entitlements).toEqual(FREE);

    await answer(1, PRO);
    expect(seen['page:/exercise-log']).toMatchObject({ isPro: true, isLoading: false });
  });
});

describe('useEntitlements: scoped to the signed-in user', () => {
  it('sign-out drops the value at once, makes no request, and ignores an answer still on its way', async () => {
    render(<App page="/dashboard" />);
    await answer(0, PRO);
    act(() => void seen.layout.refresh());
    expect(fetchMock).toHaveBeenCalledTimes(2);

    setUser(null);

    expect(seen.layout).toMatchObject({ entitlements: null, isPro: false });
    expect(seen['page:/dashboard']).toMatchObject({ entitlements: null, isPro: false });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await answer(1, PRO); // the previous user's refresh lands after the sign-out
    expect(seen.layout).toMatchObject({ entitlements: null, isPro: false, isLoading: false });
    expect(seen['page:/dashboard'].entitlements).toBeNull();
  });

  it('another account never reads the previous account, and loads its own', async () => {
    render(<App page="/dashboard" />);
    await answer(0, PRO);

    setUser('user-b');

    expect(seen.layout).toMatchObject({ entitlements: null, isPro: false, isLoading: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await answer(1, FREE);
    expect(seen.layout).toMatchObject({ entitlements: FREE, isPro: false, isLoading: false });
    expect(seen['page:/dashboard'].entitlements).toEqual(FREE);
  });

  it('signing in again on the same page loads for the new person', async () => {
    render(<Consumer id="page" />);
    await answer(0, PRO);
    setUser(null);
    expect(seen.page.entitlements).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    setUser('user-b');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await answer(1, FREE);
    expect(seen.page).toMatchObject({ entitlements: FREE, isPro: false });
  });

  it('a new consumer that mounts as another user does not read what is loaded', async () => {
    const view = render(<Consumer id="first" />);
    await answer(0, PRO);
    view.unmount();

    // Nobody was mounted when the account changed.
    (useAuthStore as unknown as { setState: (s: unknown) => void }).setState({ user: { id: 'user-b' } });
    render(<Consumer id="second" />);

    expect(history.second.every((h) => h.entitlements === null)).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await answer(1, FREE);
    expect(seen.second.entitlements).toEqual(FREE);
  });

  it('the user id arriving after the first render costs no second request and hides nothing', async () => {
    (useAuthStore as unknown as { setState: (s: unknown) => void }).setState({ user: null });
    render(<Consumer id="page" />);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    setUser('user-a'); // the auth store finished reading the session
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await answer(0, FREE);
    expect(seen.page).toMatchObject({ entitlements: FREE, isLoading: false });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('the user id arriving after the answer keeps the answer', async () => {
    (useAuthStore as unknown as { setState: (s: unknown) => void }).setState({ user: null });
    render(<Consumer id="page" />);
    await answer(0, FREE);

    setUser('user-a');

    expect(seen.page).toMatchObject({ entitlements: FREE, isLoading: false });
    expect(history.page.slice(-2).every((h) => h.entitlements !== null)).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // And it now belongs to that user: a sign-out drops it.
    setUser(null);
    expect(seen.page.entitlements).toBeNull();
  });
});

describe('useEntitlements: conversion fields are passed through, never made up', () => {
  it('with clientConfig.conversion and proPass.keepPro absent, every consumer sees every feature off', async () => {
    render(
      <>
        <Consumer id="navbar" />
        <Consumer id="page" />
      </>
    );
    await answer(0, FREE);

    for (const id of ['navbar', 'page']) {
      const { conversion, keepPro, entitlements } = seen[id];
      expect(conversion).toBeNull();
      expect(keepPro).toBeNull();
      // How a consumer reads each switch: only a literal value from the server turns one on.
      expect(conversion?.scanMeterSurfaces === 'all').toBe(false);
      expect(conversion?.triggerHeroes === true).toBe(false);
      expect(conversion?.firstMealResult?.enabled === true).toBe(false);
      expect(conversion?.trialComeback === true).toBe(false);
      expect(conversion?.fitzyTile === true).toBe(false);
      expect(conversion?.webFunnel === true).toBe(false);
      // The payload is the server's: no key was added in its place.
      expect(Object.keys(entitlements?.clientConfig ?? {})).toEqual(['mealSharePrompt', 'streakSaveOffer']);
      expect(Object.keys(entitlements?.proPass ?? {})).toEqual(['active']);
    }
  });

  it('they are null while loading and after a failed request', async () => {
    render(<Consumer id="page" />);
    expect(seen.page).toMatchObject({ conversion: null, keepPro: null, isLoading: true });
    await answer(0, null, 500);
    expect(seen.page).toMatchObject({ conversion: null, keepPro: null, isLoading: false });
  });

  it('when the server sends them, consumers get exactly those objects', async () => {
    render(
      <>
        <Consumer id="navbar" />
        <Consumer id="page" />
      </>
    );
    await answer(0, WITH_CONVERSION);

    expect(seen.page.conversion).toEqual(CONVERSION);
    expect(seen.page.conversion).toBe(seen.page.entitlements?.clientConfig?.conversion);
    expect(seen.navbar.conversion).toBe(seen.page.conversion);
    expect(seen.page.keepPro).toEqual(KEEP_PRO);
    expect(seen.page.keepPro).toBe(seen.page.entitlements?.proPass?.keepPro);
  });

  it('a refresh that no longer carries them turns everything off again (kill switch)', async () => {
    render(
      <>
        <Consumer id="navbar" />
        <Consumer id="page" />
      </>
    );
    await answer(0, WITH_CONVERSION);
    expect(seen.navbar.conversion?.triggerHeroes).toBe(true);

    act(() => void seen.page.refresh());
    await answer(1, FREE);

    expect(seen.navbar).toMatchObject({ conversion: null, keepPro: null });
    expect(seen.page).toMatchObject({ conversion: null, keepPro: null });
  });

  it('conversionConfigOf and keepProOf read only what is there', () => {
    expect(conversionConfigOf(null)).toBeNull();
    expect(conversionConfigOf(undefined)).toBeNull();
    expect(conversionConfigOf(FREE)).toBeNull();
    expect(conversionConfigOf({ ...FREE, clientConfig: undefined })).toBeNull();
    expect(conversionConfigOf({ ...FREE, clientConfig: { ...FREE.clientConfig, conversion: 'on' } } as unknown as EntitlementsResponse)).toBeNull();
    expect(conversionConfigOf(WITH_CONVERSION)).toBe(WITH_CONVERSION.clientConfig?.conversion);

    expect(keepProOf(null)).toBeNull();
    expect(keepProOf(FREE)).toBeNull();
    expect(keepProOf({ ...FREE, proPass: undefined })).toBeNull();
    expect(keepProOf(WITH_CONVERSION)).toBe(WITH_CONVERSION.proPass?.keepPro);
    // A window that cannot be read is no window: nothing is repaired on the client.
    expect(keepProOf({ ...FREE, proPass: { active: true, keepPro: { showFrom: 'soon', serverTime: KEEP_PRO.serverTime } } })).toBeNull();
    expect(keepProOf({ ...FREE, proPass: { active: true, keepPro: { showFrom: KEEP_PRO.showFrom } } } as unknown as EntitlementsResponse)).toBeNull();
  });
});

describe('applyFoodScanAllowance', () => {
  const AFTER_SCAN = { ...STARTER, remaining: 2, starterRemaining: 2 };

  it('gives the allowance of a parse response to every mounted consumer, without a request', async () => {
    render(
      <>
        <Consumer id="photo-log" />
        <Consumer id="quick-log" />
      </>
    );
    await answer(0, FREE);

    act(() => applyFoodScanAllowance(AFTER_SCAN));

    for (const id of ['photo-log', 'quick-log']) {
      expect(seen[id].entitlements?.allowances?.foodScans).toEqual(AFTER_SCAN);
      // Only the scan allowance changes.
      expect(seen[id].entitlements?.allowances?.fitzy).toEqual(FITZY);
      expect(seen[id].entitlements?.tier).toBe('free');
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does nothing without an allowance, with one it cannot read, or before anything is loaded', async () => {
    // Nothing loaded: no throw, nothing invented.
    expect(() => applyFoodScanAllowance(AFTER_SCAN)).not.toThrow();
    render(<Consumer id="page" />);
    expect(seen.page.entitlements).toBeNull();
    await answer(0, FREE);

    act(() => {
      applyFoodScanAllowance(undefined);
      applyFoodScanAllowance(null);
      applyFoodScanAllowance({ ...AFTER_SCAN, mode: 'plenty' } as never);
    });
    expect(seen.page.entitlements?.allowances?.foodScans).toEqual(STARTER);
  });

  it('does not add an allowances block the server did not send', async () => {
    render(<Consumer id="page" />);
    const { allowances: _omitted, ...withoutAllowances } = FREE;
    await answer(0, withoutAllowances);

    act(() => applyFoodScanAllowance(AFTER_SCAN));
    expect(seen.page.entitlements && 'allowances' in seen.page.entitlements).toBe(false);
  });

  it('the next answer from the server wins over an applied allowance', async () => {
    render(<Consumer id="page" />);
    await answer(0, FREE);
    act(() => applyFoodScanAllowance(AFTER_SCAN));

    act(() => void seen.page.refresh());
    const fromServer = { ...STARTER, remaining: 1, starterRemaining: 1 };
    await answer(1, { ...FREE, allowances: { foodScans: fromServer, fitzy: FITZY } });
    await waitFor(() => expect(seen.page.entitlements?.allowances?.foodScans).toEqual(fromServer));
  });
});
