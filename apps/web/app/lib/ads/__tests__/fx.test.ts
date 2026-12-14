/**
 * Ad spend currency: ChatGPT ads reports CAD, every other channel USD. Stored
 * native, converted once at read time (AdsReportService.loadMetrics → rowsInUsd),
 * flagged by data health. No report may add CAD to USD.
 */
import { describe, expect, it } from 'vitest';

import { currencyHealth, currencyReasons, spendReconciliation } from '../data-health';
import { currencyNotes } from '../email-report';
import { FALLBACK_FX_TO_USD, fxRateToUsd, rowsInUsd, toUsd } from '../fx';
import { buildRows, buildTotals } from '../report';
import type { AdMetricRow } from '../types';

const env = (vars: Record<string, string>) => vars as unknown as NodeJS.ProcessEnv;
const ENV = env({ ADS_FX_CAD_USD: '0.7' });
const NONE = env({});

const m = (channel: AdMetricRow['channel'], level: AdMetricRow['level'], id: string, campaign: string, spend: number, currency = 'USD', date = '2026-12-12'): AdMetricRow => ({
  channel,
  level,
  external_id: id,
  campaign_external_id: campaign,
  date,
  spend,
  currency,
  impressions: 100,
  taps: 5,
  installs: channel === 'openai_ads' ? 0 : 1,
});

describe('fxRateToUsd / toUsd', () => {
  it('USD is identity; env pins a rate; CAD has a flagged fallback; unknown currencies have none', () => {
    expect(fxRateToUsd('USD', NONE)).toEqual({ rate: 1, source: 'identity' });
    expect(fxRateToUsd(null, NONE)).toEqual({ rate: 1, source: 'identity' });
    expect(fxRateToUsd('cad', ENV)).toEqual({ rate: 0.7, source: 'env' });
    expect(fxRateToUsd('CAD', NONE)).toEqual({ rate: FALLBACK_FX_TO_USD.CAD, source: 'fallback' });
    expect(fxRateToUsd('EUR', NONE)).toBeNull();
    expect(fxRateToUsd('C$', NONE)).toBeNull();
  });

  it('a typo in ADS_FX_CAD_USD (0, negative, inverse in cents, text) falls back instead of being used', () => {
    for (const bad of ['0', '-0.7', '138', 'abc', '']) expect(fxRateToUsd('CAD', env({ ADS_FX_CAD_USD: bad }))?.source).toBe('fallback');
  });

  it('toUsd rounds to cents and is null when it cannot convert', () => {
    expect(toUsd(35, 'CAD', ENV)).toBe(24.5);
    expect(toUsd(10.005, 'USD', NONE)).toBe(10.01);
    expect(toUsd(null, 'CAD', ENV)).toBeNull();
    expect(toUsd(5, 'EUR', NONE)).toBeNull();
  });
});

describe('rowsInUsd', () => {
  it('converts CAD rows, keeps the native amount, leaves USD and rate-less rows alone', () => {
    const rows = [m('apple_ads', 'campaign', 'A', 'A', 10), m('openai_ads', 'campaign', 'O', 'O', 18.42, 'CAD'), m('meta', 'campaign', 'E', 'E', 5, 'EUR')];
    const out = rowsInUsd(rows, ENV);
    expect(out[0]).toBe(rows[0]);
    expect(out[1]).toMatchObject({ spend: 12.89, currency: 'USD', native_currency: 'CAD', native_spend: 18.42, fx_rate: 0.7 });
    expect(out[2]).toBe(rows[2]);
    expect(rows[1]).toMatchObject({ spend: 18.42, currency: 'CAD' }); // input untouched
  });

  it('children still add up to the campaign after conversion (largest remainder, not per-row rounding)', () => {
    // 3 × 0.05 CAD = 0.15 CAD → 0.105 USD each would round to 0.11 × 3 = 0.33 ≠ 0.11.
    const rows = [m('openai_ads', 'campaign', 'O', 'O', 0.15, 'CAD'), ...['g1', 'g2', 'g3'].map((g) => m('openai_ads', 'ad_group', g, 'O', 0.05, 'CAD'))];
    const out = rowsInUsd(rows, ENV);
    const camp = out.find((r) => r.level === 'campaign')!;
    expect(camp.spend).toBe(0.11);
    expect(Math.round(out.filter((r) => r.level === 'ad_group').reduce((s, r) => s + Number(r.spend) * 100, 0))).toBe(11);
    // When the network's own children don't add up, nothing is forced.
    const off = rowsInUsd([m('openai_ads', 'campaign', 'O', 'O', 1, 'CAD'), m('openai_ads', 'ad_group', 'g', 'O', 0.5, 'CAD')], ENV);
    expect(off.map((r) => r.spend)).toEqual([0.7, 0.35]);
  });
});

describe('reports never mix currencies once rows are converted', () => {
  it('totals are USD and not mixed; unconverted CAD shows as mixed', () => {
    const rows = [m('apple_ads', 'campaign', 'A', 'A', 10), m('openai_ads', 'campaign', 'O', 'O', 20, 'CAD')];
    const input = { metricRows: rowsInUsd(rows, ENV), entities: [], cohort: [], rangeEnd: '2026-12-12', today: '2026-12-14' };
    expect(buildTotals(input).metrics).toMatchObject({ spend: 24, currency: 'USD', mixedCurrency: false });
    expect(buildRows('channel', input).find((r) => r.channel === 'openai_ads')?.metrics).toMatchObject({ spend: 14, taps: 5, installs: 0, users: 0 });
    const raw = { ...input, metricRows: rows };
    expect(buildTotals(raw).metrics.mixedCurrency).toBe(true);
  });
});

describe('data health: currency', () => {
  it('ok with an env rate, warn on the fallback, error when a currency has no rate', () => {
    const rows = [m('apple_ads', 'campaign', 'A', 'A', 10), m('openai_ads', 'campaign', 'O', 'O', 20, 'CAD'), m('openai_ads', 'ad_group', 'G', 'O', 20, 'CAD')];
    const ok = currencyHealth(rowsInUsd(rows, ENV), ENV);
    expect(ok).toEqual({
      status: 'ok',
      mixedCurrency: false,
      currencies: ['CAD', 'USD'],
      converted: [{ currency: 'CAD', rateToUsd: 0.7, source: 'env', channels: ['openai_ads'], nativeSpend: 20, usdSpend: 14 }],
    });
    expect(currencyReasons(ok)).toEqual(['ChatGPT ads spend is in CAD: 20.00 CAD counted as $14.00 at 0.7 USD/CAD (ADS_FX_CAD_USD)']);

    const warn = currencyHealth(rowsInUsd(rows, NONE), NONE);
    expect(warn.status).toBe('warn');
    expect(currencyReasons(warn)[0]).toMatch(/built-in fallback rate — set ADS_FX_CAD_USD/);

    const err = currencyHealth([m('apple_ads', 'campaign', 'A', 'A', 10), m('meta', 'campaign', 'E', 'E', 5, 'EUR')], NONE);
    expect(err).toMatchObject({ status: 'error', mixedCurrency: true, currencies: ['EUR', 'USD'], converted: [] });
    expect(currencyReasons(err)[0]).toMatch(/Spend in EUR has no FX rate/);
    expect(currencyReasons(currencyHealth([m('apple_ads', 'campaign', 'A', 'A', 10)], NONE))).toEqual(['All spend in USD']);
  });

  it('spend reconciliation compares in CAD (no false mismatch from rounding) and reports USD', () => {
    const rows = rowsInUsd([m('openai_ads', 'campaign', 'O', 'O', 0.15, 'CAD'), ...['g1', 'g2', 'g3'].map((g) => m('openai_ads', 'ad_group', g, 'O', 0.05, 'CAD'))], ENV);
    expect(spendReconciliation(rows)).toMatchObject({ status: 'ok', campaignDays: 1, mismatchedCampaignDays: 0 });
    const bad = rowsInUsd([m('openai_ads', 'campaign', 'O', 'O', 10, 'CAD'), m('openai_ads', 'ad_group', 'G', 'O', 5, 'CAD')], ENV);
    const r = spendReconciliation(bad);
    expect(r.mismatchedCampaignDays).toBe(1);
    expect(r.mismatches[0]).toMatchObject({ channel: 'openai_ads', campaignSpend: 7, adGroupSpend: 3.5 });
  });
});

describe('email report currency notes', () => {
  it('one note per converted currency; none when all spend is USD', () => {
    const rows = rowsInUsd([m('apple_ads', 'campaign', 'A', 'A', 10), m('openai_ads', 'campaign', 'O', 'O', 20, 'CAD')], ENV);
    const prev = process.env.ADS_FX_CAD_USD;
    process.env.ADS_FX_CAD_USD = '0.7';
    try {
      expect(currencyNotes(rows)).toEqual(['ChatGPT ads spend is reported in CAD and converted to USD at 0.7 USD/CAD (ADS_FX_CAD_USD); every amount here is USD.']);
    } finally {
      if (prev === undefined) delete process.env.ADS_FX_CAD_USD;
      else process.env.ADS_FX_CAD_USD = prev;
    }
    expect(currencyNotes([m('apple_ads', 'campaign', 'A', 'A', 10)])).toEqual([]);
  });
});
