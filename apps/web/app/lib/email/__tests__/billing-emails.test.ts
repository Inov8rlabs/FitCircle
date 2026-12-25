/**
 * The web billing emails (docs/CONVERSION_SPRINT_SPEC.md §5.8): trial_started@1, plan_active@1 and
 * the Stripe-billed form of the trial reminder.
 *
 * The rule under test: an email states an amount only when the caller passes one (it reads them
 * from the checkout ledger), and drops the amount line when it does not. Nothing in the templates
 * holds a price. Amounts here are test inputs in minor units; the expected text is built with the
 * same formatter the templates use.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { formatMinor } from '../../config/pricing';
import { EMAIL_LOGO_ALT, EMAIL_LOGO_PX, EMAIL_LOGO_URL } from '../brand-shell';
import { checkMarketingEmail } from '../compliance';
import { PLAN_ACTIVE_EMAIL_TEMPLATE, planActiveEmail, type PlanActiveEmailInput } from '../plan-active-email';
import { MANAGE_SUBSCRIPTION_URLS, trialReminderEmail, type TrialReminderEmailInput } from '../trial-reminder-email';
import {
  BILLING_SETTINGS_URL,
  TRIAL_STARTED_EMAIL_TEMPLATE,
  billingAmount,
  formatBillingDate,
  formatBillingMoment,
  trialStartedEmail,
  type TrialStartedEmailInput,
} from '../trial-started-email';

const EMAIL_DIR = path.resolve(__dirname, '..');
const GET_APP = 'https://www.fitcircle.ai/get?placement=email_link&utm_source=fitcircle&utm_medium=email&utm_campaign=trial_started';
const TRIAL_END = new Date('2027-01-07T15:02:00.000Z');
const CHARGED_AT = new Date('2026-12-31T15:02:00.000Z');
const NY = 'America/New_York';

/** Every money-looking figure in a text: a currency symbol or code next to digits. */
const MONEY = /(?:[$€£¥]|\b(?:USD|EUR|GBP|JPY|CAD)\s?)\d[\d.,]*/g;
const moneyIn = (s: string): string[] => [...new Set(s.match(MONEY) ?? [])].sort();
/** Words spec section 1.2 keeps out of every string. */
const BANNED = /one-time|last chance|first year|only today|hurry|limited|squad/i;
const EMOJI = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}]|\u{FE0F}/u;
const GENDERED = /\b(he|she|his|her|him|hers)\b/i;

const trialInput = (over: Partial<TrialStartedEmailInput> = {}): TrialStartedEmailInput => ({
  trialEndsAt: TRIAL_END,
  timezone: NY,
  interval: 'year',
  currency: 'usd',
  firstAmount: 3999,
  firstChargeAt: TRIAL_END,
  renewAmount: 3999,
  getAppUrl: GET_APP,
  postalAddress: null,
  ...over,
});

const activeInput = (over: Partial<PlanActiveEmailInput> = {}): PlanActiveEmailInput => ({
  interval: 'month',
  currency: 'usd',
  timezone: NY,
  chargedAmount: 999,
  chargedAt: CHARGED_AT,
  renewAmount: 999,
  renewsAt: new Date('2027-01-31T15:02:00.000Z'),
  getAppUrl: GET_APP,
  postalAddress: null,
  ...over,
});

function expectBrandAndTone(rendered: { subject: string; preheader: string; html: string; text: string }): void {
  const all = `${rendered.subject}\n${rendered.preheader}\n${rendered.text}\n${rendered.html.replace(/<style[\s\S]*?<\/style>/g, '')}`;
  expect(all).not.toMatch(BANNED);
  expect(all).not.toMatch(EMOJI);
  expect(rendered.text).not.toMatch(GENDERED);
  // The hosted app icon and the live wordmark, as every FitCircle email (brand.test.ts).
  expect(rendered.html).toMatch(new RegExp(`<img src="${EMAIL_LOGO_URL.replace(/[.?]/g, '\\$&')}" width="${EMAIL_LOGO_PX}" height="${EMAIL_LOGO_PX}" alt="${EMAIL_LOGO_ALT}"`));
  expect(rendered.html).not.toMatch(/<svg/i);
  expect(rendered.html).toContain('<meta name="color-scheme" content="light dark">');
  expect(rendered.html).toContain(`<title>${rendered.subject}</title>`);
}

describe('the shared helpers', () => {
  it('billingAmount formats a whole ledger amount and refuses anything else', () => {
    expect(billingAmount(3999, 'usd')).toBe(formatMinor(3999, 'usd'));
    expect(billingAmount(0, 'usd')).toBe(formatMinor(0, 'usd'));
    for (const bad of [null, undefined, -1, 39.99, Number.NaN, Number.POSITIVE_INFINITY, '3999' as unknown as number]) {
      expect(billingAmount(bad, 'usd')).toBeNull();
    }
    expect(billingAmount(3999, 'not a currency')).toBeNull();
  });

  it('formatBillingDate writes the date in the reader’s zone, and labels UTC when it has none', () => {
    expect(formatBillingDate(TRIAL_END, NY)).toBe('January 7, 2027');
    // 15:02 UTC is already the next day in Auckland.
    expect(formatBillingDate(TRIAL_END, 'Pacific/Auckland')).toBe('January 8, 2027');
    for (const zone of [null, undefined, '', '  ', 'Mars/Olympus']) expect(formatBillingDate(TRIAL_END, zone)).toBe('January 7, 2027 (UTC)');
  });

  it('formatBillingMoment always names the zone', () => {
    expect(formatBillingMoment(TRIAL_END, NY)).toBe('January 7, 2027 at 10:02 AM EST');
    expect(formatBillingMoment(TRIAL_END, null)).toBe('January 7, 2027 at 3:02 PM UTC');
  });

  it('the billing settings link is the one the reminder already uses for Stripe', () => {
    expect(BILLING_SETTINGS_URL).toBe('https://www.fitcircle.ai/settings/billing');
    expect(BILLING_SETTINGS_URL).toBe(MANAGE_SUBSCRIPTION_URLS.stripe);
  });
});

describe('trial_started@1', () => {
  it('states the trial end, the first charge and its date, the renewal, where to cancel and how to get the app', () => {
    const email = trialStartedEmail(trialInput());
    expect(TRIAL_STARTED_EMAIL_TEMPLATE).toBe('trial_started@1');
    expect(email.subject).toBe('Your FitCircle Pro free trial has started');
    expect(email.text.split('\n')).toEqual([
      'Your free trial has started',
      '',
      'Your FitCircle Pro free trial has started. It ends on January 7, 2027 at 10:02 AM EST.',
      `On January 7, 2027 your card will be charged ${formatMinor(3999, 'usd')} unless you cancel before then.`,
      `After that, your plan renews at ${formatMinor(3999, 'usd')} every year until you cancel.`,
      `Cancel anytime at ${BILLING_SETTINGS_URL}`,
      '',
      'Get the app',
      'FitCircle is on iPhone and Android. Open this email on your phone, open the link, and sign in with the account you created on fitcircle.ai.',
      `Get the app: ${GET_APP}`,
      '',
      'Questions? Just reply to this email.',
      '',
      '--',
      'You’re getting this because you started a FitCircle Pro free trial on fitcircle.ai.',
      'FitCircle by Inov8r Labs',
    ]);
    expect(email.html).toContain(`On January 7, 2027 your card will be charged ${formatMinor(3999, 'usd')} unless you cancel before then.`);
    expect(email.html).toContain(`href="${BILLING_SETTINGS_URL}"`);
    expect(email.html).toContain('Manage billing');
    expect(email.html).toContain(`href="${GET_APP.replace(/&/g, '&amp;')}"`);
    expect(email.preheader).toBe('Your free trial ends on January 7, 2027. Cancel anytime in Settings, Billing.');
    expectBrandAndTone(email);
  });

  it('the only amounts in the email are the ones passed in', () => {
    const email = trialStartedEmail(trialInput({ firstAmount: 1999, renewAmount: 3999 }));
    expect(moneyIn(email.text)).toEqual([formatMinor(1999, 'usd'), formatMinor(3999, 'usd')].sort());
    expect(moneyIn(email.html.replace(/<style[\s\S]*?<\/style>/g, ''))).toEqual([formatMinor(1999, 'usd'), formatMinor(3999, 'usd')].sort());
    expect(email.text).toContain(`your card will be charged ${formatMinor(1999, 'usd')} unless`);
    expect(email.text).toContain(`renews at ${formatMinor(3999, 'usd')} every year`);
  });

  it.each([
    ['no first amount', { firstAmount: null }],
    ['no first amount at all', { firstAmount: undefined, firstChargeAt: undefined, renewAmount: undefined }],
    ['an amount without its date', { firstChargeAt: null }],
    ['a date that is not a date', { firstChargeAt: new Date('nope') }],
    ['a negative amount', { firstAmount: -3999 }],
    ['an amount that is not whole minor units', { firstAmount: 39.99 }],
  ] as Array<[string, Partial<TrialStartedEmailInput>]>)('%s: the amount line is dropped, and no figure is shown at all', (_name, over) => {
    const email = trialStartedEmail(trialInput(over));
    expect(email.text).not.toContain('your card will be charged');
    expect(email.html).not.toContain('your card will be charged');
    // The renewal amount is not shown without the first charge either: one unknown, no figures.
    expect(moneyIn(email.text)).toEqual([]);
    expect(moneyIn(email.html.replace(/<style[\s\S]*?<\/style>/g, ''))).toEqual([]);
    expect(email.text).toContain('When the trial ends, your plan starts and then renews every year until you cancel. Your first charge date and amount are in Settings, Billing.');
    // What is known is still said.
    expect(email.text).toContain('It ends on January 7, 2027 at 10:02 AM EST.');
    expect(email.text).toContain(`Cancel anytime at ${BILLING_SETTINGS_URL}`);
    expectBrandAndTone(email);
  });

  it('a known first charge with an unknown renewal amount: the charge is stated, the renewal has no figure', () => {
    const email = trialStartedEmail(trialInput({ firstAmount: 1999, renewAmount: null }));
    expect(moneyIn(email.text)).toEqual([formatMinor(1999, 'usd')]);
    expect(email.text).toContain('After that, your plan renews every year until you cancel.');
  });

  it('a monthly plan renews every month', () => {
    const email = trialStartedEmail(trialInput({ interval: 'month', firstAmount: 999, renewAmount: 999 }));
    expect(email.text).toContain(`After that, your plan renews at ${formatMinor(999, 'usd')} every month until you cancel.`);
    expect(email.text).not.toContain('every year');
  });

  it('dates follow the person’s zone; without one they are UTC and say so', () => {
    const auckland = trialStartedEmail(trialInput({ timezone: 'Pacific/Auckland' }));
    expect(auckland.text).toContain('On January 8, 2027 your card will be charged');
    expect(auckland.preheader).toContain('January 8, 2027');
    const none = trialStartedEmail(trialInput({ timezone: null }));
    expect(none.text).toContain('It ends on January 7, 2027 at 3:02 PM UTC.');
    expect(none.text).toContain('On January 7, 2027 (UTC) your card will be charged');
  });

  it('amounts are written in the currency of the ledger row', () => {
    const eur = trialStartedEmail(trialInput({ currency: 'eur', firstAmount: 3599, renewAmount: 3599 }));
    expect(eur.text).toContain(`your card will be charged ${formatMinor(3599, 'eur')} unless`);
    expect(eur.text).not.toContain('$');
    // A currency without minor units is not divided by 100.
    const jpy = trialStartedEmail(trialInput({ currency: 'jpy', firstAmount: 4800, renewAmount: 4800 }));
    expect(jpy.text).toContain(formatMinor(4800, 'jpy'));
    expect(formatMinor(4800, 'jpy')).toMatch(/4,800/);
  });

  it('a link with characters HTML cares about is escaped in the HTML and whole in the text', () => {
    const email = trialStartedEmail(trialInput({ getAppUrl: 'https://www.fitcircle.ai/get?a=1&b="2"', billingUrl: 'https://www.fitcircle.ai/settings/billing?from=email&x=<1>' }));
    expect(email.html).not.toContain('b="2"');
    expect(email.html).not.toContain('x=<1>');
    expect(email.text).toContain('Get the app: https://www.fitcircle.ai/get?a=1&b="2"');
    expect(email.text).toContain('Cancel anytime at https://www.fitcircle.ai/settings/billing?from=email&x=<1>');
  });

  it('is a billing notice, not marketing: it may be sent without an unsubscribe header', () => {
    const email = trialStartedEmail(trialInput());
    expect(checkMarketingEmail({ category: 'other', html: email.html, text: email.text })).toBeNull();
    expect(email.html).not.toMatch(/unsubscribe/i);
  });

  it('the postal address is in the footer when given, and nowhere when null', () => {
    const withAddress = trialStartedEmail(trialInput({ postalAddress: '1 Test Street, Testville' }));
    expect(withAddress.html).toContain('1 Test Street, Testville');
    expect(withAddress.text.split('\n').at(-1)).toBe('1 Test Street, Testville');
    expect(trialStartedEmail(trialInput()).html).not.toContain('Test Street');
  });
});

describe('plan_active@1', () => {
  it('states the amount charged, the renewal date and amount, where to manage it and how to get the app', () => {
    const email = planActiveEmail(activeInput());
    expect(PLAN_ACTIVE_EMAIL_TEMPLATE).toBe('plan_active@1');
    expect(email.subject).toBe('FitCircle Pro is active');
    expect(email.text.split('\n')).toEqual([
      'FitCircle Pro is active',
      '',
      'Your FitCircle Pro plan is active.',
      `You were charged ${formatMinor(999, 'usd')} on December 31, 2026.`,
      `Your plan renews at ${formatMinor(999, 'usd')} on January 31, 2027, and every month after that, until you cancel.`,
      `Manage or cancel anytime at ${BILLING_SETTINGS_URL}`,
      '',
      'Get the app',
      'FitCircle is on iPhone and Android. Open this email on your phone, open the link, and sign in with the account you created on fitcircle.ai.',
      `Get the app: ${GET_APP}`,
      '',
      'Questions? Just reply to this email.',
      '',
      '--',
      'You’re getting this because you bought FitCircle Pro on fitcircle.ai.',
      'FitCircle by Inov8r Labs',
    ]);
    expect(email.html).toContain(`You were charged ${formatMinor(999, 'usd')} on December 31, 2026.`);
    expect(email.html).toContain(`href="${BILLING_SETTINGS_URL}"`);
    expectBrandAndTone(email);
  });

  it.each([
    ['no charged amount', { chargedAmount: null }],
    ['an amount without its date', { chargedAt: null }],
    ['an amount that is not whole minor units', { chargedAmount: 9.99 }],
  ] as Array<[string, Partial<PlanActiveEmailInput>]>)('%s: the charged line is dropped', (_name, over) => {
    const email = planActiveEmail(activeInput({ ...over, renewAmount: null }));
    expect(email.text).not.toContain('You were charged');
    expect(email.html).not.toContain('You were charged');
    expect(moneyIn(email.text)).toEqual([]);
    expect(moneyIn(email.html.replace(/<style[\s\S]*?<\/style>/g, ''))).toEqual([]);
    expectBrandAndTone(email);
  });

  it('the renewal line says only what is known', () => {
    const line = (over: Partial<PlanActiveEmailInput>) => planActiveEmail(activeInput(over)).text.split('\n')[4];
    expect(line({})).toBe(`Your plan renews at ${formatMinor(999, 'usd')} on January 31, 2027, and every month after that, until you cancel.`);
    expect(line({ renewsAt: null })).toBe(`Your plan renews at ${formatMinor(999, 'usd')} every month until you cancel.`);
    expect(line({ renewAmount: null })).toBe('Your plan renews on January 31, 2027, and every month after that, until you cancel. The renewal amount is in Settings, Billing.');
    expect(line({ renewAmount: null, renewsAt: null })).toBe('Your plan renews every month until you cancel. The renewal date and amount are in Settings, Billing.');
    expect(line({ interval: 'year', renewAmount: 2999, renewsAt: new Date('2027-12-31T15:02:00.000Z') })).toBe(
      `Your plan renews at ${formatMinor(2999, 'usd')} on December 31, 2027, and every year after that, until you cancel.`
    );
  });

  it('the only amounts in the email are the ones passed in', () => {
    const email = planActiveEmail(activeInput({ chargedAmount: 499, renewAmount: 999 }));
    expect(moneyIn(email.text)).toEqual([formatMinor(499, 'usd'), formatMinor(999, 'usd')].sort());
  });

  it('the single lifetime payment: it does not renew, and nothing speaks of cancelling', () => {
    const email = planActiveEmail(activeInput({ interval: null, chargedAmount: 17999, renewAmount: null, renewsAt: null }));
    expect(email.text).toContain(`You were charged ${formatMinor(17999, 'usd')} on December 31, 2026.`);
    expect(email.text).toContain('This is a single payment and it does not renew.');
    expect(email.text).toContain(`Billing details at ${BILLING_SETTINGS_URL}`);
    expect(email.text).not.toMatch(/renews|cancel/i);
    expect(email.html.replace(/<style[\s\S]*?<\/style>/g, '')).not.toMatch(/renews|\bcancel/i);
    // Even if a caller passed renewal facts for a lifetime row, none is shown.
    const odd = planActiveEmail(activeInput({ interval: null, chargedAmount: 17999, renewAmount: 17999, renewsAt: new Date('2027-12-31T15:02:00.000Z') }));
    expect(odd.text).not.toMatch(/renews at|December 31, 2027/);
    expectBrandAndTone(email);
  });

  it('dates follow the person’s zone; without one they are UTC and say so', () => {
    expect(planActiveEmail(activeInput({ timezone: 'Pacific/Auckland' })).text).toContain('on January 1, 2027.');
    expect(planActiveEmail(activeInput({ timezone: null })).text).toContain('on December 31, 2026 (UTC).');
  });

  it('is a billing notice, not marketing', () => {
    const email = planActiveEmail(activeInput());
    expect(checkMarketingEmail({ category: 'other', html: email.html, text: email.text })).toBeNull();
    expect(email.html).not.toMatch(/unsubscribe/i);
  });
});

describe('the trial reminder email', () => {
  const reminder = (over: Partial<TrialReminderEmailInput> = {}): TrialReminderEmailInput => ({
    trialEndsAt: TRIAL_END,
    timezone: NY,
    endsPhrase: 'tomorrow',
    store: 'stripe',
    plan: 'annual',
    postalAddress: null,
    ...over,
  });
  const planLine = (over: Partial<TrialReminderEmailInput> = {}) => trialReminderEmail(reminder(over)).text.split('\n')[3];

  describe('without a charge it is word for word what it was', () => {
    it('the plan line of each case', () => {
      expect(planLine()).toBe('After that, your annual plan starts and renews automatically.');
      expect(planLine({ plan: 'monthly' })).toBe('After that, your monthly plan starts and renews automatically.');
      expect(planLine({ plan: null })).toBe('After that, your FitCircle Pro subscription starts and renews automatically.');
      expect(planLine({ price: '$29.99' })).toBe('After that, your annual plan starts at $29.99/year and renews automatically.');
    });

    it('the whole text, for a Stripe-billed and for a store-billed person', () => {
      expect(trialReminderEmail(reminder()).text.split('\n')).toEqual([
        'Your trial ends tomorrow',
        '',
        'Your free trial of FitCircle Pro ends Thursday, January 7 at 10:02 AM EST.',
        'After that, your annual plan starts and renews automatically.',
        "Want to keep Pro? You don't need to do anything. Not for you? Cancel any time before the trial ends and you won't be charged.",
        '',
        'How to cancel',
        'On the web: Sign in at fitcircle.ai → Settings → Billing → Manage subscription → Cancel.',
        'Manage billing: https://www.fitcircle.ai/settings/billing',
        '',
        'Questions? Just reply to this email.',
        '',
        '--',
        "You're getting this because you started a FitCircle Pro free trial and we promised to remind you before it ends.",
        'FitCircle by Inov8r Labs',
      ]);
      const store = trialReminderEmail(reminder({ store: 'app_store' })).text;
      expect(store).toContain('iPhone or iPad (App Store): Open Settings → tap your name (Apple ID) → Subscriptions → FitCircle → Cancel Subscription.');
      expect(store).toContain('Manage on the App Store: https://apps.apple.com/account/subscriptions');
      expect(store).not.toContain('fitcircle.ai/settings/billing');
    });

    it.each([
      ['null', null],
      ['undefined', undefined],
      ['an amount without a date', { amount: '$39.99', date: '' }],
      ['a date without an amount', { amount: '  ', date: 'January 7, 2027' }],
      ['only a renewal amount', { amount: '', date: '', renewAmount: '$39.99' }],
    ] as Array<[string, TrialReminderEmailInput['charge']]>)('charge %s: the same email as with no charge', (_name, charge) => {
      for (const store of ['stripe', 'app_store', 'play_store', null] as const) {
        for (const base of [{}, { price: '$29.99' }, { plan: null }] as Array<Partial<TrialReminderEmailInput>>) {
          const without = trialReminderEmail(reminder({ store, ...base }));
          expect(trialReminderEmail(reminder({ store, ...base, charge }))).toEqual(without);
        }
      }
    });
  });

  describe('with the first charge from the ledger', () => {
    const charge = { amount: formatMinor(3999, 'usd'), date: 'January 7, 2027', renewAmount: formatMinor(3999, 'usd') };

    it('states the amount, its date and what the plan renews at', () => {
      const email = trialReminderEmail(reminder({ charge }));
      expect(email.text.split('\n')[3]).toBe(`Your card will be charged ${charge.amount} on January 7, 2027. Your annual plan then renews at ${charge.amount} every year until you cancel.`);
      expect(email.html).toContain(`Your card will be charged ${charge.amount} on January 7, 2027.`);
      expect(email.text).not.toContain('starts and renews automatically');
      // The billing settings link, in the text and as a button.
      expect(email.text).toContain(`Manage billing: ${BILLING_SETTINGS_URL}`);
      expect(email.html).toContain(`href="${BILLING_SETTINGS_URL}"`);
      // Everything else is the reminder as it was.
      const before = trialReminderEmail(reminder()).text.split('\n');
      const after = email.text.split('\n');
      expect(after.filter((_, i) => i !== 3)).toEqual(before.filter((_, i) => i !== 3));
      expect(email.subject).toBe('Your FitCircle trial ends tomorrow');
      expectBrandAndTone(email);
    });

    it('a renewal amount the ledger does not know is not stated', () => {
      expect(planLine({ charge: { amount: formatMinor(1999, 'usd'), date: 'January 7, 2027', renewAmount: null } })).toBe(
        `Your card will be charged ${formatMinor(1999, 'usd')} on January 7, 2027. Your annual plan then renews every year until you cancel.`
      );
      const email = trialReminderEmail(reminder({ charge: { amount: formatMinor(1999, 'usd'), date: 'January 7, 2027' } }));
      expect(moneyIn(email.text)).toEqual([formatMinor(1999, 'usd')]);
    });

    it('a monthly plan, and a plan that is not known', () => {
      expect(planLine({ plan: 'monthly', charge: { amount: formatMinor(999, 'usd'), date: 'January 7, 2027', renewAmount: formatMinor(999, 'usd') } })).toBe(
        `Your card will be charged ${formatMinor(999, 'usd')} on January 7, 2027. Your monthly plan then renews at ${formatMinor(999, 'usd')} every month until you cancel.`
      );
      expect(planLine({ plan: null, charge })).toBe(`Your card will be charged ${charge.amount} on January 7, 2027. Your FitCircle Pro subscription then renews automatically until you cancel.`);
    });

    it('the ledger charge replaces a caller-supplied price: one source of the amount, not two', () => {
      const email = trialReminderEmail(reminder({ price: '$29.99', charge }));
      expect(moneyIn(email.text)).toEqual([charge.amount]);
    });
  });
});

describe('the new templates hold no price and do no I/O (source)', () => {
  const NEW_FILES = ['trial-started-email.ts', 'plan-active-email.ts'];
  /** The code without block and line comments. */
  const codeOf = (file: string) =>
    readFileSync(path.join(EMAIL_DIR, file), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');

  it.each(NEW_FILES)('%s: no price literal, no trial length, no amount in minor units', (file) => {
    const code = codeOf(file);
    expect(code).not.toMatch(/[$€£¥]\s?\d/);
    expect(code).not.toMatch(/\b\d+\.\d{2}\b/);
    expect(code).not.toMatch(/\b\d+[- ]days?\b/i);
    // No number of three or more digits that is not a style value or a year-like option.
    const numbers = [...code.replace(/style="[^"]*"/g, '').replace(/'[^']*px[^']*'/g, '').matchAll(/\b\d{3,}\b/g)].map((m) => m[0]);
    expect(numbers).toEqual([]);
  });

  it.each(NEW_FILES)('%s imports only the pricing formatter, the brand shell and its sibling template', (file) => {
    const imports = [...readFileSync(path.join(EMAIL_DIR, file), 'utf8').matchAll(/^import\s[^;]*?from\s+'([^']+)';/gm)].map((m) => m[1]).sort();
    const allowed = ['../config/pricing', './brand-shell', './trial-started-email'];
    expect(imports.filter((i) => !allowed.includes(i))).toEqual([]);
  });

  it('the reminder template still holds no price of its own', () => {
    expect(codeOf('trial-reminder-email.ts')).not.toMatch(/[$€£¥]\s?\d/);
  });
});
