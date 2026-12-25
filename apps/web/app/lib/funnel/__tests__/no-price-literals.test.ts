/**
 * Guard: no price is typed into the web funnel (docs/CONVERSION_SPRINT_SPEC.md §5.5, ground rule
 * "money and honesty").
 *
 * Every amount, trial length and date the funnel shows comes from the live offer
 * (GET /api/billing/offer, through useWebOffer) or from the checkout status route. This static
 * test fails when, in any file under app/start, app/components/funnel or app/lib/funnel (tests and
 * fixtures included):
 *  - the removed price constant comes back, or
 *  - a literal price (a currency sign, digits, a dot and two digits) appears outside a comment;
 * and when a production file of the funnel
 *  - holds a number that looks like an amount in minor units,
 *  - types a free-trial length, or
 *  - takes anything from lib/config/pricing other than its formatters.
 *
 * Samples below are built from parts, so this file passes its own check.
 */
import { describe, expect, it } from 'vitest';

import { codeOf, funnelFiles, funnelProductionFiles, FUNNEL_DIRS, offenders, read, relative, withoutComments } from './source-kit';

/** Built from parts so this file never contains the name whole. */
const REMOVED_NAME = ['PRO', 'PRICES', 'USD'].join('_');

const LITERAL_PRICE = /[$€£]\s?\d+[.,]\d{2}\b/;

/** An amount in minor units as a price list would hold it (999, 3999, 17999 and friends). */
const MINOR_UNIT_AMOUNT = /\b\d*99[59]\b/;

/** A typed trial length: "free for 7 days", "7-day free trial", "14 day trial", "3 days free". */
const LITERAL_TRIAL_LENGTH =
  /\bfree\s+for\s+\d+[- ]days?\b|\b\d+[- ]days?\s+(?:free\b|(?:free\s+)?trial\b|of\s+(?:free|trial)\b)|\btrial\s+(?:of|for|lasts?|is)\s+\d+[- ]days?\b/i;

const price = (whole: string, cents: string) => ['$', whole, '.', cents].join('');

describe('the patterns this guard uses', () => {
  it('find a typed price in a string, a template and JSX text, and not in a comment', () => {
    const sample = price('39', '99');
    expect(withoutComments('a.ts', `export const a = 'Only ${sample}';`)).toMatch(LITERAL_PRICE);
    expect(withoutComments('b.tsx', `export const B = () => <p>${sample} a year</p>;`)).toMatch(LITERAL_PRICE);
    expect(withoutComments('c.ts', [`// costs ${sample}`, `/** e.g. ${sample} */`, 'export const c = 1;'].join('\n'))).not.toMatch(LITERAL_PRICE);
  });

  it('leave a computed price alone', () => {
    expect(withoutComments('d.tsx', 'export const D = ({ price }: { price: string }) => <p>{price} every year, $0 today</p>;')).not.toMatch(LITERAL_PRICE);
    expect(withoutComments('e.ts', 'export const e = (days: number) => `Start ${days}-day free trial`;')).not.toMatch(LITERAL_TRIAL_LENGTH);
  });

  it('find a typed trial length and a typed amount in minor units', () => {
    expect(['Start your ', '7', '-day free trial'].join('')).toMatch(LITERAL_TRIAL_LENGTH);
    expect(['free for ', '7', ' days'].join('')).toMatch(LITERAL_TRIAL_LENGTH);
    expect(`amount: ${['39', '99'].join('')}`).toMatch(MINOR_UNIT_AMOUNT);
    expect('const POLL_ATTEMPTS = 15; const GRACE_MS = 10_000; const year = 2027;').not.toMatch(MINOR_UNIT_AMOUNT);
  });
});

describe('no price is typed into the web funnel', () => {
  const all = funnelFiles();
  const production = funnelProductionFiles();

  it('finds the source it is meant to guard', () => {
    for (const dir of FUNNEL_DIRS) {
      expect(all.filter((file) => relative(file).startsWith(`${dir}/`)).length, dir).toBeGreaterThan(0);
    }
    for (const page of ['start/page.tsx', 'start/plan/page.tsx', 'start/ready/page.tsx', 'start/finish/page.tsx', 'start/checkout/page.tsx', 'start/done/page.tsx']) {
      expect(production.map(relative)).toContain(page);
    }
    expect(production.map(relative)).toEqual(expect.arrayContaining(['components/funnel/CheckoutStep.tsx', 'lib/funnel/status.ts', 'lib/funnel/copy.ts']));
    // Tests and fixtures are checked too.
    expect(all.length).toBeGreaterThan(production.length);
  });

  it('the removed price constant is in no funnel file, tests included', () => {
    expect(all.filter((file) => read(file).includes(REMOVED_NAME)).map(relative)).toEqual([]);
  });

  it('no literal price outside comments in any funnel file, tests included', () => {
    expect(offenders(all, LITERAL_PRICE)).toEqual([]);
  });

  it('no amount in minor units in the funnel’s production code', () => {
    expect(offenders(production, MINOR_UNIT_AMOUNT)).toEqual([]);
  });

  it('no typed free-trial length in the funnel’s production code', () => {
    expect(offenders(production, LITERAL_TRIAL_LENGTH)).toEqual([]);
  });

  it('nothing but the formatters is taken from lib/config/pricing', () => {
    const allowed = new Set(['formatMinor', 'formatZero']);
    const taken: string[] = [];
    for (const file of production) {
      for (const match of codeOf(file).matchAll(/import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*['"][^'"]*config\/pricing['"]/g)) {
        for (const name of match[1].split(',').map((part) => part.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0]).filter(Boolean)) {
          if (!allowed.has(name)) taken.push(`${relative(file)}: ${name}`);
        }
      }
    }
    expect(taken).toEqual([]);
  });

  it('the plan choice reads its amounts from the live offer and the disclosure from the shared writer', () => {
    const checkout = codeOf(production.find((file) => relative(file) === 'components/funnel/CheckoutStep.tsx') as string);
    expect(checkout).toMatch(/useWebOffer\s*\(/);
    expect(checkout).toMatch(/checkoutDisclosure\s*\(/);
    expect(checkout).toMatch(/from\s*'@\/lib\/billing\/disclosure'/);
  });
});
