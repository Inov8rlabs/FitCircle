/**
 * Test database and fixtures for the comeback offer suites.
 *
 * `OffersDb` is the shared in-memory FakeSupabase (apps/web/__tests__/helpers/fake-supabase.ts)
 * with what these suites need on top:
 *  - a log of every write, with the keys exactly as the service sent them (schema-keys.test.ts
 *    checks them against the column list parsed from migration 153),
 *  - a log of every table read,
 *  - an error for the next (or every) call on one table and operation,
 *  - a table that does not exist (migration not applied),
 *  - the column defaults the real tables have (id, status, timestamps), so a stored row looks
 *    like a row read back from Postgres.
 *
 * Nothing here is a real id, address or price. The offering ids are the registry's option values.
 */
import { FakeSupabase } from '../../../../../__tests__/helpers/fake-supabase';

type Row = Record<string, unknown>;
type Op = 'select' | 'insert' | 'update' | 'upsert' | 'delete';
type DbError = { code: string; message: string };

export interface WriteRecord {
  table: string;
  op: Exclude<Op, 'select'>;
  /** The payload rows as the code under test passed them (before any default is added). */
  rows: Row[];
}

export const USER = '11111111-2222-4333-8444-555555555555';
export const OTHER_USER = '99999999-2222-4333-8444-555555555555';

/** RevenueCat offering ids (registry options; never product ids). */
export const PRIMARY_OFFERING = 'q5_annual_3999_7d';
export const EXIT_OFFERING = 'q5_exit_save_2999';
export const LEGACY_OFFERING = 'q5_trial_7d';

export const NOW = '2027-01-08T15:00:00.000Z';
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** ISO timestamp `days` (and `hours`) away from NOW. */
export const at = (days: number, hours = 0): string => new Date(Date.parse(NOW) + days * DAY + hours * HOUR).toISOString();

/** The trial of the default person: started 10 days ago, ended 3 days ago, never converted. */
export const TRIAL_STARTED = at(-10);
export const TRIAL_ENDED = at(-3);

const MISSING_RELATION = (table: string): DbError => ({ code: '42P01', message: `relation "public.${table}" does not exist` });

const NULLABLE_OFFER_COLUMNS = [
  'opened_at',
  'opened_surface',
  'opened_platform',
  'deadline_shown_at',
  'expires_at',
  'claimed_at',
  'claimed_platform',
  'redeemed_at',
  'redeemed_event_id',
  'redeemed_match',
  'lockout_until',
  'void_reason',
  'push_sent_at',
] as const;

export class OffersDb extends FakeSupabase {
  writes: WriteRecord[] = [];
  /** Tables read, in order (one entry per select). */
  reads: string[] = [];
  private failures = new Map<string, { error: DbError; once: boolean }>();
  private missing = new Set<string>();
  private seq = 0;

  constructor() {
    super({
      profiles: { uniqueKey: ['id'] },
      subscription_events: { uniqueKey: ['id'] },
      conversion_offers: { uniqueKey: ['user_id', 'kind', 'anchor_at'] },
      conversion_offer_events: {},
      web_checkout_sessions: { uniqueKey: ['stripe_session_id'] },
      remote_config_defaults: { uniqueKey: ['config_key'] },
      remote_config_rules: {},
      experiments: { uniqueKey: ['key'] },
      experiment_assignments: { uniqueKey: ['experiment_key', 'user_id'] },
      user_attribution: {},
      workout_plans: {},
      plan_days: {},
      food_log_entries: {},
      exercise_logs: {},
    });
  }

  /** A fresh UUID-shaped id. */
  uuid(): string {
    this.seq += 1;
    return `00000000-0000-4000-a000-${String(this.seq).padStart(12, '0')}`;
  }

  /** Every call of `op` on `table` fails with `error` until `heal`. */
  failOn(table: string, op: Op, error: DbError = { code: 'XX000', message: `${table} ${op} failed` }): void {
    this.failures.set(`${table}:${op}`, { error, once: false });
  }

  /** The next call of `op` on `table` fails, then the table works again. */
  failOnce(table: string, op: Op, error: DbError = { code: 'XX000', message: `${table} ${op} failed` }): void {
    this.failures.set(`${table}:${op}`, { error, once: true });
  }

  heal(): void {
    this.failures.clear();
    this.missing.clear();
  }

  /** The table does not exist (its migration is not applied). */
  dropTable(table: string): void {
    this.missing.add(table);
  }

  writesTo(table: string, op?: WriteRecord['op']): WriteRecord[] {
    return this.writes.filter((w) => w.table === table && (!op || w.op === op));
  }

  clearLog(): void {
    this.writes = [];
    this.reads = [];
  }

  private errorFor(table: string, op: Op): DbError | null {
    if (this.missing.has(table)) return MISSING_RELATION(table);
    const key = `${table}:${op}`;
    const failure = this.failures.get(key);
    if (!failure) return null;
    if (failure.once) this.failures.delete(key);
    return failure.error;
  }

  private withDefaults(table: string, row: Row): Row {
    const now = new Date().toISOString();
    if (table === 'conversion_offers') {
      const nulls = Object.fromEntries(NULLABLE_OFFER_COLUMNS.map((c) => [c, null]));
      return { id: this.uuid(), status: 'ready', facts: {}, created_at: now, updated_at: now, ...nulls, ...row };
    }
    if (table === 'conversion_offer_events') {
      this.seq += 1;
      return { id: this.seq, platform: null, app_version: null, surface: null, reason: null, created_at: now, ...row };
    }
    return row;
  }

  override from(table: string) {
    const query = super.from(table);
    let op: Op = 'select';
    const proxy: unknown = new Proxy(query as unknown as Record<string | symbol, unknown>, {
      get: (target, prop) => {
        const value = target[prop];
        if (typeof value !== 'function') return value;
        return (...args: unknown[]) => {
          let callArgs = args;
          if (prop === 'insert' || prop === 'upsert') {
            op = prop;
            const rows = (Array.isArray(args[0]) ? args[0] : [args[0]]) as Row[];
            this.writes.push({ table, op, rows: rows.map((r) => ({ ...r })) });
            const stored = rows.map((r) => this.withDefaults(table, r));
            callArgs = [Array.isArray(args[0]) ? stored : stored[0], ...args.slice(1)];
          } else if (prop === 'update') {
            op = 'update';
            this.writes.push({ table, op, rows: [{ ...(args[0] as Row) }] });
          } else if (prop === 'delete') {
            op = 'delete';
            this.writes.push({ table, op, rows: [] });
          } else if (prop === 'select' && op === 'select') {
            this.reads.push(table);
          }
          if (prop === 'then' || prop === 'single' || prop === 'maybeSingle') {
            const error = this.errorFor(table, op);
            if (error) {
              const failed = { data: null, error, count: null };
              if (prop !== 'then') return Promise.resolve(failed);
              return Promise.resolve(failed).then(args[0] as (v: unknown) => unknown, args[1] as (e: unknown) => unknown);
            }
          }
          const out = (value as (...a: unknown[]) => unknown).apply(target, callArgs);
          return out === target ? proxy : out;
        };
      },
    });
    return proxy as ReturnType<FakeSupabase['from']>;
  }
}

// ---------------------------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------------------------

/** A profiles row with the columns the offer rules read: a free person whose trial ended 3 days ago. */
export const profileRow = (over: Row = {}): Row => ({
  id: USER,
  email: 'person@example.test',
  is_admin: false,
  timezone: 'UTC',
  country_code: 'US',
  trial_started_at: TRIAL_STARTED,
  trial_ends_at: TRIAL_ENDED,
  trial_converted_at: null,
  subscription_tier: 'free',
  subscription_status: null,
  subscription_platform: null,
  subscription_product_id: null,
  subscription_expires_at: null,
  ...over,
});

let offerSeq = 0;

/** A conversion_offers row as migration 153 stores it: `ready`, for the default person's ended trial. */
export const offerRow = (over: Row = {}): Row => {
  offerSeq += 1;
  return {
    id: `0ffe0000-0000-4000-a000-${String(offerSeq).padStart(12, '0')}`,
    user_id: USER,
    kind: 'trial_comeback',
    anchor_at: TRIAL_ENDED,
    variant: 'generic',
    status: 'ready',
    created_via: 'fetch',
    open_by: at(11),
    window_hours: 48,
    opened_at: null,
    opened_surface: null,
    opened_platform: null,
    deadline_shown_at: null,
    expires_at: null,
    claimed_at: null,
    claimed_platform: null,
    redeemed_at: null,
    redeemed_event_id: null,
    redeemed_match: null,
    lockout_until: null,
    void_reason: null,
    push_sent_at: null,
    facts: {},
    created_at: at(-2),
    updated_at: at(-2),
    ...over,
  };
};

/** The same row after its first view `hoursAgo` hours ago (48-hour window). */
export const openOfferRow = (over: Row = {}, hoursAgo = 1): Row =>
  offerRow({ status: 'open', opened_at: at(0, -hoursAgo), opened_surface: 'card', opened_platform: 'ios', expires_at: at(0, 48 - hoursAgo), ...over });

let eventSeq = 0;

/**
 * A subscription_events row. `offering` becomes raw.presented_offering_id (omit it for an event
 * that carries none); `period` becomes raw.period_type.
 */
export const storeEvent = (
  over: { id?: string; user_id?: string; type?: string; store?: string; environment?: string; event_timestamp?: string; offering?: string | null; period?: string; raw?: Row } = {}
): Row => {
  eventSeq += 1;
  const { offering, period, raw, ...columns } = over;
  return {
    id: `evt_${eventSeq}`,
    user_id: USER,
    type: 'INITIAL_PURCHASE',
    store: 'APP_STORE',
    environment: 'PRODUCTION',
    event_timestamp: at(0),
    raw: {
      ...(offering ? { presented_offering_id: offering } : {}),
      ...(period ? { period_type: period } : {}),
      ...raw,
    },
    ...columns,
  };
};

/** The event that started the default person's trial, 10 days ago. */
export const trialStartEvent = (over: Parameters<typeof storeEvent>[0] = {}): Row =>
  storeEvent({ type: 'INITIAL_PURCHASE', period: 'TRIAL', event_timestamp: TRIAL_STARTED, offering: PRIMARY_OFFERING, ...over });

/** A conversion_offer_events row. */
export const offerEventRow = (over: Row = {}): Row => {
  eventSeq += 1;
  return { id: 10_000 + eventSeq, user_id: USER, event: 'viewed', platform: 'ios', app_version: '1.2.2', surface: null, reason: null, created_at: at(0, -1), ...over };
};

// ---------------------------------------------------------------------------------------------
// Remote config
// ---------------------------------------------------------------------------------------------

/** A remote_config_defaults row. */
export const rc = (key: string, value: unknown): Row => ({ config_key: key, value, updated_by: 'test', updated_at: '2026-12-24T00:00:00Z' });

let ruleSeq = 0;

/** A remote_config_rules row: `value` for callers who match `audience`. */
export const rcRule = (key: string, audience: Row, value: unknown): Row => {
  ruleSeq += 1;
  return {
    id: `00000000-0000-4000-8000-${String(ruleSeq).padStart(12, '0')}`,
    config_key: key,
    name: `rule ${ruleSeq}`,
    enabled: true,
    priority: 1,
    audience,
    value,
    created_by: null,
    created_at: '2026-12-24T00:00:00Z',
    updated_by: null,
    updated_at: '2026-12-24T00:00:00Z',
  };
};

/** The pricing switches that allow an offer: the tiered primary offering and the exit-save offer. */
export const PRICING_ON: Row[] = [rc('paywall_offering_id', PRIMARY_OFFERING), rc('paywall_exit_save_enabled', 'on'), rc('paywall_exit_save_offering_id', EXIT_OFFERING)];
/** PRICING_ON plus this build's switch. The master is on by default. */
export const OFFERS_ON: Row[] = [...PRICING_ON, rc('trial_comeback', 'on')];

/** Replaces the admin defaults. Call resetRemoteConfigCache() afterwards. */
export function setConfig(db: OffersDb, rows: Row[], rules: Row[] = []): void {
  db.getRows('remote_config_defaults').length = 0;
  db.getRows('remote_config_rules').length = 0;
  db.seed('remote_config_defaults', rows);
  db.seed('remote_config_rules', rules);
}

/** Sets (or replaces) one admin default. Call resetRemoteConfigCache() afterwards. */
export function setKey(db: OffersDb, key: string, value: unknown): void {
  const rows = db.getRows('remote_config_defaults');
  const index = rows.findIndex((r) => r.config_key === key);
  if (index >= 0) rows.splice(index, 1);
  db.seed('remote_config_defaults', [rc(key, value)]);
}

/** A database with the default person and the given admin defaults. */
export function offersDb(config: Row[] = OFFERS_ON, profile: Row = {}): OffersDb {
  const db = new OffersDb();
  db.seed('profiles', [profileRow(profile)]);
  setConfig(db, config);
  return db;
}

/** The person's rows, in insertion order. */
export const offersOf = (db: OffersDb, userId: string = USER): Row[] => db.getRows('conversion_offers').filter((r) => r.user_id === userId);
export const eventsOf = (db: OffersDb, offerId?: string): Row[] => db.getRows('conversion_offer_events').filter((r) => !offerId || r.offer_id === offerId);
