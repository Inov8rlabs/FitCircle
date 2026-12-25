import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// --- Mocks ---------------------------------------------------------------------
const state = {
  parseError: new Error('ParseFailed') as Error | null,
  owned: new Set<string>(),
  saveCalls: 0,
  ownsCalls: [] as string[],
  afterCalls: 0,
  reuse: false,
  dedupeKeys: [] as string[],
  parseOpts: [] as unknown[],
  // Conversion sprint (conversion@1): what the parse returns, the in-memory database behind the
  // remote-config / profile / gate reads, and what UsageService.foodScanAllowance is asked.
  draft: null as Record<string, unknown> | null,
  db: null as unknown,
  allowance: null as Record<string, unknown> | null,
  allowanceCalls: [] as unknown[][],
  order: [] as string[],
};

// AI consent gate: allow-all here; the rule itself is tested in consent-service / ai-consent-routes tests.
vi.mock('@/lib/services/consent-service', async (orig) => (await import('@/lib/services/__tests__/consent-stub')).allowAllConsentModule(orig));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn() }));
// The per-user abuse limiter is in-process; this file makes more requests than its window allows.
vi.mock('@/lib/security/abuse-limits', () => ({ enforceAbuseLimits: async () => null }));
vi.mock('next/server', async (importOriginal) => {
  const original: Record<string, unknown> = await importOriginal();
  return {
    ...original,
    // `after()` needs a request scope; record the call instead of running it.
    after: () => {
      state.afterCalls += 1;
    },
  };
});
vi.mock('@/lib/middleware/mobile-auth', () => ({
  requireMobileAuth: async () => ({ id: 'user-1' }),
}));
vi.mock('@/lib/services/usage-service', () => {
  class UpgradeRequiredError extends Error {
    constructor(
      public readonly feature: string,
      public readonly used: number,
      public readonly limit: number,
      public readonly trialEligible?: boolean,
      public readonly trialDays?: number,
      public readonly extra: Record<string, unknown> = {}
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
    parsePhoto: async (...args: unknown[]) => {
      state.order.push('parse');
      state.parseOpts.push(args[3]);
      if (state.parseError) throw state.parseError;
      return state.draft ?? { items: [], totals: {}, overallConfidence: 0.9 };
    },
    saveUnparsedPhoto: async (_u: string, _n: string | null, opts: { dedupeKey?: string } = {}) => {
      state.saveCalls += 1;
      if (opts.dedupeKey) state.dedupeKeys.push(opts.dedupeKey);
      return state.reuse ? { entryId: NEW_ENTRY, reused: true } : { entryId: NEW_ENTRY };
    },
    unparsedPhotoKey: () => 'photo-key',
    attachFallbackImages: async () => undefined,
    ownsFoodLogEntry: async (_userId: string, entryId: string) => {
      state.ownsCalls.push(entryId);
      return state.owned.has(entryId);
    },
  },
}));

import { resetRemoteConfigCache } from '@/lib/remote-config';
import { UpgradeRequiredError } from '@/lib/services/usage-service';

import { FakeSupabase } from '../../../../../../__tests__/helpers/fake-supabase';
import { POST } from '../route';

const NEW_ENTRY = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const EXISTING = '3f2b8c1e-9a4d-4c6b-8e21-5d7f0a9b1c23';
const SOMEONE_ELSES = '7c9e6679-7425-40de-944b-e07fc1f90ae7';

function post(fields: Record<string, string> = {}, headers: Record<string, string> = {}) {
  // The handler only uses `formData()` with `getAll('image')` / `get(name)`. A minimal
  // stand-in keeps the test independent of multipart parsing and of jsdom's File
  // (which has no arrayBuffer()).
  const image = {
    name: 'meal.jpg',
    type: 'image/jpeg',
    size: 3,
    arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
  };
  const form = {
    getAll: (key: string) => (key === 'image' ? [image] : []),
    get: (key: string) => (key in fields ? fields[key] : null),
  };
  return POST({ formData: async () => form, headers: new Headers(headers) } as any);
}

describe('POST /api/mobile/food/photo-parse — Option-B fallback', () => {
  beforeEach(() => {
    state.parseError = new Error('ParseFailed');
    state.owned = new Set([EXISTING]);
    state.saveCalls = 0;
    state.ownsCalls = [];
    state.afterCalls = 0;
  });

  it('OLD request (no new fields): a failed parse still saves the photo as a new entry', async () => {
    const res = await post({ note: 'chicken bowl' });
    expect(res.status).toBe(422);
    const body = await res.json();
    expect(state.saveCalls).toBe(1);
    expect(state.afterCalls).toBe(1);
    expect(state.ownsCalls).toEqual([]);
    expect(body).toMatchObject({ success: false, data: null });
    expect(body.error.code).toBe('PARSE_FAILED');
    expect(body.error.message).toBe(
      "Couldn't auto-detect the food — we saved your photo so you can add the details."
    );
    // Byte-for-byte the details the shipped clients get today.
    expect(body.error.details).toEqual({ savedEntryId: NEW_ENTRY, imageUrls: [] });
  });

  it('skip_fallback_save=true: a failure creates nothing and returns no savedEntryId', async () => {
    const res = await post({ skip_fallback_save: 'true' });
    expect(res.status).toBe(422);
    const body = await res.json();
    expect(state.saveCalls).toBe(0);
    expect(state.afterCalls).toBe(0);
    expect(body.error.code).toBe('PARSE_FAILED');
    expect(body.error.details).toEqual({ fallbackSaved: false });
    expect(body.error.details).not.toHaveProperty('savedEntryId');
    expect(body.error.message).not.toMatch(/saved/i);
  });

  it('existing_entry_id of the caller: nothing created, savedEntryId is the existing id', async () => {
    const res = await post({ existing_entry_id: EXISTING });
    expect(res.status).toBe(422);
    const body = await res.json();
    expect(state.saveCalls).toBe(0);
    expect(state.afterCalls).toBe(0);
    expect(state.ownsCalls).toEqual([EXISTING]);
    expect(body.error.code).toBe('PARSE_FAILED');
    expect(body.error.details).toEqual({
      savedEntryId: EXISTING,
      imageUrls: [],
      fallbackSaved: false,
    });
  });

  it('camelCase field names work too', async () => {
    const res = await post({ existingEntryId: EXISTING });
    expect((await res.json()).error.details.savedEntryId).toBe(EXISTING);
    expect(state.saveCalls).toBe(0);

    state.saveCalls = 0;
    await post({ skipFallbackSave: 'true' });
    expect(state.saveCalls).toBe(0);
  });

  it("someone else's / unknown entry id: nothing created and the id is NOT echoed", async () => {
    const res = await post({ existing_entry_id: SOMEONE_ELSES });
    const body = await res.json();
    expect(res.status).toBe(422);
    expect(state.saveCalls).toBe(0);
    expect(state.ownsCalls).toEqual([SOMEONE_ELSES]);
    expect(body.error.details).toEqual({ fallbackSaved: false });
  });

  it('a malformed entry id never reaches the database and creates nothing', async () => {
    const res = await post({ existing_entry_id: "1' OR '1'='1" });
    const body = await res.json();
    expect(state.saveCalls).toBe(0);
    expect(state.ownsCalls).toEqual([]);
    expect(body.error.details).toEqual({ fallbackSaved: false });
  });

  it('skip_fallback_save=false behaves like the old request', async () => {
    const res = await post({ skip_fallback_save: 'false' });
    expect(state.saveCalls).toBe(1);
    expect((await res.json()).error.details).toEqual({ savedEntryId: NEW_ENTRY, imageUrls: [] });
  });

  it('rate limit / upgrade keep their status, code and quota details in both modes', async () => {
    state.parseError = new UpgradeRequiredError('ai_food_parse', 3, 3);

    const legacy = await post();
    expect(legacy.status).toBe(429);
    const legacyBody = await legacy.json();
    expect(legacyBody.error.code).toBe('UPGRADE_REQUIRED');
    expect(legacyBody.error.details).toEqual({
      savedEntryId: NEW_ENTRY,
      imageUrls: [],
      feature: 'ai_food_parse',
      used: 3,
      limit: 3,
      // Additive (TRIAL_FIRST_SPEC §5): shipped clients ignore it.
      paywall: expect.objectContaining({ trigger: 'food_ai', headline: 'Unlock food logging analysis', trialDays: 7, trialEligible: false }),
    });

    state.saveCalls = 0;
    const skipped = await post({ existing_entry_id: EXISTING });
    expect(skipped.status).toBe(429);
    const skippedBody = await skipped.json();
    expect(state.saveCalls).toBe(0);
    expect(skippedBody.error.code).toBe('UPGRADE_REQUIRED');
    expect(skippedBody.error.details).toEqual({
      savedEntryId: EXISTING,
      imageUrls: [],
      fallbackSaved: false,
      feature: 'ai_food_parse',
      used: 3,
      limit: 3,
      paywall: expect.objectContaining({ trigger: 'food_ai' }),
    });

    state.parseError = new Error('RateLimited');
    const rate = await post({ skip_fallback_save: 'true' });
    expect(rate.status).toBe(429);
    expect((await rate.json()).error.code).toBe('RATE_LIMITED');
    expect(state.saveCalls).toBe(0);
  });

  it('1.1.5 daily phase: daily copy, Option B kept, details.allowance after the refusal', async () => {
    const allowance = {
      mode: 'daily', remaining: 0, starterTotal: 21, starterRemaining: 0, dailyLimit: 2, dailyRemaining: 0,
      resetsAt: '2026-11-14T05:00:00.000Z', timezone: 'America/New_York',
    };
    state.parseError = new (UpgradeRequiredError as any)('food_ai_unlimited', 2, 2, false, 7, { phase: 'daily', allowance });

    const res = await post();
    expect(res.status).toBe(429);
    const body = await res.json();
    expect(body.error.code).toBe('UPGRADE_REQUIRED');
    expect(body.error.message).toBe("You've used today's 2 free AI scans. We saved your photo so you can add the details.");
    expect(body.error.details).toEqual({
      savedEntryId: NEW_ENTRY,
      imageUrls: [],
      feature: 'food_ai_unlimited',
      used: 2,
      limit: 2,
      allowance,
      paywall: expect.objectContaining({
        trigger: 'food_ai',
        headline: 'Scan every meal',
        body: "You've used today's 2 free scans. They reset at midnight, or scan every meal with Pro.",
      }),
    });

    // Re-run on the saved entry with skip_fallback_save: nothing saved, the copy says so.
    state.saveCalls = 0;
    const skipped = await (await post({ existing_entry_id: EXISTING, skip_fallback_save: 'true' })).json();
    expect(state.saveCalls).toBe(0);
    expect(skipped.error.message).toBe("You've used today's 2 free AI scans.");
    expect(skipped.error.details).toMatchObject({ savedEntryId: EXISTING, fallbackSaved: false, allowance });
  });

  it('a successful parse is unaffected by the new fields', async () => {
    state.parseError = null;
    const res = await post({ existing_entry_id: EXISTING, skip_fallback_save: 'true' });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.error).toBeNull();
    expect(state.saveCalls).toBe(0);
    expect(state.ownsCalls).toEqual([]);
  });
});

describe('trial-first food AI allowance on photo-parse (TRIAL_FIRST_SPEC §5)', () => {
  beforeEach(() => {
    state.reuse = false;
    state.dedupeKeys = [];
    state.saveCalls = 0;
    state.afterCalls = 0;
  });

  it('blocked: same 429 envelope, photo saved un-analyzed, trial copy + paywall', async () => {
    state.parseError = new UpgradeRequiredError('food_ai_unlimited', 5, 5, true);
    const res = await post();
    expect(res.status).toBe(429);
    const body = await res.json();
    expect(body.error).toMatchObject({
      code: 'UPGRADE_REQUIRED',
      message: "You've used your 5 free AI food analyses. Start your free 7-day trial to keep logging with AI. We saved your photo so you can add the details.",
      details: {
        savedEntryId: NEW_ENTRY,
        imageUrls: [],
        feature: 'food_ai_unlimited',
        used: 5,
        limit: 5,
        paywall: { trigger: 'food_ai', headline: 'Unlock food logging analysis', cta: 'Start free trial', trialDays: 7, trialEligible: true },
      },
    });
    expect(state.saveCalls).toBe(1);
    expect(state.dedupeKeys).toEqual(['photo-key']);
    expect(state.afterCalls).toBe(1); // photos attached after the response
  });

  it('a retry of the same photo reuses the saved entry and does not re-attach images', async () => {
    state.parseError = new UpgradeRequiredError('food_ai_unlimited', 5, 5, false);
    state.reuse = true;
    const body = await (await post()).json();
    expect(body.error.details.savedEntryId).toBe(NEW_ENTRY);
    expect(state.afterCalls).toBe(0);
  });
});

describe('POST /api/mobile/food/photo-parse — X-Analysis-Job-Id (ENGAGEMENT_115_SPEC §14.4 item 3)', () => {
  beforeEach(() => {
    state.parseError = null;
    state.parseOpts = [];
  });
  it('passes a valid job id to the service (lower-cased); absent or malformed → undefined; a Fix carries none', async () => {
    expect((await post({}, { 'X-Analysis-Job-Id': 'A1B2C3D4-0000-4000-8000-000000000001' })).status).toBe(200);
    await post();
    await post({}, { 'X-Analysis-Job-Id': 'bad id!' });
    await post({ correction: 'it was tofu', draft: '[]' }, { 'X-Analysis-Job-Id': 'a1b2c3d4-0000-4000-8000-000000000001' });
    expect(state.parseOpts[0]).toEqual({ jobId: 'a1b2c3d4-0000-4000-8000-000000000001' });
    expect(state.parseOpts[1]).toEqual({ jobId: undefined });
    expect(state.parseOpts[2]).toEqual({ jobId: undefined });
    expect(state.parseOpts[3]).not.toHaveProperty('jobId');
  });
});

describe('POST /api/mobile/food/photo-parse — analysisId for Draft meals (ENGAGEMENT_115_SPEC §14.6)', () => {
  beforeEach(() => {
    state.parseError = null;
    state.afterCalls = 0;
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });
  it('1.1.5 client (meal_drafts) + drafts on → analysisId in data and the result is held after the response', async () => {
    vi.stubEnv('MEAL_DRAFTS_ENABLED', 'true');
    const res = await post({}, { 'X-Client-Features': 'meal_drafts' });
    const body = await res.json();
    expect(body.data.analysisId).toMatch(/^[0-9a-f-]{36}$/);
    expect(state.afterCalls).toBe(2); // training capture + recordAnalysis
  });
  it('old client, drafts off, or a re-analysis of an existing entry → no analysisId', async () => {
    expect((await (await post({}, { 'X-Client-Features': 'meal_drafts' })).json()).data.analysisId).toBeUndefined();
    vi.stubEnv('MEAL_DRAFTS_ENABLED', 'true');
    expect((await (await post()).json()).data.analysisId).toBeUndefined();
    expect((await (await post({ skip_fallback_save: 'true' }, { 'X-Client-Features': 'meal_drafts' })).json()).data.analysisId).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------------------------
// Conversion sprint (docs/CONVERSION_SPRINT_SPEC.md §6.1): `allowance` and `mealNote` in a
// successful `data`, only for callers that declare `conversion@1`. Real capability check, real
// remote-config keys and real note template; the helper's own branches are in
// conversion-fields.test.ts and the equality with entitlements in engagement-115-allowances.test.ts.
// ---------------------------------------------------------------------------------------------
describe('POST /api/mobile/food/photo-parse — conversion@1 fields (CONVERSION_SPRINT_SPEC §6.1)', () => {
  const APP_122 = { 'X-Client-Features': 'chat_badge, meal_drafts, paywall_exit_save@1, conversion@1', 'X-App-Platform': 'ios', 'X-App-Version': '1.2.2' };
  const APP_121 = { 'X-Client-Features': 'chat_badge, meal_drafts, workouts@1, promo@1', 'X-App-Platform': 'ios', 'X-App-Version': '1.2.1' };
  const CONTEXT = { analysis_context: 'onboarding_first_meal' };
  const ALLOWANCE = {
    mode: 'starter', remaining: 20, starterTotal: 21, starterRemaining: 20, dailyLimit: 2, dailyRemaining: null,
    resetsAt: null, timezone: 'America/New_York',
  };
  const DRAFT = {
    items: [{ name: 'Chicken bowl', calories: 610, proteinG: 45 }],
    totals: { calories: 610, proteinG: 45, carbsG: 52, fatG: 22, fiberG: 6, sugarG: 4, sodiumMg: 900 },
    overallConfidence: 0.9,
  };
  const PROTEIN_NOTE = { text: '45 g of protein in one meal. That is a strong start to Day 1.' };

  const setConfig = (values: Record<string, unknown>) =>
    (state.db as FakeSupabase).seed('remote_config_defaults', Object.entries(values).map(([config_key, value]) => ({ config_key, value, updated_by: null, updated_at: '2026-12-28T17:00:00Z' })));
  const dataOf = async (fields: Record<string, string> = {}, headers: Record<string, string> = {}) => {
    const res = await post(fields, headers);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ success: true, error: null });
    return body.data as Record<string, unknown>;
  };

  beforeEach(() => {
    state.parseError = null;
    state.parseOpts = [];
    state.afterCalls = 0;
    state.saveCalls = 0;
    state.order = [];
    state.allowanceCalls = [];
    state.allowance = ALLOWANCE;
    state.draft = DRAFT;
    state.db = new FakeSupabase({
      profiles: { uniqueKey: ['id'], rows: [{ id: 'user-1', subscription_tier: 'free', subscription_status: null, subscription_platform: null, subscription_product_id: null, subscription_expires_at: null }] },
      feature_gates: { rows: [{ feature_key: 'food_ai_unlimited', required_tier: 'premium' }] },
    });
    resetRemoteConfigCache();
  });
  afterEach(() => {
    state.db = null;
    state.draft = null;
    resetRemoteConfigCache();
    vi.unstubAllEnvs();
  });

  it.each<Record<string, string>>([{}, APP_121, { 'X-Client-Features': 'paywall_exit_save@1' }, { 'X-Client-Features': 'conversion@10, xconversion@1, conversion' }])(
    'shipped apps (%j): `data` is the draft, byte for byte, with or without the context field',
    async (headers) => {
      const plain = await dataOf({}, headers);
      expect(plain).toEqual(DRAFT);
      expect(JSON.stringify(plain)).toBe(JSON.stringify(DRAFT));
      // A context field from a caller without the token changes nothing.
      expect(JSON.stringify(await dataOf(CONTEXT, headers))).toBe(JSON.stringify(DRAFT));
      expect(state.allowanceCalls).toEqual([]);
    }
  );

  it('conversion@1: `allowance` beside the draft fields, read after the scan was counted', async () => {
    const data = await dataOf({}, APP_122);
    expect(Object.keys(data)).toEqual([...Object.keys(DRAFT), 'allowance']);
    expect(data).toEqual({ ...DRAFT, allowance: ALLOWANCE });
    expect(state.order).toEqual(['parse', 'allowance']);
    expect(state.allowanceCalls).toEqual([['user-1', 'free', true, null]]);
  });

  it('the request time zone reaches the allowance read', async () => {
    await dataOf({}, { ...APP_122, 'X-Client-Timezone': 'Asia/Tokyo' });
    expect(state.allowanceCalls[0][3]).toBe('Asia/Tokyo');
  });

  it('the multipart field analysis_context=onboarding_first_meal adds the note (rule 1: protein)', async () => {
    const data = await dataOf(CONTEXT, APP_122);
    expect(Object.keys(data)).toEqual([...Object.keys(DRAFT), 'allowance', 'mealNote']);
    expect(data.mealNote).toEqual(PROTEIN_NOTE);
    expect(data.allowance).toEqual(ALLOWANCE);
  });

  it('rule 2: under 25 g of protein the note names the calories; with nothing counted there is no note', async () => {
    state.draft = { ...DRAFT, totals: { ...DRAFT.totals, calories: 420, proteinG: 12 } };
    expect((await dataOf(CONTEXT, APP_122)).mealNote).toEqual({
      text: "420 kcal counted in seconds. Log your next meal and today's total keeps adding up.",
    });
    state.draft = { ...DRAFT, items: [], totals: { calories: 0, proteinG: 0, carbsG: 0, fatG: 0 } };
    const empty = await dataOf(CONTEXT, APP_122);
    expect(empty).not.toHaveProperty('mealNote');
    expect(empty.allowance).toEqual(ALLOWANCE);
  });

  it('no note without the field, and any other value of it is ignored (never an error)', async () => {
    expect(await dataOf({}, APP_122)).not.toHaveProperty('mealNote');
    for (const analysis_context of ['food_log', 'ONBOARDING_FIRST_MEAL', 'true', '']) {
      const data = await dataOf({ analysis_context }, APP_122);
      expect(data).not.toHaveProperty('mealNote');
      expect(data.allowance).toEqual(ALLOWANCE);
    }
  });

  it('first_meal_result off: no note, the allowance stays', async () => {
    setConfig({ first_meal_result: 'off' });
    expect(await dataOf(CONTEXT, APP_122)).toEqual({ ...DRAFT, allowance: ALLOWANCE });
  });

  it('conversion_sprint_enabled off: a 1.2.2 app gets exactly what shipped apps get', async () => {
    setConfig({ conversion_sprint_enabled: 'off' });
    expect(JSON.stringify(await dataOf(CONTEXT, APP_122))).toBe(JSON.stringify(DRAFT));
    expect(state.allowanceCalls).toEqual([]);
  });

  it('the onboarding scan is analysed and counted like any other: the service gets the same call', async () => {
    await dataOf({}, APP_121);
    await dataOf(CONTEXT, APP_122);
    expect(state.parseOpts).toHaveLength(2);
    expect(state.parseOpts[1]).toEqual(state.parseOpts[0]);
  });

  it('the note never names Fitzy and the response never says unlimited', async () => {
    const text = JSON.stringify(await dataOf(CONTEXT, APP_122));
    expect(text).not.toMatch(/fitzy/i);
    expect(text).not.toMatch(/unlimited/i);
  });

  it('with Draft meals on, analysisId keeps its place and the new fields follow it', async () => {
    vi.stubEnv('MEAL_DRAFTS_ENABLED', 'true');
    const data = await dataOf(CONTEXT, APP_122);
    expect(Object.keys(data)).toEqual([...Object.keys(DRAFT), 'analysisId', 'allowance', 'mealNote']);
    const shipped = await dataOf({}, APP_121);
    expect(Object.keys(shipped)).toEqual([...Object.keys(DRAFT), 'analysisId']);
  });

  it('a failed or refused analysis is unchanged for a 1.2.2 app: no allowance read, no new field', async () => {
    // Everything but the two clock values (elapsed time, error timestamp).
    const strip = (body: any) => ({ ...body, meta: null, error: { ...body.error, timestamp: null } });
    for (const error of [new Error('ParseFailed'), new UpgradeRequiredError('food_ai_unlimited', 5, 5, true)]) {
      state.parseError = error;
      const shipped = await post({ skip_fallback_save: 'true' }, APP_121);
      const next = await post({ skip_fallback_save: 'true', ...CONTEXT }, APP_122);
      expect(next.status).toBe(shipped.status);
      const nextBody = await next.json();
      expect(strip(nextBody)).toEqual(strip(await shipped.json()));
      expect(nextBody.data).toBeNull();
      expect(JSON.stringify(nextBody)).not.toMatch(/mealNote/);
    }
    expect(state.allowanceCalls).toEqual([]);
  });
});
