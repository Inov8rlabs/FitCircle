/** /api/admin/remote-config/** — auth, validation (400 + paths), CRUD, audit, preview, changes, estimate (TRIAL_FIRST_SPEC §6.5). */
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetRemoteConfigCache, RemoteConfigService } from '@/lib/remote-config/service';
import { createAdminSupabase } from '@/lib/supabase-admin';

import { FakeSupabase } from '../../../../../__tests__/helpers/fake-supabase';
import { PUT as PUT_DEFAULT } from '../[key]/default/route';
import { POST as ESTIMATE } from '../[key]/estimate/route';
import { POST as CREATE_RULE } from '../[key]/rules/route';
import { GET as CHANGES } from '../changes/route';
import { POST as PREVIEW } from '../preview/route';
import { GET as LIST } from '../route';
import { DELETE as DELETE_RULE, PATCH as PATCH_RULE } from '../rules/[id]/route';

vi.mock('@/lib/supabase-admin', () => ({ createAdminSupabase: vi.fn() }));
let authedUser: Record<string, any> | null = null;
vi.mock('@/lib/middleware/mobile-auth', () => ({
  requireMobileAuth: vi.fn(async () => {
    if (!authedUser) throw new Error('Unauthorized');
    return { ...authedUser };
  }),
}));

const SECRET = 'admin-secret';
const ADMIN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const USER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const OTHER = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

let db: FakeSupabase;
beforeEach(() => {
  vi.stubEnv('ADMIN_API_SECRET', SECRET);
  db = new FakeSupabase({
    remote_config_rules: {},
    remote_config_defaults: { uniqueKey: ['config_key'] },
    remote_config_changes: {},
    profiles: {
      uniqueKey: ['id'],
      rows: [
        { id: ADMIN, email: 'ani@inov8rlabs.com', is_admin: true, created_at: '2026-01-01T00:00:00Z' },
        { id: USER, email: 'u@example.com', is_admin: false, created_at: '2026-11-01T00:00:00Z' },
        { id: OTHER, email: 'o@example.com', is_admin: false, created_at: '2026-06-01T00:00:00Z' },
      ],
    },
    user_attribution: { rows: [{ user_id: USER, channel: 'apple_ads', country: 'US', platform: 'ios' }] },
    experiment_assignments: {},
  });
  vi.mocked(createAdminSupabase).mockReturnValue(db as any);
  authedUser = null;
  resetRemoteConfigCache();
});
afterEach(() => vi.unstubAllEnvs());

const secret = { authorization: `Bearer ${SECRET}`, 'x-admin-actor': 'ani@inov8rlabs.com' };
const req = (path: string, opts: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) =>
  new NextRequest(`https://api.test${path}`, {
    method: opts.method ?? 'GET',
    headers: { ...(opts.headers ?? secret), ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
const keyParams = (key: string) => ({ params: Promise.resolve({ key }) });
const idParams = (id: string) => ({ params: Promise.resolve({ id }) });
const json = async (res: Response) => ({ status: res.status, body: await res.json() });
const KEY = 'free_food_ai_analyses_total';

describe('auth', () => {
  it('no auth → 401; non-admin → 403; admin session and secret → 200', async () => {
    expect((await LIST(req('/api/admin/remote-config', { headers: {} }))).status).toBe(401);
    authedUser = { id: USER, is_admin: false };
    expect((await LIST(req('/api/admin/remote-config', { headers: { authorization: 'Bearer user' } }))).status).toBe(403);
    authedUser = { id: ADMIN, is_admin: true, email: 'ani@inov8rlabs.com' };
    expect((await LIST(req('/api/admin/remote-config', { headers: { authorization: 'Bearer user' } }))).status).toBe(200);
    expect((await LIST(req('/api/admin/remote-config'))).status).toBe(200);
  });

  it('secret writes must name the actor', async () => {
    const res = await PUT_DEFAULT(req(`/api/admin/remote-config/${KEY}/default`, { method: 'PUT', body: { value: 7 }, headers: { authorization: `Bearer ${SECRET}` } }), keyParams(KEY));
    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe('missing_actor');
  });
});

describe('GET list', () => {
  it('returns every registry key with bounds, code default, admin default and rules', async () => {
    const { status, body } = await json(await LIST(req('/api/admin/remote-config')));
    expect(status).toBe(200);
    expect(body.data.keys).toEqual([
      expect.objectContaining({ key: 'free_food_ai_analyses_total', type: 'int', min: 0, max: 1000, codeDefault: 5, default: null, rules: [], unit: expect.any(String), description: expect.any(String) }),
      expect.objectContaining({ key: 'free_fitzy_messages_per_day', type: 'int', min: 0, max: 200, codeDefault: 0, default: null, rules: [] }),
      expect.objectContaining({ key: 'trial_days', type: 'int', min: 1, max: 31, codeDefault: 7, default: null, rules: [] }),
      expect.objectContaining({ key: 'integrity_enforce_android', type: 'enum', options: ['block', 'log', 'off'], min: null, max: null, codeDefault: 'block', default: null, rules: [] }),
      expect.objectContaining({ key: 'integrity_device_error_fail_open', type: 'enum', options: ['true', 'false'], codeDefault: 'true', default: null, rules: [] }),
      expect.objectContaining({ key: 'integrity_internal_error_policy', type: 'enum', options: ['block', 'fail_open'], codeDefault: 'block', default: null, rules: [] }),
      // Security allow-lists: no itemPattern, so Admin Tools shows them read-only.
      expect.objectContaining({ key: 'integrity_bypass_user_ids', type: 'string_list', maxItems: 200, itemPattern: null, min: null, max: null, codeDefault: [], default: null, rules: [] }),
      expect.objectContaining({
        key: 'integrity_reviewer_emails',
        type: 'string_list',
        maxItems: 200,
        itemPattern: null,
        codeDefault: ['fitcircle.user@gmail.com', '@cloudtestlabaccounts.com'],
        default: null,
        rules: [],
      }),
      // Retention fixes (2026-11-09): kill switches + the Day-1 hour.
      expect.objectContaining({ key: 'day1_morning_push', type: 'enum', options: ['on', 'off'], codeDefault: 'on', default: null, rules: [] }),
      expect.objectContaining({ key: 'day1_morning_push_hour', type: 'int', min: 6, max: 11, codeDefault: 8, default: null, rules: [] }),
      expect.objectContaining({ key: 'quiet_hours_deferral', type: 'enum', options: ['on', 'off'], codeDefault: 'on', default: null, rules: [] }),
      // Paywall default plan (docs/PAYWALL_DEFAULT_PLAN.md).
      expect.objectContaining({ key: 'paywall_default_plan', type: 'enum', options: ['annual', 'monthly'], codeDefault: 'annual', default: null, rules: [] }),
      expect.objectContaining({ key: 'paywall_badge_plan', type: 'enum', options: ['annual', 'monthly', 'none'], codeDefault: 'annual', default: null, rules: [] }),
      expect.objectContaining({ key: 'streak_shield_earn_interval_days', type: 'int', min: 3, max: 60, codeDefault: 7, default: null, rules: [] }),
      expect.objectContaining({ key: 'streak_shield_starter_count', type: 'int', min: 0, max: 3, codeDefault: 2, default: null, rules: [] }),
      expect.objectContaining({ key: 'streak_shield_max_balance', type: 'int', min: 1, max: 10, codeDefault: 3, default: null, rules: [] }),
      expect.objectContaining({ key: 'paywall_trial_timeline', type: 'enum', options: ['on', 'off'], codeDefault: 'on', default: null, rules: [] }),
      // Release 1.1.5 engagement (docs/ENGAGEMENT_115_SPEC.md §8).
      expect.objectContaining({ key: 'free_food_ai_daily_after_total', type: 'int', min: 0, max: 50, codeDefault: 0, default: null, rules: [] }),
      expect.objectContaining({ key: 'free_fitzy_messages_per_week', type: 'int', min: 0, max: 100, codeDefault: 0, default: null, rules: [] }),
      expect.objectContaining({ key: 'meal_share_prompt', type: 'enum', options: ['on', 'off'], codeDefault: 'on', default: null, rules: [] }),
      expect.objectContaining({ key: 'meal_share_large_circle_threshold', type: 'int', min: 2, max: 500, codeDefault: 20, default: null, rules: [] }),
      expect.objectContaining({ key: 'streak_save_offer', type: 'enum', options: ['on', 'off'], codeDefault: 'on', default: null, rules: [] }),
      expect.objectContaining({ key: 'streak_save_offer_min_streak', type: 'int', min: 2, max: 30, codeDefault: 3, default: null, rules: [] }),
      expect.objectContaining({ key: 'streak_milestone_push', type: 'enum', options: ['on', 'off'], codeDefault: 'on', default: null, rules: [] }),
      expect.objectContaining({ key: 'dont_miss_twice_push', type: 'enum', options: ['on', 'off'], codeDefault: 'on', default: null, rules: [] }),
      expect.objectContaining({ key: 'circle_daily_summary_post', type: 'enum', options: ['on', 'off'], codeDefault: 'off', default: null, rules: [] }),
      // Rewarded Pro (docs/REWARDED_PRO_SPEC.md §1).
      expect.objectContaining({ key: 'rewarded_ads_enabled', type: 'int', min: 0, max: 1, codeDefault: 1, default: null, rules: [] }),
      expect.objectContaining({ key: 'rewarded_pro_pass_hours', type: 'int', min: 1, max: 168, codeDefault: 24, default: null, rules: [] }),
      expect.objectContaining({ key: 'rewarded_pro_pass_window_days', type: 'int', min: 0, max: 60, codeDefault: 7, default: null, rules: [] }),
      expect.objectContaining({ key: 'rewarded_feed_offer', type: 'enum', options: ['auto', 'pro_pass'], codeDefault: 'auto', default: null, rules: [] }),
      expect.objectContaining({ key: 'rewarded_pro_pass_max_per_day', type: 'int', min: 0, max: 5, codeDefault: 1, default: null, rules: [] }),
      expect.objectContaining({ key: 'rewarded_fitzy_messages', type: 'int', min: 1, max: 100, codeDefault: 10, default: null, rules: [] }),
      expect.objectContaining({ key: 'rewarded_fitzy_max_per_day', type: 'int', min: 0, max: 10, codeDefault: 2, default: null, rules: [] }),
      expect.objectContaining({ key: 'rewarded_shield_max_per_week', type: 'int', min: 0, max: 7, codeDefault: 1, default: null, rules: [] }),
      expect.objectContaining({ key: 'rewarded_require_ssv', type: 'int', min: 0, max: 1, codeDefault: 0, default: null, rules: [] }),
      expect.objectContaining({ key: 'onboarding_paywall_skip_allowed', type: 'int', min: 0, max: 1, codeDefault: 0, default: null, rules: [] }),
      expect.objectContaining({ key: 'ads_keywords', type: 'string_list', default: null, rules: [] }),
      expect.objectContaining({ key: 'ads_content_urls', type: 'string_list', codeDefault: ['https://www.fitcircle.ai/'], default: null, rules: [] }),
      expect.objectContaining({ key: 'winner_pro_days', type: 'int', min: 0, max: 31, codeDefault: 7, default: null, rules: [] }),
      expect.objectContaining({ key: 'workouts_free_plan_limit', type: 'int', min: 1, max: 50, codeDefault: 3, default: null, rules: [] }),
      // Workouts 1.2.0 teaser card (docs/WORKOUTS_SPEC.md §10.5).
      expect.objectContaining({ key: 'workouts_teaser_enabled', type: 'enum', options: ['true', 'false'], codeDefault: 'true', default: null, rules: [] }),
      expect.objectContaining({ key: 'workouts_teaser_cooldown_days', type: 'int', min: 0, max: 60, codeDefault: 7, default: null, rules: [] }),
      expect.objectContaining({
        key: 'workouts_teaser_media_slugs',
        type: 'string_list',
        maxItems: 10,
        itemPattern: '^[a-z0-9][a-z0-9-]{1,79}$',
        codeDefault: ['goblet-squat', 'barbell-front-squat', 'dumbbell-bench-press', 'romanian-deadlift'],
        default: null,
        rules: [],
      }),
      // Wave 0: Q5 Conversion & Survival Sprint + Web Workouts v1.2.0 (docs/WAVE0_Q5_SPRINT_SPEC.md §7).
      expect.objectContaining({ key: 'wave0_q5_enabled', type: 'enum', options: ['on', 'off'], codeDefault: 'on', default: null, rules: [] }),
      expect.objectContaining({ key: 'onboarding_blueprint_enabled', type: 'enum', options: ['on', 'off'], codeDefault: 'on', default: null, rules: [] }),
      expect.objectContaining({ key: 'starter_squad_enabled', type: 'enum', options: ['on', 'off'], codeDefault: 'on', default: null, rules: [] }),
      expect.objectContaining({ key: 'starter_squad_cooldown_days', type: 'int', min: 1, max: 30, codeDefault: 5, default: null, rules: [] }),
      expect.objectContaining({ key: 'quick_save_enabled', type: 'enum', options: ['on', 'off'], codeDefault: 'on', default: null, rules: [] }),
      expect.objectContaining({
        key: 'paywall_offering_id',
        type: 'enum',
        options: ['default', 'q5_trial_14d', 'q5_trial_7d', 'q5_annual_3999_7d', 'q5_annual_3999_3d'],
        codeDefault: 'default',
        default: null,
        rules: [],
      }),
      expect.objectContaining({ key: 'web_workouts_enabled', type: 'enum', options: ['on', 'off'], codeDefault: 'on', default: null, rules: [] }),
      // Tiered pricing + exit-save (docs/PAYWALL_DEFAULT_PLAN.md §6). Every default ships dark.
      expect.objectContaining({ key: 'paywall_anchor_mode', type: 'enum', options: ['monthly_12x', 'reference_annual', 'none'], codeDefault: 'monthly_12x', default: null, rules: [] }),
      expect.objectContaining({ key: 'paywall_exit_save_enabled', type: 'enum', options: ['on', 'off'], codeDefault: 'off', default: null, rules: [] }),
      expect.objectContaining({
        key: 'paywall_exit_save_offering_id',
        type: 'enum',
        options: ['none', 'q5_exit_save_2999', 'q5_exit_save_2999_notrial'],
        codeDefault: 'none',
        default: null,
        rules: [],
      }),
      expect.objectContaining({
        key: 'paywall_exit_save_placements',
        type: 'enum',
        options: ['onboarding_only', 'onboarding_and_gates', 'all_closable'],
        codeDefault: 'onboarding_and_gates',
        default: null,
        rules: [],
      }),
      expect.objectContaining({ key: 'paywall_exit_save_on_cancel', type: 'enum', options: ['on', 'off'], codeDefault: 'on', default: null, rules: [] }),
      expect.objectContaining({ key: 'paywall_exit_save_cooldown_days', type: 'int', min: 1, max: 90, codeDefault: 30, default: null, rules: [] }),
      // Trial sync exclusion list (docs/TRIAL_SYNC.md §3.4): editable in Admin Tools, so the pattern is exposed.
      expect.objectContaining({
        key: 'trial_sync_excluded_products',
        type: 'string_list',
        maxItems: 20,
        itemPattern: '^[A-Za-z0-9][A-Za-z0-9._:-]{0,149}$',
        min: null,
        max: null,
        codeDefault: [],
        default: null,
        rules: [],
      }),
      // Conversion sprint (docs/CONVERSION_SPRINT_SPEC.md §3.2): 24 keys, in registry order.
      expect.objectContaining({ key: 'conversion_sprint_enabled', type: 'enum', options: ['on', 'off'], codeDefault: 'on', default: null, rules: [] }),
      expect.objectContaining({ key: 'trial_comeback', type: 'enum', options: ['off', 'on'], codeDefault: 'off', default: null, rules: [] }),
      expect.objectContaining({ key: 'trial_comeback_window_hours', type: 'int', min: 24, max: 168, codeDefault: 48, default: null, rules: [] }),
      expect.objectContaining({ key: 'trial_comeback_open_days', type: 'int', min: 1, max: 30, codeDefault: 14, default: null, rules: [] }),
      expect.objectContaining({ key: 'trial_comeback_lockout_days', type: 'int', min: 0, max: 365, codeDefault: 30, default: null, rules: [] }),
      expect.objectContaining({ key: 'trial_comeback_deadline_copy', type: 'enum', options: ['off', 'on'], codeDefault: 'off', default: null, rules: [] }),
      expect.objectContaining({ key: 'trial_comeback_auto_present', type: 'enum', options: ['on', 'off'], codeDefault: 'on', default: null, rules: [] }),
      expect.objectContaining({ key: 'trial_comeback_push', type: 'enum', options: ['off', 'saved_plan'], codeDefault: 'saved_plan', default: null, rules: [] }),
      expect.objectContaining({ key: 'trial_comeback_prior_price', type: 'enum', options: ['any', 'current_ladder'], codeDefault: 'any', default: null, rules: [] }),
      expect.objectContaining({ key: 'trial_recap', type: 'enum', options: ['off', 'conversion_clients', 'all_clients'], codeDefault: 'conversion_clients', default: null, rules: [] }),
      expect.objectContaining({ key: 'trial_recap_push', type: 'enum', options: ['on', 'off'], codeDefault: 'on', default: null, rules: [] }),
      expect.objectContaining({ key: 'first_meal_result', type: 'enum', options: ['on', 'off'], codeDefault: 'on', default: null, rules: [] }),
      expect.objectContaining({ key: 'first_meal_result_wait_s', type: 'int', min: 5, max: 45, codeDefault: 20, default: null, rules: [] }),
      expect.objectContaining({ key: 'onboarding_web_prefill', type: 'enum', options: ['on', 'off'], codeDefault: 'on', default: null, rules: [] }),
      expect.objectContaining({ key: 'paywall_fitzy_tile', type: 'enum', options: ['on', 'off'], codeDefault: 'on', default: null, rules: [] }),
      expect.objectContaining({ key: 'paywall_trigger_heroes', type: 'enum', options: ['on', 'off'], codeDefault: 'on', default: null, rules: [] }),
      expect.objectContaining({ key: 'scan_meter_surfaces', type: 'enum', options: ['legacy', 'all'], codeDefault: 'all', default: null, rules: [] }),
      expect.objectContaining({ key: 'pass_keep_pro_hours', type: 'int', min: 0, max: 24, codeDefault: 3, default: null, rules: [] }),
      expect.objectContaining({ key: 'web_funnel', type: 'enum', options: ['off', 'on'], codeDefault: 'off', default: null, rules: [] }),
      expect.objectContaining({
        key: 'web_funnel_trial_countries',
        type: 'string_list',
        maxItems: 60,
        itemPattern: '^[A-Z]{2}$',
        min: null,
        max: null,
        codeDefault: ['US'],
        default: null,
        rules: [],
      }),
      expect.objectContaining({ key: 'web_checkout_terms_consent', type: 'enum', options: ['off', 'on'], codeDefault: 'off', default: null, rules: [] }),
      expect.objectContaining({ key: 'web_billing_v2', type: 'enum', options: ['on', 'off'], codeDefault: 'on', default: null, rules: [] }),
      expect.objectContaining({ key: 'web_billing_emails', type: 'enum', options: ['on', 'off'], codeDefault: 'on', default: null, rules: [] }),
      // The owner's setup-check record: edited in Admin Tools (Readiness view), so the pattern is exposed.
      expect.objectContaining({
        key: 'conversion_manual_checks',
        type: 'string_list',
        maxItems: 30,
        itemPattern: '^[a-z0-9_]{2,60}(=[0-9]{1,3})?$',
        min: null,
        max: null,
        codeDefault: [],
        default: null,
        rules: [],
      }),
    ]);
  });
});

describe('defaults', () => {
  it('set → audited; null resets to the code default; out of bounds → 400 with path', async () => {
    let r = await json(await PUT_DEFAULT(req(`/api/admin/remote-config/${KEY}/default`, { method: 'PUT', body: { value: 8 } }), keyParams(KEY)));
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ key: KEY, default: { value: 8, updatedBy: 'ani@inov8rlabs.com' }, codeDefault: 5 });
    expect(await RemoteConfigService.value(KEY, { userId: USER })).toBe(8);

    r = await json(await PUT_DEFAULT(req(`/api/admin/remote-config/${KEY}/default`, { method: 'PUT', body: { value: 1001 } }), keyParams(KEY)));
    expect(r.status).toBe(400);
    expect(r.body.error).toMatchObject({ code: 'VALIDATION_ERROR', details: { issues: [{ path: 'value', message: expect.stringContaining('between 0 and 1000') }] } });

    r = await json(await PUT_DEFAULT(req(`/api/admin/remote-config/${KEY}/default`, { method: 'PUT', body: {} }), keyParams(KEY)));
    expect(r.status).toBe(400);

    r = await json(await PUT_DEFAULT(req(`/api/admin/remote-config/${KEY}/default`, { method: 'PUT', body: { value: null } }), keyParams(KEY)));
    expect(r.body.data).toMatchObject({ default: null, codeDefault: 5 });
    expect(await RemoteConfigService.value(KEY, { userId: USER })).toBe(5);

    const audit = db.getRows('remote_config_changes');
    expect(audit.map((a) => [a.target, a.action, a.actor])).toEqual([
      ['default', 'create', 'ani@inov8rlabs.com'],
      ['default', 'delete', 'ani@inov8rlabs.com'],
    ]);
    expect(audit[0]).toMatchObject({ before: null, after: expect.objectContaining({ value: 8 }) });
  });

  it('enum keys (paywall plan): admin default + rule are stored as strings and validated against the options', async () => {
    const K = 'paywall_default_plan';
    let r = await json(await PUT_DEFAULT(req(`/api/admin/remote-config/${K}/default`, { method: 'PUT', body: { value: 'monthly' } }), keyParams(K)));
    expect(r.status).toBe(200);
    expect(db.getRows('remote_config_defaults')).toEqual([expect.objectContaining({ config_key: K, value: 'monthly' })]);
    expect(await RemoteConfigService.enumValue(K, { userId: null })).toBe('monthly');

    r = await json(await PUT_DEFAULT(req(`/api/admin/remote-config/${K}/default`, { method: 'PUT', body: { value: 'none' } }), keyParams(K)));
    expect(r.status).toBe(400);
    expect(r.body.error.details.issues).toEqual([{ path: 'value', message: 'Expected one of: annual, monthly' }]);

    const created = await json(
      await CREATE_RULE(
        req(`/api/admin/remote-config/paywall_badge_plan/rules`, { method: 'POST', body: { name: 'Android no badge', enabled: true, priority: 1, audience: { platforms: ['android'] }, value: 'none' } }),
        keyParams('paywall_badge_plan')
      )
    );
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({ value: 'none', valid: true });
    expect(await RemoteConfigService.enumValue('paywall_badge_plan', { userId: null, platform: 'android' })).toBe('none');
    expect(await RemoteConfigService.enumValue('paywall_badge_plan', { userId: null, platform: 'ios' })).toBe('annual');
  });

  it('unknown key → 404', async () => {
    expect((await PUT_DEFAULT(req('/api/admin/remote-config/nope/default', { method: 'PUT', body: { value: 1 } }), keyParams('nope'))).status).toBe(404);
  });
});

describe('rules', () => {
  const body = { name: 'Apple Ads US', enabled: true, priority: 10, audience: { channels: ['apple_ads'], countries: ['us'] }, value: 10 };

  it('create → 201 + audit; PATCH → audit with before/after; DELETE → audit; the value resolves per user', async () => {
    const created = await json(await CREATE_RULE(req(`/api/admin/remote-config/${KEY}/rules`, { method: 'POST', body }), keyParams(KEY)));
    expect(created.status).toBe(201);
    const rule = created.body.data;
    expect(rule).toMatchObject({ key: KEY, name: 'Apple Ads US', enabled: true, priority: 10, audience: { channels: ['apple_ads'], countries: ['US'] }, value: 10, valid: true, createdBy: 'ani@inov8rlabs.com' });
    expect(await RemoteConfigService.value(KEY, { userId: USER, country: 'US' })).toBe(10);
    expect(await RemoteConfigService.value(KEY, { userId: OTHER, country: 'US' })).toBe(5); // no attribution → channel unknown

    const patched = await json(await PATCH_RULE(req(`/api/admin/remote-config/rules/${rule.id}`, { method: 'PATCH', body: { value: 12, enabled: false } }), idParams(rule.id)));
    expect(patched.status).toBe(200);
    expect(patched.body.data).toMatchObject({ value: 12, enabled: false, updatedBy: 'ani@inov8rlabs.com' });
    expect(await RemoteConfigService.value(KEY, { userId: USER, country: 'US' })).toBe(5); // disabled

    const del = await json(await DELETE_RULE(req(`/api/admin/remote-config/rules/${rule.id}`, { method: 'DELETE' }), idParams(rule.id)));
    expect(del.body.data).toEqual({ deleted: true, id: rule.id });
    expect(db.getRows('remote_config_rules')).toHaveLength(0);

    const audit = db.getRows('remote_config_changes');
    expect(audit.map((a) => [a.target, a.action, a.rule_id])).toEqual([
      ['rule', 'create', rule.id],
      ['rule', 'update', rule.id],
      ['rule', 'delete', rule.id],
    ]);
    expect(audit[1].before).toMatchObject({ value: 10, enabled: true });
    expect(audit[1].after).toMatchObject({ value: 12, enabled: false });

    const changes = await json(await CHANGES(req(`/api/admin/remote-config/changes?key=${KEY}`)));
    expect(changes.body.data.changes).toHaveLength(3);
    expect(changes.body.data.changes[0]).toMatchObject({ key: KEY, target: 'rule', actor: 'ani@inov8rlabs.com' });
  });

  it('validation errors come back as 400 with field paths', async () => {
    const bad = await json(
      await CREATE_RULE(req(`/api/admin/remote-config/${KEY}/rules`, { method: 'POST', body: { ...body, audience: { countries: ['USA'], platforms: ['windows'], bogus: 1 } } }), keyParams(KEY))
    );
    expect(bad.status).toBe(400);
    const paths = bad.body.error.details.issues.map((i: any) => i.path);
    expect(paths).toEqual(expect.arrayContaining(['audience.countries.0', 'audience.platforms.0']));

    const badValue = await json(await CREATE_RULE(req(`/api/admin/remote-config/free_fitzy_messages_per_day/rules`, { method: 'POST', body: { ...body, value: 500 } }), keyParams('free_fitzy_messages_per_day')));
    expect(badValue.status).toBe(400);
    expect(badValue.body.error.details.issues).toEqual([{ path: 'value', message: 'Expected an integer between 0 and 200' }]);

    const noName = await json(await CREATE_RULE(req(`/api/admin/remote-config/${KEY}/rules`, { method: 'POST', body: { value: 3 } }), keyParams(KEY)));
    expect(noName.status).toBe(400);
    expect(noName.body.error.details.issues.map((i: any) => i.path)).toContain('name');

    expect((await PATCH_RULE(req('/api/admin/remote-config/rules/00000000-0000-4000-8000-000000000999', { method: 'PATCH', body: { value: 1 } }), idParams('00000000-0000-4000-8000-000000000999'))).status).toBe(404);
    expect(db.getRows('remote_config_changes')).toHaveLength(0);
  });
});

describe('preview + estimate', () => {
  it('preview shows value + source per key and the context used', async () => {
    await CREATE_RULE(req(`/api/admin/remote-config/${KEY}/rules`, { method: 'POST', body: { name: 'iOS', enabled: true, priority: 1, audience: { platforms: ['ios'] }, value: 9 } }), keyParams(KEY));
    await PUT_DEFAULT(req('/api/admin/remote-config/free_fitzy_messages_per_day/default', { method: 'PUT', body: { value: 2 } }), keyParams('free_fitzy_messages_per_day'));
    const { status, body } = await json(await PREVIEW(req('/api/admin/remote-config/preview', { method: 'POST', body: { userId: USER } })));
    expect(status).toBe(200);
    expect(body.data.values).toEqual({
      free_food_ai_analyses_total: { value: 9, source: 'rule', ruleId: expect.any(String), ruleName: 'iOS' },
      free_fitzy_messages_per_day: { value: 2, source: 'default' },
      trial_days: { value: 7, source: 'code' },
      integrity_enforce_android: { value: 'block', source: 'code' },
      integrity_device_error_fail_open: { value: 'true', source: 'code' },
      integrity_internal_error_policy: { value: 'block', source: 'code' },
      integrity_bypass_user_ids: { value: [], source: 'code' },
      integrity_reviewer_emails: { value: ['fitcircle.user@gmail.com', '@cloudtestlabaccounts.com'], source: 'code' },
      day1_morning_push: { value: 'on', source: 'code' },
      day1_morning_push_hour: { value: 8, source: 'code' },
      quiet_hours_deferral: { value: 'on', source: 'code' },
      paywall_default_plan: { value: 'annual', source: 'code' },
      paywall_badge_plan: { value: 'annual', source: 'code' },
      paywall_trial_timeline: { value: 'on', source: 'code' },
      streak_shield_earn_interval_days: { value: 7, source: 'code' },
      streak_shield_starter_count: { value: 2, source: 'code' },
      streak_shield_max_balance: { value: 3, source: 'code' },
      free_food_ai_daily_after_total: { value: 0, source: 'code' },
      free_fitzy_messages_per_week: { value: 0, source: 'code' },
      meal_share_prompt: { value: 'on', source: 'code' },
      meal_share_large_circle_threshold: { value: 20, source: 'code' },
      streak_save_offer: { value: 'on', source: 'code' },
      streak_save_offer_min_streak: { value: 3, source: 'code' },
      streak_milestone_push: { value: 'on', source: 'code' },
      dont_miss_twice_push: { value: 'on', source: 'code' },
      circle_daily_summary_post: { value: 'off', source: 'code' },
      rewarded_ads_enabled: { value: 1, source: 'code' },
      rewarded_pro_pass_hours: { value: 24, source: 'code' },
      rewarded_pro_pass_window_days: { value: 7, source: 'code' },
      rewarded_feed_offer: { value: 'auto', source: 'code' },
      rewarded_pro_pass_max_per_day: { value: 1, source: 'code' },
      rewarded_fitzy_messages: { value: 10, source: 'code' },
      rewarded_fitzy_max_per_day: { value: 2, source: 'code' },
      rewarded_shield_max_per_week: { value: 1, source: 'code' },
      rewarded_require_ssv: { value: 0, source: 'code' },
      onboarding_paywall_skip_allowed: { value: 0, source: 'code' },
      ads_keywords: { value: ['fitness', 'workout', 'gym', 'sports', 'running', 'healthy eating', 'nutrition', 'mobile games'], source: 'code' },
      ads_content_urls: { value: ['https://www.fitcircle.ai/'], source: 'code' },
      winner_pro_days: { value: 7, source: 'code' },
      workouts_free_plan_limit: { value: 3, source: 'code' },
      workouts_teaser_enabled: { value: 'true', source: 'code' },
      workouts_teaser_cooldown_days: { value: 7, source: 'code' },
      workouts_teaser_media_slugs: { value: ['goblet-squat', 'barbell-front-squat', 'dumbbell-bench-press', 'romanian-deadlift'], source: 'code' },
      wave0_q5_enabled: { value: 'on', source: 'code' },
      onboarding_blueprint_enabled: { value: 'on', source: 'code' },
      starter_squad_enabled: { value: 'on', source: 'code' },
      starter_squad_cooldown_days: { value: 5, source: 'code' },
      quick_save_enabled: { value: 'on', source: 'code' },
      paywall_offering_id: { value: 'default', source: 'code' },
      web_workouts_enabled: { value: 'on', source: 'code' },
      paywall_anchor_mode: { value: 'monthly_12x', source: 'code' },
      paywall_exit_save_enabled: { value: 'off', source: 'code' },
      paywall_exit_save_offering_id: { value: 'none', source: 'code' },
      paywall_exit_save_placements: { value: 'onboarding_and_gates', source: 'code' },
      paywall_exit_save_on_cancel: { value: 'on', source: 'code' },
      paywall_exit_save_cooldown_days: { value: 30, source: 'code' },
      trial_sync_excluded_products: { value: [], source: 'code' },
      conversion_sprint_enabled: { value: 'on', source: 'code' },
      trial_comeback: { value: 'off', source: 'code' },
      trial_comeback_window_hours: { value: 48, source: 'code' },
      trial_comeback_open_days: { value: 14, source: 'code' },
      trial_comeback_lockout_days: { value: 30, source: 'code' },
      trial_comeback_deadline_copy: { value: 'off', source: 'code' },
      trial_comeback_auto_present: { value: 'on', source: 'code' },
      trial_comeback_push: { value: 'saved_plan', source: 'code' },
      trial_comeback_prior_price: { value: 'any', source: 'code' },
      trial_recap: { value: 'conversion_clients', source: 'code' },
      trial_recap_push: { value: 'on', source: 'code' },
      first_meal_result: { value: 'on', source: 'code' },
      first_meal_result_wait_s: { value: 20, source: 'code' },
      onboarding_web_prefill: { value: 'on', source: 'code' },
      paywall_fitzy_tile: { value: 'on', source: 'code' },
      paywall_trigger_heroes: { value: 'on', source: 'code' },
      scan_meter_surfaces: { value: 'all', source: 'code' },
      pass_keep_pro_hours: { value: 3, source: 'code' },
      web_funnel: { value: 'off', source: 'code' },
      web_funnel_trial_countries: { value: ['US'], source: 'code' },
      web_checkout_terms_consent: { value: 'off', source: 'code' },
      web_billing_v2: { value: 'on', source: 'code' },
      web_billing_emails: { value: 'on', source: 'code' },
      conversion_manual_checks: { value: [], source: 'code' },
    });
    expect(body.data.context).toMatchObject({ platform: 'ios', country: 'US', channel: 'apple_ads', signupAt: '2026-11-01T00:00:00Z' });
    expect((await PREVIEW(req('/api/admin/remote-config/preview', { method: 'POST', body: { userId: 'x' } }))).status).toBe(400);
  });

  it('estimate counts matching users (approximate; app version ignored)', async () => {
    const { body } = await json(await ESTIMATE(req(`/api/admin/remote-config/${KEY}/estimate`, { method: 'POST', body: { audience: { channels: ['apple_ads'], appVersionGte: '1.2.0' } } }), keyParams(KEY)));
    expect(body.data).toEqual({ count: 1, total: 3, approximate: true, ignored: ['appVersionGte'] });
    const signup = await json(await ESTIMATE(req(`/api/admin/remote-config/${KEY}/estimate`, { method: 'POST', body: { audience: { signupAfter: '2026-05-01' } } }), keyParams(KEY)));
    expect(signup.body.data.count).toBe(2);
  });
});
