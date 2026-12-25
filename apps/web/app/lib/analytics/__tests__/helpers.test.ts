import { afterEach, describe, expect, it, vi } from 'vitest';

import { analyticsPlanFor, firstTimeFor, paywallSource, rememberCheckout, takeCheckout, webPlanFrom, webProductId } from '../checkout';
import { AnalyticsClient } from '../client';
import { readAnalyticsConfig } from '../config';
import { AnalyticsEvents } from '../events.generated';
import { durationBand, isUpgradeRequired, planFromProductId, toErrorKind } from '../helpers';
import { proPlanOf, primaryGoalOf, signupUserProperties, userPropertiesFor } from '../user-properties';

describe('toErrorKind', () => {
  it('maps API envelope codes, HTTP status and messages', () => {
    expect(toErrorKind({ code: 'UPGRADE_REQUIRED' })).toBe('forbidden');
    expect(toErrorKind({ code: 'invalid_credentials' })).toBe('invalid_credentials');
    expect(toErrorKind(null, 429)).toBe('rate_limited');
    expect(toErrorKind(null, 503)).toBe('server');
    expect(toErrorKind(new Error('User already registered'))).toBe('account_exists');
    expect(toErrorKind(new TypeError('Failed to fetch'))).toBe('network');
    expect(toErrorKind('weird')).toBe('unknown');
  });

  it('detects the paywall code', () => {
    expect(isUpgradeRequired({ code: 'UPGRADE_REQUIRED' })).toBe(true);
    expect(isUpgradeRequired(new Error('x'))).toBe(false);
  });
});

describe('durationBand', () => {
  it('buckets minutes', () => {
    expect(durationBand(10)).toBe('lt_15');
    expect(durationBand(15)).toBe('15_30');
    expect(durationBand(45)).toBe('30_60');
    expect(durationBand(90)).toBe('60_plus');
    expect(durationBand(0)).toBeUndefined();
  });
});

describe('user properties', () => {
  it('derives canonical properties without identity or health values', () => {
    const props = userPropertiesFor({
      isPremium: true,
      goals: ['weight_loss'],
      onboardingCompleted: true,
      preferences: { units: { weight: 'kg' } },
    });
    expect(props).toEqual({ plan: 'pro', units_system: 'metric', primary_goal: 'weight_loss', onboarding_completed: true });
  });

  it('rejects free-text goals', () => {
    expect(primaryGoalOf(['I want to lose 10kg'])).toBeUndefined();
  });

  it('stamps setOnce signup properties', () => {
    expect(signupUserProperties('email', new Date('2026-10-09T23:00:00Z'))).toEqual({
      signup_method: 'email',
      signup_platform: 'web',
      account_created_date: '2026-10-09',
    });
  });

  it('maps product ids to pro_plan', () => {
    expect(proPlanOf(false, 'whatever')).toBe('none');
    expect(proPlanOf(true, 'fitcircle_pro_annual')).toBe('annual');
    expect(proPlanOf(true, 'stripe_pro_lifetime')).toBe('lifetime');
    expect(proPlanOf(true, 'pro_monthly')).toBe('monthly');
  });
});

describe('checkout context', () => {
  afterEach(() => sessionStorage.clear());

  it('round-trips plan and source, URL plan wins', () => {
    rememberCheckout({ plan: 'annual', source: 'streak_shield' });
    expect(takeCheckout('monthly')).toEqual({ plan: 'monthly', webPlan: 'monthly', source: 'streak_shield' });
    expect(takeCheckout(null)).toBeNull(); // consumed
  });

  it('falls back to pricing_page without stored context', () => {
    expect(takeCheckout('lifetime')).toEqual({ plan: 'lifetime', webPlan: 'lifetime', source: 'pricing_page' });
  });

  it('the exit-save plan reports as plan annual with its own product id', () => {
    expect(webProductId('annual_save')).toBe('stripe_pro_annual_save');
    expect(analyticsPlanFor('annual_save')).toBe('annual');
    expect(analyticsPlanFor('monthly')).toBe('monthly');
    // The return URL (?plan=annual_save) names it; nothing stored.
    expect(takeCheckout('annual_save')).toEqual({ plan: 'annual', webPlan: 'annual_save', source: 'pricing_page' });
    // Stored by the exit offer, read back without a URL hint.
    rememberCheckout({ plan: 'annual_save', source: 'streak_shield' });
    expect(takeCheckout(null)).toEqual({ plan: 'annual', webPlan: 'annual_save', source: 'streak_shield' });
    // The URL still wins over what was stored.
    rememberCheckout({ plan: 'annual', source: 'landing' });
    const context = takeCheckout('annual_save');
    expect(context).toEqual({ plan: 'annual', webPlan: 'annual_save', source: 'landing' });
    expect(webProductId(context!.webPlan)).toBe('stripe_pro_annual_save');
    // A cancelled annual checkout stays the annual product.
    expect(webProductId(takeCheckout('annual')!.webPlan)).toBe('stripe_pro_annual');
  });

  it('only stores the plan and the source', () => {
    rememberCheckout({ plan: 'annual_save', source: 'pricing_page' });
    const stored = JSON.parse(sessionStorage.getItem('fc_checkout_context') ?? '{}');
    expect(Object.keys(stored).sort()).toEqual(['at', 'plan', 'source']);
    expect(stored.plan).toBe('annual_save');
  });

  it('reads only plans the web sells', () => {
    expect(webPlanFrom('annual_save')).toBe('annual_save');
    expect(webPlanFrom('annual')).toBe('annual');
    expect(webPlanFrom('ANNUAL_SAVE')).not.toBe('annual_save');
    expect(webPlanFrom(null)).toBeUndefined();
    expect(webPlanFrom('weekly')).toBeUndefined();
    expect(takeCheckout('weekly')).toBeNull();
    // The analytics Plan enum has no annual_save value; only the web helper knows the plan.
    expect(planFromProductId('annual_save')).toBeUndefined();
    // A person on the exit-save product is an annual subscriber in user properties.
    expect(proPlanOf(true, 'stripe_pro_annual_save')).toBe('annual');
  });

  it('dedupes per Stripe session', () => {
    expect(firstTimeFor('cs_1')).toBe(true);
    expect(firstTimeFor('cs_1')).toBe(false);
  });

  it('normalises sources and names products', () => {
    expect(paywallSource('Landing')).toBe('landing');
    expect(paywallSource('<script>')).toBe('pricing_page');
    expect(webProductId('annual')).toBe('stripe_pro_annual');
  });
});

describe('readAnalyticsConfig', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('stamps globals from Vercel env', () => {
    vi.stubEnv('NEXT_PUBLIC_VERCEL_ENV', 'production');
    vi.stubEnv('NEXT_PUBLIC_VERCEL_GIT_COMMIT_SHA', '0123456789abcdef');
    const config = readAnalyticsConfig();
    expect(config.globals).toEqual({ platform_app: 'web', environment: 'production', app_build: '0123456' });
    expect(config.replaySampleRate).toBe(0);
  });

  it('treats previews as development', () => {
    vi.stubEnv('NEXT_PUBLIC_VERCEL_ENV', 'preview');
    vi.stubEnv('NEXT_PUBLIC_VERCEL_GIT_COMMIT_SHA', '');
    vi.stubEnv('NEXT_PUBLIC_AMPLITUDE_REPLAY_SAMPLE_RATE', '5');
    const config = readAnalyticsConfig();
    expect(config.globals.environment).toBe('development');
    expect(config.replaySampleRate).toBe(1);
  });
});

describe('exit-offer events respect analytics consent', () => {
  const properties = {
    source: 'pricing_page',
    trigger: 'exit_intent' as const,
    exit_offering_id: 'stripe_pro_annual_save',
    discount_percent: 25,
    is_hard: false,
    primary_offering_id: 'stripe_pro_annual',
    trial_eligible: true,
    trial_days_offered: 3,
  };
  const provider = () => ({
    name: 'fake',
    start: vi.fn(),
    track: vi.fn(),
    identify: vi.fn(),
    setUserProperties: vi.fn(),
    reset: vi.fn(),
    flush: vi.fn(),
    setOptOut: vi.fn(),
  });
  const clientWith = (consent: boolean) => {
    const fake = provider();
    const createProviders = vi.fn(() => [fake]);
    const client = new AnalyticsClient({
      createProviders,
      globals: { platform_app: 'web', environment: 'development', app_build: 'test' },
      readConsent: () => consent,
      isBrowser: () => true,
    });
    return { client, fake, createProviders };
  };
  const fireAll = (client: AnalyticsClient) => {
    client.track(AnalyticsEvents.paywallExitOfferViewed(properties));
    client.track(AnalyticsEvents.paywallExitOfferClaimed(properties));
    client.track(AnalyticsEvents.paywallExitOfferDismissed(properties));
  };

  it('without consent nothing is sent and no provider is even created', () => {
    const { client, fake, createProviders } = clientWith(false);
    fireAll(client);
    expect(createProviders).not.toHaveBeenCalled();
    expect(fake.track).not.toHaveBeenCalled();
  });

  it('with consent the three events are sent under their tracking-plan names with only the plan properties', () => {
    const { client, fake } = clientWith(true);
    fireAll(client);
    expect(fake.track.mock.calls.map((call) => call[0])).toEqual(['Paywall Exit Offer Viewed', 'Paywall Exit Offer Claimed', 'Paywall Exit Offer Dismissed']);
    for (const call of fake.track.mock.calls) {
      expect(call[1]).toEqual({ ...properties, platform_app: 'web', environment: 'development', app_build: 'test' });
    }
  });

  it('the trigger values the web uses are in the tracking plan', () => {
    for (const trigger of ['checkout_cancelled', 'exit_intent'] as const) {
      expect(AnalyticsEvents.paywallExitOfferViewed({ ...properties, trigger }).properties.trigger).toBe(trigger);
    }
  });
});
