/**
 * The headers of every web call to /api/mobile/* (docs/CONVERSION_SPRINT_SPEC.md §3.1): the helper
 * itself, the server's own parsers reading what it produces, and the web clients that use it,
 * the multipart calls included. `fetch` is stubbed: nothing leaves the test.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The nutrition client reads the bearer token from the auth store. The real store persists to
// localStorage, which this test has no use for.
vi.mock('@/stores/auth-store', () => ({ useAuthStore: { getState: () => ({ token: 'test-token' }) } }));

import { nutritionClient, WEB_CLIENT_FEATURES } from '@/lib/api/nutrition-client';
import { wave0Client } from '@/lib/api/wave0-client';
import {
  WEB_APP_PLATFORM,
  WEB_BASE_CLIENT_FEATURES,
  WEB_CONSENTS_FEATURE,
  WEB_CONVERSION_FEATURE,
  webClientFeatures,
  webClientHeaders,
  webClientTimezone,
} from '@/lib/api/web-client-headers';
import { CONVERSION_CLIENT_FEATURE, declaresConversion, offersCapable } from '@/lib/conversion/client-feature';
import { parseClientPlatform } from '@/lib/experiments/request-info';
import { hasClientFeature } from '@/lib/integrity/contract';
import { PAYWALL_EXIT_SAVE_CLIENT_FEATURE } from '@/lib/paywall/exit-save';
import { CONSENTS_FEATURE, requestDeclaresConsents } from '@/lib/services/consent-service';
import { resolveClientTimezone } from '@/lib/streaks/client-timezone';

const ZONE = 'America/Chicago';

/** Makes the browser report `timeZone`, or fail to say (`fails`). */
function browserZone(timeZone: string | undefined, fails = false) {
  vi.spyOn(Intl, 'DateTimeFormat').mockImplementation((() => {
    if (fails) throw new RangeError('no zone');
    return { resolvedOptions: () => ({ timeZone }) };
  }) as unknown as typeof Intl.DateTimeFormat);
}

const fetchMock = vi.fn();
const ok = (data: unknown) =>
  new Response(JSON.stringify({ success: true, data, error: null, meta: null }), { status: 200, headers: { 'content-type': 'application/json' } });

type SentInit = RequestInit & { headers: Record<string, string> };
const sent = (index = -1): { url: string; init: SentInit } => {
  const [url, init] = fetchMock.mock.calls.at(index) as [string, SentInit];
  return { url, init };
};

/** The three headers of §3.1 on one captured call, with no exit-save token. */
function expectWebHeaders(headers: Record<string, string>, features = 'consents_v1,conversion@1') {
  expect(headers['X-Client-Features']).toBe(features);
  expect(headers['X-App-Platform']).toBe('web');
  expect(headers['x-client-timezone']).toBe(ZONE);
  expect(hasClientFeature(headers['X-Client-Features'], CONVERSION_CLIENT_FEATURE)).toBe(true);
  expect(headers['X-Client-Features']).not.toContain('paywall_exit_save');
}

beforeEach(() => {
  browserZone(ZONE);
  fetchMock.mockReset();
  fetchMock.mockImplementation(() => Promise.resolve(ok({})));
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('webClientHeaders', () => {
  it('declares consents_v1 and conversion@1, platform web and the browser time zone', () => {
    expect(webClientHeaders()).toEqual({
      'X-Client-Features': 'consents_v1,conversion@1',
      'X-App-Platform': 'web',
      'x-client-timezone': ZONE,
    });
    expect(WEB_BASE_CLIENT_FEATURES).toEqual(['consents_v1', 'conversion@1']);
    expect(WEB_APP_PLATFORM).toBe('web');
  });

  it('sets no Content-Type, so the same headers fit a multipart body', () => {
    expect(Object.keys(webClientHeaders()).map((k) => k.toLowerCase())).not.toContain('content-type');
  });

  it("keeps a client's own tokens first and adds each base token once", () => {
    expect(webClientFeatures(['workouts_teaser@1', 'workout_today@1'])).toBe('workouts_teaser@1,workout_today@1,consents_v1,conversion@1');
    // A caller that already lists a base token (in any case, with spaces) does not get it twice.
    expect(webClientFeatures([' Conversion@1 ', 'x@1', 'x@1', 'consents_v1'])).toBe('Conversion@1,x@1,consents_v1');
    expect(webClientFeatures(['', '  ', 'a,b'])).toBe('consents_v1,conversion@1');
    expect(webClientHeaders({ features: ['x@1'] })['X-Client-Features']).toBe('x@1,consents_v1,conversion@1');
  });

  it('never declares paywall_exit_save@1, even when a caller passes it', () => {
    for (const token of [PAYWALL_EXIT_SAVE_CLIENT_FEATURE, 'PAYWALL_EXIT_SAVE@1', ' paywall_exit_save@1 ']) {
      const features = webClientFeatures([token, 'x@1']);
      expect(features).toBe('x@1,consents_v1,conversion@1');
      expect(hasClientFeature(features, PAYWALL_EXIT_SAVE_CLIENT_FEATURE)).toBe(false);
    }
  });

  it('leaves the time zone out when the browser cannot say', () => {
    browserZone(undefined);
    expect(webClientTimezone()).toBeNull();
    expect(webClientHeaders()).toEqual({ 'X-Client-Features': 'consents_v1,conversion@1', 'X-App-Platform': 'web' });

    browserZone(undefined, true);
    expect(webClientTimezone()).toBeNull();
    expect('x-client-timezone' in webClientHeaders()).toBe(false);
  });
});

describe('the server reads what the helper sends', () => {
  const request = () => ({ headers: new Headers(webClientHeaders()) });

  it('the token strings are the server constants', () => {
    expect(WEB_CONVERSION_FEATURE).toBe(CONVERSION_CLIENT_FEATURE);
    expect(WEB_CONSENTS_FEATURE).toBe(CONSENTS_FEATURE);
    expect(PAYWALL_EXIT_SAVE_CLIENT_FEATURE).toBe('paywall_exit_save@1');
  });

  it('conversion@1 is declared and the web is offer-capable without the exit-save token', () => {
    const req = request();
    expect(declaresConversion(req)).toBe(true);
    expect(offersCapable(req)).toBe(true);
    expect(hasClientFeature(req.headers.get('x-client-features'), PAYWALL_EXIT_SAVE_CLIENT_FEATURE)).toBe(false);
  });

  it('platform, time zone and consent capability resolve as before', () => {
    const req = request();
    expect(parseClientPlatform(req.headers.get('x-app-platform'))).toBe('web');
    expect(resolveClientTimezone(req)).toBe(ZONE);
    expect(requestDeclaresConsents(req)).toBe(true);
  });

  it('a web call without a readable time zone still resolves (the server falls back to the profile zone)', () => {
    browserZone(undefined);
    const req = request();
    expect(resolveClientTimezone(req)).toBeNull();
    expect(offersCapable(req)).toBe(true);
  });
});

describe('nutrition client', () => {
  it('exports the declared capabilities', () => {
    expect(WEB_CLIENT_FEATURES).toBe('consents_v1,conversion@1');
  });

  it('JSON calls carry the three headers beside the bearer token', async () => {
    await nutritionClient.voiceParse('two eggs and toast');

    const { url, init } = sent();
    expect(url).toBe('/api/mobile/food/voice-parse');
    expectWebHeaders(init.headers);
    expect(init.headers.Authorization).toBe('Bearer test-token');
    expect(init.headers['Content-Type']).toBe('application/json');
    expect(init.credentials).toBe('include');
    expect(JSON.parse(init.body as string)).toEqual({ transcript: 'two eggs and toast' });
  });

  it('GET calls carry them too', async () => {
    await nutritionClient.searchFoods('oats');
    expect(sent().url).toBe('/api/mobile/foods/search?q=oats');
    expectWebHeaders(sent().init.headers);
  });

  it('the multipart photo upload carries them, and still sets no Content-Type', async () => {
    const photo = new File(['x'], 'meal.jpg', { type: 'image/jpeg' });
    await nutritionClient.photoParse([photo], 'the curry is paneer');

    const { url, init } = sent();
    expect(url).toBe('/api/mobile/food/photo-parse');
    expect(init.method).toBe('POST');
    expect(init.body).toBeInstanceOf(FormData);
    expect((init.body as FormData).getAll('image')).toHaveLength(1);
    expect((init.body as FormData).get('note')).toBe('the curry is paneer');
    expectWebHeaders(init.headers);
    expect(init.headers.Authorization).toBe('Bearer test-token');
    // The browser must set the multipart boundary itself.
    expect(Object.keys(init.headers).map((k) => k.toLowerCase())).not.toContain('content-type');
  });

  it('the multipart image attach call carries them', async () => {
    await nutritionClient.uploadFoodLogImages('entry 1', [new File(['x'], 'a.jpg', { type: 'image/jpeg' })]);
    expect(sent().url).toBe('/api/mobile/food-log/entry%201/images/batch');
    expectWebHeaders(sent().init.headers);
    expect(Object.keys(sent().init.headers).map((k) => k.toLowerCase())).not.toContain('content-type');
  });

  it('a parse answer keeps the allowance the server sent, and has none when the server sent none', async () => {
    const allowance = { mode: 'starter', remaining: 3, starterTotal: 5, starterRemaining: 3, dailyLimit: null, dailyRemaining: null, resetsAt: null, timezone: ZONE };
    fetchMock.mockResolvedValueOnce(ok({ items: [], allowance }));
    expect((await nutritionClient.voiceParse('x')).allowance).toEqual(allowance);

    fetchMock.mockResolvedValueOnce(ok({ items: [] }));
    expect('allowance' in (await nutritionClient.voiceParse('x'))).toBe(false);
  });
});

describe('wave 0 client', () => {
  it('JSON calls carry the three headers', async () => {
    await wave0Client.getCommitment();
    expect(sent().url).toBe('/api/mobile/onboarding/commitment');
    expectWebHeaders(sent().init.headers);
    expect(sent().init.credentials).toBe('include');

    await wave0Client.completeQuickSave({ actionKind: 'express_move' });
    expect(sent().url).toBe('/api/mobile/quick-save/complete');
    expectWebHeaders(sent().init.headers);
    expect(sent().init.headers['Content-Type']).toBe('application/json');
  });

  it('the feed dismissal carries them', async () => {
    await wave0Client.dismissFeedCard('decision-1', 'pro_upsell', 'pro_upsell', 3);
    expect(sent().url).toBe('/api/mobile/home-feed/events');
    expectWebHeaders(sent().init.headers);
  });
});
