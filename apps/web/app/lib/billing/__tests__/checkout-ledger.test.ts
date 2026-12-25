/**
 * The web checkout ledger (lib/billing/checkout-ledger.ts; docs/CONVERSION_SPRINT_SPEC.md §5.6, §9.2).
 * Amounts are test inputs (minor units), never store prices.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LEDGER, LEDGER_USER, LedgerDb, OTHER_LEDGER_USER, ledgerRow } from '@/api/billing/checkout/__tests__/ledger-db';
import { createAdminSupabase } from '@/lib/supabase-admin';

import {
  CHECKOUT_FLOWS,
  CheckoutLedger,
  LEDGER_STATUSES,
  type LedgerRow,
  type LedgerSessionInput,
  amountsWereFixed,
  chargeFacts,
  intervalOfPlan,
  isMissingLedger,
  ledgerCompletionPatch,
  ledgerExpiryPatch,
  ledgerFirstChargePatch,
  ledgerInsertRow,
  resetCheckoutLedgerLog,
} from '../checkout-ledger';

vi.mock('@/lib/supabase-admin', () => ({ createAdminSupabase: vi.fn() }));

const DAY = 86_400_000;
const COMPLETED_AT = new Date('2026-12-31T15:02:00.000Z');

const input = (over: Partial<LedgerSessionInput> = {}): LedgerSessionInput => ({
  userId: LEDGER_USER,
  stripeSessionId: 'cs_test_a',
  flow: 'funnel',
  plan: 'annual',
  offerId: null,
  priceId: 'price_test_annual',
  currency: 'USD',
  unitAmount: 3999,
  quotedFirstAmount: 3999,
  annualAmountAtCheckout: 3999,
  trialDays: 7,
  disclosureVersion: 'web-checkout-1:full',
  disclosureText: 'the disclosure as sent',
  promotionCodesAllowed: false,
  termsConsentRequired: true,
  termsConsentText: 'I agree to the terms and to this subscription: the disclosure as sent',
  ...over,
});

const row = (over: Record<string, unknown> = {}): LedgerRow => ledgerRow(over) as unknown as LedgerRow;

let db: LedgerDb;
let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  db = new LedgerDb();
  vi.mocked(createAdminSupabase).mockReturnValue(db as unknown as ReturnType<typeof createAdminSupabase>);
  resetCheckoutLedgerLog();
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('constants match the CHECK lists of migration 154', () => {
  it('flows and statuses', () => {
    expect([...CHECKOUT_FLOWS]).toEqual(['upgrade', 'funnel', 'comeback', 'keep_pro']);
    expect([...LEDGER_STATUSES]).toEqual(['created', 'completed', 'expired']);
  });
});

describe('ledgerInsertRow', () => {
  it('is what checkout knew when Stripe created the session, word for word', () => {
    expect(ledgerInsertRow(input({ offerId: '0ffe0000-0000-4000-a000-000000000001', flow: 'comeback', plan: 'annual_save' }))).toEqual({
      user_id: LEDGER_USER,
      stripe_session_id: 'cs_test_a',
      flow: 'comeback',
      plan: 'annual_save',
      offer_id: '0ffe0000-0000-4000-a000-000000000001',
      price_id: 'price_test_annual',
      currency: 'usd',
      unit_amount: 3999,
      quoted_first_amount: 3999,
      annual_amount_at_checkout: 3999,
      trial_days: 7,
      disclosure_version: 'web-checkout-1:full',
      disclosure_text: 'the disclosure as sent',
      promotion_codes_allowed: false,
      terms_consent_required: true,
      terms_consent_text: 'I agree to the terms and to this subscription: the disclosure as sent',
    });
  });

  it('stores no consent text when the checkbox was not required', () => {
    const out = ledgerInsertRow(input({ termsConsentRequired: false, termsConsentText: 'never sent' }));
    expect(out.terms_consent_required).toBe(false);
    expect(out.terms_consent_text).toBeNull();
  });

  it('never sets the outcome columns', () => {
    const keys = Object.keys(ledgerInsertRow(input()));
    for (const k of ['status', 'completed_at', 'stripe_subscription_id', 'trial_ends_at', 'first_amount', 'first_charge_at', 'terms_consent_accepted']) {
      expect(keys).not.toContain(k);
    }
  });
});

describe('CheckoutLedger.record', () => {
  it('writes one created row', async () => {
    expect(await CheckoutLedger.record(input())).toEqual({ ok: true });
    expect(db.ledgerRows()).toHaveLength(1);
    expect(db.ledgerRows()[0]).toMatchObject({ stripe_session_id: 'cs_test_a', status: 'created', user_id: LEDGER_USER, terms_consent_required: true });
  });

  it('reports a failed insert and never throws', async () => {
    db.failOn(LEDGER, 'insert', { code: '23503', message: 'insert or update violates foreign key constraint' });
    expect(await CheckoutLedger.record(input())).toEqual({ ok: false, reason: 'error', message: 'insert or update violates foreign key constraint' });
    vi.mocked(createAdminSupabase).mockImplementation(() => {
      throw new Error('no service key');
    });
    expect(await CheckoutLedger.record(input())).toEqual({ ok: false, reason: 'error', message: 'no service key' });
  });

  it('a second row for the same Stripe session is refused by the unique key', async () => {
    await CheckoutLedger.record(input());
    const second = await CheckoutLedger.record(input());
    expect(second.ok).toBe(false);
    expect(db.ledgerRows()).toHaveLength(1);
  });

  it('migration 154 not applied: missing_table, logged once per process', async () => {
    db.dropTable(LEDGER);
    expect(await CheckoutLedger.record(input())).toMatchObject({ ok: false, reason: 'missing_table' });
    expect(await CheckoutLedger.record(input({ stripeSessionId: 'cs_test_b' }))).toMatchObject({ ok: false, reason: 'missing_table' });
    expect(warn.mock.calls.filter((c) => String(c[0]).includes('migration 154'))).toHaveLength(1);
  });
});

describe('isMissingLedger', () => {
  it('knows the Postgres and the PostgREST answer for a missing table, and nothing else', () => {
    expect(isMissingLedger({ code: '42P01', message: 'x' })).toBe(true);
    expect(isMissingLedger({ code: 'PGRST205', message: 'x' })).toBe(true);
    expect(isMissingLedger({ message: 'relation "public.web_checkout_sessions" does not exist' })).toBe(true);
    expect(isMissingLedger({ message: "Could not find the table 'public.web_checkout_sessions' in the schema cache" })).toBe(true);
    expect(isMissingLedger({ code: '23505', message: 'duplicate key value' })).toBe(false);
    expect(isMissingLedger({ code: '42703', message: 'column "x" does not exist' })).toBe(false);
    expect(isMissingLedger(null)).toBe(false);
    expect(isMissingLedger('relation does not exist')).toBe(false);
  });
});

describe('CheckoutLedger.complete: the conditional update created to completed', () => {
  const complete = (over: Partial<Parameters<typeof CheckoutLedger.complete>[0]> = {}) =>
    CheckoutLedger.complete({ stripeSessionId: 'cs_test_a', completedAt: COMPLETED_AT, subscriptionId: 'sub_test_1', consentAccepted: true, ...over });

  it('moves a created row and stamps the outcome', async () => {
    await CheckoutLedger.record(input());
    const out = await complete();
    expect(out.state).toBe('moved');
    expect(out.row).toMatchObject({
      status: 'completed',
      completed_at: COMPLETED_AT.toISOString(),
      stripe_subscription_id: 'sub_test_1',
      trial_ends_at: new Date(COMPLETED_AT.getTime() + 7 * DAY).toISOString(),
      terms_consent_accepted: true,
    });
    expect(db.ledgerRows()[0]).toMatchObject({ status: 'completed', terms_consent_accepted: true });
  });

  it('only the first of several calls moves the row', async () => {
    await CheckoutLedger.record(input());
    const first = await complete();
    const second = await complete({ completedAt: new Date(COMPLETED_AT.getTime() + 60_000), subscriptionId: 'sub_other' });
    const third = await complete();
    expect([first.state, second.state, third.state]).toEqual(['moved', 'already', 'already']);
    // The later calls changed nothing.
    expect(db.ledgerRows()[0]).toMatchObject({ completed_at: COMPLETED_AT.toISOString(), stripe_subscription_id: 'sub_test_1' });
    expect(db.writesTo(LEDGER, 'update')).toHaveLength(1);
  });

  it('a delivery that loses the race between its read and its update does not move the row', async () => {
    await CheckoutLedger.record(input());
    const from = db.from.bind(db);
    let calls = 0;
    vi.spyOn(db, 'from').mockImplementation((table: string) => {
      calls += 1;
      // Read (1) saw `created`; another delivery completes the row before this update (2) runs.
      if (calls === 2) Object.assign(db.ledgerRows()[0], { status: 'completed', completed_at: '2026-12-31T15:01:59.000Z' });
      return from(table);
    });
    const out = await complete();
    expect(out.state).toBe('already');
    expect(out.row).toMatchObject({ status: 'completed', completed_at: '2026-12-31T15:01:59.000Z' });
  });

  it('the consent answer is recorded as given, and stays null when the checkbox was not required', async () => {
    await CheckoutLedger.record(input());
    expect((await complete({ consentAccepted: false })).row?.terms_consent_accepted).toBe(false);

    await CheckoutLedger.record(input({ stripeSessionId: 'cs_test_b', termsConsentRequired: false, termsConsentText: null }));
    expect((await complete({ stripeSessionId: 'cs_test_b', consentAccepted: true })).row?.terms_consent_accepted).toBeNull();
  });

  it('no trial: no trial end; a one-time payment: no subscription id', async () => {
    await CheckoutLedger.record(input({ plan: 'lifetime', trialDays: 0 }));
    const out = await complete({ subscriptionId: null });
    expect(out.row).toMatchObject({ status: 'completed', trial_ends_at: null, stripe_subscription_id: null });
  });

  it('an expired row is not completed', async () => {
    db.seed(LEDGER, [ledgerRow({ stripe_session_id: 'cs_test_a', status: 'expired' })]);
    const out = await complete();
    expect(out.state).toBe('already');
    expect(db.ledgerRows()[0].status).toBe('expired');
    expect(db.writesTo(LEDGER, 'update')).toHaveLength(0);
  });

  it('no row, and no table', async () => {
    expect(await complete()).toEqual({ state: 'no_row', row: null });
    db.dropTable(LEDGER);
    expect(await complete()).toEqual({ state: 'missing_table', row: null });
    expect(warn.mock.calls.filter((c) => String(c[0]).includes('migration 154'))).toHaveLength(1);
  });

  it('a failed read or a failed update throws, so the caller can log it', async () => {
    await CheckoutLedger.record(input());
    db.failOnce(LEDGER, 'select');
    await expect(complete()).rejects.toThrow(/row read failed/);
    db.failOnce(LEDGER, 'update');
    await expect(complete()).rejects.toThrow(/completion failed/);
    expect(db.ledgerRows()[0].status).toBe('created');
  });
});

describe('the patches', () => {
  it('completion', () => {
    expect(ledgerCompletionPatch({ trial_days: 3, terms_consent_required: true }, { completedAt: COMPLETED_AT, subscriptionId: 'sub_x', consentAccepted: false })).toEqual({
      status: 'completed',
      completed_at: COMPLETED_AT.toISOString(),
      stripe_subscription_id: 'sub_x',
      trial_ends_at: new Date(COMPLETED_AT.getTime() + 3 * DAY).toISOString(),
      terms_consent_accepted: false,
    });
  });

  it('first charge and expiry', () => {
    expect(ledgerFirstChargePatch({ amount: 3999, at: COMPLETED_AT })).toEqual({ first_amount: 3999, first_charge_at: COMPLETED_AT.toISOString() });
    expect(ledgerExpiryPatch()).toEqual({ status: 'expired' });
  });
});

describe('CheckoutLedger.recordFirstCharge', () => {
  it('stores the amount and the date on a completed row only', async () => {
    db.seed(LEDGER, [ledgerRow({ stripe_session_id: 'cs_done', status: 'completed' }), ledgerRow({ stripe_session_id: 'cs_open', status: 'created' })]);
    const at = new Date('2027-01-07T15:02:00.000Z');
    expect(await CheckoutLedger.recordFirstCharge('cs_done', { amount: 3999, at })).toMatchObject({ first_amount: 3999, first_charge_at: at.toISOString() });
    expect(await CheckoutLedger.recordFirstCharge('cs_open', { amount: 3999, at })).toBeNull();
    expect(db.ledgerRows().find((r) => r.stripe_session_id === 'cs_open')).toMatchObject({ first_amount: null, first_charge_at: null });
  });

  it('refuses a value that is not an amount and a date, and throws on a failed write', async () => {
    db.seed(LEDGER, [ledgerRow({ stripe_session_id: 'cs_done', status: 'completed' })]);
    await expect(CheckoutLedger.recordFirstCharge('cs_done', { amount: 39.99, at: new Date() })).rejects.toThrow(/first charge failed/);
    await expect(CheckoutLedger.recordFirstCharge('cs_done', { amount: 3999, at: new Date('nope') })).rejects.toThrow(/first charge failed/);
    db.failOnce(LEDGER, 'update');
    await expect(CheckoutLedger.recordFirstCharge('cs_done', { amount: 3999, at: new Date() })).rejects.toThrow(/first charge failed/);
    expect(db.ledgerRows()[0].first_amount).toBeNull();
  });
});

describe('CheckoutLedger.markExpired', () => {
  it('created to expired, and nothing else', async () => {
    db.seed(LEDGER, [ledgerRow({ stripe_session_id: 'cs_open', status: 'created' }), ledgerRow({ stripe_session_id: 'cs_done', status: 'completed' })]);
    expect(await CheckoutLedger.markExpired('cs_open')).toBe(true);
    expect(await CheckoutLedger.markExpired('cs_open')).toBe(false);
    expect(await CheckoutLedger.markExpired('cs_done')).toBe(false);
    expect(await CheckoutLedger.markExpired('cs_unknown')).toBe(false);
    expect(db.ledgerRows().map((r) => r.status)).toEqual(['expired', 'completed']);
  });

  it('no table: false; a failed write throws', async () => {
    db.seed(LEDGER, [ledgerRow({ stripe_session_id: 'cs_open' })]);
    db.failOnce(LEDGER, 'update');
    await expect(CheckoutLedger.markExpired('cs_open')).rejects.toThrow(/expiry failed/);
    db.dropTable(LEDGER);
    expect(await CheckoutLedger.markExpired('cs_open')).toBe(false);
  });
});

describe('reads', () => {
  it('ownSession returns the caller’s row only', async () => {
    db.seed(LEDGER, [ledgerRow({ stripe_session_id: 'cs_mine' }), ledgerRow({ stripe_session_id: 'cs_theirs', user_id: OTHER_LEDGER_USER })]);
    expect((await CheckoutLedger.ownSession(LEDGER_USER, 'cs_mine'))?.stripe_session_id).toBe('cs_mine');
    expect(await CheckoutLedger.ownSession(LEDGER_USER, 'cs_theirs')).toBeNull();
    expect(await CheckoutLedger.ownSession(LEDGER_USER, 'cs_unknown')).toBeNull();
  });

  it('ownSession: no table reads as no row; another failure throws', async () => {
    db.failOnce(LEDGER, 'select');
    await expect(CheckoutLedger.ownSession(LEDGER_USER, 'cs_mine')).rejects.toThrow(/session read failed/);
    db.dropTable(LEDGER);
    expect(await CheckoutLedger.ownSession(LEDGER_USER, 'cs_mine')).toBeNull();
  });

  it('latestCompleted: the newest completed row since the given time', async () => {
    const since = new Date('2026-12-30T15:00:00.000Z');
    db.seed(LEDGER, [
      ledgerRow({ stripe_session_id: 'cs_old', status: 'completed', completed_at: '2026-12-29T10:00:00.000Z' }),
      ledgerRow({ stripe_session_id: 'cs_first', status: 'completed', completed_at: '2026-12-31T10:00:00.000Z' }),
      ledgerRow({ stripe_session_id: 'cs_newest', status: 'completed', completed_at: '2026-12-31T14:00:00.000Z' }),
      ledgerRow({ stripe_session_id: 'cs_open', status: 'created' }),
      ledgerRow({ stripe_session_id: 'cs_theirs', status: 'completed', completed_at: '2026-12-31T14:30:00.000Z', user_id: OTHER_LEDGER_USER }),
    ]);
    expect((await CheckoutLedger.latestCompleted(LEDGER_USER, since))?.stripe_session_id).toBe('cs_newest');
    expect(await CheckoutLedger.latestCompleted(LEDGER_USER, new Date('2026-12-31T14:00:00.001Z'))).toBeNull();
    db.failOnce(LEDGER, 'select');
    await expect(CheckoutLedger.latestCompleted(LEDGER_USER, since)).rejects.toThrow(/latest session read failed/);
    db.dropTable(LEDGER);
    expect(await CheckoutLedger.latestCompleted(LEDGER_USER, since)).toBeNull();
  });

  it('trialRowFor: the completed row whose trial ends when the profile’s does (within a day)', async () => {
    db.seed(LEDGER, [
      ledgerRow({ stripe_session_id: 'cs_earlier', status: 'completed', trial_ends_at: '2026-11-07T15:00:00.000Z', created_at: '2026-10-31T15:00:00.000Z' }),
      ledgerRow({ stripe_session_id: 'cs_trial', status: 'completed', trial_ends_at: '2027-01-07T15:02:00.000Z', created_at: '2026-12-31T15:00:00.000Z' }),
      ledgerRow({ stripe_session_id: 'cs_open', status: 'created', trial_ends_at: '2027-01-07T15:02:00.000Z' }),
      ledgerRow({ stripe_session_id: 'cs_no_trial', status: 'completed', trial_ends_at: null, trial_days: 0 }),
    ]);
    expect((await CheckoutLedger.trialRowFor(LEDGER_USER, '2027-01-07T15:02:07.000Z'))?.stripe_session_id).toBe('cs_trial');
    expect((await CheckoutLedger.trialRowFor(LEDGER_USER, '2026-11-07T20:00:00.000Z'))?.stripe_session_id).toBe('cs_earlier');
    expect(await CheckoutLedger.trialRowFor(LEDGER_USER, '2027-02-07T15:00:00.000Z')).toBeNull();
    expect(await CheckoutLedger.trialRowFor(OTHER_LEDGER_USER, '2027-01-07T15:02:07.000Z')).toBeNull();
    expect(await CheckoutLedger.trialRowFor(LEDGER_USER, 'not a date')).toBeNull();
  });

  it('trialRowFor never throws: a failed read and a missing table read as no row', async () => {
    db.seed(LEDGER, [ledgerRow({ status: 'completed', trial_ends_at: '2027-01-07T15:02:00.000Z' })]);
    db.failOnce(LEDGER, 'select');
    expect(await CheckoutLedger.trialRowFor(LEDGER_USER, '2027-01-07T15:02:00.000Z')).toBeNull();
    db.dropTable(LEDGER);
    expect(await CheckoutLedger.trialRowFor(LEDGER_USER, '2027-01-07T15:02:00.000Z')).toBeNull();
    vi.mocked(createAdminSupabase).mockImplementation(() => {
      throw new Error('no service key');
    });
    expect(await CheckoutLedger.trialRowFor(LEDGER_USER, '2027-01-07T15:02:00.000Z')).toBeNull();
  });
});

describe('intervalOfPlan and amountsWereFixed', () => {
  it('plans', () => {
    expect(intervalOfPlan('monthly')).toBe('month');
    expect(intervalOfPlan('annual')).toBe('year');
    expect(intervalOfPlan('annual_save')).toBe('year');
    expect(intervalOfPlan('lifetime')).toBeNull();
    expect(intervalOfPlan('something else')).toBeNull();
    expect(intervalOfPlan(null)).toBeNull();
  });

  it('amounts are fixed only without promotion codes and with the amount-stating disclosure', () => {
    expect(amountsWereFixed({ promotion_codes_allowed: false, disclosure_version: 'web-checkout-1:full' })).toBe(true);
    expect(amountsWereFixed({ promotion_codes_allowed: true, disclosure_version: 'web-checkout-1:full' })).toBe(false);
    expect(amountsWereFixed({ promotion_codes_allowed: false, disclosure_version: 'web-checkout-1:amount_free' })).toBe(false);
    expect(amountsWereFixed({ promotion_codes_allowed: false, disclosure_version: 'web-checkout-1:launch_discount' })).toBe(false);
    expect(amountsWereFixed({ promotion_codes_allowed: false, disclosure_version: 'unknown' })).toBe(false);
  });
});

describe('chargeFacts: what may be said about the charges of a completed session', () => {
  const TRIAL_END = '2027-01-07T15:02:00.000Z';
  const done = (over: Record<string, unknown> = {}) =>
    row({ status: 'completed', completed_at: COMPLETED_AT.toISOString(), trial_ends_at: TRIAL_END, stripe_subscription_id: 'sub_test_1', ...over });

  it('trial, with the stored invoice preview', () => {
    expect(chargeFacts(done({ first_amount: 3999, first_charge_at: '2027-01-07T15:02:05.000Z' }))).toEqual({
      plan: 'annual',
      interval: 'year',
      currency: 'usd',
      trial: true,
      trialEndsAt: TRIAL_END,
      firstAmount: 3999,
      firstChargeAt: '2027-01-07T15:02:05.000Z',
      renewAmount: 3999,
    });
  });

  it('trial, preview not stored, no promotion codes: the quoted amount at the trial end', () => {
    expect(chargeFacts(done())).toEqual({
      plan: 'annual',
      interval: 'year',
      currency: 'usd',
      trial: true,
      trialEndsAt: TRIAL_END,
      firstAmount: 3999,
      firstChargeAt: TRIAL_END,
      renewAmount: 3999,
    });
  });

  it('trial, preview not stored, promotion codes allowed: no amount, no date, no renewal amount', () => {
    const facts = chargeFacts(done({ plan: 'monthly', unit_amount: 999, quoted_first_amount: 999, promotion_codes_allowed: true, disclosure_version: 'web-checkout-1:amount_free' }));
    expect(facts).toEqual({ plan: 'monthly', interval: 'month', currency: 'usd', trial: true, trialEndsAt: TRIAL_END });
    expect(facts).not.toHaveProperty('firstAmount');
    expect(facts).not.toHaveProperty('firstChargeAt');
    expect(facts).not.toHaveProperty('renewAmount');
  });

  it('a coupon was attached (not the amount-stating form): the quote is not used either', () => {
    const facts = chargeFacts(done({ disclosure_version: 'web-checkout-1:amount_free', promotion_codes_allowed: false }));
    expect(facts).not.toHaveProperty('firstAmount');
    expect(facts).not.toHaveProperty('renewAmount');
  });

  it('a discounted first charge: the stored amount is reported, and no renewal amount is claimed', () => {
    const facts = chargeFacts(done({ first_amount: 2999, first_charge_at: TRIAL_END, promotion_codes_allowed: true, disclosure_version: 'web-checkout-1:amount_free' }));
    expect(facts.firstAmount).toBe(2999);
    expect(facts).not.toHaveProperty('renewAmount');
  });

  it('a stored first charge equal to the Price amount gives the renewal amount, even where codes were allowed', () => {
    const facts = chargeFacts(done({ first_amount: 3999, first_charge_at: TRIAL_END, promotion_codes_allowed: true, disclosure_version: 'web-checkout-1:amount_free' }));
    expect(facts).toMatchObject({ firstAmount: 3999, renewAmount: 3999 });
  });

  it('no trial: charged at completion', () => {
    const paid = chargeFacts(done({ trial_days: 0, trial_ends_at: null, first_amount: 3999, first_charge_at: COMPLETED_AT.toISOString() }));
    expect(paid).toEqual({ plan: 'annual', interval: 'year', currency: 'usd', trial: false, firstAmount: 3999, firstChargeAt: COMPLETED_AT.toISOString(), renewAmount: 3999 });
    // No stored charge (a payment that has not settled): nothing is stated as charged.
    const quoted = chargeFacts(done({ trial_days: 0, trial_ends_at: null }));
    expect(quoted).toMatchObject({ trial: false });
    expect(quoted).not.toHaveProperty('firstAmount');
    expect(quoted).not.toHaveProperty('firstChargeAt');
    expect(quoted).not.toHaveProperty('trialEndsAt');
  });

  it('a one-time payment never has a renewal amount', () => {
    const facts = chargeFacts(done({ plan: 'lifetime', trial_days: 0, trial_ends_at: null, unit_amount: 17999, quoted_first_amount: 17999, first_amount: 17999, first_charge_at: COMPLETED_AT.toISOString() }));
    expect(facts).toEqual({ plan: 'lifetime', interval: null, currency: 'usd', trial: false, firstAmount: 17999, firstChargeAt: COMPLETED_AT.toISOString() });
  });

  it('a stored amount without a stored date (or the reverse) is not half-used', () => {
    const facts = chargeFacts(done({ first_amount: 2999, first_charge_at: null, promotion_codes_allowed: true, disclosure_version: 'web-checkout-1:amount_free' }));
    expect(facts).not.toHaveProperty('firstAmount');
    expect(facts).not.toHaveProperty('firstChargeAt');
    // The stored amount still shows the first charge was reduced: no renewal amount.
    expect(facts).not.toHaveProperty('renewAmount');
  });

  it('a unit amount never stands in for an unknown first charge', () => {
    const facts = chargeFacts(done({ unit_amount: 3999, quoted_first_amount: 3999, promotion_codes_allowed: true, disclosure_version: 'web-checkout-1:amount_free' }));
    expect(JSON.stringify(facts)).not.toContain('3999');
  });
});
