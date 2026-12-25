import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = {
  error: null as Error | null,
  // Conversion sprint (conversion@1): the in-memory database behind the remote-config / profile /
  // gate reads, and what UsageService.foodScanAllowance is asked.
  db: null as unknown,
  allowance: null as Record<string, unknown> | null,
  allowanceCalls: [] as unknown[][],
  order: [] as string[],
};

// AI consent gate: allow-all here; the rule itself is tested in consent-service / ai-consent-routes tests.
vi.mock('@/lib/services/consent-service', async (orig) => (await import('@/lib/services/__tests__/consent-stub')).allowAllConsentModule(orig));
vi.mock('@/lib/middleware/mobile-auth', () => ({ requireMobileAuth: async () => ({ id: 'user-1' }) }));
vi.mock('@/lib/services/usage-service', () => {
  class UpgradeRequiredError extends Error {
    constructor(
      public readonly feature: string,
      public readonly used: number,
      public readonly limit: number,
      public readonly trialEligible?: boolean
    ) {
      super('UPGRADE_REQUIRED');
    }
  }
  const UsageService = {
    foodScanAllowance: async (...args: unknown[]) => {
      state.order.push('allowance');
      state.allowanceCalls.push(args);
      return state.allowance;
    },
  };
  return { UpgradeRequiredError, UsageService };
});
// Only the conversion@1 block below sets a database; every other test keeps the real module.
vi.mock('@/lib/supabase-admin', async (importOriginal) => {
  const original: Record<string, unknown> = await importOriginal();
  const real = original.createAdminSupabase as () => unknown;
  return { ...original, createAdminSupabase: () => state.db ?? real() };
});
vi.mock('@/lib/services/nutrition-intelligence-service', () => ({
  NutritionIntelligenceService: {
    estimateItem: async () => {
      state.order.push('estimate');
      if (state.error) throw state.error;
      return { name: 'Rice', calories: 130 };
    },
  },
}));

import { resetRemoteConfigCache } from '@/lib/remote-config';
import { UpgradeRequiredError } from '@/lib/services/usage-service';

import { FakeSupabase } from '../../../../../../__tests__/helpers/fake-supabase';
import { POST } from '../route';

const post = (body: unknown, headers: Record<string, string> = {}) =>
  POST(
    new Request('http://localhost/api/mobile/food/estimate-item', { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...headers } }) as any
  );

describe('POST /api/mobile/food/estimate-item — food AI allowance (TRIAL_FIRST_SPEC §5)', () => {
  it('blocked: 429 UPGRADE_REQUIRED keeps {feature, used, limit} and adds the paywall', async () => {
    state.error = new UpgradeRequiredError('food_ai_unlimited', 5, 5, true);
    const res = await post({ name: 'Rice', grams: 100 });
    expect(res.status).toBe(429);
    const body = await res.json();
    expect(body.error).toMatchObject({
      code: 'UPGRADE_REQUIRED',
      message: "You've used your 5 free AI food analyses. Start your free 7-day trial to keep logging with AI.",
      details: { feature: 'food_ai_unlimited', used: 5, limit: 5, paywall: { trigger: 'food_ai', trialDays: 7, trialEligible: true } },
    });
  });

  it('allowed: unchanged success envelope', async () => {
    state.error = null;
    const res = await post({ name: 'Rice', grams: 100 });
    expect(res.status).toBe(200);
    expect((await res.json()).data).toMatchObject({ name: 'Rice' });
  });
});

// ---------------------------------------------------------------------------------------------
// Conversion sprint (docs/CONVERSION_SPRINT_SPEC.md §6.1): `allowance` beside the item fields, only
// for callers that declare `conversion@1`. An estimate has no meal note.
// ---------------------------------------------------------------------------------------------
describe('POST /api/mobile/food/estimate-item — conversion@1 allowance (CONVERSION_SPRINT_SPEC §6.1)', () => {
  const APP_122 = { 'X-Client-Features': 'chat_badge, paywall_exit_save@1, conversion@1', 'X-App-Platform': 'ios', 'X-App-Version': '1.2.2' };
  const APP_121 = { 'X-Client-Features': 'chat_badge, workouts@1, promo@1', 'X-App-Platform': 'ios', 'X-App-Version': '1.2.1' };
  const ITEM = { name: 'Rice', calories: 130 };
  const ALLOWANCE = {
    mode: 'daily', remaining: 1, starterTotal: 21, starterRemaining: 0, dailyLimit: 2, dailyRemaining: 1,
    resetsAt: '2026-12-29T05:00:00.000Z', timezone: 'America/New_York',
  };
  const BODY = { name: 'Rice', grams: 100 };

  const setConfig = (values: Record<string, unknown>) =>
    (state.db as FakeSupabase).seed('remote_config_defaults', Object.entries(values).map(([config_key, value]) => ({ config_key, value, updated_by: null, updated_at: '2026-12-28T17:00:00Z' })));
  const dataOf = async (headers: Record<string, string> = {}) => {
    const res = await post(BODY, headers);
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json).toMatchObject({ success: true, error: null });
    return json.data as Record<string, unknown>;
  };

  beforeEach(() => {
    state.error = null;
    state.order = [];
    state.allowanceCalls = [];
    state.allowance = ALLOWANCE;
    state.db = new FakeSupabase({
      profiles: { uniqueKey: ['id'], rows: [{ id: 'user-1', subscription_tier: 'free', subscription_status: null, subscription_platform: null, subscription_product_id: null, subscription_expires_at: null }] },
      feature_gates: { rows: [{ feature_key: 'food_ai_unlimited', required_tier: 'premium' }] },
    });
    resetRemoteConfigCache();
  });
  afterEach(() => {
    state.db = null;
    resetRemoteConfigCache();
  });

  it.each<Record<string, string>>([{}, APP_121, { 'X-Client-Features': 'paywall_exit_save@1' }, { 'X-Client-Features': 'conversion@10, xconversion@1, conversion' }])(
    'shipped apps (%j): `data` is the item, byte for byte',
    async (headers) => {
      const data = await dataOf(headers);
      expect(data).toEqual(ITEM);
      expect(JSON.stringify(data)).toBe(JSON.stringify(ITEM));
      expect(state.allowanceCalls).toEqual([]);
    }
  );

  it('conversion@1: `allowance` beside the item fields, read after the estimate was counted', async () => {
    const data = await dataOf({ ...APP_122, 'X-Client-Timezone': 'America/Chicago' });
    expect(Object.keys(data)).toEqual(['name', 'calories', 'allowance']);
    expect(data).toEqual({ ...ITEM, allowance: ALLOWANCE });
    expect(state.order).toEqual(['estimate', 'allowance']);
    expect(state.allowanceCalls).toEqual([['user-1', 'free', true, 'America/Chicago']]);
  });

  it('never a meal note, whatever the switches say', async () => {
    setConfig({ first_meal_result: 'on' });
    expect(await dataOf(APP_122)).not.toHaveProperty('mealNote');
  });

  it('conversion_sprint_enabled off: a 1.2.2 app gets exactly what shipped apps get', async () => {
    setConfig({ conversion_sprint_enabled: 'off' });
    expect(JSON.stringify(await dataOf(APP_122))).toBe(JSON.stringify(ITEM));
    expect(state.allowanceCalls).toEqual([]);
  });

  it('a refused estimate is unchanged for a 1.2.2 app: no allowance read, no new field', async () => {
    state.error = new UpgradeRequiredError('food_ai_unlimited', 5, 5, true);
    // Everything but the two clock values (elapsed time, error timestamp).
    const strip = (body: any) => ({ ...body, meta: null, error: { ...body.error, timestamp: null } });
    const shipped = await post(BODY, APP_121);
    const next = await post(BODY, APP_122);
    expect(next.status).toBe(429);
    expect(strip(await next.json())).toEqual(strip(await shipped.json()));
    expect(state.allowanceCalls).toEqual([]);
  });
});
