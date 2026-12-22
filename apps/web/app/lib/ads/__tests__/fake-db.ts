/**
 * In-memory Supabase stand-in for the ads console tests. Supports the query
 * shapes the ads services use: select / eq / in / gte / lte / lt / not-is-null
 * / is-null / order (multi-column) / limit / range / maybeSingle / single / insert(+select) / update / delete /
 * upsert(onConflict).
 */
type Row = Record<string, any>;

const PK: Record<string, string[]> = {
  ad_entities: ['channel', 'level', 'external_id'],
  ad_metrics_daily: ['channel', 'level', 'external_id', 'date'],
  ad_conversions_daily: ['channel', 'level', 'external_id', 'date', 'conversion_action_id'],
  user_attribution: ['user_id'],
  ad_change_log: ['id'],
  ad_sync_runs: ['id'],
  profiles: ['id'],
  subscription_events: ['id'],
  ad_revenue_daily: ['source', 'date', 'ad_unit_id', 'country'],
  app_store_report_days: ['report', 'granularity', 'date'],
  app_store_campaign_daily: ['report', 'metric', 'date', 'campaign', 'instance_id'],
  app_store_import_lock: ['name'],
  meta_conversion_sends: ['subscription_event_id'],
};

/** Unique indexes besides the primary key (a null in any column never conflicts, like PostgreSQL). */
const UNIQUE: Record<string, string[][]> = {
  meta_conversion_sends: [['event_name', 'event_id']],
};

/** Column defaults the real tables have (releases: jsonb/array defaults). */
const DEFAULTS: Record<string, () => Row> = {
  releases: () => ({ commits: [], migrations: [], links: {} }),
  app_store_report_days: () => ({ conflict: false, lock_name: 'campaign_reports', granularity: 'DAILY' }),
  app_store_campaign_daily: () => ({ granularity: 'DAILY' }),
};

/**
 * Composite foreign keys, modelled like PostgreSQL: checked on INSERT, and on UPDATE only when the
 * key columns change (RI skips an unchanged key); the parent key change cascades (ON UPDATE CASCADE).
 */
const FOREIGN_KEYS: Array<{ table: string; cols: string[]; ref: string; refCols: string[] }> = [
  { table: 'app_store_report_days', cols: ['lock_name', 'fence'], ref: 'app_store_import_lock', refCols: ['name', 'fence'] },
];

export class AdsFakeDb {
  tables: Record<string, Row[]> = {};
  failing = new Set<string>();
  /** Fail one kind of statement only (e.g. the publish upsert), to test partial failures. */
  failWhen: ((table: string, op: 'select' | 'insert' | 'update' | 'upsert' | 'delete') => boolean) | null = null;
  /**
   * Awaited before a statement runs (then() only): lets a test pause one caller between two of its
   * statements and run another caller in between (interleaving).
   */
  beforeRun: ((table: string, op: 'select' | 'insert' | 'update' | 'upsert' | 'delete') => Promise<void> | void) | null = null;
  /**
   * Columns a table does not have yet (a migration not applied): selecting one fails like Postgres
   * ("column t.c does not exist"), writing one fails like PostgREST ("Could not find the 'c' column").
   */
  missingColumns: Record<string, Set<string>> = {};
  /**
   * Like Postgres, give no guarantee for rows the ORDER BY doesn't distinguish:
   * each query sees ties in a different (shuffled) order, so offset pagination
   * without a unique order skips / repeats rows.
   */
  unstableTies = false;
  /**
   * Every `table.column` a statement that ran named: selected, written, filtered or ordered on.
   * The fake accepts any column, so a test can check this against the real schema
   * (see meta-conversion-service.test.ts).
   */
  usedColumns = new Set<string>();
  private seq = 0;

  rows(table: string): Row[] {
    return (this.tables[table] ??= []);
  }

  nextId(): string {
    this.seq += 1;
    return `00000000-0000-4000-a000-${String(this.seq).padStart(12, '0')}`;
  }

  client() {
    return { from: (table: string) => new FakeQuery(this, table) };
  }
}

type Filter = (r: Row) => boolean;

class FakeQuery implements PromiseLike<any> {
  private op: 'select' | 'insert' | 'update' | 'upsert' | 'delete' = 'select';
  private filters: Filter[] = [];
  private payload: Row | Row[] | null = null;
  private returning = false;
  private orderBy: Array<{ col: string; asc: boolean }> = [];
  private lim: number | null = null;
  private rng: [number, number] | null = null;
  private conflict: string[] | null = null;
  private ignoreDuplicates = false;

  constructor(
    private db: AdsFakeDb,
    private table: string
  ) {}

  private selected: string | null = null;
  private named = new Set<string>();

  private name(...cols: string[]) {
    for (const c of cols) if (c && c !== '*') this.named.add(c);
  }
  private nameKeys(rows: Row | Row[] | null) {
    for (const r of Array.isArray(rows) ? rows : [rows]) this.name(...Object.keys(r ?? {}));
  }

  select(cols?: string) {
    if (this.op !== 'select') this.returning = true;
    else this.selected = cols ?? null;
    // Plain column lists only (embeds / casts are not used by the services that check this).
    if (cols && !/[(:>]/.test(cols)) this.name(...cols.split(',').map((c) => c.trim()));
    return this;
  }
  insert(rows: Row | Row[]) {
    this.op = 'insert';
    this.payload = rows;
    this.nameKeys(rows);
    return this;
  }
  update(patch: Row) {
    this.op = 'update';
    this.payload = patch;
    this.nameKeys(patch);
    return this;
  }
  delete() {
    this.op = 'delete';
    return this;
  }
  upsert(rows: Row | Row[], opts?: { onConflict?: string; ignoreDuplicates?: boolean }) {
    this.ignoreDuplicates = opts?.ignoreDuplicates === true;
    this.op = 'upsert';
    this.payload = rows;
    this.nameKeys(rows);
    this.conflict = opts?.onConflict ? opts.onConflict.split(',').map((s) => s.trim()) : (PK[this.table] ?? ['id']);
    return this;
  }
  eq(col: string, val: any) {
    this.name(col);
    // jsonb columns: PostgREST compares `col=eq.<json text>` as jsonb.
    this.filters.push((r) => r[col] === val || (r[col] !== null && typeof r[col] === 'object' && typeof val === 'string' && JSON.stringify(r[col]) === val));
    return this;
  }
  in(col: string, vals: any[]) {
    this.name(col);
    this.filters.push((r) => vals.includes(r[col]));
    return this;
  }
  gte(col: string, val: any) {
    this.name(col);
    this.filters.push((r) => r[col] !== null && r[col] !== undefined && r[col] >= val);
    return this;
  }
  lte(col: string, val: any) {
    this.name(col);
    this.filters.push((r) => r[col] !== null && r[col] !== undefined && r[col] <= val);
    return this;
  }
  lt(col: string, val: any) {
    this.name(col);
    this.filters.push((r) => r[col] !== null && r[col] !== undefined && r[col] < val);
    return this;
  }
  is(col: string, val: null) {
    this.name(col);
    this.filters.push((r) => (val === null ? r[col] === null || r[col] === undefined : r[col] === val));
    return this;
  }
  not(col: string, op: string, val: any) {
    this.name(col);
    if (op === 'is' && val === null) this.filters.push((r) => r[col] !== null && r[col] !== undefined);
    return this;
  }
  order(col: string, opts?: { ascending?: boolean }) {
    this.name(col);
    this.orderBy.push({ col, asc: opts?.ascending !== false });
    return this;
  }
  limit(n: number) {
    this.lim = n;
    return this;
  }
  range(from: number, to: number) {
    this.rng = [from, to];
    return this;
  }

  private matches = (r: Row) => this.filters.every((f) => f(r));

  /** 23503 if any candidate row of this table references a parent key that does not exist. */
  private fkViolation(candidates: Row[]): { data: null; error: { code: string; message: string } } | null {
    for (const fk of FOREIGN_KEYS.filter((f) => f.table === this.table)) {
      const parents = this.db.rows(fk.ref);
      for (const c of candidates) {
        if (fk.cols.some((col) => c[col] === null || c[col] === undefined)) continue;
        if (!parents.some((p) => fk.refCols.every((rc, i) => p[rc] === c[fk.cols[i]]))) {
          return { data: null, error: { code: '23503', message: `insert or update on table "${this.table}" violates foreign key constraint` } };
        }
      }
    }
    return null;
  }

  private keyOf(r: Row, cols: string[]) {
    return cols.map((c) => String(r[c])).join('|');
  }

  private run(): { data: any; error: any } {
    for (const c of this.named) this.db.usedColumns.add(`${this.table}.${c}`);
    if (this.db.failing.has(this.table) || this.db.failWhen?.(this.table, this.op)) return { data: null, error: { message: `${this.table} unavailable` } };
    const missing = this.db.missingColumns[this.table];
    if (missing?.size) {
      if (this.op === 'select' && this.selected) {
        const col = this.selected.split(',').map((c) => c.trim()).find((c) => missing.has(c));
        if (col) return { data: null, error: { code: '42703', message: `column ${this.table}.${col} does not exist` } };
      }
      if (this.op === 'insert' || this.op === 'upsert' || this.op === 'update') {
        const list = (Array.isArray(this.payload) ? this.payload : [this.payload]) as Row[];
        const col = list.flatMap((r) => Object.keys(r ?? {})).find((c) => missing.has(c));
        if (col) return { data: null, error: { code: 'PGRST204', message: `Could not find the '${col}' column of '${this.table}' in the schema cache` } };
      }
    }
    const rows = this.db.rows(this.table);
    const now = new Date().toISOString();
    if (this.op === 'insert') {
      const list = (Array.isArray(this.payload) ? this.payload : [this.payload]) as Row[];
      const pk = PK[this.table] ?? ['id'];
      const out: Row[] = [];
      // One statement: validate every row first, then apply all or nothing (like PostgreSQL).
      for (const r of list) {
        const row = { ...(DEFAULTS[this.table]?.() ?? {}), ...(pk.includes('id') ? { id: r.id ?? this.db.nextId() } : {}), created_at: r.created_at ?? now, ...r };
        if ([...rows, ...out].some((x) => this.keyOf(x, pk) === this.keyOf(row, pk))) return { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint' } };
        for (const cols of UNIQUE[this.table] ?? []) {
          const candidate: Row = row;
          if (cols.some((c) => candidate[c] === null || candidate[c] === undefined)) continue;
          if ([...rows, ...out].some((x) => cols.every((c) => x[c] === candidate[c]))) return { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint' } };
        }
        out.push(row);
      }
      const fk = this.fkViolation(out);
      if (fk) return fk;
      rows.push(...out);
      return { data: this.returning ? out : null, error: null };
    }
    if (this.op === 'upsert') {
      const list = (Array.isArray(this.payload) ? this.payload : [this.payload]) as Row[];
      // FK is checked only for rows actually written (a DO NOTHING skip writes nothing).
      const written = list.filter((r) => !(this.ignoreDuplicates && rows.some((x) => this.keyOf(x, this.conflict!) === this.keyOf(r, this.conflict!))));
      const fk = this.fkViolation(written.map((r) => ({ ...(DEFAULTS[this.table]?.() ?? {}), ...r })));
      if (fk) return fk;
      for (const r of list) {
        const hit = rows.find((x) => this.keyOf(x, this.conflict!) === this.keyOf(r, this.conflict!));
        if (hit && this.ignoreDuplicates) continue; // ON CONFLICT DO NOTHING
        if (hit) Object.assign(hit, r);
        else rows.push({ ...(DEFAULTS[this.table]?.() ?? {}), id: this.db.nextId(), ...r });
      }
      return { data: this.returning ? list : null, error: null };
    }
    if (this.op === 'delete') {
      const keep = rows.filter((r) => !this.matches(r));
      this.db.tables[this.table] = keep;
      return { data: null, error: null };
    }
    if (this.op === 'update') {
      const hit = rows.filter(this.matches);
      // FK check only for rows whose key columns change (PostgreSQL skips an unchanged key).
      for (const fk of FOREIGN_KEYS.filter((f) => f.table === this.table)) {
        const changed = hit.map((r) => ({ ...r, ...(this.payload as Row) })).filter((n, i) => fk.cols.some((c) => n[c] !== hit[i][c]));
        const bad = this.fkViolation(changed);
        if (bad) return bad;
      }
      // ON UPDATE CASCADE from a parent key change.
      for (const fk of FOREIGN_KEYS.filter((f) => f.ref === this.table)) {
        for (const parent of hit) {
          const next = { ...parent, ...(this.payload as Row) };
          if (!fk.refCols.some((c) => next[c] !== parent[c])) continue;
          for (const child of this.db.rows(fk.table)) {
            if (fk.cols.every((c, i) => child[c] === parent[fk.refCols[i]])) fk.cols.forEach((c, i) => (child[c] = next[fk.refCols[i]]));
          }
        }
      }
      for (const r of hit) Object.assign(r, this.payload);
      return { data: this.returning ? hit : null, error: null };
    }
    let hit = rows.filter(this.matches);
    if (this.db.unstableTies) {
      hit = [...hit];
      for (let i = hit.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [hit[i], hit[j]] = [hit[j], hit[i]];
      }
    }
    if (this.orderBy.length) {
      hit = [...hit].sort((a, b) => {
        for (const { col, asc } of this.orderBy) {
          if (a[col] === b[col]) continue;
          return (a[col] ?? '') < (b[col] ?? '') ? (asc ? -1 : 1) : asc ? 1 : -1;
        }
        return 0;
      });
    }
    if (this.rng) hit = hit.slice(this.rng[0], this.rng[1] + 1);
    if (this.lim !== null) hit = hit.slice(0, this.lim);
    return { data: hit.map((r) => ({ ...r })), error: null };
  }

  async maybeSingle() {
    const r = this.run();
    if (r.error) return r;
    const data = Array.isArray(r.data) ? (r.data[0] ?? null) : r.data;
    return { data, error: null };
  }

  async single() {
    const r = this.run();
    if (r.error) return r;
    const row = Array.isArray(r.data) ? r.data[0] : r.data;
    return row ? { data: row, error: null } : { data: null, error: { message: 'no rows' } };
  }

  then<A = any, B = never>(ok?: ((v: any) => A | PromiseLike<A>) | null, ko?: ((e: any) => B | PromiseLike<B>) | null): Promise<A | B> {
    const hook = this.db.beforeRun;
    return (hook ? Promise.resolve(hook(this.table, this.op)).then(() => this.run()) : Promise.resolve(this.run())).then(ok, ko);
  }
}

let current = new AdsFakeDb();
export const getAdsDb = () => current;
export const setAdsDb = (db: AdsFakeDb) => {
  current = db;
};
