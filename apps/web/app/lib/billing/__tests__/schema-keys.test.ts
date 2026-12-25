/**
 * Schema check for the web checkout ledger.
 *
 * web_checkout_sessions comes from migration 154, which is not applied yet, so the DB contract test
 * (__tests__/unit/db-contract.test.ts) skips it and the in-memory database accepts any column. This
 * suite closes that gap from the migration file itself:
 *  - every key of every insert and update the code sends is a column of the table,
 *  - every value has the column's type, a NOT NULL column never gets null, and a value written to a
 *    CHECK column is one the CHECK allows,
 *  - an insert sends every column that has neither a default nor NULL allowed,
 *  - every column the code selects, filters or orders on exists,
 *  - the constant lists the code is built from equal the CHECK lists.
 * The writes are collected by running the real code paths (POST /api/billing/checkout for every
 * flow, the Stripe webhook followers) against a database that logs each payload as it was sent.
 *
 * Amounts are test inputs (minor units). Stripe, the database and the email sender are fakes.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LEDGER, LedgerDb, type WriteRecord, ledgerRow } from '@/api/billing/checkout/__tests__/ledger-db';
import { POST as checkout } from '@/api/billing/checkout/route';
import { runCheckoutCompletedFollowers, runCheckoutExpiredFollower } from '@/api/webhooks/stripe/followers';
import type * as EmailService from '@/lib/email/email-service';
import { resetRemoteConfigCache } from '@/lib/remote-config';
import { EntitlementService } from '@/lib/services/entitlement-service';
import { createAdminSupabase } from '@/lib/supabase-admin';

import {
  CHECKOUT_FLOWS,
  CHECKOUT_LEDGER_TABLE,
  CheckoutLedger,
  LEDGER_COLUMNS,
  LEDGER_STATUSES,
  type LedgerRow,
  type LedgerSessionInput,
  ledgerCompletionPatch,
  ledgerExpiryPatch,
  ledgerFirstChargePatch,
  ledgerInsertRow,
  resetCheckoutLedgerLog,
} from '../checkout-ledger';
import { setStripeClientForTest } from '../stripe-client';
import { WEB_PLANS, resetWebPriceCache } from '../web-prices';

import { EXIT_SAVE_ON, TEST_USER, fakeStripe, rcDefault, stubPriceEnv } from './fixtures';

const mocks = vi.hoisted(() => ({
  user: null as { id: string; email: string } | null,
  db: null as unknown as { from: (table: string) => unknown },
}));

vi.mock('@/lib/supabase-admin', () => ({ createAdminSupabase: vi.fn() }));
vi.mock('@/lib/supabase-server', () => ({
  createServerSupabase: async () => ({
    auth: { getUser: async () => ({ data: { user: mocks.user } }) },
    from: (table: string) => mocks.db.from(table),
  }),
}));
vi.mock('@/lib/email/email-service', async (importOriginal) => ({
  ...(await importOriginal<typeof EmailService>()),
  sendEmail: vi.fn(async () => ({ success: true })),
}));

const WEB_ROOT = join(__dirname, '..', '..', '..', '..');
const REPO_ROOT = join(WEB_ROOT, '..', '..');
const MIGRATION = join(REPO_ROOT, 'supabase', 'migrations', '154_web_checkout_sessions.sql');
const LEDGER_SOURCE = join(__dirname, '..', 'checkout-ledger.ts');

// ---------------------------------------------------------------------------------------------
// Migration 154, parsed
// ---------------------------------------------------------------------------------------------

type ColumnType = 'uuid' | 'text' | 'timestamptz' | 'integer' | 'boolean';
interface Column {
  type: ColumnType;
  notNull: boolean;
  hasDefault: boolean;
  /** Allowed values of `check (col in (...))`, when the column has one. */
  allowed: string[] | null;
}

function parseLedgerTable(): Record<string, Column> {
  const sql = readFileSync(MIGRATION, 'utf8').replace(/--.*$/gm, '');
  const create = /create table if not exists public\.web_checkout_sessions\s*\(([\s\S]*?)\n\);/.exec(sql);
  if (!create) throw new Error('migration 154 does not create public.web_checkout_sessions');
  const columns: Record<string, Column> = {};
  for (const raw of create[1].split('\n')) {
    const line = raw.trim().replace(/,$/, '');
    if (!line) continue;
    const col = /^([a-z_]+)\s+(uuid|text|timestamptz|integer|boolean)\b(.*)$/.exec(line);
    if (!col) throw new Error(`migration 154: a line this test cannot read: ${line}`);
    const [, name, type, rest] = col;
    const inList = /check \(\s*[a-z_]+ in \(([^)]*)\)\s*\)/.exec(rest);
    columns[name] = {
      type: type as ColumnType,
      notNull: /\bnot null\b/.test(rest) || /\bprimary key\b/.test(rest),
      hasDefault: /\bdefault\b/.test(rest),
      allowed: inList ? inList[1].split(',').map((v) => v.trim().replace(/^'|'$/g, '')) : null,
    };
  }
  return columns;
}

const TABLE = parseLedgerTable();
const COLUMNS = Object.keys(TABLE);
const REQUIRED_ON_INSERT = COLUMNS.filter((c) => TABLE[c].notNull && !TABLE[c].hasDefault);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
/** Postgres `integer`. */
const INT_MAX = 2_147_483_647;

function typeProblem(column: string, value: unknown): string | null {
  const spec = TABLE[column];
  if (value === undefined) return `${column} is undefined (PostgREST would drop it; send null or omit the key)`;
  if (value === null) return spec.notNull ? `${column} is NOT NULL and got null` : null;
  switch (spec.type) {
    case 'uuid':
      return typeof value === 'string' && UUID.test(value) ? null : `${column} is uuid and got ${JSON.stringify(value)}`;
    case 'text':
      if (typeof value !== 'string') return `${column} is text and got ${JSON.stringify(value)}`;
      return spec.allowed && !spec.allowed.includes(value) ? `${column} must be one of ${spec.allowed.join(', ')} and got '${value}'` : null;
    case 'timestamptz':
      return typeof value === 'string' && ISO.test(value) ? null : `${column} is timestamptz and got ${JSON.stringify(value)}`;
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value) && Math.abs(value) <= INT_MAX ? null : `${column} is integer and got ${JSON.stringify(value)}`;
    case 'boolean':
      return typeof value === 'boolean' ? null : `${column} is boolean and got ${JSON.stringify(value)}`;
  }
}

/** Every way `payload` does not fit the table. Empty when it fits. */
function problemsOf(op: 'insert' | 'update', payload: Record<string, unknown>): string[] {
  const problems: string[] = [];
  for (const [key, value] of Object.entries(payload)) {
    if (!TABLE[key]) {
      problems.push(`${op}: '${key}' is not a column of web_checkout_sessions`);
      continue;
    }
    const problem = typeProblem(key, value);
    if (problem) problems.push(`${op}: ${problem}`);
  }
  if (op === 'insert') {
    for (const column of REQUIRED_ON_INSERT) if (!(column in payload)) problems.push(`insert: required column '${column}' is not sent`);
  }
  return problems;
}

// ---------------------------------------------------------------------------------------------
// The migration itself
// ---------------------------------------------------------------------------------------------

describe('migration 154, as this test reads it', () => {
  it('has the columns of spec section 9.2', () => {
    expect(COLUMNS).toEqual([
      'id',
      'user_id',
      'stripe_session_id',
      'flow',
      'plan',
      'offer_id',
      'price_id',
      'currency',
      'unit_amount',
      'quoted_first_amount',
      'annual_amount_at_checkout',
      'trial_days',
      'disclosure_version',
      'disclosure_text',
      'promotion_codes_allowed',
      'terms_consent_required',
      'terms_consent_text',
      'terms_consent_accepted',
      'status',
      'stripe_subscription_id',
      'trial_ends_at',
      'first_charge_at',
      'first_amount',
      'completed_at',
      'created_at',
    ]);
  });

  it('an insert must send exactly these columns (NOT NULL, no default)', () => {
    expect(REQUIRED_ON_INSERT).toEqual(['stripe_session_id', 'flow', 'plan', 'price_id', 'currency', 'unit_amount', 'quoted_first_amount', 'disclosure_version', 'disclosure_text']);
  });

  it('the row outlives the account and the offer: both foreign keys are ON DELETE SET NULL, on nullable columns', () => {
    const sql = readFileSync(MIGRATION, 'utf8').replace(/--.*$/gm, '');
    expect(sql).toMatch(/user_id\s+uuid references public\.profiles\(id\) on delete set null/);
    expect(sql).toMatch(/offer_id\s+uuid references public\.conversion_offers\(id\) on delete set null/);
    expect(TABLE.user_id.notNull).toBe(false);
    expect(TABLE.offer_id.notNull).toBe(false);
  });

  it('holds only the table, an index and row level security: no function, trigger or cron', () => {
    const sql = readFileSync(MIGRATION, 'utf8').replace(/--.*$/gm, '').toLowerCase();
    expect(sql).not.toMatch(/create (or replace )?(function|procedure|trigger)|cron\.schedule/);
    expect(sql).toMatch(/alter table public\.web_checkout_sessions enable row level security/);
  });
});

// ---------------------------------------------------------------------------------------------
// The constants and the pure builders
// ---------------------------------------------------------------------------------------------

describe('the constants the code is built from equal the CHECK lists', () => {
  it('the table name', () => {
    expect(CHECKOUT_LEDGER_TABLE).toBe('web_checkout_sessions');
    expect(LEDGER).toBe(CHECKOUT_LEDGER_TABLE);
  });

  it('flow', () => {
    expect([...CHECKOUT_FLOWS].sort()).toEqual([...(TABLE.flow.allowed ?? [])].sort());
  });

  it('status', () => {
    expect([...LEDGER_STATUSES].sort()).toEqual([...(TABLE.status.allowed ?? [])].sort());
  });

  it('plan: every plan the web sells is one the CHECK allows, and the CHECK names no other', () => {
    expect([...WEB_PLANS].sort()).toEqual([...(TABLE.plan.allowed ?? [])].sort());
  });
});

describe('every column the code reads exists', () => {
  const source = readFileSync(LEDGER_SOURCE, 'utf8');

  it('the select list', () => {
    const selected = LEDGER_COLUMNS.split(',').map((c) => c.trim());
    expect(selected.filter((c) => !TABLE[c])).toEqual([]);
    // The reader types rows as LedgerRow: nothing the table has is left out of the read.
    expect([...selected].sort()).toEqual([...COLUMNS].sort());
  });

  it('every literal select, filter and order column in lib/billing/checkout-ledger.ts', () => {
    const used = new Set<string>();
    for (const m of source.matchAll(/\.(?:eq|neq|gte|gt|lte|lt|is|in|order)\(\s*'([a-z_]+)'/g)) used.add(m[1]);
    for (const m of source.matchAll(/\.select\(\s*'([^']*)'/g)) for (const c of m[1].split(',')) used.add(c.trim());
    expect(used.size).toBeGreaterThanOrEqual(5);
    expect([...used].filter((c) => !TABLE[c])).toEqual([]);
  });

  it('the ledger is written in one file only', () => {
    // Every write goes through CheckoutLedger, so the payload builders below are the whole surface.
    const writes = [...source.matchAll(/\.(insert|update|upsert|delete)\(/g)].map((m) => m[1]);
    expect(writes.sort()).toEqual(['insert', 'update', 'update', 'update']);
    for (const file of ['app/lib/services/billing-service.ts', 'app/api/billing/checkout/route.ts', 'app/api/billing/checkout/status/route.ts', 'app/api/webhooks/stripe/followers.ts', 'app/api/webhooks/stripe/route.ts', 'app/lib/services/trial-reminder-service.ts']) {
      const text = readFileSync(join(WEB_ROOT, file), 'utf8');
      expect(text, file).not.toMatch(/from\(\s*['"`]web_checkout_sessions['"`]\s*\)/);
      expect(text, file).not.toMatch(/from\(\s*CHECKOUT_LEDGER_TABLE\s*\)/);
    }
  });
});

describe('the payload builders', () => {
  const input = (over: Partial<LedgerSessionInput> = {}): LedgerSessionInput => ({
    userId: TEST_USER,
    stripeSessionId: 'cs_test_schema_1',
    flow: 'funnel',
    plan: 'annual',
    offerId: null,
    priceId: 'price_test_annual',
    currency: 'usd',
    unitAmount: 3999,
    quotedFirstAmount: 3999,
    annualAmountAtCheckout: 3999,
    trialDays: 7,
    disclosureVersion: 'web-checkout-1:full',
    disclosureText: 'the disclosure as sent',
    promotionCodesAllowed: false,
    termsConsentRequired: false,
    termsConsentText: null,
    ...over,
  });

  it('ledgerInsertRow: for every flow and plan, with and without an offer, consent and the annual amount', () => {
    for (const flow of CHECKOUT_FLOWS) {
      for (const plan of WEB_PLANS) {
        for (const over of [
          {},
          { offerId: '0ffe0000-0000-4000-a000-0000000000aa' },
          { annualAmountAtCheckout: null },
          { termsConsentRequired: true, termsConsentText: 'I agree to the terms and to this subscription: the disclosure as sent' },
          { trialDays: 0, promotionCodesAllowed: true, disclosureVersion: 'web-checkout-1:amount_free' },
        ] satisfies Array<Partial<LedgerSessionInput>>) {
          expect(problemsOf('insert', ledgerInsertRow(input({ flow, plan, ...over }))), `${flow}/${plan}`).toEqual([]);
        }
      }
    }
  });

  it('ledgerInsertRow sends nothing the webhook owns, and no id or created_at', () => {
    const keys = Object.keys(ledgerInsertRow(input()));
    for (const column of ['id', 'created_at', 'status', 'completed_at', 'stripe_subscription_id', 'trial_ends_at', 'first_amount', 'first_charge_at', 'terms_consent_accepted']) {
      expect(keys, column).not.toContain(column);
    }
  });

  it('ledgerCompletionPatch: trial and no trial, a subscription and none, consent required and not', () => {
    for (const trial_days of [0, 3, 7]) {
      for (const terms_consent_required of [true, false]) {
        for (const subscriptionId of ['sub_test_schema_1', null]) {
          for (const consentAccepted of [true, false]) {
            const patch = ledgerCompletionPatch({ trial_days, terms_consent_required }, { completedAt: new Date('2026-12-31T15:02:00Z'), subscriptionId, consentAccepted });
            expect(problemsOf('update', patch)).toEqual([]);
            expect(patch.status).toBe('completed');
          }
        }
      }
    }
  });

  it('ledgerFirstChargePatch and ledgerExpiryPatch', () => {
    expect(problemsOf('update', ledgerFirstChargePatch({ amount: 3999, at: new Date('2027-01-07T15:02:00Z') }))).toEqual([]);
    expect(problemsOf('update', ledgerFirstChargePatch({ amount: 0, at: new Date('2027-01-07T15:02:00Z') }))).toEqual([]);
    expect(problemsOf('update', ledgerExpiryPatch())).toEqual([]);
    expect(ledgerExpiryPatch()).toEqual({ status: 'expired' });
  });

  it('this test would notice a wrong key, a wrong value and a missing column', () => {
    const good = ledgerInsertRow(input());
    expect(problemsOf('insert', { ...good, discount_code: 'x' })).toEqual(["insert: 'discount_code' is not a column of web_checkout_sessions"]);
    expect(problemsOf('insert', { ...good, flow: 'paywall' })).toEqual(["insert: flow must be one of upgrade, funnel, comeback, keep_pro and got 'paywall'"]);
    expect(problemsOf('insert', { ...good, unit_amount: 39.99 })).toEqual(['insert: unit_amount is integer and got 39.99']);
    expect(problemsOf('insert', { ...good, disclosure_text: null })).toEqual(['insert: disclosure_text is NOT NULL and got null']);
    const { price_id: _dropped, ...withoutPrice } = good;
    expect(problemsOf('insert', withoutPrice)).toEqual(["insert: required column 'price_id' is not sent"]);
    expect(problemsOf('update', { status: 'paid' })).toEqual(["update: status must be one of created, completed, expired and got 'paid'"]);
    expect(problemsOf('update', { completed_at: '2026-12-31' })).toEqual(['update: completed_at is timestamptz and got "2026-12-31"']);
  });
});

// ---------------------------------------------------------------------------------------------
// The writes the real code sends
// ---------------------------------------------------------------------------------------------

describe('every write the running code sends', () => {
  const OFFER_ID = '0ffe0000-0000-4000-a000-0000000000aa';
  const HOUR = 3_600_000;
  const SHOWN = {
    monthly: { amount: 999, currency: 'usd', trialDays: 7 },
    annual: { amount: 3999, currency: 'usd', trialDays: 7 },
    annual_save: { amount: 2999, currency: 'usd', trialDays: 3 },
    lifetime: { amount: 17999, currency: 'usd', trialDays: 0 },
  } as const;

  let db: LedgerDb;
  let stripe: ReturnType<typeof fakeStripe>;
  let createPreview: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_x');
    vi.stubEnv('STRIPE_TRIAL_DAYS', '7');
    vi.stubEnv('STRIPE_COUPON_LAUNCH', '');
    stubPriceEnv();
    db = new LedgerDb();
    db.seed('profiles', [
      { id: TEST_USER, email: 'person@example.test', subscription_tier: 'free', subscription_platform: null, subscription_product_id: null, stripe_customer_id: null, trial_started_at: null, timezone: 'America/New_York', is_admin: false, metadata: {} },
    ]);
    db.seed('remote_config_defaults', [...EXIT_SAVE_ON, rcDefault('web_checkout_terms_consent', 'on'), rcDefault('web_funnel', 'on')]);
    db.seed('conversion_offers', [
      { id: OFFER_ID, user_id: TEST_USER, kind: 'trial_comeback', anchor_at: new Date(Date.now() - 72 * HOUR).toISOString(), status: 'open', expires_at: new Date(Date.now() + 47 * HOUR).toISOString(), lockout_until: null, deadline_shown_at: null },
    ]);
    mocks.db = db;
    mocks.user = { id: TEST_USER, email: 'person@example.test' };
    vi.mocked(createAdminSupabase).mockReset().mockReturnValue(db as never);

    stripe = fakeStripe();
    let created = 0;
    stripe.client.checkout.sessions.create.mockImplementation((async () => ({ id: `cs_test_schema_${++created}`, url: 'https://checkout.stripe.test/s' })) as never);
    createPreview = vi.fn(async () => ({ amount_due: 3999, currency: 'usd', next_payment_attempt: 1_799_334_120, period_end: 1_799_334_120 }));
    Object.assign(stripe.client.checkout.sessions, { expire: vi.fn(async (id: string) => ({ id, status: 'expired' })) });
    Object.assign(stripe.client, { invoices: { createPreview } });
    setStripeClientForTest(stripe.client);
    resetWebPriceCache();
    resetRemoteConfigCache();
    resetCheckoutLedgerLog();
    vi.spyOn(EntitlementService, 'areSubscriptionsEnabled').mockResolvedValue(true);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    setStripeClientForTest(null);
    resetWebPriceCache();
    resetRemoteConfigCache();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  const post = (body: Record<string, unknown>) =>
    checkout(
      new NextRequest('https://fitcircle.ai/api/billing/checkout', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'https://fitcircle.ai', 'x-client-timezone': 'America/New_York', 'x-vercel-ip-country': 'US' },
        body: JSON.stringify(body),
      })
    );

  const ledgerWrites = (): WriteRecord[] => db.writesTo(LEDGER);
  const problemsOfAll = (): string[] =>
    ledgerWrites().flatMap((w) => {
      if (w.op !== 'insert' && w.op !== 'update') return [`${w.op} is not a write the ledger makes`];
      const op = w.op;
      return w.rows.flatMap((r) => problemsOf(op, r));
    });

  /** The completed session Stripe would report for a ledger row. */
  const sessionFor = (row: LedgerRow, over: Record<string, unknown> = {}) =>
    ({
      id: row.stripe_session_id,
      mode: row.plan === 'lifetime' ? 'payment' : 'subscription',
      status: 'complete',
      payment_status: row.trial_days > 0 ? 'no_payment_required' : 'paid',
      amount_total: row.trial_days > 0 ? 0 : row.unit_amount,
      currency: row.currency,
      subscription: row.plan === 'lifetime' ? null : `sub_${row.stripe_session_id}`,
      consent: { promotions: null, terms_of_service: 'accepted' },
      ...over,
    }) as never;

  it('checkout for every flow, then the webhook for every outcome', async () => {
    // upgrade (three plans), funnel, comeback, keep_pro: each inserts one row.
    expect((await post({ plan: 'monthly', expect: SHOWN.monthly })).status).toBe(200);
    expect((await post({ plan: 'annual', expect: SHOWN.annual })).status).toBe(200);
    expect((await post({ plan: 'lifetime', expect: SHOWN.lifetime })).status).toBe(200);
    expect((await post({ plan: 'annual', expect: SHOWN.annual, returnTo: 'funnel' })).status).toBe(200);
    expect((await post({ plan: 'annual_save', expect: SHOWN.annual_save, offerId: OFFER_ID })).status).toBe(200);
    Object.assign(db.getRows('profiles')[0], { subscription_tier: 'premium', subscription_platform: 'promotional', subscription_product_id: 'rewarded_pass' });
    expect((await post({ plan: 'annual', expect: SHOWN.annual })).status).toBe(200);
    // A person without a trial, so a row with trial_days 0 on a subscription exists too.
    Object.assign(db.getRows('profiles')[0], { subscription_tier: 'free', subscription_platform: null, subscription_product_id: null, trial_started_at: '2026-10-01T00:00:00Z' });
    expect((await post({ plan: 'monthly', expect: { ...SHOWN.monthly, trialDays: 0 }, returnTo: 'funnel' })).status).toBe(200);

    const inserted = db.ledgerRows() as unknown as LedgerRow[];
    expect(inserted.map((r) => `${r.flow}/${r.plan}/${r.trial_days}`)).toEqual(['upgrade/monthly/7', 'upgrade/annual/7', 'upgrade/lifetime/0', 'funnel/annual/7', 'comeback/annual_save/3', 'keep_pro/annual/7', 'funnel/monthly/0']);
    expect(ledgerWrites().map((w) => w.op)).toEqual(Array(7).fill('insert'));
    // Consent was on for all of them: the sentence sent to Stripe is on the row.
    expect(inserted.every((r) => r.terms_consent_required === true && typeof r.terms_consent_text === 'string')).toBe(true);
    expect(inserted[4].offer_id).toBe(OFFER_ID);

    // The webhook: a trial with a preview, a discounted preview, a lifetime payment, a row whose
    // preview fails, a charged subscription, and a session Stripe expired.
    const reports = [];
    reports.push(await runCheckoutCompletedFollowers({ session: sessionFor(inserted[0]), appUserId: TEST_USER, eventCreated: 1_798_729_320 }));
    createPreview.mockResolvedValueOnce({ amount_due: 1999, currency: 'usd', next_payment_attempt: 1_799_334_120, period_end: 1_799_334_120 });
    reports.push(await runCheckoutCompletedFollowers({ session: sessionFor(inserted[1], { consent: null }), appUserId: TEST_USER, eventCreated: 1_798_729_320 }));
    reports.push(await runCheckoutCompletedFollowers({ session: sessionFor(inserted[2]), appUserId: TEST_USER, eventCreated: 1_798_729_320 }));
    createPreview.mockRejectedValueOnce(new Error('stripe unreachable'));
    reports.push(await runCheckoutCompletedFollowers({ session: sessionFor(inserted[3]), appUserId: TEST_USER, eventCreated: 1_798_729_320 }));
    reports.push(await runCheckoutCompletedFollowers({ session: sessionFor(inserted[6]), appUserId: TEST_USER, eventCreated: 1_798_729_320 }));
    // A second delivery of the fourth session stores the charge the first could not read.
    reports.push(await runCheckoutCompletedFollowers({ session: sessionFor(inserted[3]), appUserId: TEST_USER, eventCreated: 1_798_729_320 }));
    await runCheckoutExpiredFollower({ id: inserted[5].stripe_session_id });

    expect(reports.map((r) => `${r.ledger}/${r.firstCharge}`)).toEqual(['moved/stored', 'moved/stored', 'moved/stored', 'moved/error', 'moved/stored', 'already/stored']);
    expect((db.ledgerRows() as unknown as LedgerRow[]).map((r) => r.status)).toEqual(['completed', 'completed', 'completed', 'completed', 'expired', 'completed', 'completed'].map((s, i) => (i === 4 ? 'created' : i === 5 ? 'expired' : s)));

    // 7 inserts; 5 completions; 5 first charges; 1 expiry.
    expect(ledgerWrites().filter((w) => w.op === 'insert')).toHaveLength(7);
    expect(ledgerWrites().filter((w) => w.op === 'update')).toHaveLength(11);
    expect(problemsOfAll()).toEqual([]);

    // Every column the webhook owns was written at least once with a value, so each was type-checked.
    const updatedKeys = new Set(ledgerWrites().filter((w) => w.op === 'update').flatMap((w) => Object.entries(w.rows[0]).filter(([, v]) => v !== null).map(([k]) => k)));
    expect([...updatedKeys].sort()).toEqual(['completed_at', 'first_amount', 'first_charge_at', 'status', 'stripe_subscription_id', 'terms_consent_accepted', 'trial_ends_at']);
    // And every column an insert may send was sent with a value at least once.
    const insertedKeys = new Set(ledgerWrites().filter((w) => w.op === 'insert').flatMap((w) => Object.entries(w.rows[0]).filter(([, v]) => v !== null).map(([k]) => k)));
    expect([...insertedKeys].sort()).toEqual(
      ['annual_amount_at_checkout', 'currency', 'disclosure_text', 'disclosure_version', 'flow', 'offer_id', 'plan', 'price_id', 'promotion_codes_allowed', 'quoted_first_amount', 'stripe_session_id', 'terms_consent_required', 'terms_consent_text', 'trial_days', 'unit_amount', 'user_id'].sort()
    );
    // Between them the two cover the whole table except the two columns Postgres fills.
    expect([...new Set([...updatedKeys, ...insertedKeys, 'id', 'created_at'])].sort()).toEqual([...COLUMNS].sort());
  });

  it('CheckoutLedger called directly: the same payloads', async () => {
    db.seed(LEDGER, [ledgerRow({ stripe_session_id: 'cs_test_schema_direct', terms_consent_required: true, terms_consent_text: 'sentence' })]);
    await CheckoutLedger.complete({ stripeSessionId: 'cs_test_schema_direct', completedAt: new Date('2026-12-31T15:02:00Z'), subscriptionId: 'sub_test_schema_direct', consentAccepted: false });
    await CheckoutLedger.recordFirstCharge('cs_test_schema_direct', { amount: 3999, at: new Date('2027-01-07T15:02:00Z') });
    await CheckoutLedger.markExpired('cs_test_schema_direct');
    expect(ledgerWrites().map((w) => w.op)).toEqual(['update', 'update', 'update']);
    expect(problemsOfAll()).toEqual([]);
    // A completed row is not expired by a late event.
    expect(db.ledgerRows()[0]).toMatchObject({ status: 'completed', terms_consent_accepted: false, first_amount: 3999 });
  });
});
