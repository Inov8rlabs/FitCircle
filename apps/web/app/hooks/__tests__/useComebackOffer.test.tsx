/**
 * The web's comeback offer hook (docs/CONVERSION_SPRINT_SPEC.md §4.8): asks only when the server
 * says so, one request per page load, read again on focus, in memory only, and never an offer when
 * the endpoint has none or fails. `fetch` is stubbed: nothing leaves the test.
 */
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const nav = vi.hoisted(() => ({ pathname: '/dashboard' }));
vi.mock('next/navigation', () => ({ usePathname: () => nav.pathname }));

vi.mock('@/stores/auth-store', async () => {
  const { create } = await import('zustand');
  return { useAuthStore: create<{ user: { id: string } | null }>(() => ({ user: { id: 'user-a' } })) };
});

vi.mock('@/lib/analytics', () => ({ analytics: { setUserProperties: vi.fn() }, proPlanOf: () => null }));

import type { ComebackOffer, OfferResult } from '@/lib/api/offers-client';
import type { EntitlementsResponse } from '@/lib/types/body-composition';
import { useAuthStore } from '@/stores/auth-store';

import { COMEBACK_FOCUS_REFRESH_GAP_MS, resetComebackOfferStoreForTests, useComebackOffer, type UseComebackOffer } from '../useComebackOffer';
import { resetEntitlementsStoreForTests, useEntitlements } from '../useEntitlements';

const authStore = useAuthStore as unknown as { setState: (s: unknown) => void };

// --- payloads ----------------------------------------------------------------

const conversion = (trialComeback: boolean) => ({
  scanMeterSurfaces: 'all' as const,
  triggerHeroes: true,
  firstMealResult: { enabled: true, waitSeconds: 20 },
  trialComeback,
  fitzyTile: true,
  webFunnel: false,
});
const entitlements = (trialComeback: boolean | null): EntitlementsResponse => ({
  tier: 'free',
  features: {},
  subscriptionsEnabled: true,
  clientConfig: { mealSharePrompt: true, streakSaveOffer: false, ...(trialComeback === null ? {} : { conversion: conversion(trialComeback) }) },
  proPass: { active: false },
});

const OFFER_ID = '6f1c2a0e-3b7d-4c55-9d0a-2f6f8d1c4e11';
const SERVER_NOW = '2027-01-08T15:02:11.000Z';
const READY = {
  id: OFFER_ID,
  kind: 'trial_comeback',
  status: 'ready',
  variant: 'saved_plan',
  offeringId: 'q5_exit_save_2999',
  compareOfferingId: 'q5_annual_3999_7d',
  windowHours: 48,
  openBy: '2027-01-21T14:00:00.000Z',
  openedAt: null,
  expiresAt: null,
  deadlineCopy: false,
  autoPresent: true,
  hero: { kind: 'saved_plan', planName: 'Full Body 3x', weekNumber: 2, nextDayName: 'Day B' },
};
const OPEN = { ...READY, status: 'open', autoPresent: false, openedAt: SERVER_NOW, expiresAt: '2027-01-10T15:02:11.000Z' };

// --- fetch -----------------------------------------------------------------------

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const ok = (data: unknown) => json(200, { success: true, error: null, data });
const refused = (status: number, code: string) => json(status, { success: false, data: null, error: { code, message: 'x' } });

/** What the server answers; tests replace the parts they are about. */
const server: {
  entitlements: () => Response;
  offers: () => Response | Promise<Response>;
  open: () => Response;
  claim: () => Response;
  events: () => Response;
} = {
  entitlements: () => ok(entitlements(true)),
  offers: () => ok({ serverNow: SERVER_NOW, offers: [READY] }),
  open: () => ok({ ...OPEN, serverNow: SERVER_NOW }),
  claim: () => ok({ ok: true, expiresAt: OPEN.expiresAt, serverNow: SERVER_NOW }),
  events: () => new Response(null, { status: 204 }),
};
const DEFAULTS = { ...server };

const fetchMock = vi.fn((url: string, _init?: RequestInit): Promise<Response> => {
  if (url === '/api/entitlements') return Promise.resolve(server.entitlements());
  if (url.startsWith('/api/mobile/offers') && !url.includes(`/${OFFER_ID}/`)) return Promise.resolve(server.offers());
  if (url.endsWith('/open')) return Promise.resolve(server.open());
  if (url.endsWith('/claim')) return Promise.resolve(server.claim());
  if (url.endsWith('/events')) return Promise.resolve(server.events());
  return Promise.reject(new Error(`unexpected request ${url}`));
});

const calls = (prefix: string) => fetchMock.mock.calls.filter(([url]) => url.startsWith(prefix));
const offerListCalls = () => calls('/api/mobile/offers').filter(([url]) => !url.includes(`/${OFFER_ID}/`));

/** Lets every pending answer be applied. */
const settle = () =>
  act(async () => {
    for (let i = 0; i < 6; i += 1) await new Promise((r) => setTimeout(r, 0));
  });

// --- storage: record every write ---------------------------------------------------

function recordingStorage() {
  return { getItem: vi.fn(() => null), setItem: vi.fn(), removeItem: vi.fn(), clear: vi.fn(), key: vi.fn(() => null), length: 0 };
}
let local = recordingStorage();
let session = recordingStorage();

// --- consumers -----------------------------------------------------------------------

const seen: Record<string, UseComebackOffer> = {};
const history: Record<string, Array<ComebackOffer | null>> = {};
function Consumer({ id }: { id: string }) {
  const value = useComebackOffer();
  seen[id] = value;
  (history[id] ??= []).push(value.offer);
  return null;
}
let refreshEntitlements: (() => Promise<unknown>) | null = null;
function EntitlementsProbe() {
  refreshEntitlements = useEntitlements().refresh;
  return null;
}

beforeEach(() => {
  resetEntitlementsStoreForTests();
  resetComebackOfferStoreForTests();
  Object.assign(server, DEFAULTS);
  nav.pathname = '/dashboard';
  for (const key of Object.keys(seen)) delete seen[key];
  for (const key of Object.keys(history)) delete history[key];
  fetchMock.mockClear();
  local = recordingStorage();
  session = recordingStorage();
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('localStorage', local);
  vi.stubGlobal('sessionStorage', session);
  authStore.setState({ user: { id: 'user-a' } });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('useComebackOffer: asks only when the server says so', () => {
  it('with clientConfig.conversion absent: no request, no offer', async () => {
    server.entitlements = () => ok(entitlements(null));
    render(<Consumer id="banner" />);
    expect(seen.banner).toMatchObject({ offer: null, loading: true });

    await settle();

    expect(seen.banner).toMatchObject({ offer: null, loading: false });
    expect(calls('/api/mobile/offers')).toHaveLength(0);
  });

  it('with trialComeback false: no request, no offer', async () => {
    server.entitlements = () => ok(entitlements(false));
    render(<Consumer id="banner" />);
    await settle();

    expect(seen.banner).toMatchObject({ offer: null, loading: false });
    expect(calls('/api/mobile/offers')).toHaveLength(0);
  });

  it('when entitlements cannot be read: no request, no offer', async () => {
    server.entitlements = () => json(500, { success: false, data: null, error: { code: 'X' } });
    render(<Consumer id="banner" />);
    await settle();

    expect(seen.banner).toMatchObject({ offer: null, loading: false });
    expect(calls('/api/mobile/offers')).toHaveLength(0);
  });

  it('with trialComeback true: one request for every consumer on the page, as the web', async () => {
    render(
      <>
        <Consumer id="banner" />
        <Consumer id="upgrade" />
      </>
    );
    await settle();

    expect(offerListCalls()).toHaveLength(1);
    const [url, init] = offerListCalls()[0] as [string, RequestInit & { headers: Record<string, string> }];
    expect(url).toBe('/api/mobile/offers'); // the page's own read may create the offer row: no peek
    expect(init.method).toBe('GET');
    expect(init.credentials).toBe('include');
    expect(init.headers['X-App-Platform']).toBe('web');
    expect(init.headers['X-Client-Features']).toBe('consents_v1,conversion@1');
    expect(calls('/api/entitlements')).toHaveLength(1);

    for (const id of ['banner', 'upgrade']) {
      expect(seen[id].loading).toBe(false);
      expect(seen[id].offer).toMatchObject({ id: OFFER_ID, status: 'ready', variant: 'saved_plan', deadlineCopy: false });
      expect(seen[id].offer?.hero).toEqual({ kind: 'saved_plan', planName: 'Full Body 3x', weekNumber: 2, nextDayName: 'Day B' });
    }
    expect(seen.banner.offer).toBe(seen.upgrade.offer);
  });
});

describe('useComebackOffer: no offer when the endpoint has none or fails', () => {
  it.each([
    ['offers []', () => ok({ serverNow: SERVER_NOW, offers: [] })],
    ['404 (endpoint not deployed, or no capability)', () => new Response('<html></html>', { status: 404 })],
    ['500', () => refused(500, 'INTERNAL_SERVER_ERROR')],
    ['401', () => refused(401, 'UNAUTHORIZED')],
    ['a body that is not the contract', () => ok({ offers: [READY] })],
    ['an offer of another kind', () => ok({ serverNow: SERVER_NOW, offers: [{ ...READY, kind: 'winback' }] })],
    ['an offer that is no longer live', () => ok({ serverNow: SERVER_NOW, offers: [{ ...READY, status: 'expired' }] })],
    ['an open offer already past its end on the server clock', () => ok({ serverNow: '2027-01-10T15:02:11.000Z', offers: [OPEN] })],
    ['a ready offer already past openBy on the server clock', () => ok({ serverNow: '2027-01-21T14:00:00.000Z', offers: [READY] })],
  ])('%s', async (_name, answer) => {
    server.offers = answer;
    render(<Consumer id="banner" />);
    await settle();

    expect(seen.banner).toMatchObject({ offer: null, loading: false });
    expect(history.banner.every((o) => o === null)).toBe(true);
    expect(offerListCalls()).toHaveLength(1);
  });

  it('no answer at all', async () => {
    server.offers = () => Promise.reject(new TypeError('Failed to fetch'));
    render(<Consumer id="banner" />);
    await settle();

    expect(seen.banner).toMatchObject({ offer: null, loading: false });
  });

  it('actions without an offer make no request and answer not_found', async () => {
    server.offers = () => ok({ serverNow: SERVER_NOW, offers: [] });
    render(<Consumer id="banner" />);
    await settle();
    const before = fetchMock.mock.calls.length;

    const none = { ok: false, reason: 'not_found', status: 0, code: null };
    await expect(seen.banner.open('dashboard_banner')).resolves.toEqual(none);
    await expect(seen.banner.claim()).resolves.toEqual(none);
    await expect(seen.banner.report({ event: 'viewed' })).resolves.toEqual(none);
    expect(seen.banner.serverNow()).toBeNull();
    expect(fetchMock.mock.calls.length).toBe(before);
  });
});

describe('useComebackOffer: held in memory only', () => {
  it('writes nothing to localStorage, sessionStorage or cookies, through a full offer flow', async () => {
    const cookieBefore = document.cookie;
    const view = render(<Consumer id="upgrade" />);
    await settle();
    expect(seen.upgrade.offer?.id).toBe(OFFER_ID);

    await act(async () => {
      await seen.upgrade.open('upgrade_page');
      await seen.upgrade.report({ event: 'viewed', surface: 'upgrade_page' });
      await seen.upgrade.claim();
      await seen.upgrade.refresh();
    });
    act(() => void window.dispatchEvent(new Event('focus')));
    await settle();
    view.unmount();

    for (const storage of [local, session]) {
      expect(storage.setItem).not.toHaveBeenCalled();
      expect(storage.removeItem).not.toHaveBeenCalled();
      expect(storage.clear).not.toHaveBeenCalled();
    }
    expect(document.cookie).toBe(cookieBefore);
  });

  it('a new page load starts with nothing: the offer is read again, not restored', async () => {
    const view = render(<Consumer id="banner" />);
    await settle();
    expect(seen.banner.offer?.id).toBe(OFFER_ID);
    view.unmount();

    // What a full page load does to module state.
    resetEntitlementsStoreForTests();
    resetComebackOfferStoreForTests();
    server.offers = () => ok({ serverNow: SERVER_NOW, offers: [] });
    render(<Consumer id="again" />);
    await settle();

    expect(history.again.every((o) => o === null)).toBe(true);
    for (const storage of [local, session]) expect(storage.getItem).not.toHaveBeenCalled();
  });
});

describe('useComebackOffer: one request per page, again on focus', () => {
  it('a client-side navigation reads the offer once more', async () => {
    const view = render(<Consumer key="/dashboard" id="dashboard" />);
    await settle();
    expect(offerListCalls()).toHaveLength(1);

    nav.pathname = '/upgrade';
    server.offers = () => ok({ serverNow: SERVER_NOW, offers: [OPEN] });
    view.rerender(<Consumer key="/upgrade" id="upgrade" />);
    await settle();

    expect(offerListCalls()).toHaveLength(2);
    expect(seen.upgrade.offer).toMatchObject({ status: 'open', expiresAt: OPEN.expiresAt });
    // The new page never showed the answer of the page before it.
    expect(history.upgrade.every((o) => o === null || o.status === 'open')).toBe(true);
  });

  it('coming back to the tab reads again, without creating anything (peek), once for both events', async () => {
    render(
      <>
        <Consumer id="banner" />
        <Consumer id="upgrade" />
      </>
    );
    await settle();
    expect(offerListCalls()).toHaveLength(1);

    server.offers = () => ok({ serverNow: SERVER_NOW, offers: [OPEN] });
    act(() => {
      window.dispatchEvent(new Event('focus'));
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await settle();

    expect(offerListCalls()).toHaveLength(2);
    expect(offerListCalls()[1][0]).toBe('/api/mobile/offers?peek=1');
    expect(seen.banner.offer?.status).toBe('open');
    expect(seen.upgrade.offer?.status).toBe('open');
  });

  it('focus events in quick succession make one request; a later return makes another', async () => {
    const clock = vi.spyOn(performance, 'now');
    clock.mockReturnValue(1_000_000);
    render(<Consumer id="banner" />);
    await settle();

    act(() => void window.dispatchEvent(new Event('focus')));
    await settle();
    clock.mockReturnValue(1_000_000 + COMEBACK_FOCUS_REFRESH_GAP_MS - 1);
    act(() => void window.dispatchEvent(new Event('focus')));
    await settle();
    expect(offerListCalls()).toHaveLength(2);

    clock.mockReturnValue(1_000_000 + COMEBACK_FOCUS_REFRESH_GAP_MS);
    act(() => void window.dispatchEvent(new Event('focus')));
    await settle();
    expect(offerListCalls()).toHaveLength(3);
  });

  it('a hidden tab does not read', async () => {
    render(<Consumer id="banner" />);
    await settle();

    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    act(() => void document.dispatchEvent(new Event('visibilitychange')));
    await settle();
    expect(offerListCalls()).toHaveLength(1);

    visibility.mockReturnValue('visible');
    act(() => void document.dispatchEvent(new Event('visibilitychange')));
    await settle();
    expect(offerListCalls()).toHaveLength(2);
  });

  it('an offer that is gone on the next read is gone on screen; so is one whose read fails', async () => {
    render(<Consumer id="banner" />);
    await settle();
    expect(seen.banner.offer?.id).toBe(OFFER_ID);

    server.offers = () => ok({ serverNow: SERVER_NOW, offers: [] });
    await act(async () => {
      await expect(seen.banner.refresh()).resolves.toBeNull();
    });
    expect(seen.banner.offer).toBeNull();

    server.offers = () => ok({ serverNow: SERVER_NOW, offers: [READY] });
    await act(async () => {
      await expect(seen.banner.refresh()).resolves.toMatchObject({ id: OFFER_ID });
    });
    expect(seen.banner.offer?.id).toBe(OFFER_ID);

    server.offers = () => refused(500, 'INTERNAL_SERVER_ERROR');
    await act(async () => {
      await seen.banner.refresh({ peek: true });
    });
    expect(offerListCalls().at(-1)?.[0]).toBe('/api/mobile/offers?peek=1');
    expect(seen.banner.offer).toBeNull();
  });

  it('no listener is left behind, and none is added while the switch is off', async () => {
    const add = vi.spyOn(window, 'addEventListener');
    const remove = vi.spyOn(window, 'removeEventListener');
    const focusAdds = () => add.mock.calls.filter(([type]) => type === 'focus').length;
    const focusRemoves = () => remove.mock.calls.filter(([type]) => type === 'focus').length;

    const view = render(
      <>
        <Consumer id="banner" />
        <Consumer id="upgrade" />
      </>
    );
    await settle();
    expect(focusAdds()).toBe(1); // one pair of listeners for the page, not one per consumer
    view.unmount();
    expect(focusRemoves()).toBe(1);

    act(() => void window.dispatchEvent(new Event('focus')));
    await settle();
    expect(offerListCalls()).toHaveLength(1);

    resetEntitlementsStoreForTests();
    resetComebackOfferStoreForTests();
    server.entitlements = () => ok(entitlements(false));
    render(<Consumer id="off" />);
    await settle();
    expect(focusAdds()).toBe(1);
  });
});

describe('useComebackOffer: open, claim, report', () => {
  it('open stamps the window and every consumer gets the stamped offer', async () => {
    render(
      <>
        <Consumer id="banner" />
        <Consumer id="upgrade" />
      </>
    );
    await settle();

    let result: OfferResult<unknown> | undefined;
    await act(async () => {
      result = await seen.upgrade.open('upgrade_page');
    });

    const [url, init] = calls(`/api/mobile/offers/${OFFER_ID}/open`)[0] as [string, RequestInit];
    expect(url).toBe(`/api/mobile/offers/${OFFER_ID}/open`);
    expect(JSON.parse(init.body as string)).toEqual({ surface: 'upgrade_page' });
    expect(result?.ok).toBe(true);
    for (const id of ['banner', 'upgrade']) {
      expect(seen[id].offer).toMatchObject({ status: 'open', openedAt: SERVER_NOW, expiresAt: OPEN.expiresAt });
    }
    // No second list request was needed for that.
    expect(offerListCalls()).toHaveLength(1);
  });

  it.each([
    [404, 'OFFER_NOT_FOUND', 'not_found'],
    [410, 'OFFER_EXPIRED', 'expired'],
    [409, 'ALREADY_PRO', 'already_pro'],
    [403, 'OFFER_UNAVAILABLE', 'unavailable'],
  ] as const)('%i %s from open, claim and report is a typed result, never an exception', async (status, code, reason) => {
    server.open = () => refused(status, code);
    server.claim = () => refused(status, code);
    server.events = () => refused(status, code);
    render(<Consumer id="upgrade" />);
    await settle();

    const expected = { ok: false, reason, status, code };
    await act(async () => {
      await expect(seen.upgrade.open('upgrade_page')).resolves.toEqual(expected);
      await expect(seen.upgrade.claim()).resolves.toEqual(expected);
      await expect(seen.upgrade.report({ event: 'dismissed', surface: 'upgrade_page' })).resolves.toEqual(expected);
    });
    // The refusal is the caller's to show ("This offer has ended"); the held offer changes on the next read.
    expect(seen.upgrade.offer?.id).toBe(OFFER_ID);
  });

  it('a dropped connection during claim is a typed result too', async () => {
    server.claim = () => {
      throw new TypeError('Failed to fetch');
    };
    render(<Consumer id="upgrade" />);
    await settle();

    await act(async () => {
      await expect(seen.upgrade.claim()).resolves.toEqual({ ok: false, reason: 'network', status: 0, code: null });
    });
  });

  it('claim and report send the bodies of the contract', async () => {
    render(<Consumer id="upgrade" />);
    await settle();

    await act(async () => {
      await expect(seen.upgrade.claim()).resolves.toEqual({ ok: true, data: { expiresAt: OPEN.expiresAt, serverNow: SERVER_NOW } });
      await expect(seen.upgrade.report({ event: 'unavailable', reason: 'not_cheaper', surface: 'upgrade_page' })).resolves.toEqual({ ok: true, data: null });
    });

    expect(JSON.parse(calls(`/api/mobile/offers/${OFFER_ID}/claim`)[0][1]?.body as string)).toEqual({ platform: 'web' });
    expect(JSON.parse(calls(`/api/mobile/offers/${OFFER_ID}/events`)[0][1]?.body as string)).toEqual({
      event: 'unavailable',
      surface: 'upgrade_page',
      reason: 'not_cheaper',
    });
  });

  it('serverNow runs on the server clock plus the time since the read, whatever the device clock says', async () => {
    const clock = vi.spyOn(performance, 'now');
    clock.mockReturnValue(5000);
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2031-06-01T00:00:00.000Z')); // a wrong device clock
    render(<Consumer id="upgrade" />);
    await settle();

    expect(seen.upgrade.serverNow()).toBe(Date.parse(SERVER_NOW));
    clock.mockReturnValue(5000 + 90_000);
    expect(seen.upgrade.serverNow()).toBe(Date.parse(SERVER_NOW) + 90_000);
  });
});

describe('useComebackOffer: kill switch and account changes', () => {
  it('when a refresh of entitlements turns trialComeback off, the offer goes for every consumer', async () => {
    render(
      <>
        <EntitlementsProbe />
        <Consumer id="banner" />
        <Consumer id="upgrade" />
      </>
    );
    await settle();
    expect(seen.banner.offer?.id).toBe(OFFER_ID);

    server.entitlements = () => ok(entitlements(null)); // the master was turned off
    await act(async () => {
      await refreshEntitlements?.();
    });
    await settle();

    expect(seen.banner).toMatchObject({ offer: null, loading: false });
    expect(seen.upgrade).toMatchObject({ offer: null, loading: false });
    await expect(seen.banner.refresh()).resolves.toBeNull();
    expect(offerListCalls()).toHaveLength(1);
  });

  it('sign-out drops the offer at once', async () => {
    render(<Consumer id="banner" />);
    await settle();
    expect(seen.banner.offer?.id).toBe(OFFER_ID);

    act(() => authStore.setState({ user: null }));

    expect(seen.banner.offer).toBeNull();
    await settle();
    expect(seen.banner.offer).toBeNull();
  });

  it("another account never sees the previous account's offer", async () => {
    render(<Consumer id="banner" />);
    await settle();
    expect(seen.banner.offer?.id).toBe(OFFER_ID);
    const renders = history.banner.length;

    server.offers = () => ok({ serverNow: SERVER_NOW, offers: [] });
    act(() => authStore.setState({ user: { id: 'user-b' } }));
    await settle();

    expect(history.banner.slice(renders).every((o) => o === null)).toBe(true);
    expect(seen.banner).toMatchObject({ offer: null, loading: false });
    expect(calls('/api/entitlements')).toHaveLength(2);
    expect(offerListCalls()).toHaveLength(2);
  });
});
