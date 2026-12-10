/**
 * /api/mobile/rewards/** + /api/ads/admob-ssv envelopes (docs/REWARDED_PRO_SPEC.md §3):
 * auth, no-store, 409 REWARD_UNAVAILABLE with details.reason, 400 validation, 404 for another
 * user's claim, SSV 400 / 200. The service runs with injected in-memory dependencies.
 */
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/supabase-admin', () => ({
  createAdminSupabase: () => {
    throw new Error('no database in this test');
  },
}));
vi.mock('@/lib/middleware/mobile-auth', () => ({
  requireMobileAuth: async (request: Request) => {
    const auth = request.headers.get('authorization') ?? '';
    if (!auth.startsWith('Bearer user:')) throw new Error('Unauthorized');
    return { id: auth.slice('Bearer user:'.length) };
  },
}));

import { MemoryRewardClaimStore } from '@/lib/rewards/__tests__/memory-store';
import { signAdMobQuery, ssvMessage, testVerifierKeys } from '@/lib/rewards/__tests__/ssv-signer';
import { setVerifierKeyFetcher, ssvUserToken } from '@/lib/rewards/ssv';
import { RewardedProService } from '@/lib/services/rewarded-pro-service';

import { GET as ssvRoute } from '../../../ads/admob-ssv/route';
import { POST as complete } from '../claims/[id]/complete/route';
import { GET as getClaim } from '../claims/[id]/route';
import { POST as createClaim } from '../claims/route';
import { GET as getRewards } from '../route';

const U = '11111111-2222-4333-8444-555555555555';
const V = '22222222-2222-4333-8444-555555555555';
let store: MemoryRewardClaimStore;
let n = 0;

const req = (url: string, o: { as?: string; method?: string; body?: unknown } = {}) =>
  new NextRequest(`https://www.fitcircle.ai${url}`, {
    method: o.method ?? 'GET',
    headers: { ...(o.as ? { authorization: `Bearer user:${o.as}` } : {}), 'content-type': 'application/json', 'x-client-timezone': 'America/New_York' },
    body: o.body !== undefined ? JSON.stringify(o.body) : undefined,
  });
const params = (id: string) => ({ params: Promise.resolve({ id }) });

beforeEach(() => {
  store = new MemoryRewardClaimStore();
  setVerifierKeyFetcher(testVerifierKeys);
  RewardedProService.useDeps({
    store,
    uuid: () => `7c9e6679-7425-40de-944b-${String(++n).padStart(12, '0')}`,
    config: async () => ({
      enabled: true,
      proPassHours: 24,
      proPassWindowDays: 7,
      proPassMaxPerDay: 1,
      fitzyMessages: 10,
      fitzyMaxPerDay: 2,
      shieldMaxPerWeek: 0,
      requireSsv: true,
      skipAllowed: false,
      winnerProDays: 7, feedOffer: 'auto',
    }),
    profile: async (id) => ({ id, created_at: new Date().toISOString(), timezone: 'America/New_York', subscription_tier: 'free' }),
    fitzyMetered: async () => true,
    pinPro: async () => true,
    track: () => {},
  });
});
afterEach(() => {
  RewardedProService.useDeps(null);
  setVerifierKeyFetcher(null);
});

describe('rewards routes', () => {
  it('GET /rewards: 401 without auth; no-store envelope with offers', async () => {
    expect((await getRewards(req('/api/mobile/rewards'))).status).toBe(401);
    const res = await getRewards(req('/api/mobile/rewards', { as: U }));
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = await res.json();
    expect(body).toMatchObject({ success: true, error: null, data: { enabled: true, adUnit: 'rewarded', proPass: { active: false }, paywall: { skipAllowed: false } } });
    expect(body.data.offers.map((o: any) => o.offer)).toEqual(['pro_pass', 'fitzy_messages']);
  });

  it('POST /claims: 400 on a bad body, 409 REWARD_UNAVAILABLE with details.reason at the cap', async () => {
    expect((await createClaim(req('/api/mobile/rewards/claims', { as: U, method: 'POST', body: { offer: 'gems' } }))).status).toBe(400);
    expect((await createClaim(req('/api/mobile/rewards/claims', { as: U, method: 'POST', body: { placement: 'feed_card' } }))).status).toBe(400);

    const ok = await createClaim(req('/api/mobile/rewards/claims', { as: U, method: 'POST', body: { offer: 'pro_pass', placement: 'onboarding_paywall' } }));
    const { data } = await ok.json();
    expect(data).toEqual({ claimId: data.claimId, ssv: { userId: ssvUserToken(data.claimId), customData: data.claimId }, expiresAt: expect.any(String) });

    // require_ssv = 1: complete waits for SSV; the SSV callback grants; the poll sees it.
    const waiting = await (await complete(req(`/api/mobile/rewards/claims/${data.claimId}/complete`, { as: U, method: 'POST', body: { adRewarded: true, adNetwork: 'admob', adUnitId: null } }), params(data.claimId))).json();
    expect(waiting.data.status).toBe('pending_verification');
    const cb = await ssvRoute(new NextRequest(`https://www.fitcircle.ai/api/ads/admob-ssv?${signAdMobQuery(ssvMessage({ claimId: data.claimId, userId: ssvUserToken(data.claimId), transactionId: 't-1' }))}`));
    expect(cb.status).toBe(200);
    expect(await cb.json()).toEqual({ ok: true, outcome: 'granted' });
    const polled = await (await getClaim(req(`/api/mobile/rewards/claims/${data.claimId}`, { as: U }), params(data.claimId))).json();
    expect(polled.data).toMatchObject({ claimId: data.claimId, status: 'granted', reward: { type: 'pro_pass', hours: 24 }, fitzy: { bonusToday: 0 } });

    const capped = await createClaim(req('/api/mobile/rewards/claims', { as: U, method: 'POST', body: { offer: 'pro_pass' } }));
    expect(capped.status).toBe(409);
    expect((await capped.json()).error).toMatchObject({ code: 'REWARD_UNAVAILABLE', details: { reason: 'daily_cap' } });
  });

  it("another user's claim → 404", async () => {
    const { data } = await (await createClaim(req('/api/mobile/rewards/claims', { as: U, method: 'POST', body: { offer: 'fitzy_messages' } }))).json();
    expect((await getClaim(req(`/api/mobile/rewards/claims/${data.claimId}`, { as: V }), params(data.claimId))).status).toBe(404);
    expect((await complete(req(`/api/mobile/rewards/claims/${data.claimId}/complete`, { as: V, method: 'POST', body: {} }), params(data.claimId))).status).toBe(404);
  });

  it('SSV route: 400 for an unsigned or tampered callback', async () => {
    expect((await ssvRoute(new NextRequest('https://www.fitcircle.ai/api/ads/admob-ssv'))).status).toBe(400);
    const signed = signAdMobQuery(ssvMessage({ claimId: '7c9e6679-7425-40de-944b-000000000001', userId: U, transactionId: 't-2' }));
    expect((await ssvRoute(new NextRequest(`https://www.fitcircle.ai/api/ads/admob-ssv?${signed.replace('t-2', 't-3')}`))).status).toBe(400);
  });
});
