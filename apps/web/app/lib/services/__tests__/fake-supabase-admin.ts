/**
 * In-memory stand-in for the service-role Supabase client, covering exactly the
 * query shapes the billing/quota services use (insert / select+filters /
 * maybeSingle / count-head / update / delete / in). Test files register a fresh
 * FakeDb per test via setDb(); the vi.mock factory routes createAdminSupabase()
 * here.
 */

type Row = Record<string, any>;

export class FakeDb {
  profiles = new Map<string, Row>();
  subscription_events = new Map<string, Row>();
  payments: Row[] = [];
  feature_gates = new Map<string, string>(); // feature_key → required_tier
  nutrition_parse_log: Row[] = [];
  fitzy_message_log: Row[] = [];
  fitcircles: Row[] = [];
  feature_flags: Row[] = [];
  complimentary_grants: Row[] = [];
  remote_config_rules: Row[] = [];
  remote_config_defaults: Row[] = [];
  remote_config_changes: Row[] = [];
  user_attribution: Row[] = [];
  experiment_assignments: Row[] = [];
  reward_claims: Row[] = [];
  private seq = 0;
  nextId(): string {
    this.seq += 1;
    return `00000000-0000-4000-8000-${String(this.seq).padStart(12, '0')}`;
  }

  client() {
    return { from: (table: string) => new FakeQuery(this, table) };
  }

  rows(table: string): Row[] {
    switch (table) {
      case 'profiles':
        return [...this.profiles.values()];
      case 'subscription_events':
        return [...this.subscription_events.values()];
      case 'payments':
        return this.payments;
      case 'feature_gates':
        return [...this.feature_gates.entries()].map(([feature_key, required_tier]) => ({
          feature_key,
          required_tier,
        }));
      case 'nutrition_parse_log':
        return this.nutrition_parse_log;
      case 'fitzy_message_log':
        return this.fitzy_message_log;
      case 'fitcircles':
        return this.fitcircles;
      case 'feature_flags':
        return this.feature_flags;
      case 'complimentary_grants':
        return this.complimentary_grants;
      case 'remote_config_rules':
        return this.remote_config_rules;
      case 'remote_config_defaults':
        return this.remote_config_defaults;
      case 'remote_config_changes':
        return this.remote_config_changes;
      case 'user_attribution':
        return this.user_attribution;
      case 'experiment_assignments':
        return this.experiment_assignments;
      case 'reward_claims':
        return this.reward_claims;
      default:
        throw new Error(`FakeDb: unknown table ${table}`);
    }
  }
}

type Filter = { kind: 'eq' | 'neq' | 'gte' | 'lt' | 'ilike'; col: string; val: any } | { kind: 'in'; col: string; vals: any[] } | { kind: 'notIs'; col: string; val: any } | { kind: 'or'; terms: Array<{ col: string; op: string; val: string }> };

class FakeQuery implements PromiseLike<any> {
  private op: 'select' | 'insert' | 'update' | 'delete' = 'select';
  private filters: Filter[] = [];
  private insertRow: Row | null = null;
  private patch: Row | null = null;
  private countMode = false;
  /** `.select()` chained after insert/update: return the affected rows (reward_claims only). */
  private returning = false;

  constructor(
    private db: FakeDb,
    private table: string
  ) {}

  insert(row: Row) {
    this.op = 'insert';
    this.insertRow = row;
    return this;
  }

  select(_cols?: string, opts?: { count?: string; head?: boolean }) {
    if (opts?.count) this.countMode = true;
    if (this.op !== 'select') this.returning = true;
    return this;
  }

  update(patch: Row) {
    this.op = 'update';
    this.patch = patch;
    return this;
  }

  delete() {
    this.op = 'delete';
    return this;
  }

  eq(col: string, val: any) { this.filters.push({ kind: 'eq', col, val }); return this; }
  is(col: string, val: any) { this.filters.push({ kind: 'eq', col, val }); return this; }
  ilike(col: string, val: string) { this.filters.push({ kind: 'ilike', col, val }); return this; }
  neq(col: string, val: any) { this.filters.push({ kind: 'neq', col, val }); return this; }
  gte(col: string, val: any) { this.filters.push({ kind: 'gte', col, val }); return this; }
  lt(col: string, val: any) { this.filters.push({ kind: 'lt', col, val }); return this; }
  in(col: string, vals: any[]) { this.filters.push({ kind: 'in', col, vals }); return this; }
  /** PostgREST `or('a.is.null,b.neq.x')` — only `is` / `eq` / `neq` terms. */
  or(expr: string) {
    const terms = expr.split(',').map((t) => {
      const [col, op, ...rest] = t.split('.');
      return { col, op, val: rest.join('.') };
    });
    this.filters.push({ kind: 'or', terms });
    return this;
  }
  not(col: string, _op: string, val: any) { this.filters.push({ kind: 'notIs', col, val }); return this; }
  limit(_n: number) { return this; }
  order(_c: string, _o?: any) { return this; }

  async maybeSingle() {
    const rows = this.filtered();
    return { data: rows[0] ?? null, error: null };
  }

  async single() {
    if (this.op === 'insert') return this.run();
    const rows = this.filtered();
    return rows[0]
      ? { data: rows[0], error: null }
      : { data: null, error: { message: 'not found' } };
  }

  then<TResult1 = any, TResult2 = never>(
    onFulfilled?: ((value: any) => TResult1 | PromiseLike<TResult1>) | null,
    onRejected?: ((reason: any) => TResult2 | PromiseLike<TResult2>) | null
  ): Promise<TResult1 | TResult2> {
    return Promise.resolve(this.run()).then(onFulfilled, onRejected);
  }

  private filtered(): Row[] {
    return this.db.rows(this.table).filter((row) =>
      this.filters.every((f) => {
        switch (f.kind) {
          case 'eq': return row[f.col] === f.val;
          case 'ilike': return String(row[f.col] ?? '').toLowerCase() === String(f.val).toLowerCase();
          case 'neq': return row[f.col] !== f.val;
          case 'gte': return row[f.col] >= f.val;
          case 'lt': return row[f.col] != null && row[f.col] < f.val;
          case 'in': return f.vals.includes(row[f.col]);
          case 'notIs': return row[f.col] !== f.val;
          case 'or':
            return f.terms.some((t) => {
              const v = row[t.col] ?? null;
              if (t.op === 'is') return t.val === 'null' ? v === null : String(v) === t.val;
              if (t.op === 'eq') return v !== null && String(v) === t.val;
              if (t.op === 'neq') return v !== null && String(v) !== t.val;
              return false;
            });
        }
      })
    );
  }

  private run(): any {
    switch (this.op) {
      case 'insert': {
        const row = this.insertRow!;
        if (this.table === 'subscription_events') {
          if (this.db.subscription_events.has(row.id)) {
            return { data: null, error: { code: '23505', message: 'duplicate key' } };
          }
          this.db.subscription_events.set(row.id, { ...row });
          return { data: null, error: null };
        }
        if (this.table === 'payments') {
          this.db.payments.push({ ...row });
          return { data: null, error: null };
        }
        if (this.table === 'fitzy_message_log') {
          this.db.fitzy_message_log.push({ created_at: new Date().toISOString(), ...row });
          return { data: null, error: null };
        }
        if (this.table === 'nutrition_parse_log') {
          const stored = { id: this.db.nextId(), created_at: new Date().toISOString(), ...row };
          this.db.nutrition_parse_log.push(stored);
          return { data: stored, error: null };
        }
        if (this.table === 'complimentary_grants') {
          const stored = { id: `grant_${this.db.complimentary_grants.length + 1}`, created_at: new Date().toISOString(), revoked_at: null, ...row };
          this.db.complimentary_grants.push(stored);
          return { data: stored, error: null };
        }
        if (this.table === 'reward_claims') {
          const clash = this.db.reward_claims.some(
            (r) => r.id === row.id || (row.ssv_transaction_id != null && r.ssv_transaction_id === row.ssv_transaction_id) || (row.dedupe_key != null && r.dedupe_key === row.dedupe_key)
          );
          if (clash) return { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint' } };
          const stored = { created_at: new Date().toISOString(), ...row };
          this.db.reward_claims.push(stored);
          return { data: { ...stored }, error: null };
        }
        throw new Error(`FakeDb: insert not supported on ${this.table}`);
      }
      case 'update': {
        const rows = this.filtered();
        if (this.table === 'reward_claims' && this.patch?.ssv_transaction_id != null) {
          const taken = this.db.reward_claims.some((r) => !rows.includes(r) && r.ssv_transaction_id === this.patch!.ssv_transaction_id);
          if (taken) return { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint' } };
        }
        for (const row of rows) Object.assign(row, this.patch);
        return { data: this.returning && this.table === 'reward_claims' ? rows.map((r) => ({ ...r })) : null, error: null };
      }
      case 'delete': {
        if (this.table === 'subscription_events') {
          for (const row of this.filtered()) this.db.subscription_events.delete(row.id);
          return { data: null, error: null };
        }
        if (this.table === 'nutrition_parse_log') {
          const doomed = new Set(this.filtered());
          this.db.nutrition_parse_log = this.db.nutrition_parse_log.filter((r) => !doomed.has(r));
          return { data: null, error: null };
        }
        throw new Error(`FakeDb: delete not supported on ${this.table}`);
      }
      case 'select': {
        const rows = this.filtered();
        if (this.countMode) return { count: rows.length, data: null, error: null };
        return { data: rows, error: null };
      }
    }
  }
}

let current: FakeDb = new FakeDb();
export function setDb(db: FakeDb) { current = db; }
export function getDb(): FakeDb { return current; }
