/**
 * Conversion sprint switches, the capability token and the manual-check readers
 * (docs/CONVERSION_SPRINT_SPEC.md §3.1, §3.2, §12.4).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const rc = vi.hoisted(() => ({
  /** key → value served by remote config; a key that is absent serves its code default. */
  values: {} as Record<string, unknown>,
  /** keys whose read rejects. */
  failing: new Set<string>(),
  calls: [] as Array<{ key: string; ctx: unknown }>,
}));

vi.mock('@/lib/remote-config', async (importOriginal) => {
  const actual = await importOriginal<typeof RemoteConfigModule>();
  const read = async (key: string, ctx: unknown) => {
    rc.calls.push({ key, ctx });
    if (rc.failing.has(key)) throw new Error(`remote config read failed: ${key}`);
    return key in rc.values ? rc.values[key] : actual.codeDefault(key as Parameters<typeof actual.codeDefault>[0]);
  };
  return { ...actual, RemoteConfigService: { enumValue: read, value: read, listValue: read } };
});

import { ANALYTICS_EVENT_NAMES } from '@/lib/analytics/events.generated';
import { CONVERSION_CLIENT_FEATURE, declaresConversion, offersCapable } from '@/lib/conversion/client-feature';
import {
  CONVERSION_MANUAL_CHECK_IDS,
  ConversionFlags,
  hasManualCheck,
  isConversionManualCheckId,
  renewalNoticeDays,
  type ResolvedConversionFlags,
} from '@/lib/conversion/flags';
import { PAYWALL_EXIT_SAVE_CLIENT_FEATURE } from '@/lib/paywall/exit-save';
import { REMOTE_CONFIG_KEYS, validValue } from '@/lib/remote-config';
import type * as RemoteConfigModule from '@/lib/remote-config';

import plan from '../../../../../../analytics/tracking-plan.json';

const CTX = { userId: 'u-1', platform: 'ios' as const, appVersion: '1.2.2', country: 'US' };

/** What every switch resolves to with nothing set in Admin Tools (the code defaults of §3.2). */
const DEFAULTS: ResolvedConversionFlags = {
  master: true,
  trialComeback: false,
  trialComebackWindowHours: 48,
  trialComebackOpenDays: 14,
  trialComebackLockoutDays: 30,
  trialComebackDeadlineCopy: false,
  trialComebackAutoPresent: false,
  trialComebackPush: 'off',
  trialComebackPriorPrice: 'any',
  trialRecap: 'conversion_clients',
  trialRecapPush: true,
  firstMealResult: true,
  firstMealResultWaitSeconds: 20,
  onboardingWebPrefill: true,
  paywallFitzyTile: true,
  paywallTriggerHeroes: true,
  scanMeterSurfaces: 'all',
  passKeepProHours: 3,
  webFunnel: false,
  webFunnelTrialCountries: ['US'],
  webCheckoutTermsConsent: false,
  webBillingV2: true,
  webBillingEmails: true,
  manualChecks: [],
};

/** Everything switched on. */
const ALL_ON = {
  conversion_sprint_enabled: 'on',
  trial_comeback: 'on',
  trial_comeback_deadline_copy: 'on',
  web_funnel: 'on',
  web_checkout_terms_consent: 'on',
};

beforeEach(() => {
  rc.values = {};
  rc.failing = new Set();
  rc.calls = [];
});

describe('ConversionFlags.resolve', () => {
  it('code defaults: setup-dependent features are off, the rest are on', async () => {
    expect(await ConversionFlags.resolve(CTX)).toEqual(DEFAULTS);
  });

  it('reads exactly the 24 keys of §3.2, each once, with the caller\'s context', async () => {
    await ConversionFlags.resolve(CTX);
    const keys = rc.calls.map((c) => c.key);
    const registry = REMOTE_CONFIG_KEYS as string[];
    expect(keys).toEqual(registry.slice(registry.indexOf('conversion_sprint_enabled')));
    expect(keys).toHaveLength(24);
    for (const c of rc.calls) expect(c.ctx).toBe(CTX);
  });

  it('with everything on: the comeback switches, the funnel and the terms consent turn on', async () => {
    rc.values = { ...ALL_ON };
    expect(await ConversionFlags.resolve(CTX)).toEqual({
      ...DEFAULTS,
      trialComeback: true,
      trialComebackDeadlineCopy: true,
      trialComebackAutoPresent: true,
      trialComebackPush: 'saved_plan',
      webFunnel: true,
      webCheckoutTermsConsent: true,
    });
  });

  it('master off removes every app and web surface; the web billing keys and the raw numbers stay', async () => {
    rc.values = {
      ...ALL_ON,
      conversion_sprint_enabled: 'off',
      trial_recap: 'all_clients',
      trial_comeback_window_hours: 72,
      trial_comeback_open_days: 10,
      trial_comeback_lockout_days: 60,
      first_meal_result_wait_s: 30,
      pass_keep_pro_hours: 6,
      web_funnel_trial_countries: ['US', 'CA'],
      conversion_manual_checks: ['stripe_terms_url'],
    };
    expect(await ConversionFlags.resolve(CTX)).toEqual({
      master: false,
      trialComeback: false,
      trialComebackWindowHours: 72,
      trialComebackOpenDays: 10,
      trialComebackLockoutDays: 60,
      trialComebackDeadlineCopy: false,
      trialComebackAutoPresent: false,
      trialComebackPush: 'off',
      trialComebackPriorPrice: 'any',
      trialRecap: 'off',
      trialRecapPush: false,
      firstMealResult: false,
      firstMealResultWaitSeconds: 30,
      onboardingWebPrefill: false,
      paywallFitzyTile: false,
      paywallTriggerHeroes: false,
      scanMeterSurfaces: 'legacy',
      passKeepProHours: 0,
      webFunnel: false,
      webFunnelTrialCountries: ['US', 'CA'],
      // Not under the master (§13): the web billing changes have their own keys.
      webCheckoutTermsConsent: true,
      webBillingV2: true,
      webBillingEmails: true,
      manualChecks: ['stripe_terms_url'],
    });
  });

  it('the web billing keys switch off on their own, whatever the master says', async () => {
    for (const master of ['on', 'off']) {
      rc.values = { conversion_sprint_enabled: master, web_billing_v2: 'off', web_billing_emails: 'off', web_checkout_terms_consent: 'off' };
      expect(await ConversionFlags.resolve(CTX)).toMatchObject({ webBillingV2: false, webBillingEmails: false, webCheckoutTermsConsent: false });
    }
  });

  it('each pillar reverts on its own while the master is on', async () => {
    const off = async (key: string, value: unknown = 'off') => {
      rc.values = { ...ALL_ON, [key]: value };
      return ConversionFlags.resolve(CTX);
    };
    expect(await off('first_meal_result')).toMatchObject({ master: true, firstMealResult: false, paywallFitzyTile: true });
    expect(await off('onboarding_web_prefill')).toMatchObject({ onboardingWebPrefill: false, firstMealResult: true });
    expect(await off('paywall_fitzy_tile')).toMatchObject({ paywallFitzyTile: false, paywallTriggerHeroes: true });
    expect(await off('paywall_trigger_heroes')).toMatchObject({ paywallTriggerHeroes: false, paywallFitzyTile: true });
    expect(await off('scan_meter_surfaces', 'legacy')).toMatchObject({ scanMeterSurfaces: 'legacy', paywallTriggerHeroes: true });
    expect(await off('web_funnel')).toMatchObject({ webFunnel: false, trialComeback: true });
    expect(await off('pass_keep_pro_hours', 0)).toMatchObject({ passKeepProHours: 0, master: true });
    expect(await off('trial_comeback_prior_price', 'current_ladder')).toMatchObject({ trialComebackPriorPrice: 'current_ladder' });
  });

  it('trial_comeback off stops the push, the auto-present and the deadline sentence with it', async () => {
    rc.values = { ...ALL_ON, trial_comeback: 'off' };
    expect(await ConversionFlags.resolve(CTX)).toMatchObject({
      master: true,
      trialComeback: false,
      trialComebackPush: 'off',
      trialComebackAutoPresent: false,
      trialComebackDeadlineCopy: false,
    });
  });

  it('the comeback sub-switches revert on their own', async () => {
    rc.values = { ...ALL_ON, trial_comeback_push: 'off', trial_comeback_auto_present: 'off', trial_comeback_deadline_copy: 'off' };
    expect(await ConversionFlags.resolve(CTX)).toMatchObject({
      trialComeback: true,
      trialComebackPush: 'off',
      trialComebackAutoPresent: false,
      trialComebackDeadlineCopy: false,
    });
  });

  it('trial recap: the push goes only while the card is served', async () => {
    rc.values = { trial_recap: 'all_clients' };
    expect(await ConversionFlags.resolve(CTX)).toMatchObject({ trialRecap: 'all_clients', trialRecapPush: true });
    rc.values = { trial_recap: 'off' };
    expect(await ConversionFlags.resolve(CTX)).toMatchObject({ trialRecap: 'off', trialRecapPush: false });
    rc.values = { trial_recap_push: 'off' };
    expect(await ConversionFlags.resolve(CTX)).toMatchObject({ trialRecap: 'conversion_clients', trialRecapPush: false });
  });

  it('a remote-config read failure resolves to the code default of that key', async () => {
    rc.values = { ...ALL_ON, conversion_sprint_enabled: 'off', pass_keep_pro_hours: 9, web_funnel_trial_countries: ['GB'], conversion_manual_checks: ['apps_122_live'] };
    rc.failing = new Set(REMOTE_CONFIG_KEYS as string[]);
    expect(await ConversionFlags.resolve(CTX)).toEqual(DEFAULTS);
  });

  it('one failed key does not take the others down', async () => {
    rc.values = { ...ALL_ON };
    rc.failing = new Set(['trial_comeback']);
    // trial_comeback falls back to its default (off); everything else keeps its value.
    expect(await ConversionFlags.resolve(CTX)).toMatchObject({ master: true, trialComeback: false, webFunnel: true, webCheckoutTermsConsent: true });
  });

  it('works for a signed-out caller (userId null), the way /start resolves web_funnel', async () => {
    rc.values = { web_funnel: 'on' };
    const ctx = { userId: null, platform: 'web' as const };
    expect((await ConversionFlags.resolve(ctx)).webFunnel).toBe(true);
    expect(rc.calls.every((c) => c.ctx === ctx)).toBe(true);
  });
});

describe('ConversionFlags.pillar', () => {
  it('is the pillar under the master, in two reads', async () => {
    expect(await ConversionFlags.pillar('paywall_fitzy_tile', CTX)).toBe(true);
    expect(rc.calls.map((c) => c.key)).toEqual(['conversion_sprint_enabled', 'paywall_fitzy_tile']);

    rc.values = { paywall_fitzy_tile: 'off' };
    expect(await ConversionFlags.pillar('paywall_fitzy_tile', CTX)).toBe(false);
    rc.values = { conversion_sprint_enabled: 'off' };
    expect(await ConversionFlags.pillar('paywall_fitzy_tile', CTX)).toBe(false);
  });

  it('agrees with resolve for every pillar, on, off and at the defaults', async () => {
    const pillars = [
      ['trial_comeback', 'trialComeback'],
      ['first_meal_result', 'firstMealResult'],
      ['onboarding_web_prefill', 'onboardingWebPrefill'],
      ['paywall_fitzy_tile', 'paywallFitzyTile'],
      ['paywall_trigger_heroes', 'paywallTriggerHeroes'],
      ['web_funnel', 'webFunnel'],
    ] as const;
    for (const values of [{}, { ...ALL_ON }, { conversion_sprint_enabled: 'off', ...Object.fromEntries(pillars.map(([k]) => [k, 'on'])) }, Object.fromEntries(pillars.map(([k]) => [k, 'off']))]) {
      rc.values = values;
      const all = await ConversionFlags.resolve(CTX);
      for (const [key, field] of pillars) expect(await ConversionFlags.pillar(key, CTX), `${key} with ${JSON.stringify(values)}`).toBe(all[field]);
    }
  });

  it('a failed read falls back to the code default (web_funnel stays off, the tile stays on)', async () => {
    rc.values = { web_funnel: 'on', paywall_fitzy_tile: 'off' };
    rc.failing = new Set(['web_funnel', 'paywall_fitzy_tile', 'conversion_sprint_enabled']);
    expect(await ConversionFlags.pillar('web_funnel', CTX)).toBe(false);
    expect(await ConversionFlags.pillar('paywall_fitzy_tile', CTX)).toBe(true);
  });
});

describe('conversion_manual_checks readers (§12.4)', () => {
  it('lists exactly the twelve ids of §12.4, each a valid item of the registry key', () => {
    expect([...CONVERSION_MANUAL_CHECK_IDS]).toEqual([
      'stripe_terms_url',
      'terms_trial_section',
      'counsel_consent_text',
      'stripe_renewal_notice_days',
      'stripe_portal_no_save_switch',
      'stripe_statement_descriptor',
      'apps_122_live',
      'd11_funnel_free_path',
      'play_resubscribe_off_annual_save',
      'd3_apple_gap_accepted',
      'web_rules_reviewed',
      'lifecycle_copy_reviewed',
    ]);
    const stored = CONVERSION_MANUAL_CHECK_IDS.map((id) => (id === 'stripe_renewal_notice_days' ? `${id}=30` : id));
    expect(validValue('conversion_manual_checks', stored)).toEqual(stored);
  });

  it('hasManualCheck: a recorded id passes, an absent one does not', () => {
    const items = ['stripe_terms_url', 'd3_apple_gap_accepted'];
    expect(hasManualCheck(items, 'stripe_terms_url')).toBe(true);
    expect(hasManualCheck(items, 'd3_apple_gap_accepted')).toBe(true);
    expect(hasManualCheck(items, 'play_resubscribe_off_annual_save')).toBe(false);
    expect(hasManualCheck([], 'stripe_terms_url')).toBe(false);
    expect(hasManualCheck(null, 'stripe_terms_url')).toBe(false);
    expect(hasManualCheck(undefined, 'stripe_terms_url')).toBe(false);
  });

  it('hasManualCheck ignores an id that §12.4 does not list, even when it is stored', () => {
    const items = ['made_up_check', 'stripe_terms_url_v2', 'web_funnel', 'another_check=12'];
    expect(validValue('conversion_manual_checks', items)).toEqual(items); // the key accepts them
    for (const id of ['made_up_check', 'stripe_terms_url_v2', 'web_funnel', 'another_check', 'another_check=12', '']) {
      expect(hasManualCheck(items, id)).toBe(false);
      expect(isConversionManualCheckId(id)).toBe(false);
    }
  });

  it('a bare id is not satisfied by an entry that carries a number, and the other way round', () => {
    expect(hasManualCheck(['stripe_terms_url=1'], 'stripe_terms_url')).toBe(false);
    expect(hasManualCheck(['stripe_renewal_notice_days'], 'stripe_renewal_notice_days')).toBe(false);
    expect(hasManualCheck(['stripe_renewal_notice_days=30'], 'stripe_renewal_notice_days=30')).toBe(false);
  });

  it('stripe_renewal_notice_days passes only with a lead time from 15 to 45 days', () => {
    for (const n of [15, 30, 45]) expect(hasManualCheck([`stripe_renewal_notice_days=${n}`], 'stripe_renewal_notice_days')).toBe(true);
    for (const n of [0, 1, 7, 14, 46, 60, 999]) expect(hasManualCheck([`stripe_renewal_notice_days=${n}`], 'stripe_renewal_notice_days')).toBe(false);
  });

  it('renewalNoticeDays: the recorded number, whatever its value, or null', () => {
    expect(renewalNoticeDays(['stripe_terms_url', 'stripe_renewal_notice_days=30'])).toBe(30);
    expect(renewalNoticeDays(['stripe_renewal_notice_days=7'])).toBe(7);
    expect(renewalNoticeDays(['stripe_renewal_notice_days=030'])).toBe(30);
    expect(renewalNoticeDays(['stripe_renewal_notice_days'])).toBeNull();
    expect(renewalNoticeDays(['other_check=30', 'xstripe_renewal_notice_days=30'])).toBeNull();
    expect(renewalNoticeDays([])).toBeNull();
    expect(renewalNoticeDays(null)).toBeNull();
    // Recorded twice (the owner corrected it): the later entry wins.
    expect(renewalNoticeDays(['stripe_renewal_notice_days=7', 'stripe_renewal_notice_days=30'])).toBe(30);
    expect(hasManualCheck(['stripe_renewal_notice_days=30', 'stripe_renewal_notice_days=7'], 'stripe_renewal_notice_days')).toBe(false);
  });
});

describe('capability token (§3.1)', () => {
  const req = (headers: Record<string, string>) => new Request('https://api.test/api/mobile/offers', { headers });

  it('the constant is conversion@1, and the exit-save token it pairs with is the pricing build\'s', () => {
    expect(CONVERSION_CLIENT_FEATURE).toBe('conversion@1');
    expect(PAYWALL_EXIT_SAVE_CLIENT_FEATURE).toBe('paywall_exit_save@1');
    // offersCapable keeps its own copy of that string (the module is a leaf): this pins the two together.
    expect(offersCapable(req({ 'x-client-features': `${CONVERSION_CLIENT_FEATURE},${PAYWALL_EXIT_SAVE_CLIENT_FEATURE}` }))).toBe(true);
  });

  it('declaresConversion: exact token, case-insensitive, anywhere in the list', () => {
    expect(declaresConversion(req({ 'x-client-features': 'chat_badge, paywall_exit_save@1, conversion@1' }))).toBe(true);
    expect(declaresConversion(req({ 'x-client-features': 'Conversion@1' }))).toBe(true);
    for (const features of ['', 'conversion', 'conversion@10', 'conversion@2', 'xconversion@1', 'conversion@1x', 'paywall_exit_save@1']) {
      expect(declaresConversion(req({ 'x-client-features': features }))).toBe(false);
    }
    expect(declaresConversion(req({}))).toBe(false);
  });

  it('offersCapable: conversion@1 with paywall_exit_save@1 (an app)', () => {
    expect(offersCapable(req({ 'x-client-features': 'chat_badge, workouts@1, paywall_exit_save@1, conversion@1', 'x-app-platform': 'ios' }))).toBe(true);
    expect(offersCapable(req({ 'x-client-features': 'conversion@1,paywall_exit_save@1', 'x-app-platform': 'android' }))).toBe(true);
    expect(offersCapable(req({ 'x-client-features': 'conversion@1,paywall_exit_save@1' }))).toBe(true);
  });

  it('offersCapable: conversion@1 with X-App-Platform web (the web call shape; it never sends paywall_exit_save@1)', () => {
    expect(offersCapable(req({ 'x-client-features': 'conversion@1', 'x-app-platform': 'web', 'x-client-timezone': 'America/New_York' }))).toBe(true);
    expect(offersCapable(req({ 'x-client-features': 'conversion@1', 'x-app-platform': ' Web ' }))).toBe(true);
    // The older header name is read the same way everywhere else (readExperimentRequestInfo).
    expect(offersCapable(req({ 'x-client-features': 'conversion@1', 'x-platform': 'web' }))).toBe(true);
  });

  it('offersCapable: false otherwise', () => {
    // An app that declares conversion@1 without paywall_exit_save@1 is served no offers (§13).
    expect(offersCapable(req({ 'x-client-features': 'conversion@1', 'x-app-platform': 'ios' }))).toBe(false);
    expect(offersCapable(req({ 'x-client-features': 'conversion@1', 'x-app-platform': 'android' }))).toBe(false);
    expect(offersCapable(req({ 'x-client-features': 'conversion@1' }))).toBe(false);
    expect(offersCapable(req({ 'x-client-features': 'conversion@1', 'x-app-platform': 'website' }))).toBe(false);
    // Without conversion@1 nothing else counts: a shipped 1.2.2-pricing app, the web without the token, no headers.
    expect(offersCapable(req({ 'x-client-features': 'paywall_exit_save@1', 'x-app-platform': 'ios' }))).toBe(false);
    expect(offersCapable(req({ 'x-app-platform': 'web' }))).toBe(false);
    expect(offersCapable(req({ 'x-client-features': 'conversion@10,paywall_exit_save@1', 'x-app-platform': 'web' }))).toBe(false);
    expect(offersCapable(req({}))).toBe(false);
    // The app platform header wins over the legacy one (same precedence as the rest of the backend).
    expect(offersCapable(req({ 'x-client-features': 'conversion@1', 'x-app-platform': 'ios', 'x-platform': 'web' }))).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------
// Tracking plan 47 (docs/CONVERSION_SPRINT_SPEC.md §10). The plan file is edited once, by the
// foundation slice; this pins what the iOS, Android and web call sites are generated from.
// ---------------------------------------------------------------------------------------------
describe('tracking plan 47 (§10)', () => {
  interface PlanProp {
    name: string;
    type: string;
    required?: boolean;
    enum?: string;
    values?: string[];
    description?: string;
  }
  interface PlanEvent {
    name: string;
    platforms: string[];
    properties: PlanProp[];
  }
  const events = new Map((plan.events as PlanEvent[]).map((e) => [e.name, e]));
  const enums = plan.enums as Record<string, string[]>;
  /** `name:type`, `?` after the name of an optional property; enums as their plan enum key or their inline values. */
  const sig = (p: PlanProp) => `${p.name}${p.required ? '' : '?'}:${p.type === 'enum' ? (p.enum ?? (p.values ?? []).join('|')) : p.type}`;
  const shape = (name: string) => {
    const e = events.get(name);
    return e ? { platforms: e.platforms, properties: e.properties.map(sig) } : null;
  };

  const ALL = ['ios', 'android', 'web'];
  const APPS = ['ios', 'android'];
  const WEB = ['web'];

  it('is version 47 or later, and the web file was generated from it', () => {
    expect(plan.version).toBeGreaterThanOrEqual(47);
    expect([...ANALYTICS_EVENT_NAMES]).toEqual((plan.events as PlanEvent[]).map((e) => e.name));
  });

  it.each<[string, string[], string[]]>([
    ['Comeback Offer Viewed', ALL, ['variant:comeback_offer_variant', 'surface:comeback_offer_surface', 'deadline_shown:bool', 'percent_off?:int', 'hours_left?:int', 'trial_offered?:bool']],
    ['Comeback Offer Claimed', ALL, ['variant:comeback_offer_variant', 'surface:comeback_offer_surface', 'trial_offered:bool']],
    ['Comeback Offer Dismissed', ALL, ['variant:comeback_offer_variant', 'surface:comeback_offer_surface', 'reason:not_now|see_all_plans|expired|unavailable']],
    ['Comeback Offer Unavailable', ALL, ['reason:offering_missing|not_cheaper|currency_mismatch|store_unavailable|offline|purchases_not_allowed']],
    ['Onboarding Meal Result Viewed', APPS, ['input:photo|description|example', 'outcome:ready|timeout|failed|example', 'wait_seconds?:int', 'has_note?:bool']],
    ['Onboarding Meal Result Action', APPS, ['action:save|review|not_now|retake|describe|skip|snap_own']],
    ['Last Free Scan Prompt Viewed', ALL, ['mode:scan_allowance_mode', 'surface:inline|paywall']],
    ['Onboarding Web Prefill Applied', APPS, ['day_number:int']],
    ['Keep Pro Banner Viewed', ALL, ['surface:keep_pro_surface', 'minutes_left:int', 'trial_offered:bool']],
    ['Keep Pro Banner Tapped', ALL, ['surface:keep_pro_surface', 'minutes_left:int']],
    ['Keep Pro Banner Dismissed', ALL, ['surface:keep_pro_surface']],
    ['Web Funnel Step Viewed', WEB, ['step:quiz_goal|quiz_obstacle|quiz_place|quiz_days|quiz_activity|reveal|ready|finish|checkout|done', 'tagged:bool', 'landing?:new_year|food_log|workouts']],
    ['Web Funnel Quiz Completed', WEB, ['goal:lose_weight|build_muscle|stay_active|eat_healthier', 'obstacle:logging|workouts|alone|schedule', 'equipment:full_gym|home_dumbbells|bodyweight', 'days_per_week:int']],
    ['Web Funnel Plan Chosen', WEB, ['choice:annual|monthly|free', 'trial_offered:bool', 'trial_days?:int']],
    ['Web Funnel Checkout Returned', WEB, ['state:trial_started|active|processing|failed']],
  ])('%s: platforms and exactly the properties of §10', (name, platforms, properties) => {
    expect(shape(name)).toEqual({ platforms, properties });
  });

  it('the shared enums carry the values of §4.3, §8.2 and §8.3', () => {
    expect(enums.comeback_offer_variant).toEqual(['saved_plan', 'trial_activity', 'generic']);
    expect(enums.comeback_offer_surface).toEqual(['card', 'push', 'auto', 'workouts', 'upgrade_page', 'dashboard_banner']);
    expect(enums.keep_pro_surface).toEqual(['home', 'workouts', 'fitzy', 'food_log', 'web_dashboard']);
    expect(enums.paywall_hero_kind).toEqual(['none', 'meal_photo', 'meal_macros', 'fitzy_message', 'workout_plan', 'workout_demo', 'comeback_plan', 'comeback_activity']);
    // The existing enum is reused, not copied or widened.
    expect(enums.scan_allowance_mode).toEqual(['starter', 'daily', 'exhausted']);
  });

  it('existing events only gain optional properties (shipped call sites keep compiling)', () => {
    const paywallViewed = events.get('Paywall Viewed');
    expect(paywallViewed?.platforms).toEqual(ALL);
    expect(paywallViewed?.properties.map(sig)).toEqual([
      'source:string',
      'is_hard?:bool',
      'trial_eligible?:bool',
      'intro_eligibility?:intro_eligibility',
      'trial_days_offered?:int',
      'paywall_layout?:string',
      'plan?:plan',
      'plans_shown?:bool',
      'offerings_error?:string',
      'default_plan?:default_plan',
      'default_plan_source?:default_plan_source',
      'trial_timeline_shown?:bool',
      'paywall_position?:paywall_position',
      'hero_kind?:paywall_hero_kind',
      'fitzy_tile_shown?:bool',
    ]);
    // `source` stays a plain string; the three new contexts are named in its description.
    const source = paywallViewed?.properties.find((p) => p.name === 'source');
    for (const value of ['trial_comeback', 'pass_keep_pro', 'food_scan_last']) expect(source?.description).toContain(value);

    expect(shape('Food Scan Meter Viewed')).toEqual({
      platforms: ALL,
      properties: [
        'mode:scan_allowance_mode',
        'remaining?:int',
        'is_last?:bool',
        'surface?:add_food_sheet|meal_preview|camera|food_log_header|onboarding_result|photo_composer|logger_entry|voice_entry|describe_entry|web_photo_log|web_quick_log|web_food_log_new',
      ],
    });
  });

  it("the pricing build's three exit-offer events are unchanged", () => {
    const exitOffer = ['source:string', 'trigger:paywall_exit_trigger', 'exit_offering_id:string', 'discount_percent:int', 'is_hard:bool', 'primary_offering_id?:string', 'trial_eligible?:bool', 'trial_days_offered?:int'];
    for (const name of ['Paywall Exit Offer Viewed', 'Paywall Exit Offer Claimed', 'Paywall Exit Offer Dismissed']) {
      expect(shape(name), name).toEqual({ platforms: ALL, properties: exitOffer });
    }
    expect(enums.paywall_exit_trigger).toEqual(['dismiss', 'later', 'purchase_cancelled', 'checkout_cancelled', 'exit_intent']);
  });

  it('counts, booleans and enums only: no free text, no identifier, no health value on any new event', () => {
    const added = (plan.events as PlanEvent[]).filter((e) => /^(Comeback Offer|Onboarding Meal Result|Last Free Scan|Onboarding Web Prefill|Keep Pro Banner|Web Funnel) /.test(e.name));
    expect(added).toHaveLength(15);
    for (const e of added) {
      for (const p of e.properties) {
        expect(['int', 'bool', 'enum'], `${e.name}.${p.name}`).toContain(p.type);
        // Free text is already impossible (no string type); these would be identifiers, money or health values.
        expect(p.name, `${e.name}.${p.name}`).not.toMatch(/(^|_)(id|email|name|price|amount|currency|calories|kcal|protein|weight|height|age|sex)$/);
      }
    }
  });
});
