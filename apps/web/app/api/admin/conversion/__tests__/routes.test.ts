/**
 * Admin Tools conversion routes (docs/CONVERSION_SPRINT_SPEC.md §12.3, §12.4): auth, the offers
 * list with its summary and exit-price share, one person's offers, test-issue, and the readiness
 * envelope. In-memory database; nothing reaches a store, RevenueCat, Stripe or a real database.
 */
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/supabase-admin', () => ({ createAdminSupabase: vi.fn() }));
vi.mock('@/lib/middleware/mobile-auth', () => ({
  requireMobileAuth: async (request: Request) => {
    const { createAdminSupabase } = await import('@/lib/supabase-admin');
    const id = /^Bearer user:(.+)$/.exec(request.headers.get('authorization') ?? '')?.[1];
    const { data } = await createAdminSupabase().from('profiles').select('*').eq('id', id ?? '').maybeSingle();
    if (!data) throw new Error('Unauthorized');
    return data;
  },
}));

import { REVIEW_EMAILS } from '@/lib/ads/test-users';
import {
  EXIT_OFFERING,
  LEGACY_OFFERING,
  NOW,
  OFFERS_ON,
  OTHER_USER,
  PRIMARY_OFFERING,
  USER,
  at,
  offerEventRow,
  offerRow,
  offersDb,
  openOfferRow,
  profileRow,
  rc,
  storeEvent,
  type OffersDb,
} from '@/lib/conversion/offers/__tests__/fake-db';
import { resetRemoteConfigCache } from '@/lib/remote-config';
import { TrialSyncService } from '@/lib/services/trial-sync';
import { createAdminSupabase } from '@/lib/supabase-admin';

import { GET as userGet } from '../offers/[userId]/route';
import { GET as offersGet } from '../offers/route';
import { POST as testIssuePost } from '../offers/test-issue/route';
import { GET as readinessGet } from '../readiness/route';

const ADMIN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const REVIEWER = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const ACTOR = 'admin@example.test';
const REVIEW_LISTED = 'store-review@example.test';
let db: OffersDb;

type Opts = { as?: string; secret?: boolean; actor?: string; body?: unknown };
const req = (path: string, opts: Opts = {}) =>
  new NextRequest(`https://fitcircle.test${path}`, {
    method: opts.body !== undefined ? 'POST' : 'GET',
    headers: {
      ...(opts.as ? { authorization: `Bearer user:${opts.as}` } : {}),
      ...(opts.secret ? { authorization: 'Bearer shh' } : {}),
      ...(opts.actor ? { 'x-admin-actor': opts.actor } : {}),
      'content-type': 'application/json',
    },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
const json = async (res: Response) => ({ status: res.status, body: await res.json() });
const list = (query = '') => offersGet(req(`/api/admin/conversion/offers${query}`, { secret: true })).then(json);
const forUser = (userId: string, opts: Opts = { secret: true }) =>
  userGet(req(`/api/admin/conversion/offers/${userId}`, opts), { params: Promise.resolve({ userId }) }).then(json);
const issue = (body: unknown, opts: Opts = { secret: true, actor: ACTOR }) => testIssuePost(req('/api/admin/conversion/offers/test-issue', { ...opts, body })).then(json);

const annual = (over: Parameters<typeof storeEvent>[0] = {}) => storeEvent({ event_timestamp: at(-5), period: 'TRIAL', ...over, raw: { product_id: 'test.pro.annual', ...over.raw } });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(NOW));
  vi.stubEnv('ADMIN_API_SECRET', 'shh');
  vi.stubEnv('REVENUECAT_SECRET_API_KEY', '');
  vi.stubEnv('STRIPE_SECRET_KEY', '');
  db = offersDb([...OFFERS_ON, rc('integrity_reviewer_emails', [REVIEW_LISTED, '@robots.example.test'])]);
  db.seed('profiles', [
    profileRow({ id: ADMIN, email: ACTOR, is_admin: true }),
    profileRow({ id: OTHER_USER, email: 'other@person.test' }),
    profileRow({ id: REVIEWER, email: 'Store-Review@example.test' }),
  ]);
  vi.mocked(createAdminSupabase).mockReturnValue(db as unknown as ReturnType<typeof createAdminSupabase>);
  resetRemoteConfigCache();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('auth on every conversion admin route', () => {
  it('401 signed out, 403 non-admin, 401 for the actor header alone', async () => {
    const status = { status: vi.fn() } as unknown as TrialSyncService;
    vi.spyOn(TrialSyncService, 'fromEnv').mockReturnValue(status);
    const routes: Array<[string, (o: Opts) => Promise<{ status: number }>]> = [
      ['offers', (o) => offersGet(req('/api/admin/conversion/offers', o))],
      ['one person', (o) => forUser(USER, o)],
      ['readiness', (o) => readinessGet(req('/api/admin/conversion/readiness', o))],
      ['test-issue', (o) => issue({ userId: ADMIN }, o)],
    ];
    for (const [name, call] of routes) {
      expect((await call({})).status, `${name} signed out`).toBe(401);
      expect((await call({ as: USER, actor: ACTOR })).status, `${name} non-admin`).toBe(403);
      expect((await call({ actor: ACTOR })).status, `${name} actor alone`).toBe(401);
    }
    expect(status.status).not.toHaveBeenCalled();
    expect(db.writes).toEqual([]);
  });
});

describe('GET offers', () => {
  it('the row of spec §12.3, its event counts, and no fact, measurement or message', async () => {
    const row = openOfferRow({ created_via: 'cron', variant: 'saved_plan', push_sent_at: at(-1), deadline_shown_at: at(0, -1), facts: { planName: 'Secret plan', weekNumber: 2, mealsLogged: 41 } });
    db.seed('conversion_offers', [row]);
    db.seed('conversion_offer_events', [
      offerEventRow({ offer_id: row.id }),
      offerEventRow({ offer_id: row.id }),
      offerEventRow({ offer_id: row.id, event: 'opened' }),
      offerEventRow({ offer_id: row.id, event: 'dismissed' }),
    ]);
    const { status, body } = await list();
    expect(status).toBe(200);
    expect(body.data.generatedAt).toBe(NOW);
    expect(body.data.offers).toEqual([
      {
        id: row.id,
        userId: USER,
        variant: 'saved_plan',
        status: 'open',
        createdVia: 'cron',
        anchorAt: row.anchor_at,
        openBy: row.open_by,
        openedAt: row.opened_at,
        expiresAt: row.expires_at,
        claimedAt: null,
        redeemedAt: null,
        redeemedMatch: null,
        lockoutUntil: null,
        deadlineShownAt: at(0, -1),
        voidReason: null,
        pushSentAt: at(-1),
        isTest: false,
        events: { viewed: 2, dismissed: 1, unavailable: 0 },
      },
    ]);
    expect(JSON.stringify(body)).not.toMatch(/Secret plan|facts|mealsLogged|person@/);
    expect(db.writes).toEqual([]);
  });

  it('summary counts every status, shows a passed window as expired without writing, and status filters rows only', async () => {
    db.seed('conversion_offers', [
      offerRow({ anchor_at: at(-3) }),
      offerRow({ anchor_at: at(-4), status: 'redeemed', redeemed_at: at(-1), redeemed_match: 'offering' }),
      offerRow({ anchor_at: at(-5), status: 'void', void_reason: 'x' }),
      openOfferRow({ anchor_at: at(-6), expires_at: at(0, -1) }),
      offerRow({ anchor_at: at(-60), created_at: at(-45), status: 'expired' }),
    ]);
    const all = (await list()).body.data;
    expect(all.summary).toMatchObject({ ready: 1, open: 0, redeemed: 1, expired: 1, void: 1 });
    expect(all.offers).toHaveLength(4);
    const expired = (await list('?status=expired')).body.data;
    expect(expired.offers.map((o: { status: string }) => o.status)).toEqual(['expired']);
    expect(expired.summary).toEqual(all.summary);
    expect((await list('?range=all')).body.data.summary.expired).toBe(2);
    expect(db.writes).toEqual([]);
  });

  it('exitPriceShare: production annual starts of the apps, plus completed web checkouts', async () => {
    db.seed('subscription_events', [
      annual({ offering: PRIMARY_OFFERING }),
      annual({ offering: EXIT_OFFERING, store: 'PLAY_STORE' }),
      annual({ offering: LEGACY_OFFERING }),
      annual({}),
      annual({ offering: EXIT_OFFERING, environment: 'SANDBOX' }),
      annual({ offering: EXIT_OFFERING, type: 'RENEWAL' }),
      annual({ offering: EXIT_OFFERING, event_timestamp: at(-40) }),
      annual({ offering: EXIT_OFFERING, raw: { product_id: 'test.pro.monthly' } }),
      storeEvent({ store: 'STRIPE', event_timestamp: at(-2), raw: { product_id: 'prod_opaque' } }),
    ]);
    let share = (await list()).body.data.summary.exitPriceShare;
    expect(share).toEqual({ annualStarts: 4, atExitPrice: 1, share: 0.25, warn: false });

    const session = (id: string, over: Record<string, unknown>) => ({ id, user_id: USER, status: 'completed', completed_at: at(-1), ...over });
    db.seed('web_checkout_sessions', [
      session('1', { plan: 'annual_save' }),
      session('2', { plan: 'annual_save' }),
      session('3', { plan: 'monthly' }),
      session('4', { plan: 'annual_save', status: 'created', completed_at: null }),
    ]);
    share = (await list()).body.data.summary.exitPriceShare;
    expect(share).toEqual({ annualStarts: 6, atExitPrice: 3, share: 0.5, warn: false }); // exactly half is not a warning
    db.seed('web_checkout_sessions', [session('5', { plan: 'annual_save' })]);
    share = (await list()).body.data.summary.exitPriceShare;
    expect(share.share).toBeCloseTo(4 / 7);
    expect(share.warn).toBe(true);
  });

  describe('exitPriceShare: a RENEWAL counts only when it restarts a lapsed plan', () => {
    const share = async () => (await list()).body.data.summary.exitPriceShare as { annualStarts: number; atExitPrice: number };
    const lapse = (when: string) => annual({ type: 'EXPIRATION', event_timestamp: when });

    it('after an expiration: counted at the price of its offering; also when the lapse is older than the range', async () => {
      db.seed('subscription_events', [
        annual({ offering: PRIMARY_OFFERING, event_timestamp: at(-60) }),
        lapse(at(-50)),
        annual({ type: 'RENEWAL', period: 'NORMAL', offering: EXIT_OFFERING, event_timestamp: at(-2) }),
        annual({ user_id: OTHER_USER, offering: PRIMARY_OFFERING, event_timestamp: at(-60) }),
        annual({ user_id: OTHER_USER, type: 'EXPIRATION', event_timestamp: at(-50) }),
        annual({ user_id: OTHER_USER, type: 'RENEWAL', period: 'NORMAL', offering: PRIMARY_OFFERING, event_timestamp: at(-2) }),
      ]);
      expect(await share()).toMatchObject({ annualStarts: 2, atExitPrice: 1 });
    });

    it('a trial that converts is one start, not two; an ordinary renewal is none', async () => {
      db.seed('subscription_events', [
        annual({ offering: EXIT_OFFERING, event_timestamp: at(-10) }),
        annual({ type: 'RENEWAL', period: 'NORMAL', offering: EXIT_OFFERING, event_timestamp: at(-3) }),
        annual({ user_id: OTHER_USER, type: 'RENEWAL', period: 'NORMAL', offering: EXIT_OFFERING, event_timestamp: at(-3) }),
      ]);
      expect(await share()).toMatchObject({ annualStarts: 1, atExitPrice: 1 });
    });

    it('the purchase that redeemed an offer counts once, with no expiration stored', async () => {
      const bought = annual({ type: 'RENEWAL', period: 'NORMAL', offering: EXIT_OFFERING, event_timestamp: at(-2) });
      db.seed('subscription_events', [bought]);
      db.seed('conversion_offers', [offerRow({ created_at: at(-45), status: 'redeemed', redeemed_at: at(-2), redeemed_match: 'offering', redeemed_event_id: bought.id })]);
      expect(await share()).toMatchObject({ annualStarts: 1, atExitPrice: 1 });
    });
  });

  it('no annual start: the share is null, never a division by zero', async () => {
    expect((await list()).body.data.summary.exitPriceShare).toEqual({ annualStarts: 0, atExitPrice: 0, share: null, warn: false });
  });

  it('test accounts are left out of rows, summary and share unless includeTest is on', async () => {
    db.seed('conversion_offers', [offerRow({ user_id: ADMIN, created_via: 'admin' }), offerRow()]);
    db.seed('subscription_events', [annual({ user_id: ADMIN, offering: EXIT_OFFERING }), annual({ offering: PRIMARY_OFFERING })]);
    const real = (await list()).body.data;
    expect(real.offers.map((o: { userId: string }) => o.userId)).toEqual([USER]);
    expect(real.summary).toMatchObject({ ready: 1, exitPriceShare: { annualStarts: 1, atExitPrice: 0 } });
    const all = (await list('?includeTest=1')).body.data;
    expect(all.offers).toHaveLength(2);
    expect(all.offers.find((o: { userId: string }) => o.userId === ADMIN).isTest).toBe(true);
    expect(all.summary.exitPriceShare.annualStarts).toBe(2);
  });

  it('migrations not applied: an empty view, not an error; any other read failure is a 500', async () => {
    for (const t of ['conversion_offers', 'conversion_offer_events', 'web_checkout_sessions']) db.dropTable(t);
    const { status, body } = await list();
    expect(status).toBe(200);
    expect(body.data.offers).toEqual([]);
    db.heal();
    db.failOn('conversion_offers', 'select');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect((await list()).status).toBe(500);
  });
});

describe('GET offers/{userId}', () => {
  it("returns that person's rows and events only", async () => {
    const mine = offerRow({ facts: { planName: 'Secret plan' } });
    const theirs = offerRow({ user_id: OTHER_USER });
    db.seed('conversion_offers', [mine, theirs]);
    db.seed('conversion_offer_events', [offerEventRow({ offer_id: mine.id, surface: 'card' }), offerEventRow({ offer_id: theirs.id, user_id: OTHER_USER })]);
    const { status, body } = await forUser(USER);
    expect(status).toBe(200);
    expect(body.data.offers.map((o: { id: string }) => o.id)).toEqual([mine.id]);
    expect(body.data.events).toEqual([{ offerId: mine.id, event: 'viewed', platform: 'ios', appVersion: '1.2.2', surface: 'card', reason: null, createdAt: at(0, -1) }]);
    expect(JSON.stringify(body)).not.toMatch(/Secret plan|person@/);
  });

  it('400 for a malformed id, 404 for an unknown person', async () => {
    expect((await forUser('nope')).status).toBe(400);
    expect((await forUser('dddddddd-dddd-4ddd-8ddd-dddddddddddd')).status).toBe(404);
  });
});

describe('POST offers/test-issue', () => {
  const offersFor = (userId: string) => db.getRows('conversion_offers').filter((r) => r.user_id === userId);

  it('issues a ready admin offer to an admin account and to a listed reviewer', async () => {
    for (const userId of [ADMIN, REVIEWER]) {
      const { status, body } = await issue({ userId });
      expect(status).toBe(200);
      expect(body.data.offer).toMatchObject({ userId, status: 'ready', createdVia: 'admin', isTest: true });
      expect(offersFor(userId)).toMatchObject([{ status: 'ready', created_via: 'admin' }]);
    }
    // No tier and no trial time: only offer rows were written.
    expect(new Set(db.writes.map((w) => w.table))).toEqual(new Set(['conversion_offers']));
  });

  it('the code-default review account counts when no list is stored', async () => {
    db.getRows('remote_config_defaults').splice(0, Infinity, ...OFFERS_ON);
    resetRemoteConfigCache();
    db.getRows('profiles').find((p) => p.id === REVIEWER)!.email = REVIEW_EMAILS[0];
    expect((await issue({ userId: REVIEWER })).status).toBe(200);
  });

  it('refuses everyone else, an address under a listed domain included', async () => {
    const other = await issue({ userId: USER });
    expect(other.status).toBe(403);
    expect(other.body.error.code).toBe('NOT_A_TEST_ACCOUNT');
    db.getRows('profiles').find((p) => p.id === OTHER_USER)!.email = 'bot@robots.example.test';
    expect((await issue({ userId: OTHER_USER })).status).toBe(403);
    expect((await issue({ userId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' })).status).toBe(404);
    expect((await issue({ userId: 'nope' })).status).toBe(400);
    expect((await issue({ userId: ADMIN, extra: 1 })).status).toBe(400);
    expect(db.writes).toEqual([]);
  });

  it('refuses a request without X-Admin-Actor, from the API secret and from a signed-in admin', async () => {
    for (const opts of [{ secret: true }, { as: ADMIN }, { secret: true, actor: 'not an email' }]) {
      const { status, body } = await issue({ userId: ADMIN }, opts);
      expect(status).toBe(400);
      expect(body.error.code).toBe('missing_actor');
    }
    expect(db.writes).toEqual([]);
    expect((await issue({ userId: ADMIN }, { as: ADMIN, actor: ACTOR })).status).toBe(200);
  });

  it('a second issue replaces the first; a failed close issues nothing', async () => {
    await issue({ userId: ADMIN });
    vi.setSystemTime(new Date(at(0, 1)));
    await issue({ userId: ADMIN });
    expect(offersFor(ADMIN).map((r) => r.status)).toEqual(['void', 'ready']);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    db.failOn('conversion_offers', 'update');
    expect((await issue({ userId: ADMIN })).status).toBe(500);
    expect(offersFor(ADMIN)).toHaveLength(2);
  });
});

describe('GET readiness', () => {
  it('answers for an admin when no outside system is configured, and writes nothing', async () => {
    vi.spyOn(TrialSyncService, 'fromEnv').mockReturnValue({ status: async () => Promise.reject(new Error('no credentials')) } as unknown as TrialSyncService);
    const network = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('no network in tests'));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { status, body } = await json(await readinessGet(req('/api/admin/conversion/readiness', { secret: true })));
    expect(status).toBe(200);
    const byId = new Map<string, string>(body.data.checks.map((c: { id: string; status: string }) => [c.id, c.status]));
    expect(byId.get('db_migration_153')).toBe('pass');
    expect(byId.get('revenuecat_primary_offering')).toBe('unknown');
    expect(byId.get('store_ios_exit_save')).toBe('unknown');
    expect(byId.get('stripe_terms_url')).toBe('manual');
    expect(body.data.switches.find((s: { key: string }) => s.key === 'web_funnel').ready).toBe(false);
    expect(network).not.toHaveBeenCalled();
    expect(db.writes).toEqual([]);
  });
});
