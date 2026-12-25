/**
 * The comeback-offer leaf reader (docs/CONVERSION_SPRINT_SPEC.md §4.2, §4.9): the open offer, the
 * lockout, and "no offer, no lockout" whenever the table cannot be read.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  COMEBACK_OFFER_KIND,
  DEADLINE_SHOWN_MIN_LOCKOUT_DAYS,
  comebackStateFrom,
  inComebackLockout,
  readComebackState,
  resetComebackStateLog,
} from '@/lib/conversion/comeback-state';
import { createAdminSupabase } from '@/lib/supabase-admin';

import { FakeSupabase } from '../../../../__tests__/helpers/fake-supabase';

vi.mock('@/lib/supabase-admin', () => ({ createAdminSupabase: vi.fn() }));

const USER = '11111111-1111-4111-8111-111111111111';
const OTHER = '33333333-3333-4333-8333-333333333333';
const NOW = new Date('2026-12-24T12:00:00.000Z');
const NO_STATE = { openOffer: null, lockoutUntil: null };

let db: FakeSupabase;
let readError: { code?: string; message: string } | null;
let readThrows: boolean;
let selects: Array<{ table: string; columns: string | undefined }>;

let seq = 0;
/** A conversion_offers row as migration 153 stores it. */
function offer(row: Record<string, unknown> = {}) {
  seq += 1;
  return {
    id: `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`,
    user_id: USER,
    kind: 'trial_comeback',
    anchor_at: '2026-12-20T12:00:00.000Z',
    variant: 'saved_plan',
    status: 'ready',
    created_via: 'fetch',
    open_by: '2027-01-03T12:00:00.000Z',
    window_hours: 48,
    opened_at: null,
    opened_surface: null,
    deadline_shown_at: null,
    expires_at: null,
    lockout_until: null,
    ...row,
  };
}
const open = (row: Record<string, unknown> = {}) =>
  offer({ status: 'open', opened_at: '2026-12-23T12:00:00.000Z', expires_at: '2026-12-25T12:00:00.000Z', ...row });

beforeEach(() => {
  seq = 0;
  db = new FakeSupabase({ conversion_offers: { uniqueKey: ['user_id', 'kind', 'anchor_at'] } });
  readError = null;
  readThrows = false;
  selects = [];
  resetComebackStateLog();
  vi.mocked(createAdminSupabase).mockReturnValue({
    from(table: string) {
      if (readThrows) throw new Error('fetch failed');
      const q = db.from(table) as any;
      const select = q.select.bind(q);
      q.select = (columns?: string, opts?: unknown) => {
        selects.push({ table, columns });
        if (readError) {
          const err = { data: null, error: readError };
          const failing: any = { then: (r: any, j: any) => Promise.resolve(err).then(r, j) };
          for (const m of ['eq', 'order', 'limit']) failing[m] = () => failing;
          return failing;
        }
        return select(columns, opts);
      };
      return q;
    },
  } as any);
});
afterEach(() => vi.restoreAllMocks());

describe('readComebackState', () => {
  it('no rows: no offer, no lockout', async () => {
    expect(await readComebackState(USER, NOW)).toEqual(NO_STATE);
    expect(await inComebackLockout(USER, NOW, 30)).toBe(false);
  });

  it('reads only the person\'s trial_comeback rows, and only columns migration 153 creates', async () => {
    db.seed('conversion_offers', [open({ user_id: OTHER }), open({ kind: 'something_else', anchor_at: '2026-12-19T12:00:00.000Z' })]);
    expect(await readComebackState(USER, NOW)).toEqual(NO_STATE);

    expect(selects).toEqual([{ table: 'conversion_offers', columns: 'id, status, variant, expires_at, deadline_shown_at, lockout_until' }]);
    const migration = readFileSync(join(__dirname, '..', '..', '..', '..', '..', '..', 'supabase', 'migrations', '153_conversion_offers.sql'), 'utf8');
    const table = migration.slice(migration.indexOf('create table if not exists public.conversion_offers ('), migration.indexOf('create index if not exists conversion_offers_user_status_idx'));
    for (const column of [...selects[0].columns!.split(', '), 'user_id', 'kind', 'anchor_at']) {
      expect(table, `conversion_offers.${column}`).toMatch(new RegExp(`^\\s+${column}\\s`, 'm'));
    }
    expect(COMEBACK_OFFER_KIND).toBe('trial_comeback');
    expect(table).toContain(`check (kind in ('${COMEBACK_OFFER_KIND}'))`);
  });

  it('an open offer whose window is still running is the open offer', async () => {
    const row = open();
    db.seed('conversion_offers', [row]);
    expect(await readComebackState(USER, NOW)).toEqual({
      openOffer: { id: row.id, variant: 'saved_plan', expiresAt: '2026-12-25T12:00:00.000Z', deadlineShown: false },
      lockoutUntil: null,
    });
    expect(await inComebackLockout(USER, NOW, 30)).toBe(false);
  });

  it('deadlineShown follows deadline_shown_at', async () => {
    db.seed('conversion_offers', [open({ deadline_shown_at: '2026-12-23T12:00:00.000Z', variant: 'generic' })]);
    expect((await readComebackState(USER, NOW)).openOffer).toMatchObject({ deadlineShown: true, variant: 'generic' });
  });

  it('expiry is computed on the read: an open row whose expires_at has passed is not an open offer', async () => {
    db.seed('conversion_offers', [open({ opened_at: '2026-12-22T11:00:00.000Z', expires_at: '2026-12-24T11:59:59.000Z' })]);
    expect((await readComebackState(USER, NOW)).openOffer).toBeNull();
    // Exactly at expires_at the window is closed.
    db.getRows('conversion_offers')[0].expires_at = NOW.toISOString();
    expect((await readComebackState(USER, NOW)).openOffer).toBeNull();
  });

  it('ready, redeemed, expired and void rows are never the open offer', async () => {
    db.seed('conversion_offers', [
      offer({ status: 'ready', anchor_at: '2026-12-01T00:00:00.000Z' }),
      offer({ status: 'redeemed', anchor_at: '2026-12-02T00:00:00.000Z', expires_at: '2026-12-25T12:00:00.000Z' }),
      offer({ status: 'expired', anchor_at: '2026-12-03T00:00:00.000Z', expires_at: '2026-12-25T12:00:00.000Z' }),
      offer({ status: 'void', anchor_at: '2026-12-04T00:00:00.000Z', expires_at: '2026-12-25T12:00:00.000Z' }),
      offer({ status: 'open', anchor_at: '2026-12-05T00:00:00.000Z', expires_at: null }),
    ]);
    expect(await readComebackState(USER, NOW)).toEqual(NO_STATE);
  });
});

describe('lockout', () => {
  it('lockout_until in the future: in lockout until then', async () => {
    db.seed('conversion_offers', [offer({ status: 'expired', expires_at: '2026-12-10T12:00:00.000Z', lockout_until: '2027-01-09T12:00:00.000Z' })]);
    expect(await readComebackState(USER, NOW)).toEqual({ openOffer: null, lockoutUntil: '2027-01-09T12:00:00.000Z' });
    expect(await inComebackLockout(USER, NOW, 30)).toBe(true);
  });

  it('lockout_until in the past, or exactly now: not in lockout', async () => {
    db.seed('conversion_offers', [offer({ status: 'expired', lockout_until: '2026-12-24T11:59:59.000Z' })]);
    expect(await inComebackLockout(USER, NOW, 30)).toBe(false);
    db.getRows('conversion_offers')[0].lockout_until = NOW.toISOString();
    expect(await inComebackLockout(USER, NOW, 30)).toBe(false);
    expect(await inComebackLockout(USER, new Date(NOW.getTime() - 1), 30)).toBe(true);
  });

  it('several rows: the latest lockout still ahead wins; another person\'s lockout is not mine', async () => {
    db.seed('conversion_offers', [
      offer({ status: 'expired', anchor_at: '2026-09-01T00:00:00.000Z', lockout_until: '2026-10-15T00:00:00.000Z' }),
      offer({ status: 'expired', anchor_at: '2026-11-01T00:00:00.000Z', lockout_until: '2027-02-01T00:00:00.000Z' }),
      offer({ status: 'expired', anchor_at: '2026-12-01T00:00:00.000Z', lockout_until: '2027-01-05T00:00:00.000Z' }),
      offer({ status: 'expired', user_id: OTHER, lockout_until: '2028-01-01T00:00:00.000Z' }),
    ]);
    expect((await readComebackState(USER, NOW)).lockoutUntil).toBe('2027-02-01T00:00:00.000Z');
    expect(await inComebackLockout(OTHER, NOW, 30)).toBe(true);
  });

  it('an offer that expired without ever being opened carries no lockout', async () => {
    db.seed('conversion_offers', [offer({ status: 'expired', open_by: '2026-12-22T12:00:00.000Z', lockout_until: null })]);
    expect(await inComebackLockout(USER, NOW, 30)).toBe(false);
  });

  it('a window that closed after the deadline sentence was shown locks out at once, before the cron writes `expired`', async () => {
    expect(DEADLINE_SHOWN_MIN_LOCKOUT_DAYS).toBe(90);
    db.seed('conversion_offers', [open({ opened_at: '2026-12-22T10:00:00.000Z', expires_at: '2026-12-24T10:00:00.000Z', deadline_shown_at: '2026-12-22T10:00:00.000Z' })]);
    // Two hours after the date the person was shown: the price must not come back.
    expect(await readComebackState(USER, NOW)).toEqual({ openOffer: null, lockoutUntil: '2027-03-24T10:00:00.000Z' });
    expect(await inComebackLockout(USER, NOW, 30)).toBe(true);
    // ...and it ends 90 days after the window closed.
    expect(await inComebackLockout(USER, new Date('2027-03-24T10:00:00.000Z'), 30)).toBe(false);
  });

  it('a window that closed without a deadline shown locks out at once too, for the configured days', async () => {
    db.seed('conversion_offers', [open({ opened_at: '2026-12-22T10:00:00.000Z', expires_at: '2026-12-24T10:00:00.000Z' })]);
    expect(await readComebackState(USER, NOW, 30)).toEqual({ openOffer: null, lockoutUntil: '2027-01-23T10:00:00.000Z' });
    expect(await inComebackLockout(USER, NOW, 30)).toBe(true);
    expect(await inComebackLockout(USER, new Date('2027-01-23T10:00:00.000Z'), 30)).toBe(false);
    // 0 days is a configured "no lockout".
    expect(await readComebackState(USER, NOW, 0)).toEqual(NO_STATE);
    expect(await inComebackLockout(USER, NOW, 0)).toBe(false);
  });

  it('an open offer still inside its window is not a lockout, deadline shown or not', async () => {
    db.seed('conversion_offers', [open({ deadline_shown_at: '2026-12-23T12:00:00.000Z' })]);
    expect(await inComebackLockout(USER, NOW, 30)).toBe(false);
  });

  it('an open offer and an older lockout can both be true (a second ended trial during a lockout)', async () => {
    const second = open({ anchor_at: '2026-12-20T12:00:00.000Z' });
    db.seed('conversion_offers', [offer({ status: 'expired', anchor_at: '2026-11-01T00:00:00.000Z', lockout_until: '2027-01-15T00:00:00.000Z' }), second]);
    expect(await readComebackState(USER, NOW)).toEqual({
      openOffer: { id: second.id, variant: 'saved_plan', expiresAt: '2026-12-25T12:00:00.000Z', deadlineShown: false },
      lockoutUntil: '2027-01-15T00:00:00.000Z',
    });
  });
});

describe('fail-soft', () => {
  it.each([
    ['42P01', 'relation "public.conversion_offers" does not exist'],
    ['PGRST205', "Could not find the table 'public.conversion_offers' in the schema cache"],
    ['42703', 'column conversion_offers.deadline_shown_at does not exist'],
    ['PGRST204', "Could not find the 'deadline_shown_at' column of 'conversion_offers' in the schema cache"],
  ])('migration 153 not applied (%s): no offer, no lockout, with ONE log line per process', async (code, message) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    db.seed('conversion_offers', [open(), offer({ status: 'expired', anchor_at: '2026-11-01T00:00:00.000Z', lockout_until: '2027-02-01T00:00:00.000Z' })]);
    readError = { code, message };
    for (let i = 0; i < 3; i++) {
      expect(await readComebackState(USER, NOW)).toEqual(NO_STATE);
      expect(await inComebackLockout(USER, NOW, 30)).toBe(false);
    }
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('migration 153');
    expect(error).not.toHaveBeenCalled();
  });

  it('any other failed read: no offer, no lockout (the pricing behaviour applies), logged every time', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    db.seed('conversion_offers', [offer({ status: 'expired', lockout_until: '2027-02-01T00:00:00.000Z' })]);
    readError = { code: 'XX000', message: 'connection refused' };
    expect(await readComebackState(USER, NOW)).toEqual(NO_STATE);
    expect(await inComebackLockout(USER, NOW, 30)).toBe(false);
    expect(error).toHaveBeenCalledTimes(2);

    readError = null;
    readThrows = true;
    expect(await inComebackLockout(USER, NOW, 30)).toBe(false);
    expect(error).toHaveBeenCalledTimes(3);
    // The log line never carries the person's id.
    for (const call of error.mock.calls) expect(call.join(' ')).not.toContain(USER);
  });

  it('a signed-out caller reads nothing', async () => {
    expect(await readComebackState(null, NOW)).toEqual(NO_STATE);
    expect(await inComebackLockout(undefined, NOW, 30)).toBe(false);
    expect(await inComebackLockout('', NOW, 30)).toBe(false);
    expect(selects).toEqual([]);
  });
});

describe('comebackStateFrom (pure)', () => {
  it('ignores unparseable dates instead of throwing', () => {
    expect(
      comebackStateFrom(
        [
          { id: 'a', status: 'open', variant: null, expires_at: 'not a date', deadline_shown_at: null, lockout_until: 'also not a date' },
          { id: 'b', status: null, variant: null, expires_at: null, deadline_shown_at: null, lockout_until: null },
        ],
        NOW
      )
    ).toEqual(NO_STATE);
  });

  it('two open rows (should never happen): the one that closes last', () => {
    const state = comebackStateFrom(
      [
        { id: 'a', status: 'open', variant: 'generic', expires_at: '2026-12-25T00:00:00.000Z', deadline_shown_at: null, lockout_until: null },
        { id: 'b', status: 'open', variant: 'saved_plan', expires_at: '2026-12-26T00:00:00.000Z', deadline_shown_at: null, lockout_until: null },
      ],
      NOW
    );
    expect(state.openOffer).toMatchObject({ id: 'b', expiresAt: '2026-12-26T00:00:00.000Z' });
  });
});

describe('leaf module', () => {
  it('imports the database client and nothing else (no lib/paywall, no lib/conversion/offers: no import cycle)', () => {
    const source = readFileSync(join(__dirname, '..', 'comeback-state.ts'), 'utf8');
    const imports = [...source.matchAll(/^import\s[^;]*?from\s+'([^']+)';/gm)].map((m) => m[1]);
    expect(imports).toEqual(['@/lib/supabase-admin']);
    expect(source).not.toMatch(/\bimport\(/);
    expect(source).not.toMatch(/\brequire\(/);
  });
});
