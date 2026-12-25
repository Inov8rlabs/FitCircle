/**
 * Discount maths and money formatting for the web (docs/PAYWALL_DEFAULT_PLAN.md §6).
 *
 * The 29 vectors are the shared set every platform copies: iOS, Android and the web must agree on
 * every row. The web works in integer minor units, so each decimal is converted with the
 * currency's minor-unit digits before the call. The CAD, GBP, INR, JPY and KWD amounts are invented test
 * inputs, not store prices.
 */
import { describe, expect, it, vi } from 'vitest';

import { currencyPrintsExactly, formatMinor, formatZero, minorUnitDigits, perMonthAmount, priceComparison, type PriceComparisonKind } from '../pricing';

interface Vector {
  id: string;
  kind: PriceComparisonKind;
  offer: string | null;
  offerCurrency: string;
  reference: string | null;
  referenceCurrency: string;
  minPercent: number;
  expect: { referenceTotal: string; saved: string; percentFloor: number; percentHalfUp: number; perMonth: string } | null;
}

// prettier-ignore
const VECTORS: Vector[] = [
  {"id":"V1","kind":"monthly_12x","offer":"39.99","offerCurrency":"USD","reference":"9.99","referenceCurrency":"USD","minPercent":1,"expect":{"referenceTotal":"119.88","saved":"79.89","percentFloor":66,"percentHalfUp":67,"perMonth":"3.33"}},
  {"id":"V2","kind":"plan","offer":"39.99","offerCurrency":"USD","reference":"59.99","referenceCurrency":"USD","minPercent":5,"expect":{"referenceTotal":"59.99","saved":"20.00","percentFloor":33,"percentHalfUp":33,"perMonth":"3.33"}},
  {"id":"V3","kind":"plan","offer":"29.99","offerCurrency":"USD","reference":"39.99","referenceCurrency":"USD","minPercent":5,"expect":{"referenceTotal":"39.99","saved":"10.00","percentFloor":25,"percentHalfUp":25,"perMonth":"2.49"}},
  {"id":"V4","kind":"monthly_12x","offer":"29.99","offerCurrency":"USD","reference":"9.99","referenceCurrency":"USD","minPercent":1,"expect":{"referenceTotal":"119.88","saved":"89.89","percentFloor":74,"percentHalfUp":75,"perMonth":"2.49"}},
  {"id":"V5","kind":"monthly_12x","offer":"59.99","offerCurrency":"USD","reference":"9.99","referenceCurrency":"USD","minPercent":1,"expect":{"referenceTotal":"119.88","saved":"59.89","percentFloor":49,"percentHalfUp":50,"perMonth":"4.99"}},
  {"id":"V6","kind":"monthly_12x","offer":"5800","offerCurrency":"JPY","reference":"1500","referenceCurrency":"JPY","minPercent":1,"expect":{"referenceTotal":"18000","saved":"12200","percentFloor":67,"percentHalfUp":68,"perMonth":"483"}},
  {"id":"V7","kind":"plan","offer":"4400","offerCurrency":"JPY","reference":"5800","referenceCurrency":"JPY","minPercent":5,"expect":{"referenceTotal":"5800","saved":"1400","percentFloor":24,"percentHalfUp":24,"perMonth":"366"}},
  {"id":"V8","kind":"plan","offer":"29.99","offerCurrency":"USD","reference":"39.99","referenceCurrency":"CAD","minPercent":5,"expect":null},
  {"id":"V9","kind":"plan","offer":"29.99","offerCurrency":"usd","reference":"39.99","referenceCurrency":"USD","minPercent":5,"expect":{"referenceTotal":"39.99","saved":"10.00","percentFloor":25,"percentHalfUp":25,"perMonth":"2.49"}},
  {"id":"V10","kind":"plan","offer":"38.99","offerCurrency":"USD","reference":"39.99","referenceCurrency":"USD","minPercent":5,"expect":null},
  {"id":"V11","kind":"plan","offer":"38.00","offerCurrency":"USD","reference":"39.99","referenceCurrency":"USD","minPercent":5,"expect":null},
  {"id":"V12","kind":"plan","offer":"38.00","offerCurrency":"USD","reference":"40.00","referenceCurrency":"USD","minPercent":5,"expect":{"referenceTotal":"40.00","saved":"2.00","percentFloor":5,"percentHalfUp":5,"perMonth":"3.16"}},
  {"id":"V13","kind":"plan","offer":"39.99","offerCurrency":"USD","reference":"39.99","referenceCurrency":"USD","minPercent":5,"expect":null},
  {"id":"V14","kind":"plan","offer":"49.99","offerCurrency":"USD","reference":"39.99","referenceCurrency":"USD","minPercent":5,"expect":null},
  {"id":"V15a","kind":"plan","offer":"0","offerCurrency":"USD","reference":"39.99","referenceCurrency":"USD","minPercent":5,"expect":null},
  {"id":"V15b","kind":"plan","offer":"-1.00","offerCurrency":"USD","reference":"39.99","referenceCurrency":"USD","minPercent":5,"expect":null},
  {"id":"V15c","kind":"plan","offer":null,"offerCurrency":"USD","reference":"39.99","referenceCurrency":"USD","minPercent":5,"expect":null},
  {"id":"V16","kind":"plan","offer":"9.500","offerCurrency":"KWD","reference":"12.900","referenceCurrency":"KWD","minPercent":5,"expect":{"referenceTotal":"12.900","saved":"3.400","percentFloor":26,"percentHalfUp":26,"perMonth":"0.791"}},
  {"id":"V17","kind":"monthly_12x","offer":"2499.00","offerCurrency":"INR","reference":"299.00","referenceCurrency":"INR","minPercent":1,"expect":{"referenceTotal":"3588.00","saved":"1089.00","percentFloor":30,"percentHalfUp":30,"perMonth":"208.25"}},
  {"id":"V18","kind":"monthly_12x","offer":"54.99","offerCurrency":"CAD","reference":"12.99","referenceCurrency":"CAD","minPercent":1,"expect":{"referenceTotal":"155.88","saved":"100.89","percentFloor":64,"percentHalfUp":65,"perMonth":"4.58"}},
  {"id":"V19","kind":"plan","offer":"33.00","offerCurrency":"USD","reference":"40.00","referenceCurrency":"USD","minPercent":5,"expect":{"referenceTotal":"40.00","saved":"7.00","percentFloor":17,"percentHalfUp":18,"perMonth":"2.75"}},
  {"id":"V20","kind":"monthly_12x","offer":"119.88","offerCurrency":"USD","reference":"9.99","referenceCurrency":"USD","minPercent":1,"expect":null},
  {"id":"V21","kind":"monthly_12x","offer":"119.00","offerCurrency":"USD","reference":"9.99","referenceCurrency":"USD","minPercent":1,"expect":null},
  {"id":"V22","kind":"plan","offer":"29.99","offerCurrency":"","reference":"39.99","referenceCurrency":"USD","minPercent":5,"expect":null},
  {"id":"V23","kind":"plan","offer":"39.99","offerCurrency":"CAD","reference":"54.99","referenceCurrency":"CAD","minPercent":5,"expect":{"referenceTotal":"54.99","saved":"15.00","percentFloor":27,"percentHalfUp":27,"perMonth":"3.33"}},
  {"id":"V24","kind":"plan","offer":"24.99","offerCurrency":"GBP","reference":"32.99","referenceCurrency":"GBP","minPercent":5,"expect":{"referenceTotal":"32.99","saved":"8.00","percentFloor":24,"percentHalfUp":24,"perMonth":"2.08"}},
  {"id":"V25","kind":"plan","offer":"37.99","offerCurrency":"USD","reference":"39.99","referenceCurrency":"USD","minPercent":5,"expect":{"referenceTotal":"39.99","saved":"2.00","percentFloor":5,"percentHalfUp":5,"perMonth":"3.16"}},
  {"id":"V26","kind":"plan","offer":"3800","offerCurrency":"JPY","reference":"4000","referenceCurrency":"JPY","minPercent":5,"expect":{"referenceTotal":"4000","saved":"200","percentFloor":5,"percentHalfUp":5,"perMonth":"316"}},
  {"id":"V27","kind":"plan","offer":"3801","offerCurrency":"JPY","reference":"4000","referenceCurrency":"JPY","minPercent":5,"expect":null},
];

/** An exact decimal as an integer in the currency's minor unit (no floating point involved). */
function toMinor(decimal: string | null, currency: string): number | null {
  if (decimal === null) return null;
  const digits = minorUnitDigits(currency || 'USD');
  const negative = decimal.startsWith('-');
  const [whole, fraction = ''] = decimal.replace('-', '').split('.');
  if (fraction.length > digits && Number(fraction.slice(digits)) !== 0) throw new Error(`${decimal} has more digits than ${currency} allows`);
  const minor = Number(whole + fraction.slice(0, digits).padEnd(digits, '0'));
  return negative ? -minor : minor;
}

describe('priceComparison: the 29 shared vectors', () => {
  it('has all 29 rows', () => {
    expect(VECTORS).toHaveLength(29);
    expect(new Set(VECTORS.map((v) => v.id)).size).toBe(29);
  });

  it.each(VECTORS.map((v) => [v.id, v] as const))('%s', (_id, v) => {
    const currency = v.referenceCurrency || v.offerCurrency;
    const result = priceComparison({
      kind: v.kind,
      offerAmount: toMinor(v.offer, v.offerCurrency || currency),
      offerCurrency: v.offerCurrency,
      referenceAmount: toMinor(v.reference, v.referenceCurrency),
      referenceCurrency: v.referenceCurrency,
      minPercent: v.minPercent,
    });
    if (v.expect === null) {
      expect(result).toBeNull();
      return;
    }
    expect(result).toEqual({
      offer: toMinor(v.offer, currency),
      referenceTotal: toMinor(v.expect.referenceTotal, currency),
      saved: toMinor(v.expect.saved, currency),
      percent: v.expect.percentFloor,
      perMonth: toMinor(v.expect.perMonth, currency),
      currency: currency.toLowerCase(),
    });
  });
});

describe('priceComparison: inputs it refuses', () => {
  const base = { kind: 'plan' as const, offerAmount: 2999, offerCurrency: 'usd', referenceAmount: 3999, referenceCurrency: 'usd', minPercent: 5 };

  it('amounts that are not whole numbers of minor units', () => {
    expect(priceComparison({ ...base, offerAmount: 29.99 })).toBeNull();
    expect(priceComparison({ ...base, referenceAmount: 39.99 })).toBeNull();
    expect(priceComparison({ ...base, offerAmount: Number.NaN })).toBeNull();
    expect(priceComparison({ ...base, referenceAmount: Number.POSITIVE_INFINITY })).toBeNull();
  });

  it('missing amounts or currencies', () => {
    expect(priceComparison({ ...base, referenceAmount: null })).toBeNull();
    expect(priceComparison({ ...base, offerAmount: undefined })).toBeNull();
    expect(priceComparison({ ...base, referenceCurrency: null })).toBeNull();
    expect(priceComparison({ ...base, offerCurrency: '   ' })).toBeNull();
  });

  it('a threshold that is not a number', () => {
    expect(priceComparison({ ...base, minPercent: Number.NaN })).toBeNull();
    expect(priceComparison({ ...base, minPercent: -1 })).toBeNull();
  });

  it('never rounds a percent up: 74.98 percent is 74', () => {
    expect(priceComparison({ ...base, kind: 'monthly_12x', offerAmount: 2999, referenceAmount: 999, minPercent: 1 })?.percent).toBe(74);
  });
});

describe('perMonthAmount rounds down', () => {
  it.each([
    [2999, 249], // 249.92
    [3999, 333], // 333.25
    [5999, 499], // 499.92
    [1200, 100],
    [11, 0],
  ])('%i a year is %i a month', (yearly, monthly) => {
    expect(perMonthAmount(yearly)).toBe(monthly);
  });

  it('is 0 for amounts that are not positive numbers', () => {
    expect(perMonthAmount(0)).toBe(0);
    expect(perMonthAmount(-1200)).toBe(0);
    expect(perMonthAmount(Number.NaN)).toBe(0);
  });
});

describe('formatMinor', () => {
  it('USD: two minor digits', () => {
    expect(minorUnitDigits('usd')).toBe(2);
    expect(formatMinor(3999, 'usd')).toBe('$39.99');
    expect(formatMinor(249, 'USD')).toBe('$2.49');
    expect(formatMinor(11988, 'usd')).toBe('$119.88');
    expect(formatMinor(1000, 'usd')).toBe('$10.00');
  });

  it('JPY: no minor digits', () => {
    expect(minorUnitDigits('jpy')).toBe(0);
    expect(formatMinor(5800, 'jpy')).toBe('¥5,800');
  });

  it('KWD: three minor digits', () => {
    expect(minorUnitDigits('kwd')).toBe(3);
    expect(formatMinor(9500, 'kwd')).toMatch(/9\.500/);
    expect(formatMinor(9500, 'kwd')).toMatch(/KWD/);
  });

  it('other currencies carry their own symbol or code, so a price is never shown as dollars by mistake', () => {
    expect(formatMinor(5499, 'cad')).toBe('CA$54.99');
    expect(formatMinor(2499, 'gbp')).toBe('£24.99');
  });

  it('is empty rather than wrong when it cannot format', () => {
    expect(formatMinor(Number.NaN, 'usd')).toBe('');
    expect(formatMinor(3999, 'not a currency')).toBe('');
    expect(formatMinor(3999, '')).toBe('');
  });

  it('prints the same digits whatever currency data the runtime ships (the table decides, not the runtime)', () => {
    // A runtime that believes every currency has no minor unit must still print cents for USD.
    const RealNumberFormat = Intl.NumberFormat;
    const requested: Array<Intl.NumberFormatOptions | undefined> = [];
    const spy = vi.spyOn(Intl, 'NumberFormat').mockImplementation(((locale?: string, options?: Intl.NumberFormatOptions) => {
      requested.push(options);
      return new RealNumberFormat(locale, options);
    }) as unknown as typeof Intl.NumberFormat);
    try {
      expect(formatMinor(3999, 'usd')).toBe('$39.99');
      expect(formatMinor(5800, 'jpy')).toBe('¥5,800');
      expect(requested).toEqual([
        { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 },
        { style: 'currency', currency: 'JPY', minimumFractionDigits: 0, maximumFractionDigits: 0 },
      ]);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('currencyPrintsExactly', () => {
  it.each(['usd', 'USD', 'cad', 'eur', 'gbp', 'aud', 'jpy', 'krw', 'kwd', 'bhd'])('%s can be printed exactly', (currency) => {
    expect(currencyPrintsExactly(currency)).toBe(true);
  });

  it('ISK and UGX cannot: Stripe keeps their amounts in hundredths although the currency has none', () => {
    expect(currencyPrintsExactly('isk')).toBe(false);
    expect(currencyPrintsExactly('UGX')).toBe(false);
  });

  it('a currency this runtime formats with a different minor unit than the amount is written in cannot', () => {
    const RealNumberFormat = Intl.NumberFormat;
    // This runtime says the currency has no minor unit; the amount is written in hundredths.
    const spy = vi.spyOn(Intl, 'NumberFormat').mockImplementation(((locale?: string, options?: Intl.NumberFormatOptions) => {
      const real = new RealNumberFormat(locale, options);
      return { resolvedOptions: () => ({ ...real.resolvedOptions(), maximumFractionDigits: 0 }) };
    }) as unknown as typeof Intl.NumberFormat);
    try {
      expect(currencyPrintsExactly('usd')).toBe(false);
      expect(currencyPrintsExactly('jpy')).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it('whatever this runtime believes, the answer agrees with the table for every currency it knows', () => {
    const known = Intl.supportedValuesOf('currency');
    expect(known.length).toBeGreaterThan(100);
    for (const code of known) {
      const runtime = new Intl.NumberFormat('en-US', { style: 'currency', currency: code }).resolvedOptions().maximumFractionDigits;
      const exact = currencyPrintsExactly(code);
      if (exact) expect(runtime, code).toBe(minorUnitDigits(code));
      if (runtime !== minorUnitDigits(code)) expect(exact, code).toBe(false);
    }
  });

  it('is false for anything that is not a three-letter code', () => {
    for (const bad of ['', 'us', 'dollars', '123', ' ']) expect(currencyPrintsExactly(bad)).toBe(false);
  });
});

describe('formatZero', () => {
  it('is "nothing" in the currency of the plans', () => {
    expect(formatZero('usd')).toBe('$0');
    expect(formatZero('jpy')).toBe('¥0');
    expect(formatZero('gbp')).toBe('£0');
  });

  it('is empty when the currency is unknown', () => {
    expect(formatZero('')).toBe('');
  });
});
