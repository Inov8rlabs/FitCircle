/**
 * Tape measurements on body-composition logs (migration 141, docs/BODY_MEASUREMENTS.md):
 * request validation, wire ↔ jsonb mapping, service CRUD over the in-memory fake (incl. the
 * pre-migration fallback), waist-to-height ratio, latest / trends behaviour.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createAdminSupabase } from '@/lib/supabase-admin';

import { FakeSupabase } from '../../../../__tests__/helpers/fake-supabase';
import { parseLenient } from '../../validation/lenient-parse';
import { bodyCompCreateSchema, bodyCompUpdateSchema, circumferencesSchema } from '../../types/body-composition';
import { computeBodyCompTrends } from '../body-comp-trends-service';
import {
  BodyCompositionService,
  circumferencesFromRow,
  circumferencesToRow,
  isMeasurementsOnly,
  resetCircumferencesColumnProbe,
  waistToHeightRatio,
} from '../body-composition-service';

vi.mock('@/lib/supabase-admin', () => ({ createAdminSupabase: vi.fn() }));

const U = '11111111-1111-4111-8111-111111111111';
const AT = '2026-12-01T07:30:00-05:00';

describe('circumferences validation', () => {
  it('accepts every key in cm, rounds to 2 decimals, strips unknown keys', () => {
    const r = circumferencesSchema.parse({ waistCm: 82.456, hipsCm: 98, leftCalfCm: 37.1, elbowCm: 20 });
    expect(r).toEqual({ waistCm: 82.46, hipsCm: 98, leftCalfCm: 37.1 });
  });

  it('rejects values outside 10–300 cm', () => {
    expect(circumferencesSchema.safeParse({ waistCm: 9.9 }).success).toBe(false);
    expect(circumferencesSchema.safeParse({ waistCm: 300.1 }).success).toBe(false);
    expect(circumferencesSchema.safeParse({ waistCm: '82' }).success).toBe(false);
  });

  it('empty object (or only nulls via the lenient parse) → null', () => {
    expect(circumferencesSchema.parse({})).toBeNull();
    const u = parseLenient(bodyCompUpdateSchema, { circumferences: { waistCm: null } });
    expect(u.circumferences).toBeNull();
  });

  it('create: a tape-only log is valid; nothing at all is not; OLD bodies unchanged', () => {
    expect(bodyCompCreateSchema.safeParse({ measuredAt: AT, source: 'manual', circumferences: { waistCm: 80 } }).success).toBe(true);
    expect(bodyCompCreateSchema.safeParse({ measuredAt: AT, source: 'manual', circumferences: {} }).success).toBe(false);
    const old = bodyCompCreateSchema.parse({ measuredAt: AT, source: 'manual', weightKg: 80 });
    expect(old).not.toHaveProperty('circumferences');
  });

  it('wire camelCase ↔ stored snake_case', () => {
    expect(circumferencesToRow({ waistCm: 82.5, rightThighCm: 55 })).toEqual({ waist_cm: 82.5, right_thigh_cm: 55 });
    expect(circumferencesToRow({})).toBeNull();
    expect(circumferencesFromRow({ waist_cm: 82.5, hips_cm: '98', junk: 1 })).toEqual({ waistCm: 82.5, hipsCm: 98 });
    expect(circumferencesFromRow({})).toBeUndefined();
    expect(circumferencesFromRow(null)).toBeUndefined();
  });

  it('waist-to-height ratio', () => {
    expect(waistToHeightRatio(82.5, 178)).toBe(0.46);
    expect(waistToHeightRatio(82.5, null)).toBeUndefined();
    expect(waistToHeightRatio(undefined, 178)).toBeUndefined();
  });
});

describe('BodyCompositionService with circumferences', () => {
  let db: FakeSupabase;
  let missingColumn: boolean;

  beforeEach(() => {
    resetCircumferencesColumnProbe();
    missingColumn = false;
    db = new FakeSupabase({
      body_composition_logs: { uniqueKey: ['user_id', 'measured_at', 'source'] },
      profiles: { rows: [{ id: U, height_cm: 178 }] },
      daily_tracking: {},
    });
    // Simulate migration 141 not applied: any query naming the column fails like PostgREST.
    const from = db.from.bind(db);
    (db as any).from = (table: string) => {
      const q: any = from(table);
      if (table !== 'body_composition_logs') return q;
      let bad = false;
      const sel = q.select.bind(q);
      q.select = (cols?: string, ...rest: any[]) => ((bad ||= missingColumn && !!cols?.includes('circumferences')), sel(cols, ...rest));
      for (const m of ['upsert', 'update']) {
        const orig = q[m].bind(q);
        q[m] = (payload: any, ...rest: any[]) => ((bad ||= missingColumn && payload && 'circumferences' in payload), orig(payload, ...rest));
      }
      const err = { data: null, error: { code: 'PGRST204', message: "Could not find the 'circumferences' column of 'body_composition_logs'" } };
      for (const m of ['single', 'maybeSingle']) {
        const orig = q[m].bind(q);
        q[m] = () => (bad ? Promise.resolve(err) : orig());
      }
      const then = q.then.bind(q);
      q.then = (res: any, rej: any) => (bad ? Promise.resolve(err).then(res, rej) : then(res, rej));
      return q;
    };
    vi.mocked(createAdminSupabase).mockReturnValue(db as any);
  });
  afterEach(() => resetCircumferencesColumnProbe());

  it('create stores snake_case jsonb and returns camelCase + waistToHeightRatio', async () => {
    const log = await BodyCompositionService.createLog(U, { measuredAt: AT, source: 'manual', weightKg: 80, circumferences: { waistCm: 82.5, hipsCm: 98 } });
    expect(db.getRows('body_composition_logs')[0].circumferences).toEqual({ waist_cm: 82.5, hips_cm: 98 });
    expect(log.circumferences).toEqual({ waistCm: 82.5, hipsCm: 98 });
    expect(log.waistToHeightRatio).toBe(0.46);
  });

  it('a re-POST without circumferences (old client) keeps the stored measurements', async () => {
    await BodyCompositionService.createLog(U, { measuredAt: AT, source: 'manual', weightKg: 80, circumferences: { waistCm: 82.5 } });
    const log = await BodyCompositionService.createLog(U, { measuredAt: AT, source: 'manual', weightKg: 79.5 });
    expect(log.weightKg).toBe(79.5);
    expect(log.circumferences).toEqual({ waistCm: 82.5 });
  });

  it('update replaces / clears; clearing the last metric of a tape-only log is refused', async () => {
    const created = await BodyCompositionService.createLog(U, { measuredAt: AT, source: 'manual', circumferences: { waistCm: 82.5 } });
    const updated = await BodyCompositionService.updateLog(U, created.id, { circumferences: { neckCm: 38 } });
    expect(updated.circumferences).toEqual({ neckCm: 38 });
    expect(updated.waistToHeightRatio).toBeUndefined();
    const untouched = await BodyCompositionService.updateLog(U, created.id, { notes: 'n' });
    expect(untouched.circumferences).toEqual({ neckCm: 38 });
    await expect(BodyCompositionService.updateLog(U, created.id, { circumferences: null })).rejects.toThrow('AT_LEAST_ONE_METRIC_REQUIRED');
    await BodyCompositionService.updateLog(U, created.id, { weightKg: 80 });
    const cleared = await BodyCompositionService.updateLog(U, created.id, { circumferences: null });
    expect(cleared.circumferences).toBeUndefined();
  });

  it('latest skips tape-only logs; list returns them (route filters for old clients)', async () => {
    await BodyCompositionService.createLog(U, { measuredAt: '2026-12-01T07:00:00Z', source: 'manual', weightKg: 80 });
    await BodyCompositionService.createLog(U, { measuredAt: '2026-12-02T07:00:00Z', source: 'manual', circumferences: { waistCm: 82 } });
    const latest = await BodyCompositionService.getLatest(U);
    expect(latest?.weightKg).toBe(80);
    const list = await BodyCompositionService.listLogs(U, { limit: 50 });
    expect(list.logs).toHaveLength(2);
    expect(list.logs.filter(isMeasurementsOnly)).toHaveLength(1);
  });

  it('migration 141 NOT applied: reads and old-shape writes still work; the column is dropped', async () => {
    missingColumn = true;
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const log = await BodyCompositionService.createLog(U, { measuredAt: AT, source: 'manual', weightKg: 80, circumferences: { waistCm: 82 } });
    expect(log.weightKg).toBe(80);
    expect(log.circumferences).toBeUndefined();
    expect(db.getRows('body_composition_logs')[0]).not.toHaveProperty('circumferences');
    expect((await BodyCompositionService.listLogs(U, { limit: 50 })).logs).toHaveLength(1);
    expect((await BodyCompositionService.getLatest(U))?.weightKg).toBe(80);
    expect((await BodyCompositionService.updateLog(U, log.id, { weightKg: 79 })).weightKg).toBe(79);
  });
});

describe('trends: waist series', () => {
  it('adds waistCm per day (latest of the day) without changing state / sufficiency', () => {
    const base = { dailyWeights: [], goalBodyFatPct: null, today: '2026-12-03' };
    const withWaist = computeBodyCompTrends({
      ...base,
      logs: [
        { measuredAt: '2026-12-01T07:00:00Z', source: 'manual', weightKg: 80 },
        { measuredAt: '2026-12-02T07:00:00Z', source: 'manual', waistCm: 83 },
        { measuredAt: '2026-12-02T19:00:00Z', source: 'manual', waistCm: 82.5 },
      ],
    });
    expect(withWaist.series.find((p) => p.date === '2026-12-02')).toMatchObject({ waistCm: 82.5 });
    expect(withWaist.series.find((p) => p.date === '2026-12-01')?.waistCm).toBeUndefined();
    const without = computeBodyCompTrends({ ...base, logs: [{ measuredAt: '2026-12-01T07:00:00Z', source: 'manual', weightKg: 80 }] });
    expect(withWaist.state).toBe(without.state);
    expect(withWaist.latestVsPrevious).toEqual(without.latestVsPrevious);
  });
});
