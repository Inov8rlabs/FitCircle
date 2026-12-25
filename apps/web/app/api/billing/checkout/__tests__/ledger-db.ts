/**
 * Test database for the web checkout ledger suites (checkout route, status route, Stripe webhook,
 * lib/billing/checkout-ledger).
 *
 * `LedgerDb` is the shared in-memory FakeSupabase (apps/web/__tests__/helpers/fake-supabase.ts) with:
 *  - a log of every write, with the keys exactly as the code under test sent them
 *    (lib/billing/__tests__/schema-keys.test.ts checks them against migration 154),
 *  - an error for the next (or every) call of one operation on one table,
 *  - a table that does not exist (migration 154 not applied),
 *  - the column defaults web_checkout_sessions has, so a stored row looks like a row read back
 *    from Postgres, and its unique key on stripe_session_id.
 *
 * Nothing here is a real id, address or price.
 */
import { FakeSupabase } from '../../../../../__tests__/helpers/fake-supabase';

type Row = Record<string, unknown>;
export type DbOp = 'select' | 'insert' | 'update' | 'upsert' | 'delete';
export type DbError = { code: string; message: string };

export interface WriteRecord {
  table: string;
  op: Exclude<DbOp, 'select'>;
  /** The payload rows as the code under test passed them (before any default is added). */
  rows: Row[];
}

export const LEDGER = 'web_checkout_sessions';
export const LEDGER_USER = '11111111-2222-4333-8444-555555555555';
export const OTHER_LEDGER_USER = '99999999-2222-4333-8444-555555555555';

const missingRelation = (table: string): DbError => ({ code: '42P01', message: `relation "public.${table}" does not exist` });

export class LedgerDb extends FakeSupabase {
  writes: WriteRecord[] = [];
  /** Tables read, in order (one entry per select). */
  reads: string[] = [];
  private failures = new Map<string, { error: DbError; once: boolean }>();
  private missing = new Set<string>();
  private seq = 0;

  constructor(defs: Record<string, { rows?: Row[]; uniqueKey?: string[] }> = {}) {
    super({
      profiles: { uniqueKey: ['id'] },
      subscription_events: { uniqueKey: ['id'] },
      [LEDGER]: { uniqueKey: ['stripe_session_id'] },
      conversion_offers: { uniqueKey: ['user_id', 'kind', 'anchor_at'] },
      conversion_offer_events: {},
      remote_config_rules: {},
      remote_config_defaults: { uniqueKey: ['config_key'] },
      experiments: { uniqueKey: ['key'] },
      experiment_assignments: { uniqueKey: ['experiment_key', 'user_id'] },
      user_attribution: {},
      ...defs,
    });
  }

  uuid(): string {
    this.seq += 1;
    return `00000000-0000-4000-a000-${String(this.seq).padStart(12, '0')}`;
  }

  /** Every call of `op` on `table` fails with `error` until `heal`. */
  failOn(table: string, op: DbOp, error: DbError = { code: 'XX000', message: `${table} ${op} failed` }): void {
    this.failures.set(`${table}:${op}`, { error, once: false });
  }

  /** The next call of `op` on `table` fails, then the table works again. */
  failOnce(table: string, op: DbOp, error: DbError = { code: 'XX000', message: `${table} ${op} failed` }): void {
    this.failures.set(`${table}:${op}`, { error, once: true });
  }

  /** The table does not exist (its migration is not applied). */
  dropTable(table: string): void {
    this.missing.add(table);
  }

  heal(): void {
    this.failures.clear();
    this.missing.clear();
  }

  writesTo(table: string, op?: WriteRecord['op']): WriteRecord[] {
    return this.writes.filter((w) => w.table === table && (!op || w.op === op));
  }

  ledgerRows(): Row[] {
    return this.getRows(LEDGER);
  }

  private errorFor(table: string, op: DbOp): DbError | null {
    if (this.missing.has(table)) return missingRelation(table);
    const key = `${table}:${op}`;
    const failure = this.failures.get(key);
    if (!failure) return null;
    if (failure.once) this.failures.delete(key);
    return failure.error;
  }

  /** The defaults and nullable columns of migration 154. */
  private withDefaults(table: string, row: Row): Row {
    if (table !== LEDGER) return row;
    return {
      id: this.uuid(),
      offer_id: null,
      annual_amount_at_checkout: null,
      trial_days: 0,
      promotion_codes_allowed: false,
      terms_consent_required: false,
      terms_consent_text: null,
      terms_consent_accepted: null,
      status: 'created',
      stripe_subscription_id: null,
      trial_ends_at: null,
      first_charge_at: null,
      first_amount: null,
      completed_at: null,
      created_at: new Date().toISOString(),
      ...row,
    };
  }

  override from(table: string) {
    const query = super.from(table);
    let op: DbOp = 'select';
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

let sessionSeq = 0;

/**
 * A web_checkout_sessions row as migration 154 stores it right after checkout created the session:
 * `created`, the annual plan with a 7-day trial, no promotion codes, the amount-stating disclosure.
 * Amounts are test inputs (minor units), not store prices.
 */
export const ledgerRow = (over: Row = {}): Row => {
  sessionSeq += 1;
  return {
    id: `1ed9e000-0000-4000-a000-${String(sessionSeq).padStart(12, '0')}`,
    user_id: LEDGER_USER,
    stripe_session_id: `cs_test_${sessionSeq}`,
    flow: 'funnel',
    plan: 'annual',
    offer_id: null,
    price_id: 'price_test_annual',
    currency: 'usd',
    unit_amount: 3999,
    quoted_first_amount: 3999,
    annual_amount_at_checkout: 3999,
    trial_days: 7,
    disclosure_version: 'web-checkout-1:full',
    disclosure_text: 'test disclosure',
    promotion_codes_allowed: false,
    terms_consent_required: false,
    terms_consent_text: null,
    terms_consent_accepted: null,
    status: 'created',
    stripe_subscription_id: null,
    trial_ends_at: null,
    first_charge_at: null,
    first_amount: null,
    completed_at: null,
    created_at: '2026-12-31T15:00:00.000Z',
    ...over,
  };
};
