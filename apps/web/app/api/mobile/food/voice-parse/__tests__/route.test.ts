import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = {
  parseError: new Error('ParseFailed') as Error | null,
  owned: new Set<string>(),
  saveCalls: [] as string[],
  ownsCalls: [] as string[],
  parseCalls: [] as Array<{ transcript: string; opts: unknown }>,
  captures: [] as Array<Record<string, unknown>>,
  draft: { items: [], totals: {}, overallConfidence: 0.9 } as Record<string, unknown>,
  // Conversion sprint (conversion@1): the in-memory database behind the remote-config / profile /
  // gate reads, and what UsageService.foodScanAllowance is asked.
  db: null as unknown,
  allowance: null as Record<string, unknown> | null,
  allowanceCalls: [] as unknown[][],
  order: [] as string[],
};

// AI consent gate: allow-all here; the rule itself is tested in consent-service / ai-consent-routes tests.
vi.mock('@/lib/services/consent-service', async (orig) => (await import('@/lib/services/__tests__/consent-stub')).allowAllConsentModule(orig));
// The per-user abuse limiter is in-process; this file makes more requests than its window allows.
// (Its own rules are tested in lib/security; the photo-parse route test stubs it the same way.)
vi.mock('@/lib/security/abuse-limits', () => ({ enforceAbuseLimits: async () => null }));
vi.mock('next/server', async (importOriginal) => {
  const original: Record<string, unknown> = await importOriginal();
  return {
    ...original,
    // `after()` needs a request scope; run the draft-capture hook inline instead.
    after: (fn: () => unknown) => {
      fn();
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
vi.mock('@/lib/services/nutrition-training-service', () => ({
  NutritionTrainingService: {
    captureDraft: async (params: Record<string, unknown>) => {
      state.captures.push(params);
    },
  },
}));
vi.mock('@/lib/services/nutrition-intelligence-service', () => ({
  NutritionIntelligenceService: {
    parseVoice: async (_userId: string, transcript: string, opts: unknown) => {
      state.order.push('parse');
      state.parseCalls.push({ transcript, opts });
      if (state.parseError) throw state.parseError;
      return state.draft;
    },
    saveUnparsedVoice: async (_userId: string, transcript: string) => {
      state.saveCalls.push(transcript);
      return { entryId: NEW_ENTRY };
    },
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

const post = (body: unknown, headers: Record<string, string> = {}) =>
  POST(
    new Request('http://localhost/api/mobile/food/voice-parse', {
      method: 'POST',
      body: JSON.stringify(body),
      headers: { 'content-type': 'application/json', ...headers },
    }) as any
  );

describe('POST /api/mobile/food/voice-parse — Option-B fallback', () => {
  beforeEach(() => {
    state.parseError = new Error('ParseFailed');
    state.owned = new Set([EXISTING]);
    state.saveCalls = [];
    state.ownsCalls = [];
    state.parseCalls = [];
    state.captures = [];
    state.draft = { items: [], totals: {}, overallConfidence: 0.9 };
  });

  it('OLD request ({ transcript } only): a failed parse still saves the note as a new entry', async () => {
    const res = await post({ transcript: 'two eggs and toast' });
    expect(res.status).toBe(422);
    const body = await res.json();
    expect(state.saveCalls).toEqual(['two eggs and toast']);
    expect(body).toMatchObject({ success: false, data: null });
    expect(body.error.code).toBe('PARSE_FAILED');
    expect(body.error.message).toBe(
      "Couldn't understand that — we saved your note so you can add the details."
    );
    expect(body.error.details).toEqual({ savedEntryId: NEW_ENTRY });
  });

  it('skip_fallback_save: true — a failure creates nothing and returns no savedEntryId', async () => {
    const res = await post({ transcript: 'two eggs', skip_fallback_save: true });
    expect(res.status).toBe(422);
    const body = await res.json();
    expect(state.saveCalls).toEqual([]);
    expect(body.error.code).toBe('PARSE_FAILED');
    expect(body.error.details).toEqual({ fallbackSaved: false });
    expect(body.error.message).not.toMatch(/saved/i);
  });

  it('existing_entry_id of the caller: nothing created, savedEntryId is the existing id', async () => {
    const res = await post({ transcript: 'two eggs', existing_entry_id: EXISTING });
    const body = await res.json();
    expect(res.status).toBe(422);
    expect(state.saveCalls).toEqual([]);
    expect(state.ownsCalls).toEqual([EXISTING]);
    expect(body.error.details).toEqual({ savedEntryId: EXISTING, fallbackSaved: false });
  });

  it("someone else's entry id: nothing created and the id is NOT echoed", async () => {
    const res = await post({ transcript: 'two eggs', existingEntryId: SOMEONE_ELSES });
    const body = await res.json();
    expect(state.saveCalls).toEqual([]);
    expect(body.error.details).toEqual({ fallbackSaved: false });
  });

  it('explicit nulls for the new fields behave like the old request', async () => {
    const res = await post({
      transcript: 'two eggs',
      existing_entry_id: null,
      skip_fallback_save: null,
    });
    expect(state.saveCalls).toEqual(['two eggs']);
    expect((await res.json()).error.details).toEqual({ savedEntryId: NEW_ENTRY });
  });

  it('rate limit keeps 429 + RATE_LIMITED when the fallback is skipped', async () => {
    state.parseError = new Error('RateLimited');
    const res = await post({ transcript: 'two eggs', skip_fallback_save: true });
    expect(res.status).toBe(429);
    const body = await res.json();
    expect(body.error.code).toBe('RATE_LIMITED');
    expect(state.saveCalls).toEqual([]);
  });

  it('a successful parse is unaffected by the new fields', async () => {
    state.parseError = null;
    const res = await post({ transcript: 'two eggs', existing_entry_id: EXISTING });
    expect(res.status).toBe(200);
    expect((await res.json()).success).toBe(true);
    expect(state.ownsCalls).toEqual([]);
  });

  it('validation is unchanged: an empty transcript is a 400 with its own message', async () => {
    const res = await post({ transcript: '   ' });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error.code).toBe('VALIDATION_ERROR');
    expect(body.error.message).toBe('Transcript is empty');
    expect(body.error.details.issues).toBeInstanceOf(Array);
  });
});

describe('POST /api/mobile/food/voice-parse — source + assumptions', () => {
  beforeEach(() => {
    state.parseError = null;
    state.owned = new Set([EXISTING]);
    state.saveCalls = [];
    state.ownsCalls = [];
    state.parseCalls = [];
    state.captures = [];
    state.draft = { items: [], totals: {}, overallConfidence: 0.9, assumptions: [] };
  });

  it('defaults source to "voice" when the client does not send it (shipped clients)', async () => {
    const res = await post({ transcript: 'two eggs' });
    expect(res.status).toBe(200);
    expect(state.parseCalls).toEqual([{ transcript: 'two eggs', opts: { source: 'voice' } }]);
    expect(state.captures[0]).toMatchObject({ userId: 'user-1', imageCount: null, inputSource: 'voice' });
  });

  it('passes source "text" to the service and records it on the training capture', async () => {
    const res = await post({ transcript: 'eggs', source: 'text', skip_fallback_save: true });
    expect(res.status).toBe(200);
    expect(state.parseCalls[0].opts).toEqual({ source: 'text' });
    expect(state.captures).toHaveLength(1);
    expect(state.captures[0].inputSource).toBe('text');
  });

  it('an unknown / null / non-string source reads as "voice" instead of failing validation', async () => {
    for (const source of ['keyboard', null, 7, ' TEXT ']) {
      state.parseCalls = [];
      const res = await post({ transcript: 'eggs', source });
      expect(res.status).toBe(200);
      expect(state.parseCalls[0].opts).toEqual({ source: source === ' TEXT ' ? 'text' : 'voice' });
    }
  });

  it('returns the draft assumptions inside the unchanged envelope', async () => {
    state.draft = {
      items: [],
      totals: { calories: 180 },
      overallConfidence: 0.8,
      assumptions: ['2 large eggs', 'Scrambled in 1 tsp butter'],
    };
    const res = await post({ transcript: 'eggs', source: 'text' });
    const body = await res.json();
    expect(Object.keys(body).sort()).toEqual(['data', 'error', 'meta', 'success']);
    expect(body.success).toBe(true);
    expect(body.error).toBeNull();
    expect(body.data.assumptions).toEqual(['2 large eggs', 'Scrambled in 1 tsp butter']);
  });

  it('text source: rate-limit copy says "AI-estimate", not "voice-estimate"', async () => {
    state.parseError = new Error('RateLimited');
    const res = await post({ transcript: 'eggs', source: 'text', skip_fallback_save: true });
    expect(res.status).toBe(429);
    const body = await res.json();
    expect(body.error.message).toBe("You've reached today's AI-estimate limit — you can add the details yourself.");
    expect(state.captures).toEqual([]);
  });
});

describe('trial-first food AI allowance on voice/describe (TRIAL_FIRST_SPEC §5)', () => {
  beforeEach(() => {
    state.saveCalls = [];
  });

  it('blocked: same 429 UPGRADE_REQUIRED envelope + additive paywall; the note is saved', async () => {
    state.parseError = new UpgradeRequiredError('food_ai_unlimited', 5, 5, true);
    const res = await post({ transcript: 'two eggs' });
    expect(res.status).toBe(429);
    const body = await res.json();
    expect(body.error).toMatchObject({
      code: 'UPGRADE_REQUIRED',
      message: expect.stringContaining("You've used your 5 free AI food analyses."),
      details: { savedEntryId: NEW_ENTRY, feature: 'food_ai_unlimited', used: 5, limit: 5, paywall: { trigger: 'food_ai', cta: 'Start free trial', trialEligible: true } },
    });
    expect(state.saveCalls).toEqual(['two eggs']);
  });

  it('text describe (skip_fallback_save) → nothing saved, non-trial copy when not eligible', async () => {
    state.parseError = new UpgradeRequiredError('food_ai_unlimited', 5, 5, false);
    const res = await post({ transcript: 'latte', source: 'text', skip_fallback_save: true });
    const body = await res.json();
    expect(body.error.message).toBe("You've used your 5 free AI food analyses. Upgrade to Pro to keep logging with AI.");
    expect(body.error.details).toMatchObject({ fallbackSaved: false, paywall: { cta: 'Continue with Pro', trialEligible: false } });
    expect(state.saveCalls).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------
// Conversion sprint (docs/CONVERSION_SPRINT_SPEC.md §6.1): `allowance` and `mealNote` in a
// successful `data`, only for callers that declare `conversion@1`; the optional JSON field
// `analysisContext`. Real capability check, real remote-config keys, real note template.
// ---------------------------------------------------------------------------------------------
describe('POST /api/mobile/food/voice-parse — conversion@1 fields (CONVERSION_SPRINT_SPEC §6.1)', () => {
  const APP_122 = { 'X-Client-Features': 'chat_badge, meal_drafts, paywall_exit_save@1, conversion@1', 'X-App-Platform': 'android', 'X-App-Version': '1.2.2' };
  const APP_121 = { 'X-Client-Features': 'chat_badge, meal_drafts, workouts@1, promo@1', 'X-App-Platform': 'android', 'X-App-Version': '1.2.1' };
  const CONTEXT = { analysisContext: 'onboarding_first_meal' };
  const ALLOWANCE = {
    mode: 'starter', remaining: 20, starterTotal: 21, starterRemaining: 20, dailyLimit: 2, dailyRemaining: null,
    resetsAt: null, timezone: 'America/New_York',
  };
  const DRAFT = {
    items: [{ name: 'Greek yogurt with granola', calories: 320, proteinG: 26 }],
    totals: { calories: 320, proteinG: 26, carbsG: 30, fatG: 9, fiberG: 3, sugarG: 14, sodiumMg: 90 },
    overallConfidence: 0.8,
    assumptions: ['1 cup of yogurt'],
  };
  const PROTEIN_NOTE = { text: '26 g of protein in one meal. That is a strong start to Day 1.' };
  const DESCRIBE = { transcript: 'greek yogurt with granola', source: 'text', skip_fallback_save: true };

  const setConfig = (values: Record<string, unknown>) =>
    (state.db as FakeSupabase).seed('remote_config_defaults', Object.entries(values).map(([config_key, value]) => ({ config_key, value, updated_by: null, updated_at: '2026-12-28T17:00:00Z' })));
  const dataOf = async (body: Record<string, unknown>, headers: Record<string, string> = {}) => {
    const res = await post(body, headers);
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json).toMatchObject({ success: true, error: null });
    return json.data as Record<string, unknown>;
  };
  let warn: ReturnType<typeof vi.spyOn>;
  const droppedKeyReports = () => warn.mock.calls.filter((c: unknown[]) => c[0] === '[api-dropped-keys]').map((c: unknown[]) => String(c[1]));

  beforeEach(() => {
    state.parseError = null;
    state.parseCalls = [];
    state.captures = [];
    state.saveCalls = [];
    state.order = [];
    state.allowanceCalls = [];
    state.allowance = ALLOWANCE;
    state.draft = DRAFT;
    state.db = new FakeSupabase({
      profiles: { uniqueKey: ['id'], rows: [{ id: 'user-1', subscription_tier: 'free', subscription_status: null, subscription_platform: null, subscription_product_id: null, subscription_expires_at: null }] },
      feature_gates: { rows: [{ feature_key: 'food_ai_unlimited', required_tier: 'premium' }] },
    });
    resetRemoteConfigCache();
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    state.db = null;
    state.draft = { items: [], totals: {}, overallConfidence: 0.9 };
    resetRemoteConfigCache();
  });

  it.each<Record<string, string>>([{}, APP_121, { 'X-Client-Features': 'paywall_exit_save@1' }, { 'X-Client-Features': 'conversion@10, xconversion@1, conversion' }])(
    'shipped apps (%j): `data` is the draft, byte for byte, with or without the context field',
    async (headers) => {
      const plain = await dataOf(DESCRIBE, headers);
      expect(plain).toEqual(DRAFT);
      expect(JSON.stringify(plain)).toBe(JSON.stringify(DRAFT));
      expect(JSON.stringify(await dataOf({ ...DESCRIBE, ...CONTEXT }, headers))).toBe(JSON.stringify(DRAFT));
      expect(state.allowanceCalls).toEqual([]);
    }
  );

  it('conversion@1: `allowance` beside the draft fields, read after the analysis was counted', async () => {
    const data = await dataOf(DESCRIBE, APP_122);
    expect(Object.keys(data)).toEqual([...Object.keys(DRAFT), 'allowance']);
    expect(data).toEqual({ ...DRAFT, allowance: ALLOWANCE });
    expect(state.order).toEqual(['parse', 'allowance']);
    expect(state.allowanceCalls).toEqual([['user-1', 'free', true, null]]);
  });

  it('a spoken log (source voice) gets the allowance too, with the request time zone', async () => {
    const data = await dataOf({ transcript: 'two eggs and toast' }, { ...APP_122, 'X-Client-Timezone': 'Asia/Tokyo' });
    expect(data.allowance).toEqual(ALLOWANCE);
    expect(state.allowanceCalls[0][3]).toBe('Asia/Tokyo');
  });

  it('analysisContext "onboarding_first_meal" adds the note on a described meal (rule 1: protein)', async () => {
    const data = await dataOf({ ...DESCRIBE, ...CONTEXT }, APP_122);
    expect(Object.keys(data)).toEqual([...Object.keys(DRAFT), 'allowance', 'mealNote']);
    expect(data.mealNote).toEqual(PROTEIN_NOTE);
  });

  it('rule 2: under 25 g of protein the note names the calories; with nothing counted there is no note', async () => {
    state.draft = { ...DRAFT, totals: { ...DRAFT.totals, calories: 180, proteinG: 13 } };
    expect((await dataOf({ ...DESCRIBE, ...CONTEXT }, APP_122)).mealNote).toEqual({
      text: "180 kcal counted in seconds. Log your next meal and today's total keeps adding up.",
    });
    state.draft = { ...DRAFT, items: [], totals: {} };
    const empty = await dataOf({ ...DESCRIBE, ...CONTEXT }, APP_122);
    expect(empty).not.toHaveProperty('mealNote');
    expect(empty.allowance).toEqual(ALLOWANCE);
  });

  it('the schema accepts the field: no 400 and no dropped-key report, for the known value or any other', async () => {
    for (const analysisContext of ['onboarding_first_meal', 'food_log', 'ONBOARDING_FIRST_MEAL', '', null, 7, true, { a: 1 }, ['onboarding_first_meal']]) {
      const data = await dataOf({ ...DESCRIBE, analysisContext }, APP_122);
      expect(data.allowance).toEqual(ALLOWANCE);
      expect('mealNote' in data).toBe(analysisContext === 'onboarding_first_meal');
    }
    expect(droppedKeyReports()).toEqual([]);
    // Control: a key the schema does not know is still reported, so the alarm above is live.
    await dataOf({ ...DESCRIBE, analysis_context_typo: 'onboarding_first_meal' }, APP_122);
    expect(droppedKeyReports().join(' ')).toContain('analysis_context_typo');
  });

  it('the context never reaches the model call or the training capture, and the analysis is counted the same', async () => {
    await dataOf(DESCRIBE, APP_121);
    await dataOf({ ...DESCRIBE, ...CONTEXT }, APP_122);
    expect(state.parseCalls).toEqual([
      { transcript: DESCRIBE.transcript, opts: { source: 'text' } },
      { transcript: DESCRIBE.transcript, opts: { source: 'text' } },
    ]);
    expect(JSON.stringify(state.captures)).not.toMatch(/onboarding_first_meal|analysisContext/);
  });

  it('first_meal_result off: no note, the allowance stays', async () => {
    setConfig({ first_meal_result: 'off' });
    expect(await dataOf({ ...DESCRIBE, ...CONTEXT }, APP_122)).toEqual({ ...DRAFT, allowance: ALLOWANCE });
  });

  it('conversion_sprint_enabled off: a 1.2.2 app gets exactly what shipped apps get', async () => {
    setConfig({ conversion_sprint_enabled: 'off' });
    expect(JSON.stringify(await dataOf({ ...DESCRIBE, ...CONTEXT }, APP_122))).toBe(JSON.stringify(DRAFT));
    expect(state.allowanceCalls).toEqual([]);
  });

  it('the note never names Fitzy and the response never says unlimited', async () => {
    const text = JSON.stringify(await dataOf({ ...DESCRIBE, ...CONTEXT }, APP_122));
    expect(text).not.toMatch(/fitzy/i);
    expect(text).not.toMatch(/unlimited/i);
  });

  it('a failed or refused analysis is unchanged for a 1.2.2 app: no allowance read, no new field', async () => {
    // Everything but the two clock values (elapsed time, error timestamp).
    const strip = (body: any) => ({ ...body, meta: null, error: { ...body.error, timestamp: null } });
    for (const error of [new Error('ParseFailed'), new UpgradeRequiredError('food_ai_unlimited', 5, 5, true)]) {
      state.parseError = error;
      const shipped = await post(DESCRIBE, APP_121);
      const next = await post({ ...DESCRIBE, ...CONTEXT }, APP_122);
      expect(next.status).toBe(shipped.status);
      const nextBody = await next.json();
      expect(strip(nextBody)).toEqual(strip(await shipped.json()));
      expect(nextBody.data).toBeNull();
      expect(JSON.stringify(nextBody)).not.toMatch(/mealNote/);
    }
    expect(state.allowanceCalls).toEqual([]);
  });
});
