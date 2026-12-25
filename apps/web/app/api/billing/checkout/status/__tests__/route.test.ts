/**
 * GET /api/billing/checkout/status (docs/CONVERSION_SPRINT_SPEC.md §5.6): what became of a web
 * checkout, read from the caller's own ledger row and, for a row still `created`, from Stripe.
 *
 * The states are strict: `trial_started` / `active` only for a completed ledger row; `failed` only
 * when Stripe says the session expired, or completed unpaid with no subscription; `processing` for
 * everything else. Amounts are test inputs (minor units). Stripe and the database are fakes.
 */
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetCheckoutLedgerLog } from '@/lib/billing/checkout-ledger';
import { setStripeClientForTest } from '@/lib/billing/stripe-client';
import { createAdminSupabase } from '@/lib/supabase-admin';

import { LEDGER, LEDGER_USER, LedgerDb, OTHER_LEDGER_USER, ledgerRow } from '../../__tests__/ledger-db';
import { GET } from '../route';

const mocks = vi.hoisted(() => ({ user: null as { id: string } | null }));

vi.mock('@/lib/supabase-admin', () => ({ createAdminSupabase: vi.fn() }));
vi.mock('@/lib/supabase-server', () => ({
  createServerSupabase: async () => ({ auth: { getUser: async () => ({ data: { user: mocks.user } }) } }),
}));

const SESSION = 'cs_test_status_0001';
const COMPLETED_AT = '2026-12-31T15:02:00.000Z';
const TRIAL_END = '2027-01-07T15:02:00.000Z';
const HOUR = 3_600_000;

let db: LedgerDb;
let retrieve: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_x');
  db = new LedgerDb();
  vi.mocked(createAdminSupabase).mockReset().mockReturnValue(db as never);
  mocks.user = { id: LEDGER_USER };
  retrieve = vi.fn(async (id: string) => ({ id, status: 'open', payment_status: 'unpaid', subscription: null }));
  setStripeClientForTest({ checkout: { sessions: { retrieve } } });
  resetCheckoutLedgerLog();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  setStripeClientForTest(null);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const get = (query: string) => GET(new NextRequest(`https://fitcircle.ai/api/billing/checkout/status${query}`));
const forSession = (id: string = SESSION) => get(`?session_id=${id}`);

/** A completed annual trial row whose first charge the webhook stored from Stripe's invoice preview. */
const completedTrial = (over: Record<string, unknown> = {}) =>
  ledgerRow({
    stripe_session_id: SESSION,
    status: 'completed',
    completed_at: COMPLETED_AT,
    stripe_subscription_id: 'sub_test_1',
    trial_ends_at: TRIAL_END,
    first_amount: 3999,
    first_charge_at: TRIAL_END,
    ...over,
  });

async function expectBody(res: Response, status: number, body: unknown): Promise<void> {
  expect(res.status).toBe(status);
  expect(res.headers.get('cache-control')).toBe('no-store');
  expect(await res.json()).toEqual(body);
}

describe('who may ask, and for what', () => {
  it('401 when signed out; nothing is read', async () => {
    mocks.user = null;
    db.seed(LEDGER, [completedTrial()]);
    await expectBody(await forSession(), 401, { error: 'Not authenticated' });
    await expectBody(await get('?latest=1'), 401, { error: 'Not authenticated' });
    expect(db.reads).toEqual([]);
    expect(retrieve).not.toHaveBeenCalled();
  });

  it('400 without session_id or latest=1', async () => {
    for (const query of ['', '?latest=0', '?latest=true', '?session=cs_test_status_0001']) {
      const res = await get(query);
      expect(res.status).toBe(400);
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(await res.json()).toMatchObject({ error: 'INVALID_REQUEST' });
    }
  });

  it('400 for a value that is not a Checkout session id; neither the ledger nor Stripe is asked', async () => {
    for (const id of ['', 'abc', 'sub_test_1', 'cs_', 'cs_test_status_0001%27%20or%201=1', `cs_${'a'.repeat(300)}`]) {
      const res = await forSession(id);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: 'INVALID_REQUEST' });
    }
    expect(db.reads).toEqual([]);
    expect(retrieve).not.toHaveBeenCalled();
  });

  it("404 for a session with no ledger row, and for another person's session; Stripe is not asked", async () => {
    db.seed(LEDGER, [completedTrial({ user_id: OTHER_LEDGER_USER })]);
    await expectBody(await forSession(), 404, { error: 'SESSION_NOT_FOUND', message: 'No checkout was found for this account.' });
    await expectBody(await forSession('cs_test_unknown_0001'), 404, { error: 'SESSION_NOT_FOUND', message: 'No checkout was found for this account.' });
    expect(retrieve).not.toHaveBeenCalled();
  });

  it('404 while migration 154 is not applied (no ledger, so no row)', async () => {
    db.dropTable(LEDGER);
    await expectBody(await forSession(), 404, { error: 'SESSION_NOT_FOUND', message: 'No checkout was found for this account.' });
    await expectBody(await get('?latest=1'), 200, { state: 'none' });
  });

  it('500 when the ledger cannot be read', async () => {
    db.seed(LEDGER, [completedTrial()]);
    db.failOn(LEDGER, 'select');
    await expectBody(await forSession(), 500, { error: 'Could not read the checkout status' });
    await expectBody(await get('?latest=1'), 500, { error: 'Could not read the checkout status' });
  });
});

describe('a completed ledger row: trial_started or active', () => {
  it('trial_started, with the first charge the webhook stored (the example of the spec)', async () => {
    db.seed(LEDGER, [completedTrial()]);
    await expectBody(await forSession(), 200, {
      state: 'trial_started',
      plan: 'annual',
      interval: 'year',
      currency: 'usd',
      trialEndsAt: TRIAL_END,
      firstChargeAt: TRIAL_END,
      firstAmount: 3999,
      renewAmount: 3999,
    });
    expect(retrieve).not.toHaveBeenCalled();
  });

  it('the stored first charge wins over the quote (a discount applied at Stripe)', async () => {
    db.seed(LEDGER, [
      completedTrial({ plan: 'monthly', unit_amount: 999, quoted_first_amount: 999, first_amount: 499, first_charge_at: '2027-01-07T15:02:09.000Z', promotion_codes_allowed: true, disclosure_version: 'web-checkout-1:amount_free' }),
    ]);
    const body = await (await forSession()).json();
    expect(body).toEqual({ state: 'trial_started', plan: 'monthly', interval: 'month', currency: 'usd', trialEndsAt: TRIAL_END, firstChargeAt: '2027-01-07T15:02:09.000Z', firstAmount: 499 });
    // Nobody is told what a renewal costs when a discount may still apply.
    expect(body).not.toHaveProperty('renewAmount');
  });

  it('nothing stored, a session without promotion codes: the quoted amount and the trial end', async () => {
    db.seed(LEDGER, [completedTrial({ first_amount: null, first_charge_at: null })]);
    await expectBody(await forSession(), 200, {
      state: 'trial_started',
      plan: 'annual',
      interval: 'year',
      currency: 'usd',
      trialEndsAt: TRIAL_END,
      firstChargeAt: TRIAL_END,
      firstAmount: 3999,
      renewAmount: 3999,
    });
  });

  it('nothing stored, a session that accepted promotion codes: no amount, no charge date, no renewal amount', async () => {
    db.seed(LEDGER, [completedTrial({ first_amount: null, first_charge_at: null, promotion_codes_allowed: true, disclosure_version: 'web-checkout-1:amount_free' })]);
    const res = await forSession();
    const body = await res.json();
    expect(body).toEqual({ state: 'trial_started', plan: 'annual', interval: 'year', currency: 'usd', trialEndsAt: TRIAL_END });
    // The unit amount never stands in for the first charge.
    expect(JSON.stringify(body)).not.toContain('3999');
  });

  it('nothing stored, the launch coupon was attached: no amount either', async () => {
    db.seed(LEDGER, [completedTrial({ first_amount: null, first_charge_at: null, disclosure_version: 'web-checkout-1:launch_discount' })]);
    expect(await (await forSession()).json()).toEqual({ state: 'trial_started', plan: 'annual', interval: 'year', currency: 'usd', trialEndsAt: TRIAL_END });
  });

  it('active: a plan charged at checkout', async () => {
    db.seed(LEDGER, [completedTrial({ plan: 'annual_save', unit_amount: 2999, quoted_first_amount: 2999, trial_days: 0, trial_ends_at: null, first_amount: 2999, first_charge_at: COMPLETED_AT })]);
    await expectBody(await forSession(), 200, { state: 'active', plan: 'annual_save', interval: 'year', currency: 'usd', firstChargeAt: COMPLETED_AT, firstAmount: 2999, renewAmount: 2999 });
  });

  it('active: the single lifetime payment has no interval and no renewal amount', async () => {
    db.seed(LEDGER, [
      completedTrial({ plan: 'lifetime', unit_amount: 17999, quoted_first_amount: 17999, trial_days: 0, trial_ends_at: null, stripe_subscription_id: null, first_amount: 17999, first_charge_at: COMPLETED_AT }),
    ]);
    await expectBody(await forSession(), 200, { state: 'active', plan: 'lifetime', interval: null, currency: 'usd', firstChargeAt: COMPLETED_AT, firstAmount: 17999 });
  });
});

describe('a row that is not completed: processing, or failed only on Stripe’s word', () => {
  beforeEach(() => db.seed(LEDGER, [ledgerRow({ stripe_session_id: SESSION, status: 'created' })]));

  const stripeSays = (session: Record<string, unknown>) => retrieve.mockResolvedValue({ id: SESSION, ...session });

  it('still open at Stripe: processing', async () => {
    stripeSays({ status: 'open', payment_status: 'unpaid', subscription: null });
    await expectBody(await forSession(), 200, { state: 'processing' });
    expect(retrieve).toHaveBeenCalledWith(SESSION);
  });

  it.each([
    ['complete and paid, a subscription', { status: 'complete', payment_status: 'paid', subscription: 'sub_test_1' }],
    ['complete with a trial (nothing to pay yet)', { status: 'complete', payment_status: 'no_payment_required', subscription: 'sub_test_1' }],
    ['complete and paid, a single payment', { status: 'complete', payment_status: 'paid', subscription: null }],
    ['complete and unpaid, but a subscription exists', { status: 'complete', payment_status: 'unpaid', subscription: 'sub_test_1' }],
    ['complete and unpaid, the subscription expanded', { status: 'complete', payment_status: 'unpaid', subscription: { id: 'sub_test_1' } }],
  ])('%s, the webhook not finished: processing, never active', async (_name, session) => {
    stripeSays(session);
    await expectBody(await forSession(), 200, { state: 'processing' });
  });

  it('expired at Stripe: failed', async () => {
    stripeSays({ status: 'expired', payment_status: 'unpaid', subscription: null });
    await expectBody(await forSession(), 200, { state: 'failed' });
  });

  it('complete, unpaid and no subscription: failed', async () => {
    stripeSays({ status: 'complete', payment_status: 'unpaid', subscription: null });
    await expectBody(await forSession(), 200, { state: 'failed' });
  });

  it('Stripe cannot be asked: processing, never failed', async () => {
    retrieve.mockRejectedValue(new Error('stripe unreachable'));
    await expectBody(await forSession(), 200, { state: 'processing' });
  });

  it('a row the webhook marked expired (checkout.session.expired): failed, without asking Stripe', async () => {
    db.ledgerRows()[0].status = 'expired';
    await expectBody(await forSession(), 200, { state: 'failed' });
    expect(retrieve).not.toHaveBeenCalled();
  });

  it('the route never writes', async () => {
    stripeSays({ status: 'complete', payment_status: 'paid', subscription: 'sub_test_1' });
    await forSession();
    await get('?latest=1');
    expect(db.writes).toEqual([]);
    expect(db.ledgerRows()[0].status).toBe('created');
  });
});

describe('latest=1: the most recent completed checkout of the last 24 hours', () => {
  const NOW = new Date('2027-01-01T12:00:00.000Z');
  const ago = (hours: number) => new Date(NOW.getTime() - hours * HOUR).toISOString();

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
  });

  it('none when there is no row', async () => {
    await expectBody(await get('?latest=1'), 200, { state: 'none' });
    expect(retrieve).not.toHaveBeenCalled();
  });

  it('the newest completed row wins', async () => {
    db.seed(LEDGER, [
      completedTrial({ stripe_session_id: 'cs_test_status_first', plan: 'monthly', unit_amount: 999, quoted_first_amount: 999, first_amount: 999, completed_at: ago(20) }),
      completedTrial({ stripe_session_id: 'cs_test_status_newest', plan: 'annual', completed_at: ago(2) }),
      completedTrial({ stripe_session_id: 'cs_test_status_middle', plan: 'lifetime', trial_days: 0, trial_ends_at: null, completed_at: ago(10) }),
    ]);
    await expectBody(await get('?latest=1'), 200, {
      state: 'trial_started',
      plan: 'annual',
      interval: 'year',
      currency: 'usd',
      trialEndsAt: TRIAL_END,
      firstChargeAt: TRIAL_END,
      firstAmount: 3999,
      renewAmount: 3999,
    });
  });

  it('a row completed more than 24 hours ago does not count', async () => {
    db.seed(LEDGER, [completedTrial({ completed_at: ago(24.01) })]);
    await expectBody(await get('?latest=1'), 200, { state: 'none' });
    db.ledgerRows()[0].completed_at = ago(23.99);
    expect((await (await get('?latest=1')).json()).state).toBe('trial_started');
  });

  it('rows that are not completed, and other people’s rows, do not count', async () => {
    db.seed(LEDGER, [
      ledgerRow({ stripe_session_id: 'cs_test_status_open', status: 'created' }),
      ledgerRow({ stripe_session_id: 'cs_test_status_gone', status: 'expired' }),
      completedTrial({ stripe_session_id: 'cs_test_status_theirs', user_id: OTHER_LEDGER_USER, completed_at: ago(1) }),
    ]);
    await expectBody(await get('?latest=1'), 200, { state: 'none' });
    expect(retrieve).not.toHaveBeenCalled();
  });

  it('session_id, when given, is what is answered', async () => {
    db.seed(LEDGER, [completedTrial({ stripe_session_id: 'cs_test_status_newest', completed_at: ago(1) }), ledgerRow({ stripe_session_id: SESSION, status: 'created' })]);
    await expectBody(await get(`?latest=1&session_id=${SESSION}`), 200, { state: 'processing' });
  });
});
