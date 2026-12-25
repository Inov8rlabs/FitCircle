/**
 * GET /api/mobile/onboarding/status: the `prefill` field (docs/CONVERSION_SPRINT_SPEC.md §5.11).
 *
 * Real route, real AssessmentService / OnboardingFlowService / remote-config / web-prefill over an
 * in-memory database. Pins:
 *  - a caller without `conversion@1` gets exactly today's payload and causes no extra read;
 *  - `prefill` appears only with the token, both switches on, onboarding not completed, no saved
 *    step and an active commitment; each condition is removed alone;
 *  - the payload carries no body measurement and no activity level;
 *  - `dayNumber` comes from the commitment's start date in the commitment's time zone.
 */
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { WEB_PREFILL_COMMITMENT_COLUMNS } from '@/lib/onboarding/web-prefill';
import { resetRemoteConfigCache } from '@/lib/remote-config';
import { createAdminSupabase } from '@/lib/supabase-admin';

import snapshot from '../../../../../../__tests__/fixtures/db-schema-snapshot.json';
import { FakeSupabase } from '../../../../../../__tests__/helpers/fake-supabase';
import { GET } from '../route';

vi.mock('@/lib/supabase-admin', () => ({ createAdminSupabase: vi.fn() }));
let authed = true;
vi.mock('@/lib/middleware/mobile-auth', () => ({
  requireMobileAuth: vi.fn(async () => {
    if (!authed) throw new Error('Unauthorized');
    return { id: USER };
  }),
}));

const USER = '44444444-4444-4444-8444-444444444444';
// 3 January 2027, 10:00 in New York: day 2 of a commitment that started on 2 January.
const NOW = new Date('2027-01-03T15:00:00Z');

/** What a 1.2.2 app sends, and what shipped apps send (no conversion@1). */
const APP_122 = { 'x-client-features': 'chat_badge, paywall_exit_save@1, conversion@1', 'x-app-platform': 'ios', 'x-app-version': '1.2.2' };
const APP_121 = { 'x-client-features': 'chat_badge, workouts@1, promo@1', 'x-app-platform': 'ios', 'x-app-version': '1.2.1' };
const SHIPPED_HEADERS: Array<Record<string, string>> = [
  {},
  APP_121,
  { 'x-client-features': 'paywall_exit_save@1', 'x-app-platform': 'android', 'x-app-version': '1.2.1' },
  // Near misses are not the token.
  { 'x-client-features': 'conversion@10, xconversion@1, conversion' },
];

/** `data` as every shipped app gets it today, in this order. */
const SHIPPED_DATA_KEYS = [
  'hasCompletedAssessment',
  'hasCompletedOnboarding',
  'currentStep',
  'completedSteps',
  'nextStep',
  'fitnessLevel',
  'preferredWorkoutTypes',
  'shouldResume',
  'resume',
];

// A commitment saved on the web (CommitmentService.save), with the columns of migration 150.
const COMMITMENT = {
  id: '55555555-5555-4555-8555-555555555555',
  user_id: USER,
  commitment_key: 'blueprint_21',
  goal: 'build_muscle',
  template_key: 'home_dumbbell_3x',
  equipment: 'home_dumbbells',
  days_per_week: 3,
  duration_days: 21,
  start_date: '2027-01-02',
  end_date: '2027-01-22',
  timezone: 'America/New_York',
  status: 'active',
  committed_at: '2027-01-02T15:00:00Z',
  completed_at: null,
  updated_at: '2027-01-02T15:00:00Z',
};

const PREFILL = {
  source: 'commitment',
  goal: 'build_muscle',
  equipment: 'home_dumbbells',
  daysPerWeek: 3,
  templateKey: 'home_dumbbell_3x',
  startDate: '2027-01-02',
  dayNumber: 2,
};

let db: FakeSupabase;
let tablesRead: string[] = [];
/** The column list of every select, per table, in order. */
let selects: Record<string, string[]> = {};
let failingTables: Record<string, { code: string; message: string }> = {};
function failingQuery(error: { code: string; message: string }) {
  const err = { data: null, error };
  const failing: any = { then: (r: any, j: any) => Promise.resolve(err).then(r, j), maybeSingle: async () => err, single: async () => err };
  for (const m of ['select', 'eq', 'in', 'is', 'order', 'limit', 'gte', 'lte', 'gt', 'lt']) failing[m] = () => failing;
  return failing;
}

/** A web-funnel account: created yesterday, body details on file, onboarding never opened. */
function setup(over: { profile?: Record<string, unknown>; progress?: Array<Record<string, unknown>>; commitments?: Array<Record<string, unknown>> } = {}) {
  authed = true;
  tablesRead = [];
  selects = {};
  failingTables = {};
  db = new FakeSupabase({
    profiles: {
      uniqueKey: ['id'],
      rows: [
        {
          id: USER,
          created_at: '2027-01-02T14:55:00Z',
          onboarding_completed: false,
          onboarding_flow: null,
          has_completed_assessment: false,
          onboarding_current_step: 0,
          fitness_level: null,
          preferred_workout_types: [],
          // Body details and a time zone on the profile must never reach `prefill`.
          height_cm: 181,
          weight_kg: 83.5,
          date_of_birth: '1990-05-06',
          gender: 'female',
          timezone: 'Asia/Tokyo',
          ...over.profile,
        },
      ],
    },
    // Copies: a test may edit a row in place, and must not edit the fixtures above.
    onboarding_progress: { uniqueKey: ['user_id'], rows: (over.progress ?? []).map((row) => ({ ...row })) },
    user_commitments: { uniqueKey: ['user_id', 'commitment_key'], rows: (over.commitments ?? [COMMITMENT]).map((row) => ({ ...row })) },
  });
  vi.mocked(createAdminSupabase).mockReturnValue({
    from(table: string) {
      tablesRead.push(table);
      if (failingTables[table]) return failingQuery(failingTables[table]);
      const query = db.from(table) as any;
      const select = query.select.bind(query);
      query.select = (columns?: string, options?: unknown) => {
        (selects[table] ??= []).push(columns ?? '*');
        return select(columns, options);
      };
      return query;
    },
  } as any);
}

const setConfig = (values: Record<string, unknown>) =>
  db.seed('remote_config_defaults', Object.entries(values).map(([config_key, value]) => ({ config_key, value, updated_by: null, updated_at: NOW.toISOString() })));

const call = (headers: Record<string, string> = {}) =>
  GET(new NextRequest('https://api.test/api/mobile/onboarding/status', { headers: { authorization: 'Bearer t', ...headers } }));

async function dataOf(headers: Record<string, string> = {}) {
  const res = await call(headers);
  expect(res.status).toBe(200);
  expect(res.headers.get('cache-control')).toBe('no-store');
  const body = await res.json();
  expect(body).toMatchObject({ success: true, error: null });
  return body.data as Record<string, unknown>;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  resetRemoteConfigCache();
  // The failed-read cases log one line each; keep the run quiet.
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  resetRemoteConfigCache();
  vi.useRealTimers();
});

describe('shipped apps (no conversion@1): today’s payload, byte for byte', () => {
  it.each(SHIPPED_HEADERS)('headers %j: no prefill, no extra read', async (headers) => {
    setup();
    const withCommitment = await dataOf(headers);
    expect(Object.keys(withCommitment)).toEqual(SHIPPED_DATA_KEYS);
    expect(withCommitment).toEqual({
      hasCompletedAssessment: false,
      hasCompletedOnboarding: false,
      currentStep: 0,
      completedSteps: [],
      nextStep: 'profile_setup',
      fitnessLevel: null,
      preferredWorkoutTypes: [],
      shouldResume: true,
      resume: null,
    });
    // Only the reads the route made before this build: no commitment read, no config read.
    expect([...new Set(tablesRead)].sort()).toEqual(['onboarding_progress', 'profiles']);
    expect(tablesRead.filter((t) => t === 'onboarding_progress')).toHaveLength(1);

    // The same account without a commitment serializes to the same bytes.
    setup({ commitments: [] });
    expect(JSON.stringify(await dataOf(headers))).toBe(JSON.stringify(withCommitment));
  });

  it('a 1.2.2 caller gets the same payload plus `prefill` as the last key, and nothing else differs', async () => {
    setup();
    const shipped = await dataOf(APP_121);
    setup();
    const next = await dataOf(APP_122);
    expect(Object.keys(next)).toEqual([...SHIPPED_DATA_KEYS, 'prefill']);
    const { prefill, ...rest } = next;
    expect(JSON.stringify(rest)).toBe(JSON.stringify(shipped));
    expect(prefill).toEqual(PREFILL);
  });

  it('a saved step still resumes exactly as before for both callers (no prefill beside it)', async () => {
    const progress = [{ user_id: USER, flow: 'v2', step: 'v2_plan', data: { goal: 'lose_weight' }, updated_at: NOW.toISOString(), is_complete: false }];
    setup({ progress });
    const shipped = await dataOf(APP_121);
    expect(shipped.resume).toEqual({ flow: 'v2', step: 'v2_plan', data: { goal: 'lose_weight' }, updatedAt: NOW.toISOString() });
    setup({ progress });
    expect(JSON.stringify(await dataOf(APP_122))).toBe(JSON.stringify(shipped));
  });
});

describe('prefill for conversion@1 callers', () => {
  it('token, both switches on (the defaults), onboarding open, no saved step, active commitment', async () => {
    setup();
    const data = await dataOf(APP_122);
    expect(data.prefill).toEqual(PREFILL);
    expect(tablesRead).toContain('user_commitments');
  });

  it('carries no body measurement, no activity level, no time zone and no ids', async () => {
    setup();
    const prefill = (await dataOf(APP_122)).prefill as Record<string, unknown>;
    expect(Object.keys(prefill).sort()).toEqual(['dayNumber', 'daysPerWeek', 'equipment', 'goal', 'source', 'startDate', 'templateKey']);
    const text = JSON.stringify(prefill);
    expect(text).not.toMatch(/height|weight|birth|gender|sex|activity|timezone|Tokyo|New_York/i);
    expect(text).not.toContain('181');
    expect(text).not.toContain('83.5');
    expect(text).not.toContain(USER);
    expect(text).not.toContain(COMMITMENT.id);
  });

  it.each([
    ['conversion_sprint_enabled is off', () => setConfig({ conversion_sprint_enabled: 'off' })],
    ['onboarding_web_prefill is off', () => setConfig({ onboarding_web_prefill: 'off' })],
    ['onboarding is completed', () => Object.assign(db.getRows('profiles')[0], { onboarding_completed: true })],
    ['an onboarding step is saved', () => db.seed('onboarding_progress', [{ user_id: USER, flow: 'v2', step: 'v3_goal', data: {}, updated_at: NOW.toISOString(), is_complete: false }])],
    ['a step of an unknown flow is saved', () => db.seed('onboarding_progress', [{ user_id: USER, flow: 'legacy', step: 'profile', data: {}, updated_at: NOW.toISOString(), is_complete: false }])],
    ['there is no commitment', () => db.getRows('user_commitments').splice(0)],
    ['the commitment is completed', () => Object.assign(db.getRows('user_commitments')[0], { status: 'completed', completed_at: NOW.toISOString() })],
    ['the commitment is abandoned', () => Object.assign(db.getRows('user_commitments')[0], { status: 'abandoned' })],
    ['the commitment belongs to someone else', () => Object.assign(db.getRows('user_commitments')[0], { user_id: '66666666-6666-4666-8666-666666666666' })],
    ['the 21 days are over (stored status still active)', () => Object.assign(db.getRows('user_commitments')[0], { start_date: '2026-12-01', end_date: '2026-12-21' })],
    ['the commitment read fails', () => (failingTables.user_commitments = { code: '42P01', message: 'relation "user_commitments" does not exist' })],
    ['the progress read fails (never taken for "no saved step")', () => (failingTables.onboarding_progress = { code: '57014', message: 'statement timeout' })],
  ] as Array<[string, () => unknown]>)('absent when %s', async (_label, arrange) => {
    setup();
    arrange();
    const data = await dataOf(APP_122);
    expect(data).not.toHaveProperty('prefill');
    expect(Object.keys(data)).toEqual(SHIPPED_DATA_KEYS);
  });

  it('with a switch off the commitment and the progress are not read a second time', async () => {
    setup();
    setConfig({ onboarding_web_prefill: 'off' });
    await dataOf(APP_122);
    expect(tablesRead).not.toContain('user_commitments');
    expect(tablesRead.filter((t) => t === 'onboarding_progress')).toHaveLength(1);
  });

  it('a 1.2.2 caller who finished onboarding, or has a step to resume, costs no extra read at all', async () => {
    setup({ profile: { onboarding_completed: true } });
    await dataOf(APP_122);
    expect([...new Set(tablesRead)].sort()).toEqual(['onboarding_progress', 'profiles']);

    setup({ progress: [{ user_id: USER, flow: 'v2', step: 'v2_plan', data: {}, updated_at: NOW.toISOString(), is_complete: false }] });
    const data = await dataOf(APP_122);
    expect(data.resume).toMatchObject({ step: 'v2_plan' });
    expect([...new Set(tablesRead)].sort()).toEqual(['onboarding_progress', 'profiles']);
    expect(tablesRead.filter((t) => t === 'onboarding_progress')).toHaveLength(1);
  });

  it('a row with an empty step is no saved step', async () => {
    setup({ progress: [{ user_id: USER, flow: 'v2', step: null, data: {}, updated_at: NOW.toISOString(), is_complete: false }] });
    expect((await dataOf(APP_122)).prefill).toEqual(PREFILL);
  });

  it('the newest active commitment wins', async () => {
    setup({
      commitments: [
        { ...COMMITMENT, id: 'old', commitment_key: 'older', goal: 'lose_weight', equipment: 'bodyweight', days_per_week: 5, committed_at: '2026-12-20T15:00:00Z', start_date: '2026-12-20', end_date: '2027-01-09' },
        COMMITMENT,
      ],
    });
    expect((await dataOf(APP_122)).prefill).toEqual(PREFILL);
  });

  describe('dayNumber is counted in the commitment time zone, not the profile zone or UTC', () => {
    // 03:00Z on 3 January: still 2 January in Los Angeles, already 3 January in Tokyo and in UTC.
    const at = new Date('2027-01-03T03:00:00Z');
    it.each([
      ['America/Los_Angeles', 1],
      ['America/New_York', 1],
      ['Asia/Tokyo', 2],
    ])('%s → day %i', async (timezone, dayNumber) => {
      vi.setSystemTime(at);
      setup({ commitments: [{ ...COMMITMENT, timezone }] });
      expect((await dataOf(APP_122)).prefill).toMatchObject({ startDate: '2027-01-02', dayNumber });
    });

    it('day 21 on the last day', async () => {
      vi.setSystemTime(new Date('2027-01-22T15:00:00Z'));
      setup();
      expect((await dataOf(APP_122)).prefill).toMatchObject({ dayNumber: 21 });
    });
  });

  it('a commitment without a training place or template sends nulls, never a guess', async () => {
    setup({ commitments: [{ ...COMMITMENT, equipment: null, template_key: null }] });
    expect((await dataOf(APP_122)).prefill).toEqual({ ...PREFILL, equipment: null, templateKey: null });
  });
});

describe('errors and schema', () => {
  it('401 is unchanged, with or without the token', async () => {
    setup();
    authed = false;
    for (const headers of [{}, APP_122]) {
      const res = await call(headers);
      expect(res.status).toBe(401);
      expect((await res.json()).error.code).toBe('UNAUTHORIZED');
    }
  });

  it('the fixture rows use only columns of the production schema snapshot', () => {
    const relations = snapshot.relations as Record<string, string[]>;
    for (const column of Object.keys(COMMITMENT)) expect(relations.user_commitments).toContain(column);
    expect(relations.onboarding_progress).toEqual(expect.arrayContaining(['user_id', 'flow', 'step', 'data', 'updated_at', 'is_complete']));
  });

  it('the prefill reads name exactly the columns the decision uses, all in the schema snapshot', async () => {
    setup();
    await dataOf(APP_122);
    const relations = snapshot.relations as Record<string, string[]>;
    // One narrow read of the commitment: the decision's own column list, nothing else (no `*`).
    expect(selects.user_commitments).toEqual([WEB_PREFILL_COMMITMENT_COLUMNS.join(', ')]);
    for (const column of WEB_PREFILL_COMMITMENT_COLUMNS) expect(relations.user_commitments).toContain(column);
    // The saved-step read asks for `step` only (the other progress read is the resume one, unchanged).
    expect(selects.onboarding_progress).toContain('step');
    expect(relations.onboarding_progress).toContain('step');
    // Its filters and ordering use real columns too.
    for (const column of ['user_id', 'status', 'committed_at']) expect(relations.user_commitments).toContain(column);
  });
});
