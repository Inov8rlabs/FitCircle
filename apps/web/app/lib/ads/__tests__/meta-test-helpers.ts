/**
 * Shared checks for the Meta Conversions API tests.
 *
 *  1. Schema: the fake DB accepts any column and any value. `expectFitsSchema` compares every
 *     column a test run named (selected, written, filtered, ordered) with the production
 *     schema snapshot (__tests__/fixtures/db-schema-snapshot.json). The columns migration 152
 *     adds are not in production yet: they are read from the migration file itself, so the
 *     snapshot is not edited and a column that is in neither place fails the test. Values
 *     with a CHECK constraint are compared with the lists in the same migration.
 *
 *  2. Request: `expectValidMetaAppEvent` encodes Meta's documented field names and types for
 *     an app event ("Conversions API for App Events" and "Server Event Parameters",
 *     developers.facebook.com, read 2026-12-21).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { expect } from 'vitest';

import snapshot from '../../../../__tests__/fixtures/db-schema-snapshot.json';

import type { AdsFakeDb } from './fake-db';

const relations = snapshot.relations as Record<string, string[]>;

export const MIGRATION_152 = readFileSync(join(__dirname, '..', '..', '..', '..', '..', '..', 'supabase', 'migrations', '152_meta_capi_hardening.sql'), 'utf8');

/** Migration text without `--` comments. */
const sql = MIGRATION_152.split('\n')
  .filter((line) => !line.trim().startsWith('--'))
  .join('\n');

/** `alter table public.<table> … add column if not exists <column> …` in migration 152, by table. */
export function migration152Columns(): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  const alter = /alter table\s+(?:public\.)?([a-z_]+)\s+((?:add column if not exists\s+[a-z_]+\s+[a-z ]+,?\s*)+);/gi;
  for (let m = alter.exec(sql); m; m = alter.exec(sql)) {
    const cols = [...m[2].matchAll(/add column if not exists\s+([a-z_]+)/gi)].map((c) => c[1]);
    (out[m[1]] ??= []).push(...cols);
  }
  return out;
}

/** The quoted values of `check (<column> … in ('a', 'b'))` for a constraint of migration 152. */
export function migration152Check(constraint: string): string[] {
  const m = new RegExp(`add constraint ${constraint}\\s+check \\(([^;]*)\\);`, 'i').exec(sql);
  return m ? [...m[1].matchAll(/'([^']*)'/g)].map((v) => v[1]) : [];
}

export const SEND_STATUSES = migration152Check('meta_conversion_sends_status_check');
const TRACKING_VALUES = migration152Check('user_attribution_meta_advertiser_tracking_check');
const INSTALL_PLATFORMS = migration152Check('user_attribution_meta_install_platform_check');

/** Every column the run named exists (production snapshot + migration 152), and CHECKed values are allowed. */
export function expectFitsSchema(db: AdsFakeDb) {
  const added = migration152Columns();
  const unknown = [...db.usedColumns]
    .filter((name) => {
      const [table, column] = name.split('.');
      return !(relations[table] ?? []).includes(column) && !(added[table] ?? []).includes(column);
    })
    .sort();
  expect(unknown).toEqual([]);

  for (const row of db.rows('meta_conversion_sends')) {
    expect(SEND_STATUSES).toContain(row.status);
    // NOT NULL without a default.
    expect(typeof row.subscription_event_id).toBe('string');
    expect(typeof row.event_name).toBe('string');
    expect(Number.isInteger(row.attempts)).toBe(true);
  }
  for (const row of db.rows('user_attribution')) {
    for (const column of ['meta_advertiser_tracking', 'meta_application_tracking']) {
      if (row[column] !== null && row[column] !== undefined) expect(TRACKING_VALUES).toContain(row[column]);
    }
    if (row.meta_install_platform !== null && row.meta_install_platform !== undefined) expect(INSTALL_PLATFORMS).toContain(row.meta_install_platform);
  }
}

const EVENT_KEYS = ['event_name', 'event_time', 'event_id', 'action_source', 'user_data', 'app_data', 'custom_data'];
const SEVEN_DAYS_S = 7 * 24 * 3600;

/**
 * One event of a Conversions API request body, against Meta's documentation for app events:
 *  - event_name: string; event_time: Unix seconds (integer), at most 7 days before the request;
 *    event_id: string (the deduplication id); action_source: must be "app".
 *  - user_data.anon_id: the install id, "Do not hash".
 *  - app_data.advertiser_tracking_enabled (required) and application_tracking_enabled: 0 | 1.
 *  - app_data.extinfo (required): 16 strings in a fixed order; [0] is "i2" or "a2" and
 *    [4] (OS version) are required, the rest may be empty strings.
 *  - custom_data: currency (ISO 4217, required with a value), value (number), content_type
 *    ("product" or "product_group"), content_ids (array of strings).
 */
export function expectValidMetaAppEvent(event: any, requestTimeMs: number) {
  expect(Object.keys(event).sort()).toEqual([...EVENT_KEYS].sort());
  expect(typeof event.event_name).toBe('string');
  expect(Number.isInteger(event.event_time)).toBe(true);
  const requestTimeS = Math.floor(requestTimeMs / 1000);
  expect(event.event_time).toBeLessThanOrEqual(requestTimeS);
  expect(event.event_time).toBeGreaterThan(requestTimeS - SEVEN_DAYS_S);
  expect(typeof event.event_id).toBe('string');
  expect(event.event_id.length).toBeGreaterThan(0);
  expect(event.action_source).toBe('app');

  expect(Object.keys(event.user_data)).toEqual(['anon_id']);
  expect(typeof event.user_data.anon_id).toBe('string');
  // Not hashed: a SHA-256 hex digest would be 64 hex characters.
  expect(event.user_data.anon_id).not.toMatch(/^[0-9a-f]{64}$/);

  expect(Object.keys(event.app_data).sort()).toEqual(['advertiser_tracking_enabled', 'application_tracking_enabled', 'extinfo']);
  expect([0, 1]).toContain(event.app_data.advertiser_tracking_enabled);
  expect([0, 1]).toContain(event.app_data.application_tracking_enabled);
  const ext = event.app_data.extinfo;
  expect(Array.isArray(ext)).toBe(true);
  expect(ext).toHaveLength(16);
  for (const v of ext) {
    expect(typeof v).toBe('string');
    expect(v).not.toContain(',');
  }
  expect(['i2', 'a2']).toContain(ext[0]);
  expect(ext[4].length).toBeGreaterThan(0);

  const custom = event.custom_data;
  expect(Object.keys(custom).filter((k) => !['currency', 'value', 'content_type', 'content_ids'].includes(k))).toEqual([]);
  expect(custom.currency).toMatch(/^[A-Z]{3}$/);
  expect(typeof custom.value).toBe('number');
  expect(Number.isFinite(custom.value)).toBe(true);
  expect(custom.value).toBeGreaterThanOrEqual(0);
  expect(['product', 'product_group']).toContain(custom.content_type);
  if ('content_ids' in custom) {
    expect(Array.isArray(custom.content_ids)).toBe(true);
    for (const id of custom.content_ids) expect(typeof id).toBe('string');
  }
}

/** A whole request body: `{ data: [event], test_event_code? }`. Returns the single event. */
export function expectValidMetaRequestBody(body: any, requestTimeMs: number): any {
  expect(Object.keys(body).filter((k) => !['data', 'test_event_code'].includes(k))).toEqual([]);
  expect(Array.isArray(body.data)).toBe(true);
  expect(body.data).toHaveLength(1);
  if ('test_event_code' in body) expect(typeof body.test_event_code).toBe('string');
  expectValidMetaAppEvent(body.data[0], requestTimeMs);
  return body.data[0];
}
