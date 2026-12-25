/**
 * The checkout disclosure (docs/CONVERSION_SPRINT_SPEC.md §5.5, §5.6): one pure function writes the
 * text shown above the pay button, beside Stripe's pay button and in Stripe's Terms checkbox.
 * Amounts are test inputs (minor units), never store prices.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  CHECKOUT_DISCLOSURE_WORDING,
  DISCLOSURE_FORMS,
  STRIPE_CUSTOM_TEXT_MAX,
  TERMS_OF_SERVICE_URL,
  checkoutDisclosure,
  disclosureFormOf,
  disclosureVersion,
  termsConsentMessage,
  trialEndDateLabel,
} from '../disclosure';

const NOW = new Date('2026-12-31T15:00:00.000Z');

describe('checkoutDisclosure: the amount-stating form', () => {
  it('trial: the spec sentence, with the trial end date in the reader zone', () => {
    const d = checkoutDisclosure({ amount: 3999, currency: 'usd', interval: 'year', trialDays: 7, now: NOW, timeZone: 'America/New_York' });
    expect(d).toEqual({
      version: `${CHECKOUT_DISCLOSURE_WORDING}:full`,
      form: 'full',
      text: '$0 today. Your 7-day free trial ends on January 7, 2027. On January 7, 2027 you will be charged $39.99, and then $39.99 every year until you cancel. Cancel before January 7, 2027 in Settings, Billing and you will not be charged.',
    });
  });

  it('no trial: charged today, then every period', () => {
    expect(checkoutDisclosure({ amount: 999, currency: 'usd', interval: 'month', trialDays: 0, now: NOW })?.text).toBe(
      'You will be charged $9.99 today, and then $9.99 every month until you cancel. Cancel anytime in Settings, Billing.'
    );
    expect(checkoutDisclosure({ amount: 2999, currency: 'usd', interval: 'year', trialDays: 0, now: NOW })?.text).toBe(
      'You will be charged $29.99 today, and then $29.99 every year until you cancel. Cancel anytime in Settings, Billing.'
    );
  });

  it('a single payment (lifetime) says it does not renew and promises no cancellation step', () => {
    const d = checkoutDisclosure({ amount: 17999, currency: 'usd', interval: null, trialDays: 0, now: NOW });
    expect(d?.text).toBe('You will be charged $179.99 today. This is a single payment and it does not renew.');
    expect(d?.text).not.toMatch(/every|cancel/i);
  });

  it('formats in the currency of the Price, including a zero-decimal one', () => {
    const gbp = checkoutDisclosure({ amount: 3499, currency: 'gbp', interval: 'year', trialDays: 3, now: NOW, timeZone: 'Europe/London' });
    expect(gbp?.text.startsWith('£0 today. Your 3-day free trial ends on January 3, 2027.')).toBe(true);
    expect(gbp?.text).toContain('you will be charged £34.99, and then £34.99 every year');
    const jpy = checkoutDisclosure({ amount: 4800, currency: 'jpy', interval: 'year', trialDays: 0, now: NOW });
    expect(jpy?.text).toContain('¥4,800 today, and then ¥4,800 every year');
  });

  it('the trial end is trialDays x 24 hours after now, read in the given zone', () => {
    // 2026-12-31 15:00 UTC + 7 days = 2027-01-07 15:00 UTC = January 8 in Auckland (UTC+13).
    expect(trialEndDateLabel(NOW, 7, 'Pacific/Auckland')).toBe('January 8, 2027');
    expect(trialEndDateLabel(NOW, 7, 'America/Los_Angeles')).toBe('January 7, 2027');
    // Late in the UTC day: the same instant is already the next calendar day in UTC.
    expect(trialEndDateLabel(new Date('2026-12-31T23:30:00.000Z'), 7, 'America/Los_Angeles')).toBe('January 7, 2027');
  });

  it('without a usable zone the date is the UTC date and says so', () => {
    expect(trialEndDateLabel(NOW, 7)).toBe('January 7, 2027 (UTC)');
    expect(trialEndDateLabel(NOW, 7, null)).toBe('January 7, 2027 (UTC)');
    expect(trialEndDateLabel(NOW, 7, 'Not/AZone')).toBe('January 7, 2027 (UTC)');
    const d = checkoutDisclosure({ amount: 3999, currency: 'usd', interval: 'year', trialDays: 7, now: NOW, timeZone: '' });
    expect(d?.text).toContain('Your 7-day free trial ends on January 7, 2027 (UTC).');
    expect(d?.text).toContain('Cancel before January 7, 2027 (UTC) in Settings, Billing');
  });

  it('writes nothing rather than something untrue', () => {
    const base = { currency: 'usd', interval: 'year' as const, trialDays: 7, now: NOW };
    expect(checkoutDisclosure({ ...base, amount: 0 })).toBeNull();
    expect(checkoutDisclosure({ ...base, amount: -1 })).toBeNull();
    expect(checkoutDisclosure({ ...base, amount: 39.99 })).toBeNull();
    expect(checkoutDisclosure({ ...base, amount: 3999, currency: 'not a currency' })).toBeNull();
    expect(checkoutDisclosure({ ...base, amount: 3999, trialDays: -1 })).toBeNull();
    expect(checkoutDisclosure({ ...base, amount: 3999, trialDays: 1.5 })).toBeNull();
    expect(checkoutDisclosure({ ...base, amount: 3999, now: new Date('nope') })).toBeNull();
    // A one-time payment has no trial.
    expect(checkoutDisclosure({ amount: 17999, currency: 'usd', interval: null, trialDays: 7, now: NOW })).toBeNull();
    // An interval the plans do not have.
    expect(checkoutDisclosure({ amount: 3999, currency: 'usd', interval: 'week' as unknown as 'year', trialDays: 0 })).toBeNull();
  });
});

describe('checkoutDisclosure: the amount-free form (promotion codes or a coupon may change the total)', () => {
  it('states no figure, with or without a trial', () => {
    const trial = checkoutDisclosure({ form: 'amount_free', amount: 999, currency: 'usd', interval: 'month', trialDays: 7, now: NOW });
    expect(trial).toEqual({
      version: `${CHECKOUT_DISCLOSURE_WORDING}:amount_free`,
      form: 'amount_free',
      text: 'The total shown above is charged when your 7-day free trial ends. The plan then renews every month until you cancel. Cancel anytime in Settings, Billing.',
    });
    const none = checkoutDisclosure({ form: 'amount_free', amount: 3999, currency: 'usd', interval: 'year', trialDays: 0, now: NOW });
    expect(none?.text).toBe('The total shown above is charged today. The plan then renews every year until you cancel. Cancel anytime in Settings, Billing.');
    for (const d of [trial, none]) expect(d?.text).not.toMatch(/\d+[.,]\d{2}|[$£€¥]/);
  });

  it('does not need a printable amount, and does not exist for a one-time payment', () => {
    expect(checkoutDisclosure({ form: 'amount_free', amount: 0, currency: '', interval: 'year', trialDays: 0 })?.form).toBe('amount_free');
    expect(checkoutDisclosure({ form: 'amount_free', amount: 17999, currency: 'usd', interval: null, trialDays: 0 })).toBeNull();
  });
});

describe('checkoutDisclosure: the launch-discount form', () => {
  it('states the renewal amount, not the discounted first charge', () => {
    const d = checkoutDisclosure({ form: 'launch_discount', amount: 3999, currency: 'usd', interval: 'year', trialDays: 0, now: NOW });
    expect(d).toEqual({
      version: `${CHECKOUT_DISCLOSURE_WORDING}:launch_discount`,
      form: 'launch_discount',
      text: 'A launch discount is applied at checkout. Renews at $39.99 every year until you cancel. Cancel anytime in Settings, Billing.',
    });
  });

  it('with a trial, only the amount sentence is replaced', () => {
    const d = checkoutDisclosure({ form: 'launch_discount', amount: 3999, currency: 'usd', interval: 'year', trialDays: 7, now: NOW, timeZone: 'America/New_York' });
    expect(d?.text).toBe(
      '$0 today. Your 7-day free trial ends on January 7, 2027. A launch discount is applied at checkout. Renews at $39.99 every year until you cancel. Cancel before January 7, 2027 in Settings, Billing and you will not be charged.'
    );
    expect(d?.text).not.toContain('you will be charged $39.99');
  });

  it('only for the yearly plan', () => {
    expect(checkoutDisclosure({ form: 'launch_discount', amount: 999, currency: 'usd', interval: 'month', trialDays: 0 })).toBeNull();
    expect(checkoutDisclosure({ form: 'launch_discount', amount: 17999, currency: 'usd', interval: null, trialDays: 0 })).toBeNull();
  });
});

describe('disclosure version', () => {
  it('names the wording and the form, and reads back', () => {
    for (const form of DISCLOSURE_FORMS) {
      expect(disclosureVersion(form)).toBe(`${CHECKOUT_DISCLOSURE_WORDING}:${form}`);
      expect(disclosureFormOf(disclosureVersion(form))).toBe(form);
    }
    expect(disclosureFormOf('some-other-wording:full')).toBe('full');
    expect(disclosureFormOf('full')).toBeNull();
    expect(disclosureFormOf('web-checkout-1:unknown')).toBeNull();
    expect(disclosureFormOf('')).toBeNull();
    expect(disclosureFormOf(null)).toBeNull();
    expect(disclosureFormOf(undefined)).toBeNull();
  });
});

describe('termsConsentMessage', () => {
  const disclosure = checkoutDisclosure({ amount: 3999, currency: 'usd', interval: 'year', trialDays: 7, now: NOW, timeZone: 'America/New_York' })!;

  it('is the Terms link followed by the very same disclosure', () => {
    const message = termsConsentMessage({ disclosure, interval: 'year' });
    expect(message).toBe(`I agree to the [Terms of Service](${TERMS_OF_SERVICE_URL}) and to this subscription: ${disclosure.text}`);
    expect(TERMS_OF_SERVICE_URL).toBe('https://www.fitcircle.ai/terms');
  });

  it('calls a one-time payment a purchase, not a subscription', () => {
    const lifetime = checkoutDisclosure({ amount: 17999, currency: 'usd', interval: null, trialDays: 0 })!;
    const message = termsConsentMessage({ disclosure: lifetime, interval: null });
    expect(message).toBe(`I agree to the [Terms of Service](${TERMS_OF_SERVICE_URL}) and to this purchase: ${lifetime.text}`);
    expect(message).not.toContain('subscription');
  });

  it('refuses a link that is not a plain https URL and a text over the Stripe limit', () => {
    expect(termsConsentMessage({ disclosure, interval: 'year', termsUrl: 'http://www.fitcircle.ai/terms' })).toBeNull();
    expect(termsConsentMessage({ disclosure, interval: 'year', termsUrl: 'https://x.test/a) [b](https://y.test' })).toBeNull();
    const long = { ...disclosure, text: 'x'.repeat(STRIPE_CUSTOM_TEXT_MAX) };
    expect(termsConsentMessage({ disclosure: long, interval: 'year' })).toBeNull();
  });
});

describe('every text fits Stripe and follows the copy rules', () => {
  const texts: string[] = [];
  for (const interval of ['month', 'year', null] as const) {
    for (const trialDays of [0, 3, 7, 30]) {
      for (const form of DISCLOSURE_FORMS) {
        const d = checkoutDisclosure({ form, amount: 123456, currency: 'usd', interval, trialDays, now: NOW, timeZone: 'America/Argentina/Buenos_Aires' });
        if (!d) continue;
        texts.push(d.text);
        const consent = termsConsentMessage({ disclosure: d, interval });
        if (consent) texts.push(consent);
      }
    }
  }

  it('produced texts for the combinations that exist', () => {
    expect(texts.length).toBeGreaterThan(20);
  });

  it.each(texts.map((t) => [t]))('%s', (text) => {
    expect(text.length).toBeLessThanOrEqual(STRIPE_CUSTOM_TEXT_MAX);
    expect(text).not.toMatch(/one-time|last chance|first year|only today|hurry|limited|unlimited|squad/i);
    // No emoji, no "→", no placeholder left unfilled.
    expect(text).not.toMatch(/[\u{1F000}-\u{1FFFF}\u{2190}-\u{21FF}\u{2600}-\u{27BF}]/u);
    expect(text).not.toMatch(/[{}]|undefined|null|NaN/);
  });
});

describe('the module is safe to import from a client component', () => {
  const source = readFileSync(path.resolve(__dirname, '../disclosure.ts'), 'utf8');

  it('imports only the client-safe price formatter', () => {
    const imports = [...source.matchAll(/^import\s[^;]*?from\s+'([^']+)';/gm)].map((m) => m[1]);
    expect(imports).toEqual(['../config/pricing']);
    const pricing = readFileSync(path.resolve(__dirname, '../../config/pricing.ts'), 'utf8');
    expect(pricing).not.toMatch(/from 'server-only'|supabase-admin|node:/);
  });

  it('reads no environment, no server module and holds no price', () => {
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '');
    expect(code).not.toMatch(/process\.env|supabase|stripe-client|next\/headers|node:/);
    expect(code).not.toMatch(/[$£€]\s?\d/);
    expect(code).not.toMatch(/\d+\.\d{2}\b/);
  });
});
