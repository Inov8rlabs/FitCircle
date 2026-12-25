/**
 * Schema check for the comeback offer tables.
 *
 * conversion_offers and conversion_offer_events come from migration 153, which is not applied
 * yet, so the DB contract test (__tests__/unit/db-contract.test.ts) skips them and the in-memory
 * database accepts any column. This suite closes that gap from the migration file itself:
 *  - every key of every insert, upsert and update the service sends is a column of its table,
 *  - every value written to a CHECK column is one the CHECK allows,
 *  - every column the code selects or filters on exists (in migration 153 or 154, or in the
 *    production snapshot for the tables that already exist),
 *  - the constant lists the request schemas are built from equal the CHECK lists.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fakeStripe, stubPriceEnv } from '@/lib/billing/__tests__/fixtures';
import { setStripeClientForTest } from '@/lib/billing/stripe-client';
import { resetWebPriceCache } from '@/lib/billing/web-prices';
import { resetComebackStateLog } from '@/lib/conversion/comeback-state';
import { resetRemoteConfigCache } from '@/lib/remote-config';
import { createAdminSupabase } from '@/lib/supabase-admin';

import { ConversionOfferService, resetOffersLog } from '../service';
import {
  COMEBACK_OFFER_KIND,
  OFFER_COLUMNS,
  OFFER_CREATED_VIA,
  OFFER_EVENT_NAMES,
  OFFER_PLATFORMS,
  OFFER_REDEEMED_MATCHES,
  OFFER_STATUSES,
  OFFER_VARIANTS,
  type OfferRequestContext,
} from '../types';

import { EXIT_OFFERING, NOW, OFFERS_ON, type OffersDb, USER, at, offersDb, offersOf, rc, storeEvent, trialStartEvent, type WriteRecord } from './fake-db';

vi.mock('@/lib/supabase-admin', () => ({ createAdminSupabase: vi.fn() }));

const WEB_ROOT = join(__dirname, '..', '..', '..', '..', '..');
const REPO_ROOT = join(WEB_ROOT, '..', '..');
const OFFERS_DIR = join(__dirname, '..');

// ---------------------------------------------------------------------------------------------
// The migrations, parsed
// ---------------------------------------------------------------------------------------------

interface TableSpec {
  columns: string[];
  /** column -> allowed values, for `check (col in (...))`. */
  checks: Record<string, string[]>;
  /** column -> [min, max], for `check (col between a and b)`. */
  ranges: Record<string, [number, number]>;
  /** NOT NULL columns with no default: an insert must send them. */
  required: string[];
}

function parseTables(sqlPath: string): Record<string, TableSpec> {
  const sql = readFileSync(sqlPath, 'utf8').replace(/--.*$/gm, '');
  const tables: Record<string, TableSpec> = {};
  const create = /create table if not exists public\.([a-z_]+)\s*\(([\s\S]*?)\n\);/g;
  for (let m = create.exec(sql); m; m = create.exec(sql)) {
    const spec: TableSpec = { columns: [], checks: {}, ranges: {}, required: [] };
    for (const raw of m[2].split('\n')) {
      const line = raw.trim().replace(/,$/, '');
      const col = /^([a-z_]+)\s+(uuid|text|timestamptz|integer|bigint|boolean|jsonb)\b(.*)$/.exec(line);
      if (!col) continue;
      const [, name, , rest] = col;
      spec.columns.push(name);
      const inList = /check \(\s*[a-z_]+ in \(([^)]*)\)\s*\)/.exec(rest);
      if (inList) spec.checks[name] = inList[1].split(',').map((v) => v.trim().replace(/^'|'$/g, ''));
      const between = /check \(\s*[a-z_]+ between (\d+) and (\d+)\s*\)/.exec(rest);
      if (between) spec.ranges[name] = [Number(between[1]), Number(between[2])];
      if (/\bnot null\b/.test(rest) && !/\bdefault\b/.test(rest) && !/\bprimary key\b/.test(rest)) spec.required.push(name);
    }
    tables[m[1]] = spec;
  }
  return tables;
}

const m153 = parseTables(join(REPO_ROOT, 'supabase', 'migrations', '153_conversion_offers.sql'));
const m154 = parseTables(join(REPO_ROOT, 'supabase', 'migrations', '154_web_checkout_sessions.sql'));
const OFFERS = m153.conversion_offers;
const EVENTS = m153.conversion_offer_events;
const LEDGER = m154.web_checkout_sessions;
const snapshot = JSON.parse(readFileSync(join(WEB_ROOT, '__tests__', 'fixtures', 'db-schema-snapshot.json'), 'utf8')) as { relations: Record<string, string[]> };

/** Columns of every table the offers code may touch. */
const COLUMNS: Record<string, string[]> = {
  conversion_offers: OFFERS?.columns ?? [],
  conversion_offer_events: EVENTS?.columns ?? [],
  web_checkout_sessions: LEDGER?.columns ?? [],
  profiles: snapshot.relations.profiles,
  subscription_events: snapshot.relations.subscription_events,
  food_log_entries: snapshot.relations.food_log_entries,
  exercise_logs: snapshot.relations.exercise_logs,
};

describe('the migration files parse to what they say', () => {
  it('migration 153: both tables, every column', () => {
    expect(OFFERS.columns).toEqual([
      'id', 'user_id', 'kind', 'anchor_at', 'variant', 'status', 'created_via', 'open_by', 'window_hours', 'opened_at', 'opened_surface', 'opened_platform', 'deadline_shown_at',
      'expires_at', 'claimed_at', 'claimed_platform', 'redeemed_at', 'redeemed_event_id', 'redeemed_match', 'lockout_until', 'void_reason', 'push_sent_at', 'facts',
      'created_at', 'updated_at',
    ]);
    expect(EVENTS.columns).toEqual(['id', 'offer_id', 'user_id', 'event', 'platform', 'app_version', 'surface', 'reason', 'created_at']);
    expect(Object.keys(OFFERS.checks).sort()).toEqual(['claimed_platform', 'created_via', 'kind', 'opened_platform', 'redeemed_match', 'status', 'variant']);
    expect(OFFERS.ranges.window_hours).toEqual([24, 168]);
    expect(Object.keys(EVENTS.checks).sort()).toEqual(['event', 'platform']);
    expect(OFFERS.required).toEqual(['user_id', 'kind', 'anchor_at', 'variant', 'created_via', 'open_by', 'window_hours']);
    expect(EVENTS.required).toEqual(['offer_id', 'user_id', 'event']);
  });

  it('migration 154: the ledger columns the offers code reads', () => {
    for (const column of ['id', 'user_id', 'offer_id', 'status', 'plan', 'currency', 'annual_amount_at_checkout', 'trial_ends_at', 'created_at']) {
      expect(LEDGER.columns, column).toContain(column);
    }
    expect(LEDGER.checks.status).toEqual(['created', 'completed', 'expired']);
    expect(LEDGER.checks.plan).toContain('annual_save');
  });

  it('no functions, triggers or database cron in migration 153', () => {
    const sql = readFileSync(join(REPO_ROOT, 'supabase', 'migrations', '153_conversion_offers.sql'), 'utf8').replace(/--.*$/gm, '');
    expect(sql).not.toMatch(/create (or replace )?(function|trigger|procedure)|cron\.schedule/i);
  });
});

describe('the constant lists equal the CHECK lists', () => {
  it('status, variant, created_via, redeemed_match, kind', () => {
    expect([...OFFER_STATUSES]).toEqual(OFFERS.checks.status);
    expect([...OFFER_VARIANTS]).toEqual(OFFERS.checks.variant);
    expect([...OFFER_CREATED_VIA].sort()).toEqual([...OFFERS.checks.created_via].sort());
    expect([...OFFER_REDEEMED_MATCHES]).toEqual(OFFERS.checks.redeemed_match);
    expect(OFFERS.checks.kind).toEqual([COMEBACK_OFFER_KIND]);
  });

  it('platforms (the claim body) and event names', () => {
    expect([...OFFER_PLATFORMS]).toEqual(OFFERS.checks.claimed_platform);
    expect([...OFFER_PLATFORMS]).toEqual(EVENTS.checks.platform);
    expect([...OFFER_EVENT_NAMES].sort()).toEqual([...EVENTS.checks.event].sort());
  });

  it('the row the service selects is the whole table, column for column', () => {
    expect(OFFER_COLUMNS.split(',').map((c) => c.trim())).toEqual(OFFERS.columns);
  });
});

// ---------------------------------------------------------------------------------------------
// Every write the service makes
// ---------------------------------------------------------------------------------------------

const IOS: OfferRequestContext = { platform: 'ios', appVersion: '1.2.2', country: 'US' };
const ANDROID: OfferRequestContext = { platform: 'android', appVersion: '1.2.2', country: 'US' };
const WEB: OfferRequestContext = { platform: 'web', appVersion: null, country: 'US' };
const DEADLINE_ON = [...OFFERS_ON, rc('trial_comeback_deadline_copy', 'on'), rc('conversion_manual_checks', ['stripe_portal_no_save_switch', 'play_resubscribe_off_annual_save'])];

let db: OffersDb;
const all: WriteRecord[] = [];

function fresh(config = OFFERS_ON, profile: Record<string, unknown> = {}): OffersDb {
  if (db) all.push(...db.writes);
  db = offersDb(config, profile);
  vi.mocked(createAdminSupabase).mockReturnValue(db as never);
  resetRemoteConfigCache();
  vi.setSystemTime(new Date(NOW));
  return db;
}
const clock = (iso: string) => {
  vi.setSystemTime(new Date(iso));
  resetRemoteConfigCache();
  resetWebPriceCache();
};
const id = () => String(offersOf(db)[0].id);

/** Drives every path of the service that writes, and returns every write it made. */
async function driveEveryWrite(): Promise<WriteRecord[]> {
  all.length = 0;

  // Lazy create by a fetch, with plan facts; open with the deadline; events; claim; redeem.
  fresh(DEADLINE_ON);
  db.seed('workout_plans', [{ id: 'plan-1', user_id: USER, name: 'Full Body 3x', status: 'active', schedule_mode: 'rotation', rotation_index: 0, started_on: '2026-12-28', updated_at: at(-1) }]);
  db.seed('plan_days', [{ id: 'day-a', plan_id: 'plan-1', name: 'Day A', position: 0, weekday: null }]);
  await ConversionOfferService.list(USER, ANDROID);
  await ConversionOfferService.markPushSent(id());
  await ConversionOfferService.open(USER, id(), { surface: 'push' }, ANDROID);
  await ConversionOfferService.recordEvent(USER, id(), { event: 'viewed', surface: 'push' }, ANDROID);
  await ConversionOfferService.recordEvent(USER, id(), { event: 'dismissed', surface: 'auto' }, IOS);
  await ConversionOfferService.recordEvent(USER, id(), { event: 'unavailable', reason: 'currency_mismatch' }, WEB);
  await ConversionOfferService.claim(USER, id(), { platform: 'android' }, ANDROID);
  db.seed('subscription_events', [storeEvent({ store: 'PLAY_STORE', offering: EXIT_OFFERING, event_timestamp: at(0, 0.1) })]);
  clock(at(0, 1));
  await ConversionOfferService.reconcilePurchases(USER);

  // Claim-only and web-session redemptions.
  fresh();
  await ConversionOfferService.list(USER, IOS);
  await ConversionOfferService.claim(USER, id(), { platform: 'ios' }, IOS);
  db.seed('subscription_events', [storeEvent({ event_timestamp: at(0, 0.1) })]);
  clock(at(0, 1));
  await ConversionOfferService.reconcilePurchases(USER);

  fresh();
  await ConversionOfferService.list(USER, IOS);
  await ConversionOfferService.claim(USER, id(), { platform: 'web' }, IOS);
  db.seed('web_checkout_sessions', [{ id: db.uuid(), user_id: USER, stripe_session_id: 'cs_test_1', offer_id: id(), status: 'completed', plan: 'annual_save', created_at: NOW }]);
  db.seed('subscription_events', [storeEvent({ store: 'STRIPE', event_timestamp: at(0, 0.1) })]);
  clock(at(0, 1));
  await ConversionOfferService.reconcilePurchases(USER);

  // Trial-activity facts; a purchase with no claim voids.
  fresh();
  db.seed('food_log_entries', [{ id: db.uuid(), user_id: USER, entry_type: 'food', logged_at: at(-5), deleted_at: null, entry_status: 'confirmed' }]);
  db.seed('exercise_logs', [{ id: db.uuid(), user_id: USER, exercise_date: '2027-01-02', is_deleted: false, status: 'completed' }]);
  await ConversionOfferService.list(USER, WEB);
  db.seed('subscription_events', [storeEvent({ event_timestamp: at(0, 0.1) })]);
  clock(at(0, 1));
  await ConversionOfferService.reconcilePurchases(USER);

  // Created by the cron; an opened window that passes; a ready one that passes.
  fresh(DEADLINE_ON);
  db.seed('subscription_events', [trialStartEvent({ store: 'STRIPE', offering: null })]);
  const ctx = await ConversionOfferService.outsideRequestContext(USER);
  await ConversionOfferService.create(USER, { ...ctx, createdVia: 'cron' });
  await ConversionOfferService.open(USER, id(), { surface: 'upgrade_page' }, WEB);
  clock(at(3));
  await ConversionOfferService.sweepExpired();

  fresh();
  await ConversionOfferService.list(USER, IOS);
  clock(at(12));
  await ConversionOfferService.list(USER, IOS);

  // Issued by an admin, twice: the second closes the first.
  fresh(OFFERS_ON, { trial_started_at: null, trial_ends_at: null });
  await ConversionOfferService.issueAdminOffer(USER);
  clock(at(0, 1));
  await ConversionOfferService.issueAdminOffer(USER);

  all.push(...db.writes);
  return [...all];
}

describe('every write is a column of its table, with a value its CHECK allows', () => {
  let writes: WriteRecord[] = [];

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(NOW));
    vi.stubEnv('MEAL_DRAFTS_ENABLED', 'true');
    vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_x');
    vi.stubEnv('STRIPE_COUPON_LAUNCH', '');
    stubPriceEnv();
    setStripeClientForTest(fakeStripe().client);
    resetWebPriceCache();
    resetComebackStateLog();
    resetOffersLog();
    vi.mocked(createAdminSupabase).mockReset();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    writes = await driveEveryWrite();
  });

  afterEach(() => {
    setStripeClientForTest(null);
    resetWebPriceCache();
    resetRemoteConfigCache();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  const rowsOf = (table: string, op?: WriteRecord['op']) => writes.filter((w) => w.table === table && (!op || w.op === op)).flatMap((w) => w.rows);

  it('the drive reached every write path, and nothing errored on the way', () => {
    const shapes = new Set(writes.map((w) => `${w.table}:${w.op}:${Object.keys(w.rows[0] ?? {}).sort().join(',')}`));
    expect([...shapes].sort()).toEqual(
      [
        // create by fetch and by cron (upsert on the unique key)
        'conversion_offers:upsert:anchor_at,created_via,facts,kind,open_by,status,updated_at,user_id,variant,window_hours',
        // admin issue
        'conversion_offers:insert:anchor_at,created_via,facts,kind,open_by,status,updated_at,user_id,variant,window_hours',
        // first view
        'conversion_offers:update:deadline_shown_at,expires_at,opened_at,opened_platform,opened_surface,status,updated_at',
        // claim
        'conversion_offers:update:claimed_at,claimed_platform,updated_at',
        // redeemed
        'conversion_offers:update:redeemed_at,redeemed_event_id,redeemed_match,status,updated_at',
        // void (a purchase without a claim, and an admin reissue)
        'conversion_offers:update:status,updated_at,void_reason',
        // expired
        'conversion_offers:update:lockout_until,status,updated_at',
        // admin issue: the lockout of an earlier test offer ends
        'conversion_offers:update:lockout_until,updated_at',
        // push stamp
        'conversion_offers:update:push_sent_at,updated_at',
        // opened
        'conversion_offer_events:insert:app_version,event,offer_id,platform,surface,user_id',
        // claimed
        'conversion_offer_events:insert:app_version,event,offer_id,platform,user_id',
        // viewed, dismissed, unavailable
        'conversion_offer_events:insert:app_version,event,offer_id,platform,reason,surface,user_id',
      ].sort()
    );
    expect(vi.mocked(console.error)).not.toHaveBeenCalled();
    // Only these two tables are ever written.
    expect([...new Set(writes.map((w) => w.table))].sort()).toEqual(['conversion_offer_events', 'conversion_offers']);
    expect(writes.some((w) => w.op === 'delete')).toBe(false);
  });

  it('every insert, upsert and update key is a column of migration 153', () => {
    for (const write of writes) {
      const columns = COLUMNS[write.table];
      for (const row of write.rows) {
        for (const key of Object.keys(row)) expect(columns, `${write.table}.${key} (${write.op})`).toContain(key);
      }
    }
  });

  it('every insert sends the NOT NULL columns that have no default', () => {
    for (const row of [...rowsOf('conversion_offers', 'insert'), ...rowsOf('conversion_offers', 'upsert')]) {
      for (const column of OFFERS.required) expect(row[column], column).not.toBeNull();
      for (const column of OFFERS.required) expect(row[column], column).toBeDefined();
    }
    for (const row of rowsOf('conversion_offer_events', 'insert')) {
      for (const column of EVENTS.required) expect(row[column], column).toBeTruthy();
    }
  });

  it('every value written to a CHECK column is allowed by the CHECK', () => {
    const seen: Record<string, Set<unknown>> = {};
    const check = (table: string, spec: TableSpec) => {
      for (const row of rowsOf(table)) {
        for (const [column, allowed] of Object.entries(spec.checks)) {
          if (!(column in row) || row[column] === null) continue;
          expect(allowed, `${table}.${column} = ${JSON.stringify(row[column])}`).toContain(row[column]);
          (seen[`${table}.${column}`] ??= new Set()).add(row[column]);
        }
        for (const [column, [min, max]] of Object.entries(spec.ranges)) {
          if (!(column in row)) continue;
          expect(Number.isInteger(row[column]), `${table}.${column}`).toBe(true);
          expect(row[column] as number).toBeGreaterThanOrEqual(min);
          expect(row[column] as number).toBeLessThanOrEqual(max);
        }
      }
    };
    check('conversion_offers', OFFERS);
    check('conversion_offer_events', EVENTS);
    // The drive wrote every value the code can write, so no allowed-but-untested value hides a typo.
    expect([...seen['conversion_offers.status']].sort()).toEqual(['expired', 'open', 'ready', 'redeemed', 'void']);
    expect([...seen['conversion_offers.variant']].sort()).toEqual(['generic', 'saved_plan', 'trial_activity']);
    expect([...seen['conversion_offers.created_via']].sort()).toEqual(['admin', 'cron', 'fetch']);
    expect([...seen['conversion_offers.redeemed_match']].sort()).toEqual(['claim_only', 'offering', 'web_session']);
    expect([...seen['conversion_offers.claimed_platform']].sort()).toEqual(['android', 'ios', 'web']);
    expect([...seen['conversion_offer_events.event']].sort()).toEqual(['claimed', 'dismissed', 'opened', 'unavailable', 'viewed']);
    expect([...seen['conversion_offer_events.platform']].sort()).toEqual(['android', 'ios', 'web']);
  });

  it('timestamps are ISO strings and facts is an object of counts and labels only', () => {
    const stamps = ['anchor_at', 'open_by', 'opened_at', 'deadline_shown_at', 'expires_at', 'claimed_at', 'redeemed_at', 'lockout_until', 'push_sent_at', 'updated_at'];
    for (const row of rowsOf('conversion_offers')) {
      for (const column of stamps) {
        if (!(column in row) || row[column] === null) continue;
        expect(typeof row[column], column).toBe('string');
        expect(new Date(row[column] as string).toISOString(), column).toBe(row[column]);
      }
      if ('facts' in row) {
        const facts = row.facts as Record<string, unknown>;
        for (const key of Object.keys(facts)) expect(['planName', 'weekNumber', 'nextDayName', 'mealsLogged', 'workoutsCompleted']).toContain(key);
      }
    }
  });

  it('no row carries a price, a product or an address', () => {
    for (const write of writes) {
      for (const row of write.rows) {
        for (const key of Object.keys(row)) expect(key).not.toMatch(/price|amount|product|currency|email|percent/i);
        // `reason` is one of six fixed words; everything else is an id, a stamp, an enum or a count.
        const { reason: _reason, ...rest } = row;
        expect(JSON.stringify(rest)).not.toMatch(/@|\$|price|amount|product_id|percent/i);
      }
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Every column the code names in a query
// ---------------------------------------------------------------------------------------------

describe('every column named in a query exists', () => {
  const sources = readdirSync(OFFERS_DIR)
    .filter((name) => name.endsWith('.ts'))
    .map((name) => ({ name, code: readFileSync(join(OFFERS_DIR, name), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1') }));

  /** Each `.from('table')` chain: the text up to the end of its statement or the next `.from(`. */
  const chains = sources.flatMap(({ name, code }) =>
    code
      .split(".from('")
      .slice(1)
      .map((segment) => {
        const table = segment.slice(0, segment.indexOf("'"));
        const end = segment.indexOf(';');
        return { file: name, table, text: end >= 0 ? segment.slice(0, end) : segment };
      })
  );

  it('finds the queries of the service and the facts reader', () => {
    const tables = [...new Set(chains.map((c) => c.table))].sort();
    expect(tables).toEqual(['conversion_offer_events', 'conversion_offers', 'exercise_logs', 'food_log_entries', 'profiles', 'subscription_events', 'web_checkout_sessions']);
    for (const table of tables) expect(COLUMNS[table]?.length, table).toBeGreaterThan(0);
  });

  it('literal select lists', () => {
    let checked = 0;
    for (const chain of chains) {
      const select = /\.select\(\s*'([^']*)'/.exec(chain.text);
      if (!select) continue;
      for (const column of select[1].split(',').map((c) => c.trim())) {
        expect(COLUMNS[chain.table], `${chain.file}: ${chain.table}.${column}`).toContain(column);
        checked += 1;
      }
    }
    expect(checked).toBeGreaterThan(25);
  });

  it('filters, ordering and the upsert conflict target', () => {
    let checked = 0;
    for (const chain of chains) {
      const filter = /\.(?:eq|neq|in|gt|gte|lt|lte|is|not|order)\(\s*'([a-z_]+)'/g;
      for (let m = filter.exec(chain.text); m; m = filter.exec(chain.text)) {
        expect(COLUMNS[chain.table], `${chain.file}: ${chain.table}.${m[1]}`).toContain(m[1]);
        checked += 1;
      }
      const conflict = /onConflict:\s*'([^']+)'/.exec(chain.text);
      if (conflict) {
        expect(chain.table).toBe('conversion_offers');
        // The unique key of migration 153, in its order.
        expect(conflict[1]).toBe('user_id,kind,anchor_at');
        checked += 1;
      }
    }
    expect(checked).toBeGreaterThan(40);
  });

  it('no query uses a filter this scan cannot read', () => {
    for (const chain of chains) expect(chain.text, `${chain.file}: ${chain.table}`).not.toMatch(/\.(or|filter|match|contains|containedBy|overlaps|textSearch|like|ilike)\(/);
    for (const { name, code } of sources) expect(code, name).not.toMatch(/\.rpc\(/);
  });
});
