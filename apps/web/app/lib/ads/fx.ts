/**
 * Currency conversion for ad spend (docs/ADS_METRICS_METHODOLOGY.md §11).
 *
 * ad_metrics_daily stores what the network reported, in the network account's own
 * currency (ChatGPT ads: CAD). Every report reads delivery through
 * AdsReportService.loadMetrics, which converts each non-USD row to USD here, so no
 * total, ROAS or CAC ever adds CAD to USD. One flat rate per currency (no daily
 * rates): ADS_FX_<CUR>_USD (USD per unit, e.g. ADS_FX_CAD_USD=0.71), else a
 * built-in fallback that data health flags as a warning. A currency with neither
 * stays unconverted and is reported as mixed currency (an error).
 */
import type { AdMetricRow } from './types';

/** USD per unit. Rough mid-market rates — set ADS_FX_<CUR>_USD to pin your own. */
export const FALLBACK_FX_TO_USD: Record<string, number> = {
  CAD: 0.72,
};

export interface FxRate {
  rate: number;
  source: 'identity' | 'env' | 'fallback';
}

const positive = (v: string | undefined): number | null => {
  if (v === undefined || v.trim() === '') return null;
  const n = Number(v);
  // A rate outside (0.01, 100) is a typo (e.g. the inverse pasted as cents), not a currency.
  return Number.isFinite(n) && n > 0.01 && n < 100 ? n : null;
};

/** USD per unit of `currency`, or null when there is no rate for it. */
export function fxRateToUsd(currency: string | null | undefined, env: NodeJS.ProcessEnv = process.env): FxRate | null {
  const cur = String(currency || 'USD').trim().toUpperCase();
  if (cur === 'USD') return { rate: 1, source: 'identity' };
  if (!/^[A-Z]{3}$/.test(cur)) return null;
  const fromEnv = positive(env[`ADS_FX_${cur}_USD`]);
  if (fromEnv !== null) return { rate: fromEnv, source: 'env' };
  const fallback = FALLBACK_FX_TO_USD[cur];
  return fallback ? { rate: fallback, source: 'fallback' } : null;
}

/** An amount in `currency` as USD (cents-rounded), or null when it cannot be converted. */
export function toUsd(amount: number | null | undefined, currency: string | null | undefined, env: NodeJS.ProcessEnv = process.env): number | null {
  if (amount === null || amount === undefined || !Number.isFinite(Number(amount))) return null;
  const fx = fxRateToUsd(currency, env);
  return fx ? Math.round(Number(amount) * fx.rate * 100) / 100 : null;
}

type Convertible = Pick<AdMetricRow, 'spend' | 'currency'> & Partial<Pick<AdMetricRow, 'channel' | 'level' | 'external_id' | 'campaign_external_id' | 'date'>>;
type Converted<T> = T & Pick<AdMetricRow, 'native_currency' | 'native_spend' | 'fx_rate'>;

const cents = (v: unknown) => Math.round((Number(v) || 0) * 100);

/**
 * Delivery rows with spend in USD. Non-USD rows with a known rate get USD
 * `spend` / `currency` and keep the original in native_spend / native_currency /
 * fx_rate; USD rows and rows without a rate are returned unchanged.
 *
 * Parent = Σ children survives conversion: where a campaign-day's ad-group (or
 * ad) rows add up exactly to the campaign row in the network currency, the
 * campaign's USD cents are split across them by largest remainder instead of
 * rounding each row on its own, so breakdowns still add up to the totals.
 */
export function rowsInUsd<T extends Convertible>(rows: T[], env: NodeJS.ProcessEnv = process.env): Array<Converted<T>> {
  const rates = new Map<string, FxRate | null>();
  const rateOf = (cur: string) => {
    if (!rates.has(cur)) rates.set(cur, fxRateToUsd(cur, env));
    return rates.get(cur) ?? null;
  };
  const out: Array<Converted<T>> = rows.map((r) => {
    const cur = String(r.currency || 'USD').toUpperCase();
    if (cur === 'USD') return r;
    const fx = rateOf(cur);
    if (!fx) return r;
    const native = Number(r.spend) || 0;
    return { ...r, spend: cents(native * fx.rate) / 100, currency: 'USD', native_currency: cur, native_spend: native, fx_rate: fx.rate };
  });

  // Group converted rows per (channel, campaign, day, currency) and re-split children.
  const groups = new Map<string, number[]>();
  out.forEach((r, i) => {
    if (!r.native_currency || !r.date) return;
    const cid = r.level === 'campaign' ? r.external_id : r.campaign_external_id;
    if (!cid) return;
    const key = `${r.channel}|${cid}|${r.date}|${r.native_currency}`;
    groups.set(key, [...(groups.get(key) ?? []), i]);
  });
  for (const idx of groups.values()) {
    const camp = idx.find((i) => out[i].level === 'campaign');
    if (camp === undefined) continue;
    const parentNative = cents(out[camp].native_spend);
    const parentUsd = cents(out[camp].spend);
    const rate = Number(out[camp].fx_rate);
    for (const level of ['ad_group', 'ad', 'keyword']) {
      const kids = idx.filter((i) => out[i].level === level);
      if (!kids.length) continue;
      const natives = kids.map((i) => cents(out[i].native_spend));
      if (natives.some((n) => n < 0) || natives.reduce((a, b) => a + b, 0) !== parentNative) continue;
      const exact = natives.map((n) => n * rate);
      const floors = exact.map((e) => Math.floor(e + 1e-9));
      let left = parentUsd - floors.reduce((a, b) => a + b, 0);
      const order = kids.map((_, k) => k).sort((a, b) => exact[b] - floors[b] - (exact[a] - floors[a]) || a - b);
      for (const k of order) {
        if (left <= 0) break;
        floors[k] += 1;
        left -= 1;
      }
      if (left !== 0) continue; // cannot happen for non-negative spend; keep the per-row values
      kids.forEach((i, k) => (out[i] = { ...out[i], spend: floors[k] / 100 }));
    }
  }
  return out;
}
