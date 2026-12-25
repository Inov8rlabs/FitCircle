/**
 * The four comeback offer endpoints (docs/CONVERSION_SPRINT_SPEC.md §4.3):
 *
 *   GET  /api/mobile/offers[?peek=1]
 *   POST /api/mobile/offers/{id}/open     { surface }
 *   POST /api/mobile/offers/{id}/claim    { platform }
 *   POST /api/mobile/offers/{id}/events   { event, surface?, reason? }
 *
 * Real: the route handlers, their Zod schemas, the offers service, ConversionFlags, the
 * remote-config resolver, the pricing resolver, and (for the web call shape) the web's own
 * lib/api/offers-client.ts with its header helper. Fake: authentication, the database and the
 * Stripe client. No network.
 *
 * The request bodies below are the exact JSON the three clients send (iOS OfferModels.swift,
 * Android OffersApi.kt, web offers-client.ts).
 */
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { comebackOfferDeadline, offersClient, parseComebackOffer } from '@/lib/api/offers-client';
import { webClientHeaders } from '@/lib/api/web-client-headers';
import { fakeStripe, stubPriceEnv } from '@/lib/billing/__tests__/fixtures';
import { setStripeClientForTest } from '@/lib/billing/stripe-client';
import { resetWebPriceCache } from '@/lib/billing/web-prices';
import { resetComebackStateLog } from '@/lib/conversion/comeback-state';
import {
  EXIT_OFFERING,
  NOW,
  OFFERS_ON,
  OTHER_USER,
  type OffersDb,
  PRICING_ON,
  PRIMARY_OFFERING,
  USER,
  at,
  eventsOf,
  offerRow,
  offersDb,
  offersOf,
  openOfferRow,
  profileRow,
  rc,
  rcRule,
  setConfig,
  storeEvent,
} from '@/lib/conversion/offers/__tests__/fake-db';
import { claimOfferBodySchema, offerEventBodySchema, openOfferBodySchema } from '@/lib/conversion/offers/http';
import { resetOffersLog } from '@/lib/conversion/offers/service';
import type { OfferRow } from '@/lib/conversion/offers/types';
import { requireMobileAuth } from '@/lib/middleware/mobile-auth';
import { resetRemoteConfigCache } from '@/lib/remote-config';
import { createAdminSupabase } from '@/lib/supabase-admin';

import { POST as claimRoute } from '../[id]/claim/route';
import { POST as eventsRoute } from '../[id]/events/route';
import { POST as openRoute } from '../[id]/open/route';
import { GET as listRoute } from '../route';

vi.mock('@/lib/supabase-admin', () => ({ createAdminSupabase: vi.fn() }));
vi.mock('@/lib/middleware/mobile-auth', () => ({ requireMobileAuth: vi.fn() }));

// ---------------------------------------------------------------------------------------------
// Callers
// ---------------------------------------------------------------------------------------------

type Headers = Record<string, string>;

/** The X-Client-Features value of the 1.2.1 apps: everything up to, and not including, this build's two tokens. */
const SHIPPED_FEATURES =
  'icon_keys,reactions_v2,chat_badge,chat_quiet,challenge_progress_abs,consents_v1,streak_celebration_v1,meal_drafts,rewarded@1,body_measurements,workouts@1,workouts_teaser@1,quick_save@1,starter_squad@1,meta_event_id@1';

/** A 1.2.2 app: both tokens. */
const IOS: Headers = { 'X-App-Platform': 'ios', 'X-App-Version': '1.2.2', 'X-Client-Features': `${SHIPPED_FEATURES},paywall_exit_save@1,conversion@1`, 'x-vercel-ip-country': 'US' };
const ANDROID: Headers = { ...IOS, 'X-App-Platform': 'android' };
/** An app that declares conversion@1 alone: it could not show the comparison, so it is served nothing. */
const IOS_CONVERSION_ONLY: Headers = { ...IOS, 'X-Client-Features': `${SHIPPED_FEATURES},conversion@1` };
const ANDROID_CONVERSION_ONLY: Headers = { ...IOS_CONVERSION_ONLY, 'X-App-Platform': 'android' };
/** A shipped app (1.1.5 to 1.2.1). */
const SHIPPED_IOS: Headers = { 'X-App-Platform': 'ios', 'X-App-Version': '1.2.1', 'X-Client-Features': SHIPPED_FEATURES };
/** The web, exactly as its header helper builds the call: conversion@1, platform web, no paywall_exit_save@1. */
const web = (): Headers => ({ ...webClientHeaders(), 'x-vercel-ip-country': 'US' });

const url = (path: string) => `https://app.example.test${path}`;
const get = (headers: Headers, query = '') => listRoute(new NextRequest(url(`/api/mobile/offers${query}`), { headers }));
const post = (route: typeof openRoute, action: string) => (id: string, headers: Headers, body: unknown) =>
  route(
    new NextRequest(url(`/api/mobile/offers/${id}/${action}`), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
    { params: Promise.resolve({ id }) }
  );
const open = post(openRoute, 'open');
const claim = post(claimRoute, 'claim');
const events = post(eventsRoute, 'events');

/** One offer as the wire carries it; the fields the tests read by name are typed, the rest is compared whole. */
type OfferWire = Record<string, unknown> & { id: string; openedAt: string | null; expiresAt: string | null; deadlineCopy: boolean; platformHold?: boolean };
interface Envelope {
  success: boolean;
  /** GET answers `{ serverNow, offers }`; open answers the offer itself plus `serverNow`; claim `{ ok, expiresAt, serverNow }`. */
  data: OfferWire & { serverNow: string; offers: OfferWire[] };
  error: { code: string; message: string; details: unknown; timestamp: string } | null;
  meta: unknown;
}
const read = async (res: Response): Promise<Envelope> => (await res.json()) as Envelope;
/** Status and error code of a refusal, after checking the envelope and the cache header. */
async function refusal(res: Response): Promise<string> {
  expect(res.headers.get('Cache-Control')).toBe('no-store');
  const body = await read(res);
  expect(body).toMatchObject({ success: false, data: null, meta: null });
  expect(typeof body.error?.message).toBe('string');
  return `${res.status} ${body.error?.code}`;
}

let db: OffersDb;

function withDb(next: OffersDb): OffersDb {
  db = next;
  vi.mocked(createAdminSupabase).mockReturnValue(db as never);
  resetRemoteConfigCache();
  return db;
}
function clock(iso: string): void {
  vi.setSystemTime(new Date(iso));
  resetRemoteConfigCache();
  resetWebPriceCache();
}
const stored = () => offersOf(db)[0] as unknown as OfferRow;
const signIn = (id: string | null) => {
  if (id) vi.mocked(requireMobileAuth).mockResolvedValue({ id });
  else vi.mocked(requireMobileAuth).mockRejectedValue(new Error('Unauthorized'));
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(NOW));
  vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_x');
  vi.stubEnv('STRIPE_COUPON_LAUNCH', '');
  stubPriceEnv();
  setStripeClientForTest(fakeStripe().client);
  resetWebPriceCache();
  resetComebackStateLog();
  resetOffersLog();
  vi.mocked(createAdminSupabase).mockReset();
  vi.mocked(requireMobileAuth).mockReset();
  signIn(USER);
  withDb(offersDb());
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  setStripeClientForTest(null);
  resetWebPriceCache();
  resetRemoteConfigCache();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------------------------

describe('authentication', () => {
  it('every endpoint answers 401 without a session, and touches nothing', async () => {
    signIn(null);
    db.seed('conversion_offers', [offerRow()]);
    db.clearLog();
    const id = stored().id;
    expect(await refusal(await get(IOS))).toBe('401 UNAUTHORIZED');
    expect(await refusal(await open(id, IOS, { surface: 'card' }))).toBe('401 UNAUTHORIZED');
    expect(await refusal(await claim(id, IOS, { platform: 'ios' }))).toBe('401 UNAUTHORIZED');
    expect(await refusal(await events(id, IOS, { event: 'viewed' }))).toBe('401 UNAUTHORIZED');
    expect(db.reads).toEqual([]);
    expect(db.writes).toEqual([]);
  });

  it('the person is the session, never anything in the request', async () => {
    db.seed('profiles', [profileRow({ id: OTHER_USER, email: 'other@example.test' })]);
    db.seed('conversion_offers', [offerRow({ user_id: OTHER_USER })]);
    const theirs = String(offersOf(db, OTHER_USER)[0].id);
    const res = await get({ ...IOS, 'X-User-Id': OTHER_USER }, `?userId=${OTHER_USER}`);
    const body = await read(res);
    expect(body.data.offers).toHaveLength(1);
    expect(body.data.offers[0].id).not.toBe(theirs);
    expect(offersOf(db, USER)).toHaveLength(1);
  });
});

describe('GET /api/mobile/offers', () => {
  it('serves a ready offer in the shape of the spec, with the envelope and no-store', async () => {
    const res = await get(IOS);
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    const body = await read(res);
    expect(body).toMatchObject({ success: true, error: null });
    expect(body.data).toEqual({
      serverNow: NOW,
      offers: [
        {
          id: stored().id,
          kind: 'trial_comeback',
          status: 'ready',
          variant: 'generic',
          offeringId: EXIT_OFFERING,
          compareOfferingId: PRIMARY_OFFERING,
          windowHours: 48,
          openBy: at(11),
          openedAt: null,
          expiresAt: null,
          deadlineCopy: false,
          autoPresent: true,
        },
      ],
    });
  });

  it('carries no price, percent, trial length or product', async () => {
    db.seed('conversion_offers', [openOfferRow({ variant: 'saved_plan', facts: { planName: 'Full Body 3x', weekNumber: 2, nextDayName: 'Day B' } })]);
    const text = JSON.stringify((await read(await get(IOS))).data);
    expect(text).toContain('Full Body 3x');
    expect(text).not.toMatch(/price|amount|percent|trial_days|trialDays|product|\$|currency/i);
  });

  it('?peek=1 never creates the row; without it the row is created', async () => {
    for (const query of ['?peek=1', '?peek=true']) {
      const body = await read(await get(IOS, query));
      expect(body.data).toEqual({ serverNow: NOW, offers: [] });
    }
    expect(db.writes).toEqual([]);
    expect((await read(await get(IOS, '?peek=0'))).data.offers).toHaveLength(1);
    expect(offersOf(db)).toHaveLength(1);
    expect((await read(await get(IOS, '?peek=1'))).data.offers).toHaveLength(1);
  });

  it('two fetches at the same moment create one row', async () => {
    const [a, b] = await Promise.all([get(IOS), get(ANDROID)]);
    const [first, second] = [await read(a), await read(b)];
    expect(offersOf(db)).toHaveLength(1);
    expect(first.data.offers[0].id).toBe(stored().id);
    expect(second.data.offers[0].id).toBe(stored().id);
  });

  it('a person who is Pro gets no offers, and the fetch closes their live offer from the stored purchase', async () => {
    withDb(offersDb(OFFERS_ON, { subscription_tier: 'premium', subscription_status: 'active', subscription_platform: 'app_store', subscription_expires_at: at(300) }));
    db.seed('conversion_offers', [openOfferRow({ claimed_at: at(0, -0.5), claimed_platform: 'ios' })]);
    db.seed('subscription_events', [storeEvent({ id: 'buy', offering: EXIT_OFFERING, event_timestamp: at(0, -0.4) })]);
    const body = await read(await get(IOS));
    expect(body.data).toEqual({ serverNow: NOW, offers: [] });
    expect(stored()).toMatchObject({ status: 'redeemed', redeemed_match: 'offering', redeemed_event_id: 'buy' });
  });

  it('the switches off (the state at deploy): offers [], nothing written', async () => {
    withDb(offersDb(PRICING_ON));
    expect((await read(await get(IOS))).data).toEqual({ serverNow: NOW, offers: [] });
    withDb(offersDb([]));
    expect((await read(await get(web()))).data).toEqual({ serverNow: NOW, offers: [] });
    expect(db.writes).toEqual([]);
  });

  it('migration 153 not applied: offers [], not an error', async () => {
    db.dropTable('conversion_offers');
    db.dropTable('conversion_offer_events');
    const res = await get(IOS);
    expect(res.status).toBe(200);
    expect((await read(res)).data).toEqual({ serverNow: NOW, offers: [] });
  });

  it('an unexpected failure is a 500 with the generic message', async () => {
    db.failOn('conversion_offers', 'select', { code: 'XX000', message: 'connection to 10.0.0.7 refused' });
    const res = await get(IOS);
    expect(res.status).toBe(500);
    const body = await read(res);
    expect(body.error?.code).toBe('INTERNAL_SERVER_ERROR');
    expect(JSON.stringify(body)).not.toContain('10.0.0.7');
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(vi.mocked(console.error)).toHaveBeenCalled();
  });
});

describe('offer capability (§3.1): conversion@1 AND (paywall_exit_save@1 OR platform web)', () => {
  it('the web call shape: conversion@1 and X-App-Platform web, no paywall_exit_save@1, is served offers', async () => {
    const headers = web();
    expect(headers['X-App-Platform']).toBe('web');
    expect(headers['X-Client-Features']).toContain('conversion@1');
    expect(headers['X-Client-Features']).not.toContain('paywall_exit_save');
    const body = await read(await get(headers));
    expect(body.data.offers).toHaveLength(1);
    expect(body.data.offers[0]).toMatchObject({ status: 'ready', compareOfferingId: PRIMARY_OFFERING });
    expect(stored()).toMatchObject({ created_via: 'fetch', status: 'ready' });
  });

  it('an app with both tokens is served offers', async () => {
    for (const headers of [IOS, ANDROID]) {
      withDb(offersDb());
      expect((await read(await get(headers))).data.offers).toHaveLength(1);
    }
  });

  it.each([
    ['an iOS app with conversion@1 alone', IOS_CONVERSION_ONLY],
    ['an Android app with conversion@1 alone', ANDROID_CONVERSION_ONLY],
    ['a shipped app', SHIPPED_IOS],
    ['an app with paywall_exit_save@1 alone', { ...SHIPPED_IOS, 'X-Client-Features': `${SHIPPED_FEATURES},paywall_exit_save@1` }],
    ['a web call without conversion@1', { 'X-App-Platform': 'web', 'X-Client-Features': 'consents_v1' }],
    ['a call with no headers at all', {}],
  ] as Array<[string, Headers]>)('%s gets offers [] and costs no read', async (_name, headers) => {
    db.seed('conversion_offers', [openOfferRow()]);
    db.clearLog();
    const res = await get(headers);
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect((await read(res)).data).toEqual({ serverNow: NOW, offers: [] });
    expect(db.reads).toEqual([]);
    expect(db.writes).toEqual([]);
  });

  it('to a caller without the capability no offer exists: open, claim and events answer 404', async () => {
    db.seed('conversion_offers', [openOfferRow()]);
    const before = { ...stored() };
    db.clearLog();
    for (const headers of [IOS_CONVERSION_ONLY, SHIPPED_IOS]) {
      expect(await refusal(await open(before.id, headers, { surface: 'card' }))).toBe('404 OFFER_NOT_FOUND');
      expect(await refusal(await claim(before.id, headers, { platform: 'ios' }))).toBe('404 OFFER_NOT_FOUND');
      expect(await refusal(await events(before.id, headers, { event: 'viewed' }))).toBe('404 OFFER_NOT_FOUND');
    }
    expect(db.reads).toEqual([]);
    expect(db.writes).toEqual([]);
    expect(stored()).toEqual(before);
  });
});

describe('the request bodies, through the real schemas', () => {
  it('the exact JSON the clients send parses', () => {
    expect(openOfferBodySchema.parse(JSON.parse('{"surface":"card"}'))).toEqual({ surface: 'card' });
    expect(claimOfferBodySchema.parse(JSON.parse('{"platform":"android"}'))).toEqual({ platform: 'android' });
    expect(offerEventBodySchema.parse(JSON.parse('{"event":"viewed"}'))).toEqual({ event: 'viewed' });
    expect(offerEventBodySchema.parse(JSON.parse('{"event":"dismissed","surface":"card"}'))).toEqual({ event: 'dismissed', surface: 'card' });
    expect(offerEventBodySchema.parse(JSON.parse('{"event":"unavailable","reason":"not_cheaper"}'))).toEqual({ event: 'unavailable', reason: 'not_cheaper' });
  });

  it('every surface, platform and reason of the contract is accepted; nothing else is', () => {
    for (const surface of ['card', 'push', 'auto', 'workouts', 'upgrade_page', 'dashboard_banner']) expect(openOfferBodySchema.safeParse({ surface }).success, surface).toBe(true);
    for (const platform of ['ios', 'android', 'web']) expect(claimOfferBodySchema.safeParse({ platform }).success, platform).toBe(true);
    for (const reason of ['offering_missing', 'not_cheaper', 'currency_mismatch', 'store_unavailable', 'offline', 'purchases_not_allowed']) {
      expect(offerEventBodySchema.safeParse({ event: 'unavailable', reason }).success, reason).toBe(true);
    }
    expect(openOfferBodySchema.safeParse({ surface: 'paywall' }).success).toBe(false);
    expect(openOfferBodySchema.safeParse({}).success).toBe(false);
    expect(claimOfferBodySchema.safeParse({ platform: 'windows' }).success).toBe(false);
    expect(claimOfferBodySchema.safeParse({}).success).toBe(false);
    expect(offerEventBodySchema.safeParse({ event: 'unavailable', reason: 'because' }).success).toBe(false);
    // `opened` and `claimed` are written by the server only.
    expect(offerEventBodySchema.safeParse({ event: 'opened' }).success).toBe(false);
    expect(offerEventBodySchema.safeParse({ event: 'claimed' }).success).toBe(false);
  });

  it.each([
    ['open with no surface', open, '{}'],
    ['open with an unknown surface', open, '{"surface":"paywall"}'],
    ['open with a body that is not JSON', open, 'surface=card'],
    ['claim with no platform', claim, '{}'],
    ['claim with an unknown platform', claim, '{"platform":"windows"}'],
    ['events with no event', events, '{"surface":"card"}'],
    ['events with a server-only event', events, '{"event":"claimed"}'],
    ['events with an unknown reason', events, '{"event":"unavailable","reason":"because"}'],
  ])('%s: 400 VALIDATION_ERROR and nothing written', async (_name, route, body) => {
    db.seed('conversion_offers', [offerRow()]);
    const before = { ...stored() };
    db.clearLog();
    expect(await refusal(await route(before.id, IOS, body))).toBe('400 VALIDATION_ERROR');
    expect(db.writes).toEqual([]);
    expect(stored()).toEqual(before);
  });

  it('an explicit null for an optional field is accepted (kotlinx and Swift encode unset values that way)', async () => {
    db.seed('conversion_offers', [openOfferRow()]);
    const res = await events(stored().id, ANDROID, '{"event":"viewed","surface":null,"reason":null}');
    expect(res.status).toBe(204);
    expect(eventsOf(db)[0]).toMatchObject({ event: 'viewed', surface: null, reason: null });
  });
});

describe('the lifecycle through the routes', () => {
  it('fetch, open, events, claim: the wire shapes of §4.3', async () => {
    const listed = (await read(await get(IOS))).data.offers[0];

    const opened = await open(listed.id, IOS, JSON.parse('{"surface":"card"}'));
    expect(opened.status).toBe(200);
    expect(opened.headers.get('Cache-Control')).toBe('no-store');
    const openBody = await read(opened);
    expect(openBody).toMatchObject({ success: true, error: null });
    // The offer object plus serverNow, flat.
    expect(openBody.data).toEqual({ ...listed, status: 'open', openedAt: NOW, expiresAt: at(2), autoPresent: false, serverNow: NOW });

    const viewed = await events(listed.id, IOS, JSON.parse('{"event":"viewed"}'));
    expect(viewed.status).toBe(204);
    expect(viewed.headers.get('Cache-Control')).toBe('no-store');
    expect(await viewed.text()).toBe('');
    expect((await events(listed.id, IOS, JSON.parse('{"event":"dismissed","surface":"card"}'))).status).toBe(204);

    clock(at(0, 2));
    const claimed = await claim(listed.id, IOS, JSON.parse('{"platform":"ios"}'));
    expect(claimed.status).toBe(200);
    expect(claimed.headers.get('Cache-Control')).toBe('no-store');
    expect((await read(claimed)).data).toEqual({ ok: true, expiresAt: at(2), serverNow: at(0, 2) });

    expect(stored()).toMatchObject({ status: 'open', opened_at: NOW, opened_surface: 'card', expires_at: at(2), claimed_at: at(0, 2), claimed_platform: 'ios' });
    expect(eventsOf(db).map((e) => [e.event, e.platform, e.app_version, e.surface])).toEqual([
      ['opened', 'ios', '1.2.2', 'card'],
      ['viewed', 'ios', '1.2.2', null],
      ['dismissed', 'ios', '1.2.2', 'card'],
      ['claimed', 'ios', '1.2.2', null],
    ]);

    const again = (await read(await get(ANDROID))).data.offers[0];
    expect(again).toMatchObject({ id: listed.id, status: 'open', openedAt: NOW, expiresAt: at(2), autoPresent: false });
  });

  it('two devices opening at the same moment: both get 200 and the same single opened_at', async () => {
    db.seed('conversion_offers', [offerRow()]);
    const id = stored().id;
    const [a, b] = await Promise.all([open(id, IOS, { surface: 'card' }), open(id, ANDROID, { surface: 'push' })]);
    expect([a.status, b.status]).toEqual([200, 200]);
    const [first, second] = [(await read(a)).data, (await read(b)).data];
    expect(first.openedAt).toBe(NOW);
    expect(second.openedAt).toBe(first.openedAt);
    expect(second.expiresAt).toBe(first.expiresAt);
    expect(eventsOf(db).filter((e) => e.event === 'opened')).toHaveLength(1);
  });

  it('a later open on another device does not extend the window', async () => {
    db.seed('conversion_offers', [offerRow()]);
    const id = stored().id;
    await open(id, IOS, { surface: 'card' });
    clock(at(1));
    const again = (await read(await open(id, ANDROID, { surface: 'push' }))).data;
    expect(again).toMatchObject({ openedAt: NOW, expiresAt: at(2), serverNow: at(1) });
  });

  it('an unavailable report with a definitive reason holds that platform only', async () => {
    db.seed('conversion_offers', [offerRow()]);
    const id = stored().id;
    expect((await events(id, ANDROID, JSON.parse('{"event":"unavailable","reason":"not_cheaper"}'))).status).toBe(204);
    expect((await read(await get(ANDROID))).data.offers[0].platformHold).toBe(true);
    expect((await read(await get(IOS))).data.offers[0]).not.toHaveProperty('platformHold');
    expect(stored()).toMatchObject({ status: 'ready', opened_at: null });
  });
});

describe('refusals', () => {
  it('404 OFFER_NOT_FOUND: an unknown id, a malformed id, another person’s offer', async () => {
    db.seed('profiles', [profileRow({ id: OTHER_USER, email: 'other@example.test' })]);
    db.seed('conversion_offers', [offerRow({ user_id: OTHER_USER })]);
    const theirs = String(offersOf(db, OTHER_USER)[0].id);
    for (const id of [theirs, db.uuid(), 'not-an-id']) {
      expect(await refusal(await open(id, IOS, { surface: 'card' })), id).toBe('404 OFFER_NOT_FOUND');
      expect(await refusal(await claim(id, IOS, { platform: 'ios' })), id).toBe('404 OFFER_NOT_FOUND');
      expect(await refusal(await events(id, IOS, { event: 'viewed' })), id).toBe('404 OFFER_NOT_FOUND');
    }
    expect(offersOf(db, OTHER_USER)[0]).toMatchObject({ status: 'ready', opened_at: null, claimed_at: null });
    expect(eventsOf(db)).toEqual([]);
  });

  it('410 OFFER_EXPIRED after expires_at, on claim, open and events', async () => {
    db.seed('conversion_offers', [openOfferRow({}, 49)]);
    const id = stored().id;
    expect(await refusal(await claim(id, IOS, { platform: 'ios' }))).toBe('410 OFFER_EXPIRED');
    expect(await refusal(await open(id, IOS, { surface: 'card' }))).toBe('410 OFFER_EXPIRED');
    expect(await refusal(await events(id, IOS, { event: 'viewed' }))).toBe('410 OFFER_EXPIRED');
    expect(stored()).toMatchObject({ status: 'expired', claimed_at: null });
  });

  it('the last minute of the window is claimable; the moment it ends is not', async () => {
    db.seed('conversion_offers', [openOfferRow()]);
    const id = stored().id;
    clock(at(0, 46.99));
    expect((await claim(id, IOS, { platform: 'ios' })).status).toBe(200);
    clock(at(0, 47));
    expect(await refusal(await claim(id, IOS, { platform: 'ios' }))).toBe('410 OFFER_EXPIRED');
  });

  it('409 ALREADY_PRO', async () => {
    withDb(offersDb(OFFERS_ON, { subscription_tier: 'premium', subscription_status: 'active', subscription_platform: 'play_store', subscription_expires_at: at(300) }));
    db.seed('conversion_offers', [openOfferRow()]);
    const id = stored().id;
    expect(await refusal(await claim(id, ANDROID, { platform: 'android' }))).toBe('409 ALREADY_PRO');
    expect(await refusal(await open(id, ANDROID, { surface: 'card' }))).toBe('409 ALREADY_PRO');
    expect(await refusal(await events(id, ANDROID, { event: 'viewed' }))).toBe('409 ALREADY_PRO');
    expect(stored().claimed_at).toBeNull();
  });

  it('403 OFFER_UNAVAILABLE when the pricing discount switch is off, whatever the offer state', async () => {
    for (const row of [offerRow(), openOfferRow(), openOfferRow({ deadline_shown_at: at(0, -1) })]) {
      withDb(offersDb([rc('paywall_offering_id', PRIMARY_OFFERING), rc('paywall_exit_save_offering_id', EXIT_OFFERING), rc('trial_comeback', 'on')]));
      db.seed('conversion_offers', [row]);
      const id = stored().id;
      for (const headers of [IOS, ANDROID, web()]) {
        expect(await refusal(await claim(id, headers, { platform: 'ios' }))).toBe('403 OFFER_UNAVAILABLE');
        expect(await refusal(await open(id, headers, { surface: 'card' }))).toBe('403 OFFER_UNAVAILABLE');
        expect((await read(await get(headers))).data.offers).toEqual([]);
      }
      expect(stored().claimed_at).toBeNull();
    }
  });

  it('the master off: an open offer whose deadline was shown stays claimable until expires_at', async () => {
    withDb(offersDb([...OFFERS_ON, rc('conversion_sprint_enabled', 'off')]));
    db.seed('conversion_offers', [openOfferRow({ deadline_shown_at: at(0, -1) }), offerRow({ anchor_at: at(-100), status: 'expired' })]);
    const id = stored().id;
    expect((await read(await get(IOS))).data.offers).toHaveLength(1);
    expect((await claim(id, IOS, { platform: 'ios' })).status).toBe(200);
    clock(at(0, 47));
    expect(await refusal(await claim(id, IOS, { platform: 'ios' }))).toBe('410 OFFER_EXPIRED');
  });

  it('an unexpected failure on a write is a 500, not a refusal', async () => {
    db.seed('conversion_offers', [openOfferRow()]);
    db.failOn('conversion_offers', 'update');
    const res = await claim(stored().id, IOS, { platform: 'ios' });
    expect(await refusal(res)).toBe('500 INTERNAL_SERVER_ERROR');
  });
});

describe('the values of the calling request decide', () => {
  it('a rule for one platform or one country applies to the request that carries it', async () => {
    setConfig(db, OFFERS_ON, [rcRule('trial_comeback', { platforms: ['android'] }, 'off'), rcRule('paywall_exit_save_enabled', { countries: ['CA'] }, 'off')]);
    resetRemoteConfigCache();
    db.seed('conversion_offers', [offerRow({ created_via: 'cron' })]);
    expect((await read(await get(IOS))).data.offers).toHaveLength(1);
    expect((await read(await get(ANDROID))).data.offers).toEqual([]);
    expect((await read(await get({ ...IOS, 'x-vercel-ip-country': 'CA' }))).data.offers).toEqual([]);
    expect(await refusal(await claim(stored().id, { ...IOS, 'x-vercel-ip-country': 'CA' }, { platform: 'ios' }))).toBe('403 OFFER_UNAVAILABLE');
  });

  it('the deadline sentence is decided for the calling platform', async () => {
    setConfig(db, [...OFFERS_ON, rc('trial_comeback_deadline_copy', 'on'), rc('conversion_manual_checks', ['stripe_portal_no_save_switch', 'play_resubscribe_off_annual_save'])]);
    resetRemoteConfigCache();
    expect((await read(await get(ANDROID))).data.offers[0].deadlineCopy).toBe(true);
    expect((await read(await get(web()))).data.offers[0].deadlineCopy).toBe(true);
    expect((await read(await get(IOS))).data.offers[0].deadlineCopy).toBe(false);
    const opened = (await read(await open(stored().id, ANDROID, { surface: 'card' }))).data;
    expect(opened).toMatchObject({ deadlineCopy: true, expiresAt: at(2) });
    expect(stored().deadline_shown_at).toBe(NOW);
  });
});

describe('the web client against the real routes', () => {
  /** Sends the web client's fetch calls to the route handlers, as the browser would to the server. */
  const wire = () => {
    const calls: Array<{ path: string; method: string; headers: Headers; body: string | null }> = [];
    vi.stubGlobal('fetch', async (input: string, init: { method?: string; headers?: Headers; body?: string } = {}) => {
      const method = init.method ?? 'GET';
      const headers = { ...(init.headers ?? {}), 'x-vercel-ip-country': 'US' };
      calls.push({ path: input, method, headers, body: init.body ?? null });
      const path = input.split('?')[0];
      const query = input.includes('?') ? `?${input.split('?')[1]}` : '';
      if (path === '/api/mobile/offers' && method === 'GET') return get(headers, query);
      const m = /^\/api\/mobile\/offers\/([^/]+)\/(open|claim|events)$/.exec(path);
      if (!m || method !== 'POST') throw new Error(`unrouted ${method} ${input}`);
      const route = m[2] === 'open' ? open : m[2] === 'claim' ? claim : events;
      return route(decodeURIComponent(m[1]), headers, init.body ?? '');
    });
    return calls;
  };

  it('list, open, event and claim succeed with the headers and bodies the web really sends', async () => {
    const calls = wire();
    db.seed('workout_plans', [{ id: 'plan-1', user_id: USER, name: 'Full Body 3x', status: 'active', schedule_mode: 'rotation', rotation_index: 1, started_on: '2026-12-28', updated_at: at(-1) }]);
    db.seed('plan_days', [
      { id: 'day-a', plan_id: 'plan-1', name: 'Day A', position: 0, weekday: null },
      { id: 'day-b', plan_id: 'plan-1', name: 'Day B', position: 1, weekday: null },
    ]);

    const peeked = await offersClient.list({ peek: true });
    expect(peeked).toEqual({ ok: true, data: { serverNow: NOW, offers: [] } });

    const listed = await offersClient.list();
    if (!listed.ok) throw new Error(`list failed: ${listed.reason}`);
    expect(listed.data.offers).toHaveLength(1);
    const offer = listed.data.offers[0];
    expect(offer).toMatchObject({ kind: 'trial_comeback', status: 'ready', variant: 'saved_plan', windowHours: 48, deadlineCopy: false, platformHold: false });
    expect(offer.hero).toEqual({ kind: 'saved_plan', planName: 'Full Body 3x', weekNumber: 2, nextDayName: 'Day B' });
    expect(comebackOfferDeadline(offer)).toBeNull();

    const opened = await offersClient.open(offer.id, 'upgrade_page');
    if (!opened.ok) throw new Error(`open failed: ${opened.reason}`);
    expect(opened.data).toMatchObject({ serverNow: NOW, offer: { id: offer.id, status: 'open', openedAt: NOW, expiresAt: at(2) } });

    expect(await offersClient.event(offer.id, { event: 'viewed', surface: 'upgrade_page' })).toEqual({ ok: true, data: null });
    expect(await offersClient.event(offer.id, { event: 'unavailable', reason: 'store_unavailable' })).toEqual({ ok: true, data: null });
    expect(await offersClient.claim(offer.id)).toEqual({ ok: true, data: { expiresAt: at(2), serverNow: NOW } });

    expect(stored()).toMatchObject({ status: 'open', opened_surface: 'upgrade_page', claimed_at: NOW, claimed_platform: 'web' });
    expect(eventsOf(db).map((e) => [e.event, e.platform, e.app_version])).toEqual([
      ['opened', 'web', null],
      ['viewed', 'web', null],
      ['unavailable', 'web', null],
      ['claimed', 'web', null],
    ]);
    // Every call was offer-capable through conversion@1 and platform web alone.
    expect(calls).toHaveLength(6);
    for (const call of calls) {
      expect(call.headers['X-App-Platform']).toBe('web');
      expect(call.headers['X-Client-Features']).toBe('consents_v1,conversion@1');
    }
    expect(calls.filter((c) => c.body).map((c) => c.body)).toEqual([
      '{"surface":"upgrade_page"}',
      '{"event":"viewed","surface":"upgrade_page"}',
      '{"event":"unavailable","reason":"store_unavailable"}',
      '{"platform":"web"}',
    ]);
  });

  it('the refusals reach the web client as the reasons it switches on', async () => {
    wire();
    db.seed('conversion_offers', [openOfferRow({}, 49)]);
    expect(await offersClient.claim(stored().id)).toMatchObject({ ok: false, reason: 'expired', status: 410, code: 'OFFER_EXPIRED' });
    expect(await offersClient.open(db.uuid(), 'upgrade_page')).toMatchObject({ ok: false, reason: 'not_found', status: 404, code: 'OFFER_NOT_FOUND' });

    withDb(offersDb([rc('paywall_offering_id', PRIMARY_OFFERING), rc('trial_comeback', 'on')]));
    db.seed('conversion_offers', [openOfferRow()]);
    expect(await offersClient.claim(stored().id)).toMatchObject({ ok: false, reason: 'unavailable', status: 403, code: 'OFFER_UNAVAILABLE' });

    withDb(offersDb(OFFERS_ON, { subscription_tier: 'premium', subscription_status: 'active', subscription_platform: 'stripe', subscription_expires_at: at(300) }));
    db.seed('conversion_offers', [openOfferRow()]);
    expect(await offersClient.claim(stored().id)).toMatchObject({ ok: false, reason: 'already_pro', status: 409, code: 'ALREADY_PRO' });
  });

  it('every offer the server serves is one the web parser accepts, field for field', async () => {
    db.seed('conversion_offers', [openOfferRow({ variant: 'trial_activity', facts: { mealsLogged: 12, workoutsCompleted: 4 }, opened_platform: 'web', deadline_shown_at: at(0, -1) })]);
    db.seed('conversion_offer_events', [{ id: 1, offer_id: stored().id, user_id: USER, event: 'opened', platform: 'web', app_version: null, surface: 'upgrade_page', reason: null, created_at: at(0, -1) }]);
    const raw = (await read(await get(web()))).data.offers[0];
    const parsed = parseComebackOffer(raw);
    expect(parsed).toEqual({
      id: raw.id,
      kind: 'trial_comeback',
      status: 'open',
      variant: 'trial_activity',
      hero: { kind: 'trial_activity', mealsLogged: 12, workoutsCompleted: 4 },
      windowHours: 48,
      openBy: raw.openBy,
      openedAt: at(0, -1),
      expiresAt: at(0, 47),
      deadlineCopy: true,
      autoPresent: false,
      platformHold: false,
    });
    expect(comebackOfferDeadline(parsed)?.toISOString()).toBe(at(0, 47));
  });
});
