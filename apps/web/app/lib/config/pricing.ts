/**
 * Price formatting and discount maths for the web. Pure and client-safe.
 *
 * There are no prices in this file, on purpose: every amount a page shows is read from the live
 * Stripe Price that Checkout will charge (lib/billing/web-prices.ts) and arrives here as an integer
 * in the currency's minor unit (cents for USD). See docs/PAYWALL_DEFAULT_PLAN.md §6.
 *
 * The maths is the same on iOS, Android and the web: the percent and the per-month figure are
 * rounded DOWN (never overstated), and the "at least N percent cheaper" gate is exact.
 */

export type PriceComparisonKind = 'plan' | 'monthly_12x';

/** All amounts are integers in the currency's minor unit. */
export interface PriceComparison {
  /** What the offer costs per year. */
  offer: number;
  /** What it is compared with: the reference plan's price, or 12 x the monthly price. */
  referenceTotal: number;
  /** referenceTotal - offer. */
  saved: number;
  /** Whole percent saved, rounded down. */
  percent: number;
  /** offer / 12, rounded down. */
  perMonth: number;
  /** Lower-case ISO 4217 code. */
  currency: string;
}

const wholePositive = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0;
const currencyCode = (c: unknown): string | null => (typeof c === 'string' && c.trim() ? c.trim().toLowerCase() : null);

/**
 * Compares an offer with a reference price.
 *  - kind 'plan': reference is another plan's price for the same period.
 *  - kind 'monthly_12x': reference is a monthly price; the offer is compared with twelve of them.
 *
 * null (show nothing) when either amount is missing, zero, negative or not a whole number, when a
 * currency is missing or the two differ, when the offer is not cheaper, or when it is cheaper by
 * less than `minPercent` percent (tested exactly, before any rounding).
 */
export function priceComparison(input: {
  kind: PriceComparisonKind;
  offerAmount: number | null | undefined;
  offerCurrency: string | null | undefined;
  referenceAmount: number | null | undefined;
  referenceCurrency: string | null | undefined;
  minPercent: number;
}): PriceComparison | null {
  const { kind, offerAmount, referenceAmount, minPercent } = input;
  if (!wholePositive(offerAmount) || !wholePositive(referenceAmount)) return null;
  const offerCurrency = currencyCode(input.offerCurrency);
  const referenceCurrency = currencyCode(input.referenceCurrency);
  if (!offerCurrency || !referenceCurrency || offerCurrency !== referenceCurrency) return null;
  if (typeof minPercent !== 'number' || !Number.isFinite(minPercent) || minPercent < 0) return null;

  const referenceTotal = kind === 'monthly_12x' ? referenceAmount * 12 : referenceAmount;
  const saved = referenceTotal - offerAmount;
  if (saved <= 0) return null;
  // The gate, exact: saved / referenceTotal >= minPercent / 100.
  if (saved * 100 < minPercent * referenceTotal) return null;

  const scaled = saved * 100;
  const percent = (scaled - (scaled % referenceTotal)) / referenceTotal;
  return { offer: offerAmount, referenceTotal, saved, percent, perMonth: perMonthAmount(offerAmount), currency: offerCurrency };
}

/** A yearly amount as a per-month figure, rounded DOWN to the minor unit ($29.99/yr is $2.49/mo). */
export function perMonthAmount(amount: number): number {
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) return 0;
  return Math.floor(amount / 12);
}

/**
 * How Stripe writes amounts (https://docs.stripe.com/currencies): whole units for these
 * currencies, thousandths for the three-decimal ones, hundredths for every other currency.
 */
const WHOLE_UNIT_CURRENCIES: readonly string[] = ['bif', 'clp', 'djf', 'gnf', 'jpy', 'kmf', 'krw', 'mga', 'pyg', 'rwf', 'vnd', 'vuv', 'xaf', 'xof', 'xpf'];
const THOUSANDTH_CURRENCIES: readonly string[] = ['bhd', 'jod', 'kwd', 'omr', 'tnd'];

function formatterFor(currency: string, digits: number): Intl.NumberFormat {
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: currency.toUpperCase(),
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
}

/**
 * How many digits the minor unit of an amount has (2 for USD, 0 for JPY, 3 for KWD). A fixed table,
 * not the runtime's currency data, so the server and every browser print the same figure.
 */
export function minorUnitDigits(currency: string): number {
  const code = typeof currency === 'string' ? currency.trim().toLowerCase() : '';
  if (WHOLE_UNIT_CURRENCIES.includes(code)) return 0;
  if (THOUSANDTH_CURRENCIES.includes(code)) return 3;
  return 2;
}

/**
 * Can an amount in this currency be printed exactly? False for the two currencies whose Stripe
 * amounts are kept in hundredths although the currency has none (ISK, UGX), and whenever this
 * runtime's own currency data disagrees with the table above. The server sells no Price in such a
 * currency (lib/billing/web-prices.ts), so a page never has to print one.
 */
export function currencyPrintsExactly(currency: string): boolean {
  const code = typeof currency === 'string' ? currency.trim().toLowerCase() : '';
  if (!/^[a-z]{3}$/.test(code) || code === 'isk' || code === 'ugx') return false;
  try {
    const runtime = new Intl.NumberFormat('en-US', { style: 'currency', currency: code.toUpperCase() }).resolvedOptions().maximumFractionDigits;
    return runtime === minorUnitDigits(code);
  } catch {
    return false;
  }
}

/** An amount in minor units as money: formatMinor(3999, 'usd') is "$39.99". Empty when it cannot be formatted. */
export function formatMinor(amount: number, currency: string): string {
  if (typeof amount !== 'number' || !Number.isFinite(amount)) return '';
  try {
    const digits = minorUnitDigits(currency);
    return formatterFor(currency, digits).format(amount / 10 ** digits);
  } catch {
    return '';
  }
}

/** Nothing due, in the currency of the plans: "$0". */
export function formatZero(currency: string): string {
  try {
    return formatterFor(currency, 0).format(0);
  } catch {
    return '';
  }
}
