/**
 * Shipped-client compatibility for GET /api/mobile/paywall/config after the tiered pricing +
 * exit-save fields were added (docs/PAYWALL_DEFAULT_PLAN.md §6).
 *
 * The new fields (anchorMode, exitSave) and the tiered offering ids are served ONLY to callers that
 * declare X-Client-Features paywall_exit_save@1 (1.2.2+). Every app in the stores (1.1.5 to 1.2.1)
 * must keep receiving the payload it receives today, whatever the new remote-config keys say. This
 * file replays the X-Client-Features strings the released 1.2.1 apps really send, plus a request with
 * no such header, against (1) nothing configured and (2) every new key switched on, and asserts:
 *
 *  - the `data` key set is exactly today's,
 *  - the `data` JSON text is byte-identical to the one served with none of the new keys configured,
 *  - the released decoders accept it and resolve no offering override (so the paywall keeps loading
 *    RevenueCat's current offering: today's prices, no exit offer).
 *
 * Decoders mirror the models the released apps ship:
 *  - iOS 1.2.1 (FitCircle-iOS a68841a8, Core/Services/PaywallConfigClient.swift): `PaywallConfig`
 *    custom `init(from:)`; every field read with `try? decodeIfPresent`, unknown plan → annual,
 *    `trialTimeline` not a Bool → true, `offeringId` trimmed and nil when blank or "default".
 *    Unknown keys are ignored by Codable. Envelope `{ data: PaywallConfig? }`, nil → fallback.
 *  - Android 1.2.1 (Fitcircle-Android 222e17b, features/paywall/PaywallConfig.kt): kotlinx
 *    `PaywallConfigDto` with `defaultPlan` / `badgePlan` / `offeringId` as `String?`,
 *    `trialTimeline` / `rewardedOption` / `skipAllowed` as raw `JsonElement?`, `commitment` as a typed
 *    object. Unknown keys ignored; a wrongly typed String field fails the whole decode (fetch → null).
 */
import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { verifyMobileAuth } from '@/lib/middleware/mobile-auth';
import { resetRemoteConfigCache } from '@/lib/remote-config';
import { createAdminSupabase } from '@/lib/supabase-admin';

import { FakeSupabase } from '../../../../../../__tests__/helpers/fake-supabase';
import { GET } from '../route';

vi.mock('@/lib/supabase-admin', () => ({ createAdminSupabase: vi.fn() }));
vi.mock('@/lib/middleware/mobile-auth', () => ({ verifyMobileAuth: vi.fn() }));

const USER = '11111111-2222-3333-4444-555555555555';

/** X-Client-Features exactly as the released 1.2.1 apps send it (addendum §10.2). Do not "tidy" these. */
const IOS_121 =
  'icon_keys,reactions_v2,chat_badge,chat_quiet,challenge_progress_abs,consents_v1,streak_celebration_v1,meal_drafts,rewarded@1,body_measurements,workouts@1,workouts_teaser@1,quick_save@1,starter_squad@1,meta_event_id@1';
const ANDROID_121 =
  'icon_keys,reactions_v2,chat_badge,chat_quiet,consents_v1,streak_celebration_v1,meal_drafts,rewarded@1,body_measurements,workouts@1,workouts_teaser@1,quick_save@1,starter_squad@1,meta_event_id@1';

interface Shipped {
  name: string;
  headers: Record<string, string>;
  /** Today's `data` key set for this caller (rewarded@1 callers also get the Rewarded Pro pair). */
  keys: string[];
  /**
   * Today's `data` JSON text, signed out, nothing configured: the route's own three fields first, then
   * (rewarded@1 only) the Rewarded Pro pair, whose inner text belongs to RewardedProService.
   */
  signedOutDefaults: RegExp;
}

const THREE = '"defaultPlan":"annual","badgePlan":"annual","trialTimeline":true';
const REWARDED_PAIR = /^\{"defaultPlan":"annual","badgePlan":"annual","trialTimeline":true,"rewardedOption":\{"offer":"pro_pass","hours":24,"available":false,[^{}]*\},"skipAllowed":true\}$/;
const SHIPPED: Shipped[] = [
  {
    name: 'iOS 1.2.1',
    headers: { 'x-app-platform': 'ios', 'x-app-version': '1.2.1', 'x-client-features': IOS_121 },
    keys: ['badgePlan', 'defaultPlan', 'rewardedOption', 'skipAllowed', 'trialTimeline'],
    signedOutDefaults: REWARDED_PAIR,
  },
  {
    name: 'Android 1.2.1',
    headers: { 'x-app-platform': 'android', 'x-app-version': '1.2.1', 'x-client-features': ANDROID_121 },
    keys: ['badgePlan', 'defaultPlan', 'rewardedOption', 'skipAllowed', 'trialTimeline'],
    signedOutDefaults: REWARDED_PAIR,
  },
  {
    name: 'no X-Client-Features header',
    headers: { 'x-app-platform': 'ios', 'x-app-version': '1.1.5' },
    keys: ['badgePlan', 'defaultPlan', 'trialTimeline'],
    signedOutDefaults: new RegExp(`^\\{${THREE}\\}$`),
  },
];

type Json = Record<string, any>;
const optStr = (v: unknown) => v == null || typeof v === 'string';

/** iOS 1.2.1 `PaywallConfig.decodeResponse`: what the app ends up with (never fails on a JSON object). */
function iosDecode(body: Json): { defaultPlan: string; badgePlan: string; trialTimeline: boolean; offeringId: string | null } {
  const d = body?.data && typeof body.data === 'object' ? (body.data as Json) : {};
  const offering = typeof d.offeringId === 'string' ? d.offeringId.trim() : '';
  return {
    defaultPlan: ['annual', 'monthly'].includes(d.defaultPlan) ? d.defaultPlan : 'annual',
    badgePlan: ['annual', 'monthly', 'none'].includes(d.badgePlan) ? d.badgePlan : 'annual',
    trialTimeline: typeof d.trialTimeline === 'boolean' ? d.trialTimeline : true,
    offeringId: offering && offering.toLowerCase() !== 'default' ? offering : null,
  };
}

/** Android 1.2.1 `ApiResponse<PaywallConfigDto>`: the fields whose type would fail the kotlinx decode. */
function androidProblems(body: Json): string[] {
  const p: string[] = [];
  if (body?.success !== true || body?.data == null || typeof body.data !== 'object') return ['success && data'];
  const d = body.data as Json;
  for (const k of ['defaultPlan', 'badgePlan', 'offeringId']) if (!optStr(d[k])) p.push(k);
  if (d.commitment != null) {
    const c = d.commitment as Json;
    if (typeof c !== 'object') p.push('commitment');
    else {
      if (c.commitmentKey != null && typeof c.commitmentKey !== 'string') p.push('commitment.commitmentKey');
      for (const k of ['durationDays', 'dayNumber', 'daysPerWeek']) if (c[k] != null && !Number.isInteger(c[k])) p.push(`commitment.${k}`);
      if (!optStr(c.templateName)) p.push('commitment.templateName');
    }
  }
  return p;
}

/** Android 1.2.1 `offeringIdFromWire`. */
const androidOffering = (body: Json): string | null => {
  const v = typeof body?.data?.offeringId === 'string' ? body.data.offeringId.trim() : '';
  return v && v.toLowerCase() !== 'default' ? v : null;
};

let db: FakeSupabase;
const def = (key: string, value: unknown) => ({ config_key: key, value, updated_by: 'a@x', updated_at: '2026-12-24T00:00:00Z' });
let ruleNo = 0;
const rule = (key: string, audience: Record<string, unknown>, value: unknown) => ({
  id: `00000000-0000-4000-8000-${String(++ruleNo).padStart(12, '0')}`,
  config_key: key,
  name: `rule ${ruleNo}`,
  enabled: true,
  priority: 10,
  audience,
  value,
  created_by: null,
  created_at: '2026-12-24T00:00:00Z',
  updated_by: null,
  updated_at: '2026-12-24T00:00:00Z',
});

const call = async (headers: Record<string, string>) => {
  const res = await GET(new NextRequest('https://api.test/api/mobile/paywall/config', { headers }));
  const text = await res.text();
  const body = JSON.parse(text) as Json;
  return { res, body, data: JSON.stringify(body.data) };
};

/** Every new remote-config key switched on, with the tiered primary offering. */
const NEW_KEYS_ON = [
  def('paywall_offering_id', 'q5_annual_3999_7d'),
  def('paywall_anchor_mode', 'reference_annual'),
  def('paywall_exit_save_enabled', 'on'),
  def('paywall_exit_save_offering_id', 'q5_exit_save_2999'),
  def('paywall_exit_save_placements', 'all_closable'),
  def('paywall_exit_save_on_cancel', 'on'),
  def('paywall_exit_save_cooldown_days', 14),
  def('trial_sync_excluded_products', ['com.inov8rlabs.fitcircle.pro.annual_2999_save', 'com.inov8rlabs.fitcircle.pro.annual:annual-save']),
];

const freshDb = () => {
  db = new FakeSupabase({
    remote_config_rules: {},
    remote_config_defaults: { uniqueKey: ['config_key'] },
    user_attribution: {},
    profiles: {},
    experiments: { uniqueKey: ['key'] },
    experiment_assignments: {},
  });
  vi.mocked(createAdminSupabase).mockReset().mockReturnValue(db as any);
  resetRemoteConfigCache();
};

/** A signed-in free user on a soft onboarding_paywall arm whose payload is `payload`. */
const signIn = (payload: Record<string, unknown>) => {
  vi.mocked(verifyMobileAuth).mockResolvedValue({ id: USER });
  db.seed('profiles', [{ id: USER, created_at: '2026-12-20T00:00:00Z', timezone: 'America/New_York', subscription_tier: 'free', onboarding_completed: false }]);
  db.seed('experiment_assignments', [{ experiment_key: 'onboarding_paywall', user_id: USER, arm: 'variantA', reason: 'bucket' }]);
  db.seed('experiments', [
    {
      key: 'onboarding_paywall',
      name: 'Onboarding paywall',
      description: null,
      status: 'running',
      salt: 's',
      arms: [
        { key: 'control', name: 'Plans + trial timeline', weight: 50, payload: { layout: 'plans', paywall: 'soft', trial_timeline: true } },
        { key: 'variantA', name: 'Arm under test', weight: 50, payload },
      ],
      traffic_pct: 100,
      audience: {},
      fallback_arm: 'control',
      winner_arm: null,
    },
  ]);
};

beforeEach(() => {
  freshDb();
  vi.mocked(verifyMobileAuth).mockReset().mockResolvedValue(null);
});

describe.each(SHIPPED)('GET /api/mobile/paywall/config replayed as $name', (client) => {
  const expectTodayShape = (body: Json) => {
    expect(body.success).toBe(true);
    expect(body.error).toBeNull();
    expect(Object.keys(body.data).sort()).toEqual(client.keys);
    expect(Object.keys(body.meta)).toEqual(['requestTime']);
    for (const absent of ['anchorMode', 'exitSave', 'offeringId']) expect(absent in body.data).toBe(false);
    // The released decoders: no problem, and no offering override (the paywall loads offerings.current).
    expect(androidProblems(body)).toEqual([]);
    expect(androidOffering(body)).toBeNull();
    expect(iosDecode(body)).toEqual({ defaultPlan: 'annual', badgePlan: 'annual', trialTimeline: true, offeringId: null });
  };

  it('signed out, nothing configured: today’s exact payload', async () => {
    const { res, body, data } = await call(client.headers);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expectTodayShape(body);
    expect(data).toMatch(client.signedOutDefaults);
  });

  it('signed out, every new key on: byte-identical `data`', async () => {
    const today = await call(client.headers);
    freshDb();
    db.seed('remote_config_defaults', NEW_KEYS_ON);
    const { res, body, data } = await call(client.headers);
    expect(res.status).toBe(200);
    expectTodayShape(body);
    expect(data).toBe(today.data);
    expect(data).toMatch(client.signedOutDefaults);
  });

  it('signed in on an arm that carries a tiered offering and an exit offering: byte-identical `data`', async () => {
    // Today: the same user on an arm without the new payload keys, nothing new configured.
    signIn({ layout: 'plans', paywall: 'soft', trial_timeline: true });
    const today = await call({ ...client.headers, authorization: 'Bearer t' });
    expectTodayShape(today.body);

    freshDb();
    db.seed('remote_config_defaults', NEW_KEYS_ON);
    signIn({ layout: 'plans', paywall: 'soft', trial_timeline: true, offering_id: 'q5_annual_3999_3d', exit_save_offering_id: 'q5_exit_save_2999_notrial' });
    const flipped = await call({ ...client.headers, authorization: 'Bearer t' });
    expectTodayShape(flipped.body);
    expect(flipped.data).toBe(today.data);
  });

  it('a legacy offering keeps being served exactly as today, with every new key on', async () => {
    db.seed('remote_config_defaults', [def('paywall_offering_id', 'q5_trial_7d')]);
    const today = await call(client.headers);
    expect(Object.keys(today.body.data).sort()).toEqual([...client.keys, 'offeringId'].sort());
    expect(today.body.data.offeringId).toBe('q5_trial_7d');

    freshDb();
    db.seed('remote_config_defaults', [...NEW_KEYS_ON.filter((r) => r.config_key !== 'paywall_offering_id'), def('paywall_offering_id', 'q5_trial_7d')]);
    const flipped = await call(client.headers);
    expect(flipped.data).toBe(today.data);
    expect(androidProblems(flipped.body)).toEqual([]);
    expect(androidOffering(flipped.body)).toBe('q5_trial_7d');
    expect(iosDecode(flipped.body).offeringId).toBe('q5_trial_7d');
  });

  it('a tiered arm falls through to the legacy remote value, as if the arm had no offering', async () => {
    db.seed('remote_config_defaults', [def('paywall_offering_id', 'q5_trial_14d')]);
    signIn({ layout: 'plans', paywall: 'soft' });
    const today = await call({ ...client.headers, authorization: 'Bearer t' });
    expect(today.body.data.offeringId).toBe('q5_trial_14d');

    freshDb();
    db.seed('remote_config_defaults', [...NEW_KEYS_ON.filter((r) => r.config_key !== 'paywall_offering_id'), def('paywall_offering_id', 'q5_trial_14d')]);
    signIn({ layout: 'plans', paywall: 'soft', offering_id: 'q5_annual_3999_7d', exit_save_offering_id: 'q5_exit_save_2999' });
    const flipped = await call({ ...client.headers, authorization: 'Bearer t' });
    expect(flipped.data).toBe(today.data);
  });

  it('the recommended flip (legacy default kept, tiered offering as a rule for 1.2.2+): byte-identical `data`', async () => {
    db.seed('remote_config_defaults', [def('paywall_offering_id', 'q5_trial_7d')]);
    const today = await call(client.headers);
    expect(today.body.data.offeringId).toBe('q5_trial_7d');

    freshDb();
    db.seed('remote_config_defaults', [...NEW_KEYS_ON.filter((r) => r.config_key !== 'paywall_offering_id'), def('paywall_offering_id', 'q5_trial_7d')]);
    db.seed('remote_config_rules', [rule('paywall_offering_id', { appVersionGte: '1.2.2' }, 'q5_annual_3999_7d')]);
    const flipped = await call(client.headers);
    expect(flipped.data).toBe(today.data);
    expect(iosDecode(flipped.body).offeringId).toBe('q5_trial_7d');
    expect(androidOffering(flipped.body)).toBe('q5_trial_7d');
  });

  it('a tiered rule with NO version floor above a legacy default is skipped for this caller: byte-identical `data`', async () => {
    db.seed('remote_config_defaults', [def('paywall_offering_id', 'q5_trial_7d')]);
    const today = await call(client.headers);

    freshDb();
    db.seed('remote_config_defaults', [...NEW_KEYS_ON.filter((r) => r.config_key !== 'paywall_offering_id'), def('paywall_offering_id', 'q5_trial_7d')]);
    // A rule every shipped app matches: by platform, and with no audience at all.
    db.seed('remote_config_rules', [rule('paywall_offering_id', { platforms: ['ios', 'android'] }, 'q5_annual_3999_7d'), rule('paywall_offering_id', {}, 'q5_annual_3999_3d')]);
    const flipped = await call(client.headers);
    expect(flipped.data).toBe(today.data);
    expect(iosDecode(flipped.body).offeringId).toBe('q5_trial_7d');
    expect(androidOffering(flipped.body)).toBe('q5_trial_7d');
  });

  it('HAZARD, pinned on purpose: a legacy default REPLACED by a tiered id leaves this caller with no override', async () => {
    // Before the flip the caller was served q5_trial_7d. Overwriting that default removes it for
    // everyone: the old app is never given the tiered id, and nothing is left to fall back to, so its
    // paywall loads RevenueCat's current offering. The key description and docs/PAYWALL_DEFAULT_PLAN.md
    // §6.6 tell the owner to keep the legacy default and add the tiered id as a rule instead.
    db.seed('remote_config_defaults', [def('paywall_offering_id', 'q5_trial_7d')]);
    expect((await call(client.headers)).body.data.offeringId).toBe('q5_trial_7d');

    freshDb();
    db.seed('remote_config_defaults', [def('paywall_offering_id', 'q5_annual_3999_7d')]);
    const { body } = await call(client.headers);
    expectTodayShape(body); // today's key set for a caller with NO override
    expect(iosDecode(body).offeringId).toBeNull();
  });

  it('with the Wave 0 master off: still today’s payload', async () => {
    db.seed('remote_config_defaults', [def('wave0_q5_enabled', 'off')]);
    const today = await call(client.headers);
    freshDb();
    db.seed('remote_config_defaults', [...NEW_KEYS_ON, def('wave0_q5_enabled', 'off')]);
    const { body, data } = await call(client.headers);
    expectTodayShape(body);
    expect(data).toBe(today.data);
    expect(data).toMatch(client.signedOutDefaults);
  });
});

describe('the gate is the token, nothing else', () => {
  it('the same 1.2.1 headers plus paywall_exit_save@1 do get the new fields', async () => {
    db.seed('remote_config_defaults', NEW_KEYS_ON);
    const { body } = await call({ 'x-app-platform': 'ios', 'x-app-version': '1.2.2', 'x-client-features': `${IOS_121},paywall_exit_save@1` });
    expect(body.data).toMatchObject({
      offeringId: 'q5_annual_3999_7d',
      anchorMode: 'reference_annual',
      exitSave: { enabled: true, offeringId: 'q5_exit_save_2999', placements: 'all_closable', triggerOnCancel: true, cooldownDays: 14 },
    });
    // The released decoders ignore unknown keys, so even this payload would decode: the gate exists
    // because a 1.2.1 paywall cannot present the tiered offering honestly, not because it would crash.
    expect(androidProblems(body)).toEqual([]);
  });

  it('the recommended flip serves the tiered offering to 1.2.2 with the token, and the legacy one to 1.2.2 without it', async () => {
    db.seed('remote_config_defaults', [def('paywall_offering_id', 'q5_trial_7d')]);
    db.seed('remote_config_rules', [rule('paywall_offering_id', { appVersionGte: '1.2.2' }, 'q5_annual_3999_7d')]);
    const capable = await call({ 'x-app-platform': 'ios', 'x-app-version': '1.2.2', 'x-client-features': `${IOS_121},paywall_exit_save@1` });
    expect(capable.body.data).toMatchObject({ offeringId: 'q5_annual_3999_7d', anchorMode: 'monthly_12x' });
    const noToken = await call({ 'x-app-platform': 'android', 'x-app-version': '1.2.2', 'x-client-features': ANDROID_121 });
    expect(noToken.body.data.offeringId).toBe('q5_trial_7d');
    expect('anchorMode' in noToken.body.data).toBe(false);
  });

  it('an app version of 1.2.2 without the token gets today’s payload', async () => {
    db.seed('remote_config_defaults', NEW_KEYS_ON);
    const { body } = await call({ 'x-app-platform': 'android', 'x-app-version': '1.2.2', 'x-client-features': ANDROID_121 });
    expect(Object.keys(body.data).sort()).toEqual(['badgePlan', 'defaultPlan', 'rewardedOption', 'skipAllowed', 'trialTimeline']);
  });
});
