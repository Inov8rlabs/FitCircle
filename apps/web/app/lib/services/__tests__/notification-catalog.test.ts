import { describe, expect, it, vi } from 'vitest';

// The catalog modules import the Supabase admin client at module load; stub it
// so this stays a pure contract test.
vi.mock('../../supabase-admin', () => ({ createAdminSupabase: () => ({}) }));

import { CONVERSION_CLIENT_FEATURE } from '../../conversion/client-feature';
import { HABIT_TYPES, TRANSACTIONAL_AUDIENCE_TYPES, WINBACK_TYPES } from '../../notifications/audience';
import { DEFERRABLE_TYPES } from '../../notifications/quiet-hours-deferral';
import {
  CAP_EXEMPT_TYPES,
  NOTIFICATION_TEMPLATES,
  NotificationOrchestrator,
  REQUIRED_CLIENT_FEATURE,
  TRIAL_COMEBACK_DEEP_LINK,
  TRIAL_REMINDER_STRIPE_MANAGE_LINE,
  TYPE_SCREEN_MAP,
  screenFor,
  trialComebackPushCopy,
  trialRecapPushCopy,
  type NotificationData,
  type NotificationType,
} from '../notification-orchestrator';
import { NotificationPreferencesService, TRANSACTIONAL_TYPES } from '../notification-preferences-service';
import { forDevice, parseClientFeatures, type PushNotification } from '../push-service';

const ALL_TYPES = Object.keys(NOTIFICATION_TEMPLATES) as NotificationType[];
const SCREENS = [
  'dashboard',
  'food_log',
  'exercise_log',
  'circles',
  'circle_detail',
  'circle_chat',
  'challenges',
  'streaks',
  'invite_hub',
  'campaign',
  // Fitzy coaching tips (docs/FITZY_PUSH_NOTIFICATIONS.md): iOS DeepLinkRouter + Android NotificationDeepLink.
  'fitzy_chat',
];

describe('notification catalog contract', () => {
  it('every type has a preference category, and it matches the template', () => {
    for (const type of ALL_TYPES) {
      const mapped = NotificationPreferencesService.getCategoryForType(type);
      const template = NOTIFICATION_TEMPLATES[type]({}).category;
      expect(mapped, `${type} missing from TYPE_CATEGORY_MAP`).not.toBeNull();
      expect(mapped, `${type}: map says ${mapped}, template says ${template}`).toBe(template);
    }
  });

  it('every type resolves to a screen the mobile apps allowlist', () => {
    for (const type of ALL_TYPES) {
      expect(SCREENS, `${type} → ${TYPE_SCREEN_MAP[type]}`).toContain(TYPE_SCREEN_MAP[type]);
    }
  });

  it('circle screens fall back to the circles list without a circleId', () => {
    expect(screenFor('chat_message', {})).toBe('circles');
    expect(screenFor('chat_message', { circleId: 'c1' })).toBe('circle_chat');
    expect(screenFor('perfect_day', {})).toBe('circles');
    expect(screenFor('perfect_day', { circleId: 'c1' })).toBe('circle_detail');
    expect(screenFor('streak_lost', {})).toBe('streaks');
  });
});

// ---------------------------------------------------------------------------------------------
// Conversion sprint pushes (docs/CONVERSION_SPRINT_SPEC.md §7.1, §7.2, §11) and the copy
// corrections that live in the orchestrator (§8.6, §5.8).
// ---------------------------------------------------------------------------------------------

/** The wire payload the orchestrator builds once a send passed every guard (private; no database for these types). */
const wire = (type: NotificationType, data: NotificationData, dedupeKey?: string): Promise<PushNotification> =>
  (
    NotificationOrchestrator as unknown as {
      buildPushNotification(u: string, t: NotificationType, d: NotificationData, c: unknown, k: string | undefined, id?: string): Promise<PushNotification>;
    }
  ).buildPushNotification('user-1', type, data, NOTIFICATION_TEMPLATES[type](data), dedupeKey, 'nid-1');

/** Anything that would read as a price, a percent, a deadline or an offer. */
const MONEY_OR_URGENCY = /[%$€£¥₹]|\b(offer|discount|deal|sale|price|deadline|expires?|until|hurry|last chance|today only|(hours?|days?) left)\b|\d[.,]\d{2}/i;

/** Callers that try to smuggle sales copy into every field a builder could read. */
const HOSTILE: NotificationData = {
  title: 'Get 25% off: $29.99 until Friday',
  body: 'Offer ends tonight. Save $10.00, 48 hours left!',
  headline: '25% off',
  preview: '$29.99/year',
  planName: '$29.99 plan',
  price: '$29.99',
  percentOff: 25,
  expiresAt: '2026-12-26T12:00:00Z',
  hoursLeft: 48,
  deadline: 'Friday',
  userName: 'Offer 25%',
  circleName: '25% off',
};

const CONVERSION_TYPES = ['trial_recap', 'trial_comeback'] as const;

describe('conversion sprint pushes: registration', () => {
  it.each(CONVERSION_TYPES)('%s is registered everywhere a push type must be', (type) => {
    // Type union + builders (a missing builder would not compile; this is the runtime half).
    expect(ALL_TYPES).toContain(type);
    expect(typeof NOTIFICATION_TEMPLATES[type]).toBe('function');
    // Screen map: Home.
    expect(TYPE_SCREEN_MAP[type]).toBe('dashboard');
    expect(screenFor(type, {})).toBe('dashboard');
    // A caller cannot move it to another screen.
    expect(screenFor(type, { screen: 'food_log' })).toBe('dashboard');
    // Capability gate.
    expect(REQUIRED_CLIENT_FEATURE[type]).toBe('conversion@1');
    expect(REQUIRED_CLIENT_FEATURE[type]).toBe(CONVERSION_CLIENT_FEATURE);
    // NotificationPreferencesService: the journey toggle mutes it.
    expect(NotificationPreferencesService.getCategoryForType(type)).toBe('journey');
    expect(NOTIFICATION_TEMPLATES[type]({}).category).toBe('journey');
  });

  it.each(CONVERSION_TYPES)('%s is a nudge, not transactional: toggles, the daily cap and quiet hours apply', (type) => {
    expect(TRANSACTIONAL_TYPES.has(type)).toBe(false);
    expect(CAP_EXEMPT_TYPES.has(type)).toBe(false);
    // Quiet hours suppress it and the hourly cron tries again; it is not held and released by the deferral job.
    expect(DEFERRABLE_TYPES.has(type)).toBe(false);
    // In none of the three audience sets (lifecycle-audience.test.ts pins the behaviour).
    expect(TRANSACTIONAL_AUDIENCE_TYPES.has(type)).toBe(false);
    expect(HABIT_TYPES.has(type)).toBe(false);
    expect(WINBACK_TYPES.has(type)).toBe(false);
  });

  it.each(CONVERSION_TYPES)('%s reaches only devices that declared conversion@1', async (type) => {
    const n = await wire(type, { variant: 'active', offerId: 'o-1' });
    n.requiredClientFeature = REQUIRED_CLIENT_FEATURE[type];
    // What push_tokens.client_features holds for a 1.2.2 app, and for shipped apps.
    const v122 = parseClientFeatures('chat_badge, chat_quiet, workouts@1, promo@1, paywall_exit_save@1, conversion@1');
    expect(v122).toContain('conversion@1');
    expect(forDevice({ client_features: v122 }, n)).not.toBeNull();
    expect(forDevice({ client_features: v122 }, n)).not.toHaveProperty('requiredClientFeature');
    expect(forDevice({ client_features: parseClientFeatures('chat_badge, workouts@1, promo@1, paywall_exit_save@1') }, n)).toBeNull();
    expect(forDevice({ client_features: ['workouts@1'] }, n)).toBeNull();
    expect(forDevice({ client_features: [] }, n)).toBeNull();
    expect(forDevice({ client_features: null }, n)).toBeNull();
  });
});

describe('trial_recap (§7.1)', () => {
  it('active: the day number and the counts', () => {
    expect(NOTIFICATION_TEMPLATES.trial_recap({ variant: 'active', dayNumber: 5, mealsLogged: 9, workoutsCompleted: 3 })).toEqual({
      title: 'Your first 5 days of Pro',
      body: '9 meals logged and 3 workouts done. See your recap.',
      category: 'journey',
    });
  });

  it('active: a part that is zero is dropped; one of something is singular', () => {
    expect(trialRecapPushCopy({ variant: 'active', dayNumber: 6, mealsLogged: 4, workoutsCompleted: 0 }).body).toBe('4 meals logged. See your recap.');
    expect(trialRecapPushCopy({ variant: 'active', dayNumber: 6, mealsLogged: 0, workoutsCompleted: 2 }).body).toBe('2 workouts done. See your recap.');
    expect(trialRecapPushCopy({ variant: 'active', dayNumber: 6, workoutsCompleted: 2 }).body).toBe('2 workouts done. See your recap.');
    expect(trialRecapPushCopy({ variant: 'active', dayNumber: 6, mealsLogged: 1, workoutsCompleted: 1 }).body).toBe('1 meal logged and 1 workout done. See your recap.');
  });

  it('kickstart: the day number, and one thing to do', () => {
    expect(NOTIFICATION_TEMPLATES.trial_recap({ variant: 'kickstart', dayNumber: 5, mealsLogged: 1 })).toEqual({
      title: 'Day 5 of your Pro trial',
      body: 'Log one meal today and watch your day add up.',
      category: 'journey',
    });
  });

  it('the day number is the one passed, never a fixed "Day 5"', () => {
    expect(trialRecapPushCopy({ variant: 'active', dayNumber: 6, mealsLogged: 2 }).title).toBe('Your first 6 days of Pro');
    expect(trialRecapPushCopy({ variant: 'kickstart', dayNumber: 13 }).title).toBe('Day 13 of your Pro trial');
    expect(trialRecapPushCopy({ variant: 'active', dayNumber: '4' as never, mealsLogged: '2' as never }).title).toBe('Your first 4 days of Pro');
    expect(trialRecapPushCopy({ variant: 'active', dayNumber: 1, mealsLogged: 2 }).title).toBe('Your first day of Pro');
  });

  it('never says something untrue when the numbers are missing or broken', () => {
    // No day number: no number in the title.
    expect(trialRecapPushCopy({ variant: 'active', mealsLogged: 3 })).toMatchObject({ title: 'Your Pro trial so far', body: '3 meals logged. See your recap.' });
    expect(trialRecapPushCopy({ variant: 'kickstart' }).title).toBe('Your Pro trial');
    // "active" with nothing counted: no "0 meals logged" line.
    expect(trialRecapPushCopy({ variant: 'active', dayNumber: 5, mealsLogged: 0, workoutsCompleted: 0 })).toMatchObject({
      title: 'Day 5 of your Pro trial',
      body: 'Log one meal today and watch your day add up.',
    });
    for (const bad of [-3, Number.NaN, Number.POSITIVE_INFINITY, 'many', null, {}, []]) {
      const c = trialRecapPushCopy({ variant: 'active', dayNumber: bad as never, mealsLogged: bad as never, workoutsCompleted: bad as never });
      expect(c.body).toBe('Log one meal today and watch your day add up.');
      expect(`${c.title} ${c.body}`).not.toMatch(/NaN|Infinity|undefined|null|object|-\d/);
    }
    expect(trialRecapPushCopy({ variant: 'active', dayNumber: 5.9, mealsLogged: 2.7 })).toMatchObject({ title: 'Your first 5 days of Pro', body: '2 meals logged. See your recap.' });
    expect(trialRecapPushCopy({})).toEqual({ title: 'Your Pro trial', body: 'Log one meal today and watch your day add up.', category: 'journey' });
  });

  it('wire: screen dashboard, no deepLink even when a caller passes one, and only the data key `variant`', async () => {
    const n = await wire(
      'trial_recap',
      { variant: 'active', dayNumber: 5, mealsLogged: 9, workoutsCompleted: 3, deepLink: 'fitcircle://offer/trial_comeback', offerId: 'o-1', route: 'log_meal_camera', screen: 'food_log' },
      'trial_recap:2026-12-30T10:00:00.000Z'
    );
    expect(n.title).toBe('Your first 5 days of Pro');
    expect(n.data).toEqual({
      type: 'trial_recap',
      category: 'journey',
      screen: 'dashboard',
      variant: 'active',
      notification_id: 'nid-1',
      dedupeKey: 'trial_recap:2026-12-30T10:00:00.000Z',
      groupKey: 'fitcircle.journey',
    });
    // dayNumber is not in Android's ALLOWED_DATA_KEYS and is not sent; neither are the counts.
    for (const key of ['deepLink', 'dayNumber', 'mealsLogged', 'workoutsCompleted', 'offerId', 'route']) expect(n.data).not.toHaveProperty(key);
    expect(n.collapseId).toBe('trial_recap:2026-12-30T10:00:00.000Z');
  });
});

describe('trial_comeback (§7.2)', () => {
  it('the saved plan and its next day; no day name: the plain line', () => {
    expect(NOTIFICATION_TEMPLATES.trial_comeback({ nextDayName: 'Full Body A', variant: 'saved_plan' })).toEqual({
      title: 'Your plan is saved',
      body: 'Pick up Full Body A where you left off.',
      category: 'journey',
    });
    expect(NOTIFICATION_TEMPLATES.trial_comeback({}).body).toBe('Pick up where you left off.');
    expect(trialComebackPushCopy({ nextDayName: '   ' }).body).toBe('Pick up where you left off.');
    expect(trialComebackPushCopy({ nextDayName: 42 as never }).body).toBe('Pick up where you left off.');
    expect(trialComebackPushCopy({ nextDayName: 'Week 2 Day 3: Push' }).body).toBe('Pick up Week 2 Day 3: Push where you left off.');
    expect(trialComebackPushCopy({ nextDayName: `Legs ${'x'.repeat(80)}` }).body.length).toBeLessThanOrEqual('Pick up  where you left off.'.length + 60);
  });

  it('a day name that could read as a price, a percent, a deadline or an offer is not repeated', () => {
    for (const name of [
      '50% off', 'Legs $29.99', 'Sale day', 'Offer', 'Special OFFER', '€20 legs', 'Until Friday', 'Legs 29.99', 'Deal', 'Expires soon', 'Best price', 'Deadline day',
      '50 percent off', '25 pct legs', 'Ends tonight', 'Ending soon', 'Limited time', '2 days left', '48 hours left', 'Last chance legs', 'Today only', 'Discounted', 'Hurry',
    ]) {
      expect(trialComebackPushCopy({ nextDayName: name }).body, name).toBe('Pick up where you left off.');
    }
    // Ordinary names survive, including ones that merely contain those letters.
    for (const name of ['Coffee run', 'Day off', 'Lower 2.5', 'Upper A', 'Pull (deadlifts)', 'Untilted', 'Weekend legs', 'Unlimited core', 'Legs 30', 'Day 3', 'Left side']) {
      expect(trialComebackPushCopy({ nextDayName: name }).body, name).toBe(`Pick up ${name} where you left off.`);
    }
  });

  it('wire: screen dashboard, the fixed offer deep link, and the data keys offerId + variant', async () => {
    expect(TRIAL_COMEBACK_DEEP_LINK).toBe('fitcircle://offer/trial_comeback');
    const n = await wire('trial_comeback', { offerId: '22222222-2222-4222-8222-222222222222', variant: 'saved_plan', nextDayName: 'Full Body A' }, 'trial_comeback:2026-12-23T10:00:00.000Z');
    expect(n.title).toBe('Your plan is saved');
    expect(n.body).toBe('Pick up Full Body A where you left off.');
    expect(n.data).toEqual({
      type: 'trial_comeback',
      category: 'journey',
      screen: 'dashboard',
      deepLink: 'fitcircle://offer/trial_comeback',
      offerId: '22222222-2222-4222-8222-222222222222',
      variant: 'saved_plan',
      notification_id: 'nid-1',
      dedupeKey: 'trial_comeback:2026-12-23T10:00:00.000Z',
      groupKey: 'fitcircle.journey',
    });
    expect(n.data).not.toHaveProperty('nextDayName');
  });

  it('wire: the deep link is the server constant, whatever a caller passes or omits', async () => {
    expect((await wire('trial_comeback', { offerId: 'o-1', variant: 'saved_plan' })).data?.deepLink).toBe('fitcircle://offer/trial_comeback');
    expect((await wire('trial_comeback', { offerId: 'o-1', variant: 'saved_plan', deepLink: 'https://example.com/pay' })).data?.deepLink).toBe('fitcircle://offer/trial_comeback');
    // Other types still forward the caller's link untouched.
    expect((await wire('workouts_trial_ended', { deepLink: 'fitcircle://workouts' })).data?.deepLink).toBe('fitcircle://workouts');
    expect((await wire('dont_miss_twice', { deepLink: 'fitcircle://quick-save' })).data?.deepLink).toBe('fitcircle://quick-save');
    expect(await wire('workout_recap', {})).not.toHaveProperty('data.deepLink');
  });
});

describe('no conversion push can carry a price, a percent or a deadline', () => {
  it.each(CONVERSION_TYPES)('%s ignores data.title / data.body and every sales-shaped field', async (type) => {
    for (const variant of ['active', 'kickstart', 'renewal_off', 'saved_plan', 'trial_activity', 'generic', undefined]) {
      for (const extra of [{}, { dayNumber: 5, mealsLogged: 9, workoutsCompleted: 3 }, { nextDayName: 'Get 25% off until Friday' }, { nextDayName: 'Legs' }]) {
        const data = { ...HOSTILE, ...extra, variant };
        const content = NOTIFICATION_TEMPLATES[type](data);
        expect(`${content.title}\n${content.body}`, JSON.stringify({ type, variant, extra })).not.toMatch(MONEY_OR_URGENCY);
        const n = await wire(type, data);
        expect(`${n.title}\n${n.body}`).not.toMatch(MONEY_OR_URGENCY);
        // Nothing sales-shaped rides in the data payload either: only the registered keys.
        const allowed = ['type', 'category', 'screen', 'notification_id', 'variant', ...(type === 'trial_comeback' ? ['deepLink', 'offerId'] : [])];
        expect(Object.keys(n.data ?? {}).filter((k) => !allowed.includes(k))).toEqual([]);
      }
    }
  });

  it('the copy has no emoji and no exclamation urgency', () => {
    for (const content of [
      trialRecapPushCopy({ variant: 'active', dayNumber: 5, mealsLogged: 9, workoutsCompleted: 3 }),
      trialRecapPushCopy({ variant: 'kickstart', dayNumber: 5 }),
      trialComebackPushCopy({ nextDayName: 'Full Body A' }),
      trialComebackPushCopy({}),
    ]) {
      expect(`${content.title}${content.body}`).toMatch(/^[\x20-\x7e]+$/);
      expect(`${content.title}${content.body}`).not.toContain('!');
    }
  });
});

describe('copy corrections in the orchestrator (§8.6): "unlimited" is never said about scans', () => {
  it('pro_expiring_reminder fallback body', () => {
    expect(NOTIFICATION_TEMPLATES.pro_expiring_reminder({})).toEqual({
      title: 'Your free Pro ends tomorrow',
      body: 'Keep scanning every meal and your weekly plans from Fitzy. Keep Pro from your Home screen.',
      category: 'journey',
    });
    // Copy rendered by ProLifecyclePushService still wins.
    expect(NOTIFICATION_TEMPLATES.pro_expiring_reminder({ body: 'From Admin Tools.' }).body).toBe('From Admin Tools.');
  });

  it('pro_pass_ending fallback body', () => {
    expect(NOTIFICATION_TEMPLATES.pro_pass_ending({})).toEqual({
      title: 'Your Pro pass ends in 3 hours',
      body: 'Keep Fitzy plans and scan every meal. Tap to keep Pro.',
      category: 'journey',
    });
  });

  it('no fallback string of any type says "unlimited"', () => {
    for (const type of ALL_TYPES) {
      const c = NOTIFICATION_TEMPLATES[type]({});
      expect(`${c.title} ${c.body}`, type).not.toMatch(/unlimited/i);
    }
  });
});

describe('trial_ending_reminder: the Stripe-billed wording needs an explicit flag (§5.8)', () => {
  const DEFAULT_PLAIN = 'Your FitCircle Pro trial ends tomorrow. Keep it, or cancel anytime in Settings → Subscriptions.';
  const DEFAULT_PLAN = 'Your FitCircle Pro trial ends on Friday. Keep it to keep training with your Push Pull Legs plan, or cancel anytime in Settings → Subscriptions.';

  it('without the flag the body is exactly what shipped (store wording)', () => {
    expect(NOTIFICATION_TEMPLATES.trial_ending_reminder({})).toEqual({ title: 'Your trial ends tomorrow', body: DEFAULT_PLAIN, category: 'journey' });
    expect(NOTIFICATION_TEMPLATES.trial_ending_reminder({ endsPhrase: 'tomorrow' }).body).toBe(DEFAULT_PLAIN);
    expect(NOTIFICATION_TEMPLATES.trial_ending_reminder({ endsPhrase: 'on Friday', planName: 'Push Pull Legs' })).toEqual({
      title: 'Your trial ends on Friday',
      body: DEFAULT_PLAN,
      category: 'journey',
    });
  });

  it('anything but `stripeBilled: true` keeps the default wording', () => {
    for (const flag of [undefined, null, false, 'true', 1, 'stripe', {}, 'yes']) {
      expect(NOTIFICATION_TEMPLATES.trial_ending_reminder({ stripeBilled: flag as never }).body).toBe(DEFAULT_PLAIN);
      expect(NOTIFICATION_TEMPLATES.trial_ending_reminder({ stripeBilled: flag as never, endsPhrase: 'on Friday', planName: 'Push Pull Legs' }).body).toBe(DEFAULT_PLAN);
    }
    // Knowing the platform is not the flag: the caller decides (web_billing_emails may be off).
    expect(NOTIFICATION_TEMPLATES.trial_ending_reminder({ subscriptionPlatform: 'stripe', platform: 'stripe' }).body).toBe(DEFAULT_PLAIN);
  });

  it('with the flag the body points at Settings, Billing on the web, and never at the store', () => {
    expect(TRIAL_REMINDER_STRIPE_MANAGE_LINE).toBe('Manage it in Settings, Billing on fitcircle.ai.');
    expect(NOTIFICATION_TEMPLATES.trial_ending_reminder({ stripeBilled: true })).toEqual({
      title: 'Your trial ends tomorrow',
      body: 'Your FitCircle Pro trial ends tomorrow. Manage it in Settings, Billing on fitcircle.ai.',
      category: 'journey',
    });
    expect(NOTIFICATION_TEMPLATES.trial_ending_reminder({ stripeBilled: true, endsPhrase: 'on Friday', planName: 'Push Pull Legs' })).toEqual({
      title: 'Your trial ends on Friday',
      body: 'Your FitCircle Pro trial ends on Friday. Keep it to keep training with your Push Pull Legs plan. Manage it in Settings, Billing on fitcircle.ai.',
      category: 'journey',
    });
    for (const data of [{ stripeBilled: true }, { stripeBilled: true, endsPhrase: 'today', planName: 'Legs' }]) {
      expect(NOTIFICATION_TEMPLATES.trial_ending_reminder(data).body).not.toMatch(/Subscriptions|→/);
    }
  });

  it('the flag changes the body only: same type, screen, title and transactional handling', async () => {
    const plain = await wire('trial_ending_reminder', { endsPhrase: 'tomorrow' });
    const stripe = await wire('trial_ending_reminder', { endsPhrase: 'tomorrow', stripeBilled: true });
    expect(stripe.title).toBe(plain.title);
    expect(stripe.data).toEqual(plain.data);
    expect(TRANSACTIONAL_TYPES.has('trial_ending_reminder')).toBe(true);
    expect(REQUIRED_CLIENT_FEATURE.trial_ending_reminder).toBeUndefined();
  });
});
