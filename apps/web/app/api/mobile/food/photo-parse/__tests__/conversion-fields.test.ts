/**
 * The additive fields of a successful food parse for `conversion@1` callers
 * (docs/CONVERSION_SPRINT_SPEC.md §6.1): `allowance` and `mealNote`.
 *
 * Real capability check, real remote-config keys, real profile / gate reads and real note template
 * over an in-memory database. Only UsageService.foodScanAllowance is replaced, so the test can pin
 * the three inputs it is called with (tier, gate, time zone): the same three GET
 * /api/mobile/entitlements uses. The equality with entitlements itself, on real counts, is in
 * app/api/mobile/__tests__/engagement-115-allowances.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetRemoteConfigCache } from '@/lib/remote-config';
import { createAdminSupabase } from '@/lib/supabase-admin';

import { FakeSupabase } from '../../../../../../__tests__/helpers/fake-supabase';
import { parseConversionFields, withConversionFields } from '../conversion-fields';

const usage = vi.hoisted(() => ({
  calls: [] as unknown[][],
  error: null as Error | null,
  allowance: {
    mode: 'starter',
    remaining: 20,
    starterTotal: 21,
    starterRemaining: 20,
    dailyLimit: 2,
    dailyRemaining: null,
    resetsAt: null,
    timezone: 'America/New_York',
  } as Record<string, unknown>,
}));

vi.mock('@/lib/supabase-admin', () => ({ createAdminSupabase: vi.fn() }));
vi.mock('@/lib/services/usage-service', () => ({
  UsageService: {
    foodScanAllowance: async (...args: unknown[]) => {
      usage.calls.push(args);
      if (usage.error) throw usage.error;
      return usage.allowance;
    },
  },
}));

const USER = '77777777-7777-4777-8777-777777777777';
const NOW = new Date('2026-12-28T17:00:00Z');
const TOKEN = { 'x-client-features': 'chat_badge, paywall_exit_save@1, conversion@1', 'x-app-platform': 'ios', 'x-app-version': '1.2.2' };
const CONTEXT = 'onboarding_first_meal';
const PROTEIN_NOTE = { text: '45 g of protein in one meal. That is a strong start to Day 1.' };
const KCAL_NOTE = { text: "420 kcal counted in seconds. Log your next meal and today's total keeps adding up." };

let db: FakeSupabase;
let tablesRead: string[] = [];
let failingTables: Record<string, { code: string; message: string }> = {};

function failingQuery(error: { code: string; message: string }) {
  const err = { data: null, error };
  const failing: any = { then: (r: any, j: any) => Promise.resolve(err).then(r, j), maybeSingle: async () => err, single: async () => err };
  for (const m of ['select', 'eq', 'in', 'is', 'order', 'limit', 'gte', 'lte', 'gt', 'lt']) failing[m] = () => failing;
  return failing;
}

function setup(profile: Record<string, unknown> = {}, gate: string | null = 'premium') {
  tablesRead = [];
  failingTables = {};
  usage.calls = [];
  usage.error = null;
  db = new FakeSupabase({
    profiles: { uniqueKey: ['id'], rows: [{ id: USER, subscription_tier: 'free', subscription_status: null, subscription_platform: null, subscription_product_id: null, subscription_expires_at: null, ...profile }] },
    feature_gates: { rows: gate === null ? [] : [{ feature_key: 'food_ai_unlimited', required_tier: gate }, { feature_key: 'ads_removed', required_tier: 'premium' }] },
  });
  vi.mocked(createAdminSupabase).mockReturnValue({
    from(table: string) {
      tablesRead.push(table);
      return failingTables[table] ? failingQuery(failingTables[table]) : db.from(table);
    },
  } as any);
}

const setConfig = (values: Record<string, unknown>) =>
  db.seed('remote_config_defaults', Object.entries(values).map(([config_key, value]) => ({ config_key, value, updated_by: null, updated_at: NOW.toISOString() })));

const request = (headers: Record<string, string> = {}) => ({ headers: new Headers(headers) });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  resetRemoteConfigCache();
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  setup();
});
afterEach(() => {
  resetRemoteConfigCache();
  vi.useRealTimers();
});

describe('parseConversionFields: who gets anything', () => {
  it.each<Record<string, string>>([
    {},
    { 'x-client-features': 'chat_badge, workouts@1, promo@1, meal_drafts', 'x-app-version': '1.2.1' },
    { 'x-client-features': 'paywall_exit_save@1' },
    { 'x-client-features': 'conversion@10, xconversion@1, conversion' },
  ])('no conversion@1 (%j): nothing added, nothing read, even with the onboarding context', async (headers) => {
    const fields = await parseConversionFields(request(headers), USER, { analysisContext: CONTEXT, totals: { calories: 610, proteinG: 45 } });
    expect(fields).toEqual({});
    expect(tablesRead).toEqual([]);
    expect(usage.calls).toEqual([]);
  });

  it('conversion@1 with the master on (the default): allowance', async () => {
    const fields = await parseConversionFields(request(TOKEN), USER);
    expect(fields).toEqual({ allowance: usage.allowance });
    expect(Object.keys(fields)).toEqual(['allowance']);
  });

  it('conversion_sprint_enabled off: nothing added, and neither the profile nor the gate is read', async () => {
    setConfig({ conversion_sprint_enabled: 'off' });
    const fields = await parseConversionFields(request(TOKEN), USER, { analysisContext: CONTEXT, totals: { calories: 610, proteinG: 45 } });
    expect(fields).toEqual({});
    expect(usage.calls).toEqual([]);
    expect(tablesRead).not.toContain('profiles');
    expect(tablesRead).not.toContain('feature_gates');
  });
});

describe('allowance: the same three inputs as GET /api/mobile/entitlements', () => {
  it('free profile, gate live, no time zone header', async () => {
    await parseConversionFields(request(TOKEN), USER);
    expect(usage.calls).toEqual([[USER, 'free', true, null]]);
  });

  it('X-Client-Timezone is passed when valid and dropped when not', async () => {
    await parseConversionFields(request({ ...TOKEN, 'x-client-timezone': 'Asia/Tokyo' }), USER);
    await parseConversionFields(request({ ...TOKEN, 'x-client-timezone': 'Not/AZone' }), USER);
    await parseConversionFields(request({ ...TOKEN, 'x-client-timezone': '' }), USER);
    expect(usage.calls.map((c) => c[3])).toEqual(['Asia/Tokyo', null, null]);
  });

  it.each([
    ['a store subscriber', { subscription_tier: 'premium', subscription_status: 'active', subscription_platform: 'app_store', subscription_product_id: 'com.inov8rlabs.fitcircle.pro.annual_3999', subscription_expires_at: '2027-12-28T17:00:00Z' }, 'premium'],
    ['an enterprise row', { subscription_tier: 'enterprise', subscription_status: 'active', subscription_platform: 'stripe' }, 'premium'],
    ['a running rewarded pass', { subscription_tier: 'premium', subscription_status: 'active', subscription_platform: 'promotional', subscription_product_id: 'rewarded_pass', subscription_expires_at: '2026-12-28T18:00:00Z' }, 'premium'],
    // Ended rewarded time is free at once, before any cron downgrades the row (pro-state.effectiveTier).
    ['an ended rewarded pass', { subscription_tier: 'premium', subscription_status: 'active', subscription_platform: 'promotional', subscription_product_id: 'rewarded_pass', subscription_expires_at: '2026-12-28T16:59:00Z' }, 'free'],
    ['a free profile', {}, 'free'],
  ] as Array<[string, Record<string, unknown>, string]>)('tier of %s', async (_label, profile, tier) => {
    setup(profile);
    await parseConversionFields(request(TOKEN), USER);
    expect(usage.calls[0][1]).toBe(tier);
  });

  it('no profile row reads as free (as entitlements does)', async () => {
    db.getRows('profiles').splice(0);
    await parseConversionFields(request(TOKEN), USER);
    expect(usage.calls[0][1]).toBe('free');
  });

  it.each([
    ['premium', true],
    ['enterprise', true],
    ['free', false],
    [null, false],
  ] as Array<[string | null, boolean]>)('gate row %s → live %s (EntitlementService.normalizeTier)', async (gate, live) => {
    setup({}, gate);
    await parseConversionFields(request(TOKEN), USER);
    expect(usage.calls[0][2]).toBe(live);
  });

  it.each(['profiles', 'feature_gates'])('a failed %s read omits the field instead of guessing', async (table) => {
    failingTables[table] = { code: '57014', message: 'statement timeout' };
    const fields = await parseConversionFields(request(TOKEN), USER);
    expect(fields).toEqual({});
    expect(usage.calls).toEqual([]);
  });

  it('a failing allowance read omits the field and never throws', async () => {
    usage.error = new Error('count failed');
    await expect(parseConversionFields(request(TOKEN), USER)).resolves.toEqual({});
  });
});

describe('mealNote', () => {
  it('rule 1 and rule 2 with the onboarding context', async () => {
    expect(await parseConversionFields(request(TOKEN), USER, { analysisContext: CONTEXT, totals: { calories: 610, proteinG: 45 } })).toEqual({
      allowance: usage.allowance,
      mealNote: PROTEIN_NOTE,
    });
    expect((await parseConversionFields(request(TOKEN), USER, { analysisContext: CONTEXT, totals: { calories: 420, proteinG: 12 } })).mealNote).toEqual(KCAL_NOTE);
  });

  it('omitted when neither rule applies', async () => {
    for (const totals of [{ calories: 0, proteinG: 0 }, {}, null, undefined]) {
      const fields = await parseConversionFields(request(TOKEN), USER, { analysisContext: CONTEXT, totals });
      expect(fields).toEqual({ allowance: usage.allowance });
      expect(fields).not.toHaveProperty('mealNote');
    }
  });

  it('omitted without the context field, or with any other value of it', async () => {
    for (const analysisContext of [undefined, null, '', 'food_log', 'Onboarding_First_Meal', true, 1, { value: CONTEXT }]) {
      const fields = await parseConversionFields(request(TOKEN), USER, { analysisContext, totals: { calories: 610, proteinG: 45 } });
      expect(fields).not.toHaveProperty('mealNote');
      expect(fields.allowance).toEqual(usage.allowance);
    }
  });

  it('omitted while first_meal_result is off; the allowance stays', async () => {
    setConfig({ first_meal_result: 'off' });
    const fields = await parseConversionFields(request(TOKEN), USER, { analysisContext: CONTEXT, totals: { calories: 610, proteinG: 45 } });
    expect(fields).toEqual({ allowance: usage.allowance });
  });

  it('needs no read of its own: it survives a failed allowance read', async () => {
    failingTables.profiles = { code: '57014', message: 'statement timeout' };
    expect(await parseConversionFields(request(TOKEN), USER, { analysisContext: CONTEXT, totals: { calories: 610, proteinG: 45 } })).toEqual({ mealNote: PROTEIN_NOTE });
  });

  it('never names Fitzy', async () => {
    for (const totals of [{ calories: 610, proteinG: 45 }, { calories: 420, proteinG: 12 }]) {
      const { mealNote } = await parseConversionFields(request(TOKEN), USER, { analysisContext: CONTEXT, totals });
      expect(mealNote?.text).not.toMatch(/fitzy/i);
    }
  });
});

describe('withConversionFields', () => {
  it('nothing to add: the very same object (a shipped app’s `data` is not rebuilt)', () => {
    const data = { items: [], totals: { calories: 1 } };
    expect(withConversionFields(data, {})).toBe(data);
  });

  it('fields are appended after the data’s own keys and never replace them', () => {
    const data = { items: [], totals: { calories: 1 }, analysisId: 'a-1' };
    const out = withConversionFields(data, { allowance: usage.allowance as never, mealNote: PROTEIN_NOTE });
    expect(Object.keys(out)).toEqual(['items', 'totals', 'analysisId', 'allowance', 'mealNote']);
    expect(out).toMatchObject(data);
    expect(data).not.toHaveProperty('allowance');
  });
});
