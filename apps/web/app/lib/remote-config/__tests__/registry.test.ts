import { describe, expect, it } from 'vitest';

import { REVIEW_EMAILS } from '@/lib/ads/test-users';

import { CLIENT_VISIBLE_KEYS, REMOTE_CONFIG_KEYS, codeDefault, keyDef, validValue } from '../registry';

describe('integrity_reviewer_emails', () => {
  it('defaults to the review demo account(s) and the Play pre-launch robot domain', () => {
    const d = codeDefault('integrity_reviewer_emails') as string[];
    expect(d).toEqual(['fitcircle.user@gmail.com', '@cloudtestlabaccounts.com']);
    for (const e of REVIEW_EMAILS) expect(d).toContain(e);
    expect(validValue('integrity_reviewer_emails', d)).toEqual(d);
  });

  it('accepts exact emails and @domain entries only', () => {
    expect(validValue('integrity_reviewer_emails', ['reviewer@apple.com', '@example.co.uk', 'A.B+c@Gmail.com'])).not.toBeNull();
    for (const bad of ['', 'gmail.com', '@', '@localhost', 'a b@gmail.com', 'x@@gmail.com', '*@gmail.com ']) {
      expect(validValue('integrity_reviewer_emails', [bad])).toBeNull();
    }
  });
});

describe('integrity_device_error_fail_open', () => {
  it('is a true/false switch, default true', () => {
    expect(codeDefault('integrity_device_error_fail_open')).toBe('true');
    expect(validValue('integrity_device_error_fail_open', 'false')).toBe('false');
    expect(validValue('integrity_device_error_fail_open', true)).toBeNull();
    expect(validValue('integrity_device_error_fail_open', 'off')).toBeNull();
  });
});

describe('integrity_internal_error_policy', () => {
  it('is block | fail_open, default block (our bugs fail closed)', () => {
    expect(codeDefault('integrity_internal_error_policy')).toBe('block');
    expect(validValue('integrity_internal_error_policy', 'fail_open')).toBe('fail_open');
    expect(validValue('integrity_internal_error_policy', 'log')).toBeNull();
  });
});

describe('paywall plan keys (docs/PAYWALL_DEFAULT_PLAN.md)', () => {
  it('paywall_default_plan: annual | monthly, default annual', () => {
    expect(codeDefault('paywall_default_plan')).toBe('annual');
    expect(validValue('paywall_default_plan', 'monthly')).toBe('monthly');
    expect(validValue('paywall_default_plan', 'annual')).toBe('annual');
    for (const bad of ['none', 'Annual', 'weekly', '', 1, null]) expect(validValue('paywall_default_plan', bad)).toBeNull();
  });

  it('paywall_badge_plan: annual | monthly | none, default annual', () => {
    expect(codeDefault('paywall_badge_plan')).toBe('annual');
    for (const ok of ['annual', 'monthly', 'none']) expect(validValue('paywall_badge_plan', ok)).toBe(ok);
    for (const bad of ['lifetime', true, ['annual']]) expect(validValue('paywall_badge_plan', bad)).toBeNull();
  });

  it('paywall_trial_timeline: on | off, default on (ENGAGEMENT_115_SPEC §14.1)', () => {
    expect(codeDefault('paywall_trial_timeline')).toBe('on');
    for (const ok of ['on', 'off']) expect(validValue('paywall_trial_timeline', ok)).toBe(ok);
    for (const bad of ['true', true, 'ON', 1, null]) expect(validValue('paywall_trial_timeline', bad)).toBeNull();
  });

  it('only the paywall, engagement and Wave 0 switch keys are client visible', () => {
    expect([...CLIENT_VISIBLE_KEYS]).toEqual([
      'paywall_default_plan',
      'paywall_badge_plan',
      'paywall_trial_timeline',
      'paywall_offering_id',
      'meal_share_prompt',
      'streak_save_offer',
      'wave0_q5_enabled',
      'onboarding_blueprint_enabled',
      'starter_squad_enabled',
      'quick_save_enabled',
      'web_workouts_enabled',
      // Tiered pricing + exit-save (docs/PAYWALL_DEFAULT_PLAN.md §6): the five enum keys, in registry order.
      'paywall_anchor_mode',
      'paywall_exit_save_enabled',
      'paywall_exit_save_offering_id',
      'paywall_exit_save_placements',
      'paywall_exit_save_on_cancel',
      // Conversion sprint (docs/CONVERSION_SPRINT_SPEC.md §3.2): the seven client switches, in registry order.
      'conversion_sprint_enabled',
      'trial_comeback',
      'first_meal_result',
      'paywall_fitzy_tile',
      'paywall_trigger_heroes',
      'scan_meter_surfaces',
      'web_funnel',
    ]);
    for (const k of CLIENT_VISIBLE_KEYS) expect(keyDef(k).type).toBe('enum');
    // Served by the paywall config route (exitSave.cooldownDays) but an int, so not in the list.
    expect(CLIENT_VISIBLE_KEYS as readonly string[]).not.toContain('paywall_exit_save_cooldown_days');
    expect(CLIENT_VISIBLE_KEYS as readonly string[]).not.toContain('trial_sync_excluded_products');
  });
});

describe('tiered pricing + exit-save keys (docs/PAYWALL_DEFAULT_PLAN.md §6): every default ships dark', () => {
  const BAD_ENUM = ['', 'ON', 'On', 'true', true, 1, 0, null, undefined, ['on'], { value: 'on' }];

  it('paywall_offering_id: default `default`; accepts the legacy ids and the two tiered ids', () => {
    expect(codeDefault('paywall_offering_id')).toBe('default');
    for (const ok of ['default', 'q5_trial_14d', 'q5_trial_7d', 'q5_annual_3999_7d', 'q5_annual_3999_3d']) expect(validValue('paywall_offering_id', ok)).toBe(ok);
    for (const bad of ['q5_annual_3999', 'q5_annual_3999_14d', 'q5_exit_save_2999', 'Q5_ANNUAL_3999_7D', ' q5_annual_3999_7d', ...BAD_ENUM]) {
      expect(validValue('paywall_offering_id', bad)).toBeNull();
    }
  });

  it('paywall_anchor_mode: monthly_12x | reference_annual | none, default monthly_12x', () => {
    expect(codeDefault('paywall_anchor_mode')).toBe('monthly_12x');
    for (const ok of ['monthly_12x', 'reference_annual', 'none']) expect(validValue('paywall_anchor_mode', ok)).toBe(ok);
    for (const bad of ['monthly12x', 'monthly', 'off', 'referenceAnnual', ...BAD_ENUM]) expect(validValue('paywall_anchor_mode', bad)).toBeNull();
  });

  it('paywall_exit_save_enabled: on | off, default OFF (the kill switch starts closed)', () => {
    expect(codeDefault('paywall_exit_save_enabled')).toBe('off');
    for (const ok of ['on', 'off']) expect(validValue('paywall_exit_save_enabled', ok)).toBe(ok);
    for (const bad of ['enabled', 'false', ...BAD_ENUM]) expect(validValue('paywall_exit_save_enabled', bad)).toBeNull();
  });

  it('paywall_exit_save_offering_id: none | q5_exit_save_2999 | q5_exit_save_2999_notrial, default none', () => {
    expect(codeDefault('paywall_exit_save_offering_id')).toBe('none');
    for (const ok of ['none', 'q5_exit_save_2999', 'q5_exit_save_2999_notrial']) expect(validValue('paywall_exit_save_offering_id', ok)).toBe(ok);
    for (const bad of ['default', 'q5_exit_save', 'q5_exit_save_2999_3d', 'q5_annual_3999_7d', 'q5_trial_7d', ...BAD_ENUM]) {
      expect(validValue('paywall_exit_save_offering_id', bad)).toBeNull();
    }
  });

  it('paywall_exit_save_placements: onboarding_only | onboarding_and_gates | all_closable, default onboarding_and_gates', () => {
    expect(codeDefault('paywall_exit_save_placements')).toBe('onboarding_and_gates');
    for (const ok of ['onboarding_only', 'onboarding_and_gates', 'all_closable']) expect(validValue('paywall_exit_save_placements', ok)).toBe(ok);
    for (const bad of ['all', 'gates', 'none', 'onboarding', ...BAD_ENUM]) expect(validValue('paywall_exit_save_placements', bad)).toBeNull();
  });

  it('paywall_exit_save_on_cancel: on | off, default on', () => {
    expect(codeDefault('paywall_exit_save_on_cancel')).toBe('on');
    for (const ok of ['on', 'off']) expect(validValue('paywall_exit_save_on_cancel', ok)).toBe(ok);
    for (const bad of ['yes', 'false', ...BAD_ENUM]) expect(validValue('paywall_exit_save_on_cancel', bad)).toBeNull();
  });

  it('paywall_exit_save_cooldown_days: int 1 to 90, default 30', () => {
    expect(codeDefault('paywall_exit_save_cooldown_days')).toBe(30);
    expect(keyDef('paywall_exit_save_cooldown_days')).toMatchObject({ type: 'int', min: 1, max: 90, unit: 'days' });
    for (const ok of [1, 14, 30, 90]) expect(validValue('paywall_exit_save_cooldown_days', ok)).toBe(ok);
    for (const bad of [0, 91, -1, 365, 1.5, '30', null, undefined, Number.NaN, [30]]) expect(validValue('paywall_exit_save_cooldown_days', bad)).toBeNull();
  });

  it('trial_sync_excluded_products: empty by default; App Store ids and Play productId:basePlanId', () => {
    expect(codeDefault('trial_sync_excluded_products')).toEqual([]);
    expect(keyDef('trial_sync_excluded_products')).toMatchObject({ type: 'string_list', maxItems: 20 });
    const ok = ['com.inov8rlabs.fitcircle.pro.annual_2999_save', 'com.inov8rlabs.fitcircle.pro.annual:annual-save', 'com.inov8rlabs.fitcircle.pro.annual_3999', 'a'];
    expect(validValue('trial_sync_excluded_products', ok)).toEqual(ok);
    expect(validValue('trial_sync_excluded_products', [])).toEqual([]);
    for (const bad of ['com.inov8rlabs.fitcircle.pro annual', ' com.x', 'com.x ', '', '.com.x', ':annual', 'com/x', 'com.x,com.y', `a${'b'.repeat(150)}`]) {
      expect(validValue('trial_sync_excluded_products', [bad])).toBeNull();
    }
    expect(validValue('trial_sync_excluded_products', 'com.inov8rlabs.fitcircle.pro.annual_2999_save')).toBeNull();
    expect(validValue('trial_sync_excluded_products', [42])).toBeNull();
    expect(validValue('trial_sync_excluded_products', Array.from({ length: 21 }, (_, i) => `p${i}`))).toBeNull();
    expect(validValue('trial_sync_excluded_products', Array.from({ length: 20 }, (_, i) => `p${i}`))).toHaveLength(20);
  });

  it('the new keys are appended after web_workouts_enabled, in this order', () => {
    const keys = REMOTE_CONFIG_KEYS as string[];
    // The conversion-sprint keys follow trial_sync_excluded_products (pinned to the end of the registry below).
    expect(keys.slice(keys.indexOf('web_workouts_enabled'), keys.indexOf('trial_sync_excluded_products') + 1)).toEqual([
      'web_workouts_enabled',
      'paywall_anchor_mode',
      'paywall_exit_save_enabled',
      'paywall_exit_save_offering_id',
      'paywall_exit_save_placements',
      'paywall_exit_save_on_cancel',
      'paywall_exit_save_cooldown_days',
      'trial_sync_excluded_products',
    ]);
  });
});

describe('conversion sprint keys (docs/CONVERSION_SPRINT_SPEC.md §3.2)', () => {
  const BAD_ENUM = ['', 'ON', 'On', 'true', true, 1, 0, null, undefined, ['on'], { value: 'on' }];

  /** key, default, options: the option order is part of the contract (Admin Tools lists them as given). */
  const ENUMS: Array<[Parameters<typeof codeDefault>[0], string, string[]]> = [
    ['conversion_sprint_enabled', 'on', ['on', 'off']],
    ['trial_comeback', 'off', ['off', 'on']],
    ['trial_comeback_deadline_copy', 'off', ['off', 'on']],
    ['trial_comeback_auto_present', 'on', ['on', 'off']],
    ['trial_comeback_push', 'saved_plan', ['off', 'saved_plan']],
    ['trial_comeback_prior_price', 'any', ['any', 'current_ladder']],
    ['trial_recap', 'conversion_clients', ['off', 'conversion_clients', 'all_clients']],
    ['trial_recap_push', 'on', ['on', 'off']],
    ['first_meal_result', 'on', ['on', 'off']],
    ['onboarding_web_prefill', 'on', ['on', 'off']],
    ['paywall_fitzy_tile', 'on', ['on', 'off']],
    ['paywall_trigger_heroes', 'on', ['on', 'off']],
    ['scan_meter_surfaces', 'all', ['legacy', 'all']],
    ['web_funnel', 'off', ['off', 'on']],
    ['web_checkout_terms_consent', 'off', ['off', 'on']],
    ['web_billing_v2', 'on', ['on', 'off']],
    ['web_billing_emails', 'on', ['on', 'off']],
  ];

  /** key, default, min, max. */
  const INTS: Array<[Parameters<typeof codeDefault>[0], number, number, number]> = [
    ['trial_comeback_window_hours', 48, 24, 168],
    ['trial_comeback_open_days', 14, 1, 30],
    ['trial_comeback_lockout_days', 30, 0, 365],
    ['first_meal_result_wait_s', 20, 5, 45],
    ['pass_keep_pro_hours', 3, 0, 24],
  ];

  it.each(ENUMS)('%s: default %s, options %j', (key, def, options) => {
    expect(keyDef(key)).toMatchObject({ type: 'enum', default: def, options });
    expect(codeDefault(key)).toBe(def);
    for (const ok of options) expect(validValue(key, ok)).toBe(ok);
    for (const bad of ['yes', 'enabled', ...BAD_ENUM].filter((v) => !options.includes(v as string))) expect(validValue(key, bad)).toBeNull();
  });

  it.each(INTS)('%s: default %d, range %d to %d', (key, def, min, max) => {
    expect(keyDef(key)).toMatchObject({ type: 'int', default: def, min, max });
    expect(codeDefault(key)).toBe(def);
    for (const ok of [min, def, max]) expect(validValue(key, ok)).toBe(ok);
    for (const bad of [min - 1, max + 1, def + 0.5, String(def), null, undefined, Number.NaN, [def]]) expect(validValue(key, bad)).toBeNull();
  });

  it('features that need store, RevenueCat or Stripe setup default to today\'s behaviour', () => {
    expect(codeDefault('trial_comeback')).toBe('off');
    expect(codeDefault('trial_comeback_deadline_copy')).toBe('off');
    expect(codeDefault('web_funnel')).toBe('off');
    expect(codeDefault('web_checkout_terms_consent')).toBe('off');
  });

  it('trial_comeback_push reaches nobody or saved-plan holders only (no wider audience exists yet)', () => {
    expect(keyDef('trial_comeback_push')).toMatchObject({ options: ['off', 'saved_plan'] });
    for (const bad of ['on', 'all', 'everyone', 'trial_activity', 'generic']) expect(validValue('trial_comeback_push', bad)).toBeNull();
  });

  it('trial_comeback_lockout_days: 0 (no lockout) to 365', () => {
    expect(validValue('trial_comeback_lockout_days', 0)).toBe(0);
    expect(validValue('trial_comeback_lockout_days', 365)).toBe(365);
    expect(validValue('trial_comeback_lockout_days', 366)).toBeNull();
    expect(validValue('trial_comeback_lockout_days', -1)).toBeNull();
  });

  it('pass_keep_pro_hours: 0 switches the banner off', () => {
    expect(validValue('pass_keep_pro_hours', 0)).toBe(0);
    expect(validValue('pass_keep_pro_hours', 25)).toBeNull();
  });

  it('web_funnel_trial_countries: ["US"] by default; up to 60 two-letter upper-case codes', () => {
    expect(codeDefault('web_funnel_trial_countries')).toEqual(['US']);
    expect(keyDef('web_funnel_trial_countries')).toMatchObject({ type: 'string_list', maxItems: 60, itemPattern: '^[A-Z]{2}$' });
    expect(validValue('web_funnel_trial_countries', ['US', 'CA', 'GB'])).toEqual(['US', 'CA', 'GB']);
    expect(validValue('web_funnel_trial_countries', [])).toEqual([]);
    for (const bad of ['us', 'USA', 'U', '', 'U S', 'U1']) expect(validValue('web_funnel_trial_countries', [bad])).toBeNull();
    expect(validValue('web_funnel_trial_countries', 'US')).toBeNull();
    expect(validValue('web_funnel_trial_countries', Array.from({ length: 61 }, () => 'US'))).toBeNull();
    expect(validValue('web_funnel_trial_countries', Array.from({ length: 60 }, () => 'US'))).toHaveLength(60);
  });

  it('conversion_manual_checks: empty by default; ids with an optional =number, at most 30', () => {
    expect(codeDefault('conversion_manual_checks')).toEqual([]);
    expect(keyDef('conversion_manual_checks')).toMatchObject({ type: 'string_list', maxItems: 30, itemPattern: '^[a-z0-9_]{2,60}(=[0-9]{1,3})?$' });
    const ok = ['stripe_terms_url', 'stripe_renewal_notice_days=30', 'apps_122_live', 'd11_funnel_free_path', 'ab', `a${'b'.repeat(59)}`, 'x_y=7', 'x_y=999'];
    expect(validValue('conversion_manual_checks', ok)).toEqual(ok);
    for (const bad of ['a', '', 'Stripe_terms_url', 'stripe-terms-url', 'stripe terms', 'x=', 'x_y=1000', 'x_y=3o', 'x_y=30 ', '=30', 'x_y==3', `a${'b'.repeat(60)}`]) {
      expect(validValue('conversion_manual_checks', [bad])).toBeNull();
    }
    expect(validValue('conversion_manual_checks', 'stripe_terms_url')).toBeNull();
    expect(validValue('conversion_manual_checks', [30])).toBeNull();
    expect(validValue('conversion_manual_checks', Array.from({ length: 31 }, (_, i) => `check_${i}`))).toBeNull();
    expect(validValue('conversion_manual_checks', Array.from({ length: 30 }, (_, i) => `check_${i}`))).toHaveLength(30);
  });

  it('the 24 keys follow trial_sync_excluded_products to the end of the registry, in this order', () => {
    const keys = REMOTE_CONFIG_KEYS as string[];
    expect(keys.slice(keys.indexOf('trial_sync_excluded_products') + 1)).toEqual([
      'conversion_sprint_enabled',
      'trial_comeback',
      'trial_comeback_window_hours',
      'trial_comeback_open_days',
      'trial_comeback_lockout_days',
      'trial_comeback_deadline_copy',
      'trial_comeback_auto_present',
      'trial_comeback_push',
      'trial_comeback_prior_price',
      'trial_recap',
      'trial_recap_push',
      'first_meal_result',
      'first_meal_result_wait_s',
      'onboarding_web_prefill',
      'paywall_fitzy_tile',
      'paywall_trigger_heroes',
      'scan_meter_surfaces',
      'pass_keep_pro_hours',
      'web_funnel',
      'web_funnel_trial_countries',
      'web_checkout_terms_consent',
      'web_billing_v2',
      'web_billing_emails',
      'conversion_manual_checks',
    ]);
    expect(ENUMS.length + INTS.length + 2).toBe(24);
  });

  it('none of the int or list keys is client visible', () => {
    for (const [key] of INTS) expect(CLIENT_VISIBLE_KEYS as readonly string[]).not.toContain(key);
    expect(CLIENT_VISIBLE_KEYS as readonly string[]).not.toContain('web_funnel_trial_countries');
    expect(CLIENT_VISIBLE_KEYS as readonly string[]).not.toContain('conversion_manual_checks');
  });
});
