/**
 * Web client of the comeback offer endpoints (docs/CONVERSION_SPRINT_SPEC.md §4.3). The endpoints
 * are built against the same section; here `fetch` is stubbed and the request shapes, the parsing
 * and the typed results are pinned. Nothing leaves the test.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ComebackOfferSurface as AnalyticsSurface, ComebackOfferVariant as AnalyticsVariant } from '@/lib/analytics';
import {
  OFFER_CLAIM_TIMEOUT_MS,
  OFFERS_TIMEOUT_MS,
  comebackOfferDeadline,
  comebackOfferEnded,
  offersClient,
  parseComebackOffer,
  type ComebackOffer,
  type ComebackOfferSurface,
  type ComebackOfferUnavailableReason,
  type ComebackOfferVariant,
} from '@/lib/api/offers-client';
import { offersCapable } from '@/lib/conversion/client-feature';

// The wire vocabulary and the tracking plan's enums are the same words (spec §4.3, §10).
const _surfaceToAnalytics: AnalyticsSurface = 'card' as ComebackOfferSurface;
const _surfaceFromAnalytics: ComebackOfferSurface = 'card' as AnalyticsSurface;
const _variantToAnalytics: AnalyticsVariant = 'generic' as ComebackOfferVariant;
const _variantFromAnalytics: ComebackOfferVariant = 'generic' as AnalyticsVariant;
void [_surfaceToAnalytics, _surfaceFromAnalytics, _variantToAnalytics, _variantFromAnalytics];

const OFFER_ID = '6f1c2a0e-3b7d-4c55-9d0a-2f6f8d1c4e11';
const SERVER_NOW = '2027-01-08T15:02:11.000Z';

/** The offer of the spec's example response (§4.3). */
const WIRE_READY = {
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
const WIRE_OPEN = { ...WIRE_READY, status: 'open', autoPresent: false, openedAt: SERVER_NOW, expiresAt: '2027-01-10T15:02:11.000Z' };

const PARSED_READY: ComebackOffer = {
  id: OFFER_ID,
  kind: 'trial_comeback',
  status: 'ready',
  variant: 'saved_plan',
  hero: { kind: 'saved_plan', planName: 'Full Body 3x', weekNumber: 2, nextDayName: 'Day B' },
  windowHours: 48,
  openBy: '2027-01-21T14:00:00.000Z',
  openedAt: null,
  expiresAt: null,
  deadlineCopy: false,
  autoPresent: true,
  platformHold: false,
};

const fetchMock = vi.fn();
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const ok = (data: unknown) => json(200, { success: true, error: null, data });
const refused = (status: number, code: string) => json(status, { success: false, data: null, error: { code, message: 'x' } });

type SentInit = RequestInit & { headers: Record<string, string> };
const sent = (): { url: string; init: SentInit } => {
  const [url, init] = fetchMock.mock.calls.at(-1) as [string, SentInit];
  return { url, init };
};

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('offersClient: requests', () => {
  it('list: GET /api/mobile/offers with the web headers and the session cookie', async () => {
    fetchMock.mockResolvedValue(ok({ serverNow: SERVER_NOW, offers: [WIRE_READY] }));

    const res = await offersClient.list();

    const { url, init } = sent();
    expect(url).toBe('/api/mobile/offers');
    expect(init.method).toBe('GET');
    expect(init.body).toBeUndefined();
    expect(init.credentials).toBe('include');
    expect(init.cache).toBe('no-store');
    expect(init.headers['X-App-Platform']).toBe('web');
    expect(init.headers['X-Client-Features']).toBe('consents_v1,conversion@1');
    expect(init.headers['X-Client-Features']).not.toContain('paywall_exit_save');
    expect('Content-Type' in init.headers).toBe(false);
    // The call shape that makes the web offer-capable on the server (spec §3.1).
    expect(offersCapable({ headers: new Headers(init.headers) })).toBe(true);
    expect(res).toEqual({ ok: true, data: { serverNow: SERVER_NOW, offers: [PARSED_READY] } });
  });

  it('list with peek: ?peek=1', async () => {
    fetchMock.mockResolvedValue(ok({ serverNow: SERVER_NOW, offers: [] }));

    expect(await offersClient.list({ peek: true })).toEqual({ ok: true, data: { serverNow: SERVER_NOW, offers: [] } });
    expect(sent().url).toBe('/api/mobile/offers?peek=1');
    expect(sent().init.method).toBe('GET');
  });

  it.each(['card', 'push', 'auto', 'workouts', 'upgrade_page', 'dashboard_banner'] as const)('open: body is exactly { surface: "%s" }', async (surface) => {
    fetchMock.mockResolvedValue(ok({ ...WIRE_OPEN, serverNow: SERVER_NOW }));

    const res = await offersClient.open(OFFER_ID, surface);

    const { url, init } = sent();
    expect(url).toBe(`/api/mobile/offers/${OFFER_ID}/open`);
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual({ surface });
    expect(init.headers['Content-Type']).toBe('application/json');
    expect(init.headers['X-App-Platform']).toBe('web');
    expect(init.credentials).toBe('include');
    expect(res.ok && res.data.offer.status).toBe('open');
    expect(res.ok && res.data.offer.expiresAt).toBe('2027-01-10T15:02:11.000Z');
    expect(res.ok && res.data.serverNow).toBe(SERVER_NOW);
  });

  it('open: also reads an answer that nests the offer under "offer"', async () => {
    fetchMock.mockResolvedValue(ok({ offer: WIRE_OPEN, serverNow: SERVER_NOW }));

    const res = await offersClient.open(OFFER_ID, 'upgrade_page');
    expect(res.ok && res.data.offer.id).toBe(OFFER_ID);
    expect(res.ok && res.data.serverNow).toBe(SERVER_NOW);
  });

  it('claim: body is exactly { platform: "web" }', async () => {
    fetchMock.mockResolvedValue(ok({ ok: true, expiresAt: '2027-01-10T15:02:11.000Z', serverNow: SERVER_NOW }));

    const res = await offersClient.claim(OFFER_ID);

    const { url, init } = sent();
    expect(url).toBe(`/api/mobile/offers/${OFFER_ID}/claim`);
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual({ platform: 'web' });
    expect(res).toEqual({ ok: true, data: { expiresAt: '2027-01-10T15:02:11.000Z', serverNow: SERVER_NOW } });
  });

  it('events: viewed and dismissed carry the event and the surface only', async () => {
    fetchMock.mockImplementation(() => Promise.resolve(new Response(null, { status: 204 })));

    expect(await offersClient.event(OFFER_ID, { event: 'viewed', surface: 'dashboard_banner' })).toEqual({ ok: true, data: null });
    expect(sent().url).toBe(`/api/mobile/offers/${OFFER_ID}/events`);
    expect(sent().init.method).toBe('POST');
    expect(JSON.parse(sent().init.body as string)).toEqual({ event: 'viewed', surface: 'dashboard_banner' });

    await offersClient.event(OFFER_ID, { event: 'dismissed' });
    expect(JSON.parse(sent().init.body as string)).toEqual({ event: 'dismissed' });
  });

  it.each([
    'offering_missing',
    'not_cheaper',
    'currency_mismatch',
    'store_unavailable',
    'offline',
    'purchases_not_allowed',
  ] as ComebackOfferUnavailableReason[])('events: unavailable carries the reason "%s"', async (reason) => {
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }));

    await offersClient.event(OFFER_ID, { event: 'unavailable', reason, surface: 'upgrade_page' });
    expect(JSON.parse(sent().init.body as string)).toEqual({ event: 'unavailable', surface: 'upgrade_page', reason });

    await offersClient.event(OFFER_ID, { event: 'unavailable', reason });
    expect(JSON.parse(sent().init.body as string)).toEqual({ event: 'unavailable', reason });
  });

  it('a reason never travels with another event', async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }));

    // A caller that gets past the types still cannot send it.
    await offersClient.event(OFFER_ID, { event: 'viewed', reason: 'offline' } as never);
    expect(JSON.parse(sent().init.body as string)).toEqual({ event: 'viewed' });
  });

  it('the id is escaped in the path', async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }));

    await offersClient.event('a b/c', { event: 'viewed' });
    expect(sent().url).toBe('/api/mobile/offers/a%20b%2Fc/events');
  });
});

describe('offersClient: refusals are values, never exceptions', () => {
  const calls = {
    open: () => offersClient.open(OFFER_ID, 'upgrade_page'),
    claim: () => offersClient.claim(OFFER_ID),
    events: () => offersClient.event(OFFER_ID, { event: 'viewed' }),
  };

  it.each([
    [404, 'OFFER_NOT_FOUND', 'not_found'],
    [410, 'OFFER_EXPIRED', 'expired'],
    [409, 'ALREADY_PRO', 'already_pro'],
    [403, 'OFFER_UNAVAILABLE', 'unavailable'],
  ] as const)('%i %s is the typed result "%s" on open, claim and events', async (status, code, reason) => {
    for (const call of Object.values(calls)) {
      fetchMock.mockResolvedValueOnce(refused(status, code));
      await expect(call()).resolves.toEqual({ ok: false, reason, status, code });
    }
  });

  it('the status decides when the body has no known code (a 404 page, a bare 410)', async () => {
    fetchMock.mockResolvedValueOnce(new Response('<html>not found</html>', { status: 404 }));
    await expect(offersClient.list()).resolves.toEqual({ ok: false, reason: 'not_found', status: 404, code: null });

    fetchMock.mockResolvedValueOnce(new Response('', { status: 410 }));
    await expect(calls.claim()).resolves.toEqual({ ok: false, reason: 'expired', status: 410, code: null });

    fetchMock.mockResolvedValueOnce(refused(409, 'SOMETHING_ELSE'));
    await expect(calls.claim()).resolves.toEqual({ ok: false, reason: 'already_pro', status: 409, code: 'SOMETHING_ELSE' });

    fetchMock.mockResolvedValueOnce(refused(403, 'FORBIDDEN'));
    await expect(calls.open()).resolves.toEqual({ ok: false, reason: 'unavailable', status: 403, code: 'FORBIDDEN' });
  });

  it('5xx, 401 and a refusal inside a 200 are "error"', async () => {
    fetchMock.mockResolvedValueOnce(refused(500, 'INTERNAL_SERVER_ERROR'));
    await expect(calls.claim()).resolves.toEqual({ ok: false, reason: 'error', status: 500, code: 'INTERNAL_SERVER_ERROR' });

    fetchMock.mockResolvedValueOnce(refused(401, 'UNAUTHORIZED'));
    await expect(offersClient.list()).resolves.toEqual({ ok: false, reason: 'error', status: 401, code: 'UNAUTHORIZED' });

    fetchMock.mockResolvedValueOnce(json(200, { success: false, data: null, error: { code: 'OFFER_EXPIRED' } }));
    await expect(calls.open()).resolves.toEqual({ ok: false, reason: 'expired', status: 200, code: 'OFFER_EXPIRED' });

    fetchMock.mockResolvedValueOnce(json(200, { success: false, data: null, error: null }));
    await expect(calls.open()).resolves.toEqual({ ok: false, reason: 'error', status: 200, code: null });
  });

  it('no answer at all is "network"', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));

    await expect(offersClient.list()).resolves.toEqual({ ok: false, reason: 'network', status: 0, code: null });
    for (const call of Object.values(calls)) {
      await expect(call()).resolves.toEqual({ ok: false, reason: 'network', status: 0, code: null });
    }
  });

  it('an answer that is not the contract is "error", not a guess', async () => {
    const malformed = { ok: false, reason: 'error', status: 200, code: null };

    fetchMock.mockResolvedValueOnce(ok({ offers: [WIRE_READY] })); // no serverNow
    await expect(offersClient.list()).resolves.toEqual(malformed);
    fetchMock.mockResolvedValueOnce(ok({ serverNow: SERVER_NOW })); // no offers array
    await expect(offersClient.list()).resolves.toEqual(malformed);
    fetchMock.mockResolvedValueOnce(new Response('not json', { status: 200 }));
    await expect(offersClient.list()).resolves.toEqual(malformed);

    fetchMock.mockResolvedValueOnce(ok({ ...WIRE_OPEN, status: 'expired', serverNow: SERVER_NOW }));
    await expect(calls.open()).resolves.toEqual(malformed);
    fetchMock.mockResolvedValueOnce(ok({ ...WIRE_OPEN })); // no serverNow
    await expect(calls.open()).resolves.toEqual(malformed);

    fetchMock.mockResolvedValueOnce(ok({ expiresAt: '2027-01-10T15:02:11.000Z', serverNow: SERVER_NOW })); // no ok: true
    await expect(calls.claim()).resolves.toEqual(malformed);
  });

  it('the claim gives up after its short limit; the other calls after the longer one', async () => {
    vi.useFakeTimers();
    // Never answers; rejects only when the client aborts.
    fetchMock.mockImplementation(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')));
        })
    );

    const claim = offersClient.claim(OFFER_ID);
    await vi.advanceTimersByTimeAsync(OFFER_CLAIM_TIMEOUT_MS - 1);
    expect((fetchMock.mock.calls[0][1] as RequestInit).signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(claim).resolves.toEqual({ ok: false, reason: 'network', status: 0, code: null });

    const list = offersClient.list();
    await vi.advanceTimersByTimeAsync(OFFERS_TIMEOUT_MS - 1);
    expect((fetchMock.mock.calls[1][1] as RequestInit).signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(list).resolves.toEqual({ ok: false, reason: 'network', status: 0, code: null });

    expect(OFFER_CLAIM_TIMEOUT_MS).toBe(3000);
  });
});

describe('parseComebackOffer', () => {
  it('reads the three variants', () => {
    expect(parseComebackOffer(WIRE_READY)).toEqual(PARSED_READY);

    const activity = parseComebackOffer({ ...WIRE_READY, variant: 'trial_activity', hero: { kind: 'trial_activity', mealsLogged: 9 } });
    expect(activity?.variant).toBe('trial_activity');
    // A count the server left out (zero) stays out: it is null, never 0.
    expect(activity?.hero).toEqual({ kind: 'trial_activity', mealsLogged: 9, workoutsCompleted: null });

    const generic = parseComebackOffer({ ...WIRE_READY, variant: 'generic', hero: undefined });
    expect(generic?.variant).toBe('generic');
    expect(generic?.hero).toBeNull();
  });

  it('serves an offer whose hero cannot be read as generic, and fills nothing in', () => {
    const cases = [
      { variant: 'saved_plan', hero: undefined },
      { variant: 'saved_plan', hero: { kind: 'saved_plan', planName: '  ', weekNumber: 2 } },
      { variant: 'saved_plan', hero: { kind: 'saved_plan', planName: 'Full Body 3x', weekNumber: 0 } },
      { variant: 'saved_plan', hero: { kind: 'saved_plan', planName: 'Full Body 3x', weekNumber: '2' } },
      { variant: 'trial_activity', hero: { kind: 'trial_activity' } },
      { variant: 'trial_activity', hero: { kind: 'trial_activity', mealsLogged: 0, workoutsCompleted: 0 } },
      { variant: 'something_new', hero: { kind: 'something_new', planName: 'Full Body 3x', weekNumber: 2 } },
    ];
    for (const c of cases) {
      const offer = parseComebackOffer({ ...WIRE_READY, ...c });
      expect(offer?.variant, JSON.stringify(c)).toBe('generic');
      expect(offer?.hero, JSON.stringify(c)).toBeNull();
    }
    // A saved plan without a next day keeps its hero; the day name is simply absent.
    expect(parseComebackOffer({ ...WIRE_READY, hero: { kind: 'saved_plan', planName: 'Full Body 3x', weekNumber: 2 } })?.hero).toEqual({
      kind: 'saved_plan',
      planName: 'Full Body 3x',
      weekNumber: 2,
      nextDayName: null,
    });
  });

  it('drops what is not a live trial_comeback offer', () => {
    expect(parseComebackOffer(null)).toBeNull();
    expect(parseComebackOffer('x')).toBeNull();
    expect(parseComebackOffer([])).toBeNull();
    expect(parseComebackOffer({ ...WIRE_READY, id: '' })).toBeNull();
    expect(parseComebackOffer({ ...WIRE_READY, kind: 'winback' })).toBeNull();
    for (const status of ['redeemed', 'expired', 'void', undefined]) {
      expect(parseComebackOffer({ ...WIRE_READY, status })).toBeNull();
    }
    // An open offer always has its end time.
    expect(parseComebackOffer({ ...WIRE_OPEN, expiresAt: null })).toBeNull();
    expect(parseComebackOffer({ ...WIRE_OPEN, expiresAt: 'soon' })).toBeNull();
  });

  it('reads the flags strictly: only a literal true turns one on', () => {
    const offer = parseComebackOffer({ ...WIRE_OPEN, deadlineCopy: 'true', autoPresent: 1, platformHold: 'yes' });
    expect(offer).toMatchObject({ deadlineCopy: false, autoPresent: false, platformHold: false });

    const on = parseComebackOffer({ ...WIRE_OPEN, deadlineCopy: true, platformHold: true });
    expect(on).toMatchObject({ deadlineCopy: true, platformHold: true });
  });

  it('does not carry the RevenueCat offering ids (the web ignores them) or any amount', () => {
    const offer = parseComebackOffer({ ...WIRE_READY, price: '$29.99', percentOff: 25 });
    expect(Object.keys(offer ?? {}).sort()).toEqual(
      ['autoPresent', 'deadlineCopy', 'expiresAt', 'hero', 'id', 'kind', 'openBy', 'openedAt', 'platformHold', 'status', 'variant', 'windowHours'].sort()
    );
  });

  it('list drops unreadable offers and keeps the rest', async () => {
    fetchMock.mockResolvedValue(ok({ serverNow: SERVER_NOW, offers: [{ kind: 'winback', id: 'x', status: 'ready' }, WIRE_READY, null] }));

    const res = await offersClient.list();
    expect(res.ok && res.data.offers).toEqual([PARSED_READY]);
  });
});

describe('deadline and window helpers', () => {
  const open = parseComebackOffer(WIRE_OPEN) as ComebackOffer;

  it('the deadline sentence needs deadlineCopy AND an expiresAt', () => {
    expect(comebackOfferDeadline(null)).toBeNull();
    expect(comebackOfferDeadline(open)).toBeNull(); // deadlineCopy false
    expect(comebackOfferDeadline({ ...PARSED_READY, deadlineCopy: true })).toBeNull(); // not opened: no date yet
    expect(comebackOfferDeadline({ ...open, deadlineCopy: true })?.toISOString()).toBe('2027-01-10T15:02:11.000Z');
  });

  it('an open offer ends at expiresAt, a ready one at openBy, both on the server clock', () => {
    const expires = Date.parse('2027-01-10T15:02:11.000Z');
    expect(comebackOfferEnded(open, expires - 1)).toBe(false);
    expect(comebackOfferEnded(open, expires)).toBe(true);

    const openBy = Date.parse('2027-01-21T14:00:00.000Z');
    expect(comebackOfferEnded(PARSED_READY, openBy - 1)).toBe(false);
    expect(comebackOfferEnded(PARSED_READY, openBy)).toBe(true);
    expect(comebackOfferEnded({ ...PARSED_READY, openBy: null }, openBy + 1)).toBe(false);
  });
});
