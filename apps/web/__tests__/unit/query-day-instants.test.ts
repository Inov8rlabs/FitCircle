import { describe, expect, it } from 'vitest';

import { queryDaysIn } from '@/lib/utils/entry-date';
import { BeverageLogQuerySchema } from '@/lib/validation/beverage-log-validation';
import { FoodLogQuerySchema } from '@/lib/validation/food-log-validation';

// Shipped iOS builds send ISO8601DateFormatter instants; strict .date() 400'd them.
const headers = (tz?: string) => ({ headers: { get: (n: string) => (n === 'x-client-timezone' && tz ? tz : null) } });
const supabase = {} as never;

describe('list query days', () => {
  it('accept a plain day or an ISO instant, reject junk', () => {
    for (const schema of [FoodLogQuerySchema, BeverageLogQuerySchema]) {
      expect(schema.parse({ start_date: '2026-11-30', end_date: '2026-11-30' }).start_date).toBe('2026-11-30');
      expect(schema.parse({ start_date: '2026-10-31T05:00:00Z', end_date: '2026-11-30T17:12:09Z' }).start_date).toBe('2026-10-31T05:00:00Z');
      expect(schema.parse({ start_date: '2026-11-30T05:00:00.123+05:30' }).start_date).toBeTruthy();
      expect(() => schema.parse({ start_date: 'yesterday' })).toThrow();
    }
  });

  it('turns instants into the local day in the client timezone', async () => {
    // 06:00Z is midnight in Chicago (CST, UTC-6); 03:30Z on Dec 1 is still Nov 30 evening there.
    const days = await queryDaysIn(headers('America/Chicago'), { start_date: '2026-11-30T06:00:00Z', end_date: '2026-12-01T03:30:00Z' }, 'u', supabase, { timezone: null });
    expect(days).toEqual({ start_date: '2026-11-30', end_date: '2026-11-30' });
    // India: 18:30Z on Nov 29 is midnight Nov 30 locally.
    expect((await queryDaysIn(headers('Asia/Kolkata'), { start_date: '2026-11-29T18:30:00Z' }, 'u', supabase, { timezone: null })).start_date).toBe('2026-11-30');
  });

  it('passes plain days through without a timezone lookup, and falls back to the profile zone', async () => {
    expect(await queryDaysIn(headers(), { start_date: '2026-11-01', end_date: null }, 'u', supabase)).toEqual({ start_date: '2026-11-01', end_date: undefined });
    expect((await queryDaysIn(headers(), { end_date: '2026-12-01T03:30:00Z' }, 'u', supabase, { timezone: 'America/New_York' })).end_date).toBe('2026-11-30');
  });
});
