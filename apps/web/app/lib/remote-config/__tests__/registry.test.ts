import { describe, expect, it } from 'vitest';

import { REVIEW_EMAILS } from '@/lib/ads/test-users';

import { CLIENT_VISIBLE_KEYS, codeDefault, keyDef, validValue } from '../registry';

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
    ]);
    for (const k of CLIENT_VISIBLE_KEYS) expect(keyDef(k).type).toBe('enum');
  });
});
