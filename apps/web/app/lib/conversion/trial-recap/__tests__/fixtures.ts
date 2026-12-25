/**
 * Test database and rows for the trial recap suites.
 *
 * The database is the offers suite's in-memory OffersDb (a log of every read and write, an error
 * on demand). On top of it, `seedRows` checks every column of every row it stores against the
 * production schema snapshot (__tests__/fixtures/db-schema-snapshot.json): the in-memory database
 * accepts any column, so a fixture with a column production does not have would hide a bug.
 *
 * The default person lives in Los Angeles and is in a 7-day trial that started Monday
 * January 4 2027 at 09:00 local. Nothing here is a real id, address or person.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { OffersDb, OTHER_USER, USER, setConfig } from '@/lib/conversion/offers/__tests__/fake-db';
import { resetRemoteConfigCache } from '@/lib/remote-config';

export { OTHER_USER, USER };
export type { OffersDb };

type Row = Record<string, unknown>;

const WEB_ROOT = join(__dirname, '..', '..', '..', '..', '..');
const SNAPSHOT = JSON.parse(readFileSync(join(WEB_ROOT, '__tests__', 'fixtures', 'db-schema-snapshot.json'), 'utf8')) as { relations: Record<string, string[]> };

/** The columns production has for `table`. Throws for a table the snapshot does not know. */
export function columnsOf(table: string): string[] {
  const columns = SNAPSHOT.relations[table];
  if (!Array.isArray(columns)) throw new Error(`fixtures: table ${table} is not in the schema snapshot`);
  return columns;
}

/** Store rows after checking that every column exists in production. */
export function seedRows(db: OffersDb, table: string, rows: Row[]): void {
  const known = new Set(columnsOf(table));
  for (const row of rows) {
    const unknown = Object.keys(row).filter((column) => !known.has(column));
    if (unknown.length > 0) throw new Error(`fixtures: ${table} has no column ${unknown.join(', ')}`);
  }
  db.seed(table, rows);
}

export const LA = 'America/Los_Angeles';
/** Mon Jan 4 2027 09:00 in Los Angeles; the trial ends Mon Jan 11 09:00. */
export const STARTED = '2027-01-04T17:00:00.000Z';
export const ENDS = '2027-01-11T17:00:00.000Z';
/** In Los Angeles time: the recap opens Fri Jan 8 10:00, its push closes Sat Jan 9 04:00, the reminder is Sat Jan 9 10:00. */
export const RECAP_AT = '2027-01-08T18:00:00.000Z';
export const PUSH_CLOSES_AT = '2027-01-09T12:00:00.000Z';
export const REMINDER_AT = '2027-01-09T18:00:00.000Z';
/** Fri Jan 8 11:00 in Los Angeles: the card is live, the push window is open, nobody is asleep. */
export const NOW = '2027-01-08T19:00:00.000Z';
export const DEDUPE_KEY = `trial_recap:${ENDS}`;

const HOUR = 3_600_000;
/** ISO timestamp `hours` away from NOW. */
export const hoursFromNow = (hours: number): string => new Date(Date.parse(NOW) + hours * HOUR).toISOString();

/** A person in the default trial, seen an hour ago. */
export const trialist = (over: Row = {}): Row => ({
  id: USER,
  email: 'person@example.test',
  is_admin: false,
  metadata: null,
  timezone: LA,
  created_at: '2026-11-02T10:00:00.000Z',
  last_active_at: hoursFromNow(-1),
  subscription_tier: 'premium',
  subscription_status: 'trialing',
  subscription_will_renew: true,
  subscription_platform: 'app_store',
  trial_started_at: STARTED,
  trial_ends_at: ENDS,
  trial_reminder_sent_at: null,
  ...over,
});

/** The person's notification preferences: quiet 22:00 to 07:00 in Los Angeles, every category on. */
export const preferences = (over: Row = {}): Row => ({
  user_id: USER,
  journey_enabled: true,
  quiet_hours_start: '22:00',
  quiet_hours_end: '07:00',
  quiet_hours_timezone: LA,
  ...over,
});

let seq = 0;
const nextId = (prefix: string) => {
  seq += 1;
  return `${prefix}-${String(seq).padStart(6, '0')}`;
};

/** A confirmed meal logged Wed Jan 6 12:00 in Los Angeles (inside the trial). */
export const meal = (over: Row = {}): Row => ({
  id: nextId('meal'),
  user_id: USER,
  entry_type: 'food',
  entry_status: 'confirmed',
  logged_at: '2027-01-06T20:00:00.000Z',
  created_at: '2027-01-06T20:00:00.000Z',
  deleted_at: null,
  ...over,
});

/** A completed workout on Tue Jan 5 (inside the trial). */
export const workout = (over: Row = {}): Row => ({
  id: nextId('workout'),
  user_id: USER,
  exercise_date: '2027-01-05',
  status: 'completed',
  is_deleted: false,
  ...over,
});

/** An active push device. `features` is what the app declared (X-Client-Features at registration). */
export const device = (features: string[] | null, over: Row = {}): Row => ({
  id: nextId('token'),
  user_id: USER,
  token: nextId('device'),
  platform: 'ios',
  is_active: true,
  client_features: features,
  ...over,
});
/** What a 1.2.2 app declares, and what a shipped 1.2.1 app declares. */
export const CAPABLE = ['workouts@1', 'paywall_exit_save@1', 'conversion@1'];
export const SHIPPED = ['workouts@1', 'promo_style@1'];

/** A notification_log row of the recap push for the default trial. */
export const recapLog = (over: Row = {}): Row => ({
  id: nextId('log'),
  user_id: USER,
  notification_type: 'trial_recap',
  notification_category: 'journey',
  title: 'Your first 5 days of Pro',
  body: '2 meals logged. See your recap.',
  data: { dedupeKey: DEDUPE_KEY, variant: 'active' },
  sent_at: hoursFromNow(-1),
  suppressed: false,
  suppression_reason: null,
  ...over,
});

/** A fresh database with the given remote-config defaults (none: every key at its code default). */
export function recapDb(config: Row[] = []): OffersDb {
  const db = new OffersDb();
  setConfig(db, config);
  resetRemoteConfigCache();
  return db;
}
