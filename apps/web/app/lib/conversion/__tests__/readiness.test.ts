/**
 * Readiness view (docs/CONVERSION_SPRINT_SPEC.md §12.4). Every outside system is faked: the
 * RevenueCat API by a GET-only fetch, the stores by the Trial Sync fakes, Stripe by a fake client.
 * The product ids are fixtures (pricing addendum §12); production code finds them through the offerings.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  // jsdom TextEncoder → cross-realm Uint8Array that jose (ASC JWT) rejects; install a same-realm one first.
  (globalThis as { TextEncoder: unknown }).TextEncoder = class {
    readonly encoding = 'utf-8';
    encode(input = '') {
      return new Uint8Array(Buffer.from(input, 'utf8'));
    }
  };
});
vi.mock('@/lib/supabase-admin', () => ({ createAdminSupabase: vi.fn() }));

import { TEST_PRICE_IDS, fakeStripe, stripePrice, stubPriceEnv, type FakeStripe } from '@/lib/billing/__tests__/fixtures';
import { setStripeClientForTest } from '@/lib/billing/stripe-client';
import { resetWebPriceCache } from '@/lib/billing/web-prices';
import { PRICING_ON, rc, rcRule, setConfig, setKey, offersDb, type OffersDb } from '@/lib/conversion/offers/__tests__/fake-db';
import { resetRemoteConfigCache } from '@/lib/remote-config';
import { TrialSyncService, type TrialSyncStatus } from '@/lib/services/trial-sync';
import { createAdminSupabase } from '@/lib/supabase-admin';

import { CONVERSION_MANUAL_CHECK_IDS } from '../flags';
import { CODE_CHECK_IDS, ROLLOUT_STEP_2, conversionReadiness, type ConversionReadiness, type ReadinessDeps } from '../readiness';

const NOW = new Date('2027-01-08T15:00:00Z');
const APPLE = { primary: 'com.inov8rlabs.fitcircle.pro.annual_3999', save: 'com.inov8rlabs.fitcircle.pro.annual_2999_save' };
const PLAY_SUB = 'com.inov8rlabs.fitcircle.pro.annual';
const PLAY = { primary: `${PLAY_SUB}:annual-3999`, save: `${PLAY_SUB}:annual-save` };
const EXCLUDED = [APPLE.save, PLAY.save];
const SECRETS = { REVENUECAT_SECRET_API_KEY: 'rc_env_secret', REVENUECAT_PROJECT_ID: 'rc_env_project', STRIPE_SECRET_KEY: 'stripe_env_secret', STRIPE_COUPON_LAUNCH: 'coupon_env_value', NEXT_PUBLIC_LAUNCH_PROMO_TEST: 'promo_env_value' };
/** Every manual id recorded, the renewal notice at 30 days. */
const ALL_RECORDED = CONVERSION_MANUAL_CHECK_IDS.map((id) => (id === 'stripe_renewal_notice_days' ? `${id}=30` : id));
const READY_CONFIG = [...PRICING_ON, rc('conversion_manual_checks', ALL_RECORDED), rc('web_checkout_terms_consent', 'on')];

let db: OffersDb;
let stripe: FakeStripe;

// --------------------------------------------------------------------------- RevenueCat

interface FakeOffering {
  annual?: string[];
}
const DEFAULT_OFFERINGS: Record<string, FakeOffering> = {
  q5_annual_3999_7d: { annual: ['p_ios', 'p_play'] },
  q5_exit_save_2999: { annual: ['s_ios', 's_play'] },
};
const PRODUCTS: Record<string, string> = { p_ios: APPLE.primary, p_play: PLAY.primary, s_ios: APPLE.save, s_play: PLAY.save };

function revenueCat(opts: { offerings?: Record<string, FakeOffering>; entitled?: string[]; status?: number; pageSize?: number } = {}) {
  const offerings = opts.offerings ?? DEFAULT_OFFERINGS;
  const calls: Array<{ method: string; url: string }> = [];
  const items = (path: string): Array<Record<string, unknown>> => {
    const names = Object.keys(offerings);
    if (path === '/offerings') return [{ id: 'ofrng_other', lookup_key: 'default' }, ...names.map((k) => ({ id: `ofrng_${k}`, lookup_key: k }))];
    if (path === '/entitlements') return [{ id: 'entl_1', lookup_key: 'fitcircle_pro' }];
    if (path === '/entitlements/entl_1/products') return (opts.entitled ?? Object.keys(PRODUCTS)).map((id) => ({ id, store_identifier: PRODUCTS[id] }));
    const pkg = /^\/offerings\/ofrng_(.+)\/packages$/.exec(path);
    if (pkg) return [{ id: `pkge_m_${pkg[1]}`, lookup_key: '$rc_monthly' }, ...(offerings[pkg[1]]?.annual ? [{ id: `pkge_${pkg[1]}`, lookup_key: '$rc_annual' }] : [])];
    const prod = /^\/packages\/pkge_(.+)\/products$/.exec(path);
    if (prod) return (offerings[prod[1]]?.annual ?? []).map((id) => ({ product: { id, store_identifier: PRODUCTS[id] }, eligibility_criteria: 'all' }));
    throw new Error(`unexpected path ${path}`);
  };
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    calls.push({ method: init?.method ?? 'GET', url: String(input) });
    if (opts.status) return new Response('{"message":"rc_env_secret is not allowed"}', { status: opts.status });
    const all = items(url.pathname.replace('/v2/projects/rc_env_project', ''));
    const size = opts.pageSize ?? 100;
    const start = Number(url.searchParams.get('starting_after') ?? 0);
    const next = start + size < all.length ? `${url.pathname}?limit=100&starting_after=${start + size}` : null;
    return new Response(JSON.stringify({ object: 'list', items: all.slice(start, start + size), next_page: next }), { status: 200 });
  };
  return { calls, fetch: fetchImpl as typeof fetch };
}

// --------------------------------------------------------------------------- stores

type AppStoreSub = TrialSyncStatus['appStore']['subscriptions'][number];
type BasePlan = TrialSyncStatus['googlePlay']['basePlans'][number];
const DURATION: Record<number, string> = { 3: 'THREE_DAYS', 7: 'ONE_WEEK' };

const appleSub = (productId: string, days: number, over: Partial<AppStoreSub> = {}, territories = ['USA', 'CAN']): AppStoreSub => ({
  subscriptionId: productId,
  productId,
  name: 'Annual',
  state: 'APPROVED',
  offers: territories.map((territory) => ({
    id: `${productId}-${territory}`,
    territory,
    offerMode: 'FREE_TRIAL',
    duration: DURATION[days],
    days,
    numberOfPeriods: 1,
    startDate: null,
    endDate: null,
    targetSubscriptionPlanType: null,
    pricePointId: null,
    timing: 'current',
  })),
  ...over,
});
const playPlan = (key: string, days: number, over: Partial<BasePlan> = {}): BasePlan => ({
  productId: key.split(':')[0],
  basePlanId: key.split(':')[1],
  state: 'ACTIVE',
  offers: [
    { offerId: 'trial', state: 'ACTIVE', trialDays: days, trialDuration: `P${days}D`, regions: ['US'], tags: [] },
    { offerId: 'old', state: 'INACTIVE', trialDays: 14, trialDuration: 'P14D', regions: ['US'], tags: [] },
  ],
  ...over,
});

function storeStatus(over: { apple?: Partial<TrialSyncStatus['appStore']>; play?: Partial<TrialSyncStatus['googlePlay']>; effective?: TrialSyncStatus['remoteConfig']['effective'] } = {}): TrialSyncStatus {
  return {
    checkedAt: NOW.toISOString(),
    supportedDays: [3, 7, 14],
    appStore: {
      configured: true,
      error: null,
      days: 7,
      consistent: true,
      territories: ['CAN', 'USA'],
      subscriptions: [appleSub(APPLE.primary, 7), appleSub(APPLE.save, 3, { excluded: true })],
      ...over.apple,
    },
    googlePlay: {
      configured: true,
      canWrite: false,
      error: null,
      days: 7,
      consistent: true,
      basePlans: [playPlan(PLAY.primary, 7), playPlan(PLAY.save, 3, { excluded: true })],
      ...over.play,
    },
    remoteConfig: { default: 7, rules: [], effective: over.effective ?? { ios: 7, android: 7, web: 7 }, webTrialEnabled: true, excludedProducts: EXCLUDED },
    inSync: true,
    issues: [],
    warnings: [],
  } as unknown as TrialSyncStatus;
}

// --------------------------------------------------------------------------- helpers

const run = (deps: ReadinessDeps = {}) => conversionReadiness({ now: NOW, fetch: revenueCat().fetch, trialSync: async () => storeStatus(), ...deps });
const check = (r: ConversionReadiness, id: string) => r.checks.find((c) => c.id === id)!;
const statusOf = (r: ConversionReadiness, id: string) => check(r, id).status;
const sw = (r: ConversionReadiness, key: string) => r.switches.find((s) => s.key === key)!;
const configure = (rows: Record<string, unknown>[], rules: Record<string, unknown>[] = []) => {
  setConfig(db, rows, rules);
  resetRemoteConfigCache();
};
const set = (key: string, value: unknown) => {
  setKey(db, key, value);
  resetRemoteConfigCache();
};
const addRule = (key: string, audience: Record<string, unknown>, value: unknown) => {
  db.seed('remote_config_rules', [rcRule(key, audience, value)]);
  resetRemoteConfigCache();
};

beforeEach(() => {
  db = offersDb(READY_CONFIG);
  db.seed('promos', [{ key: 'trial_recap' }, { key: 'trial_comeback' }, { key: 'first_meal' }]);
  vi.mocked(createAdminSupabase).mockReturnValue(db as unknown as ReturnType<typeof createAdminSupabase>);
  resetRemoteConfigCache();
  stubPriceEnv();
  for (const [k, v] of Object.entries(SECRETS)) vi.stubEnv(k, k.includes('LAUNCH') ? '' : v);
  vi.stubEnv('REVENUECAT_ENTITLEMENT', '');
  vi.stubEnv('STRIPE_TRIAL_DAYS', '7');
  stripe = fakeStripe();
  setStripeClientForTest(stripe.client as unknown);
  resetWebPriceCache();
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  setStripeClientForTest(null);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('everything set up', () => {
  it('every check passes, every switch is ready, and nothing was written anywhere', async () => {
    const api = revenueCat();
    const r = await run({ fetch: api.fetch });
    expect(r.checks.filter((c) => c.status !== 'pass')).toEqual([]);
    expect(r.checks.map((c) => c.id)).toEqual([...CODE_CHECK_IDS, ...CONVERSION_MANUAL_CHECK_IDS]);
    expect(r.switches.every((s) => s.ready)).toBe(true);
    expect(r.generatedAt).toBe(NOW.toISOString());
    expect(db.writes).toEqual([]);
    expect(new Set(api.calls.map((c) => c.method))).toEqual(new Set(['GET']));
    expect(stripe.client.checkout.sessions.create).not.toHaveBeenCalled();
    expect(stripe.client.customers.create).not.toHaveBeenCalled();
  });

  it('every id a check blocks is a switch of the answer or rollout step 2', async () => {
    const r = await run();
    const keys = new Set([...r.switches.map((s) => s.key), ROLLOUT_STEP_2]);
    for (const c of r.checks) for (const b of c.blocks) expect(keys, `${c.id} blocks ${b}`).toContain(b);
    for (const s of r.switches) expect(s.blockedBy).toEqual(r.checks.filter((c) => c.blocks.includes(s.key)).map((c) => c.id));
  });
});

describe('web_funnel', () => {
  const TABLE = [
    'config_web_checkout_terms_consent',
    'config_web_billing_v2',
    'stripe_terms_url',
    'terms_trial_section',
    'counsel_consent_text',
    'stripe_renewal_notice_days',
    'stripe_statement_descriptor',
    'apps_122_live',
    'd11_funnel_free_path',
  ];
  it("lists every blocker of the spec's table, and any one of them keeps it from being ready", async () => {
    expect(sw(await run(), 'web_funnel').blockedBy).toEqual(expect.arrayContaining(TABLE));
    for (const id of TABLE.slice(2)) {
      set('conversion_manual_checks', ALL_RECORDED.filter((x) => !x.startsWith(id)));
      const r = await run();
      expect(statusOf(r, id), id).toBe('manual');
      expect(sw(r, 'web_funnel').ready, id).toBe(false);
    }
  });

  it('terms consent and billing v2 must be on for every web visitor; a rule for the apps is not looked at', async () => {
    set('web_billing_v2', 'off');
    set('web_checkout_terms_consent', 'off');
    let r = await run();
    expect(statusOf(r, 'config_web_billing_v2')).toBe('fail');
    expect(statusOf(r, 'config_web_checkout_terms_consent')).toBe('fail');
    expect(sw(r, 'web_checkout_terms_consent').value).toBe('off');

    configure(READY_CONFIG, [rcRule('web_checkout_terms_consent', { countries: ['DE'] }, 'off')]);
    expect(statusOf(await run(), 'config_web_checkout_terms_consent')).toBe('fail');
    configure(READY_CONFIG, [rcRule('web_checkout_terms_consent', { platforms: ['ios'] }, 'off')]);
    r = await run();
    expect(statusOf(r, 'config_web_checkout_terms_consent')).toBe('pass');
  });
});

describe('switch values', () => {
  it('a rule for some people is named, so a partial rollout never reads as off', async () => {
    set('web_funnel', 'off');
    expect(sw(await run(), 'web_funnel').value).toBe('off');
    configure(READY_CONFIG.filter((r) => r.config_key !== 'web_funnel'), [rcRule('web_funnel', { countries: ['US'] }, 'on')]);
    expect(sw(await run(), 'web_funnel').value).toBe('off (on for some)');
  });
});

describe('manual checks', () => {
  it('manual until recorded; a scoped rule or an unknown id records nothing', async () => {
    configure(PRICING_ON, [rcRule('conversion_manual_checks', { platforms: ['web'] }, ['stripe_terms_url'])]);
    const r = await run();
    for (const id of CONVERSION_MANUAL_CHECK_IDS) expect(statusOf(r, id), id).toBe('manual');
    set('conversion_manual_checks', ['stripe_terms_url', 'made_up']);
    const after = await run();
    expect(after.checks.filter((c) => c.system === 'manual' && c.status === 'pass').map((c) => c.id)).toEqual(['stripe_terms_url']);
    expect(after.checks.some((c) => c.id === 'made_up')).toBe(false);
  });

  it('the renewal notice passes for 15 to 45 days only and shows the number', async () => {
    for (const [n, status] of [[14, 'manual'], [15, 'pass'], [45, 'pass'], [46, 'manual']] as const) {
      set('conversion_manual_checks', [`stripe_renewal_notice_days=${n}`]);
      const c = check(await run(), 'stripe_renewal_notice_days');
      expect(c.status, String(n)).toBe(status);
      expect(c.detail).toContain(`${n} days`);
    }
  });

  it('blocks what the table says', async () => {
    const blocks = Object.fromEntries((await run()).checks.map((c) => [c.id, c.blocks]));
    expect(blocks.stripe_terms_url).toEqual(['web_checkout_terms_consent', 'web_funnel']);
    expect(blocks.stripe_portal_no_save_switch).toContain('trial_comeback_deadline_copy:web');
    expect(blocks.play_resubscribe_off_annual_save).toEqual(['trial_comeback_deadline_copy:android']);
    expect(blocks.d3_apple_gap_accepted).toEqual(['trial_comeback_deadline_copy:ios']);
    expect(blocks.web_rules_reviewed).toEqual([ROLLOUT_STEP_2]);
    expect(blocks.lifecycle_copy_reviewed).toEqual([]);
  });
});

describe('database', () => {
  it('a missing table or promo row fails; an unreadable database is unknown', async () => {
    db.dropTable('conversion_offer_events');
    db.getRows('promos').splice(0, 1);
    let r = await run();
    expect(statusOf(r, 'db_migration_153')).toBe('fail');
    expect(statusOf(r, 'db_migration_154')).toBe('pass');
    expect(check(r, 'db_promo_seed_rows')).toMatchObject({ status: 'fail', detail: 'Promo rows missing: trial_recap.' });
    db.heal();
    db.dropTable('web_checkout_sessions');
    db.failOn('conversion_offers', 'select');
    db.failOn('promos', 'select');
    r = await run();
    expect(statusOf(r, 'db_migration_154')).toBe('fail');
    expect(statusOf(r, 'db_migration_153')).toBe('unknown');
    expect(statusOf(r, 'db_promo_seed_rows')).toBe('unknown');
  });
});

describe('Stripe', () => {
  const prices = (over: Record<string, Record<string, unknown> | Error>) => {
    Object.assign(stripe.prices, over);
    resetWebPriceCache();
  };

  it('an unset, wrong or unreadable price fails its own check', async () => {
    stubPriceEnv(['monthly', 'annual']);
    prices({ [TEST_PRICE_IDS.annual]: stripePrice('annual', { recurring: { interval: 'month', interval_count: 1 } }) });
    const r = await run();
    expect(statusOf(r, 'stripe_price_monthly')).toBe('pass');
    expect(statusOf(r, 'stripe_price_annual')).toBe('fail');
    expect(statusOf(r, 'stripe_price_annual_save')).toBe('fail');
    expect(statusOf(r, 'stripe_exit_save_cheaper')).toBe('unknown');
  });

  it('no price answers at all: unknown, not a bad price', async () => {
    const down = new Error('connection refused');
    prices({ [TEST_PRICE_IDS.monthly]: down, [TEST_PRICE_IDS.annual]: down, [TEST_PRICE_IDS.annual_save]: down });
    const r = await run();
    for (const id of ['stripe_price_monthly', 'stripe_price_annual', 'stripe_price_annual_save']) expect(statusOf(r, id)).toBe('unknown');
  });

  it('the exit-save price must be 5% lower in the same currency', async () => {
    for (const [over, status] of [
      [{ unit_amount: 3799 }, 'pass'],
      [{ unit_amount: 3800 }, 'fail'],
      [{ currency: 'cad' }, 'fail'],
    ] as const) {
      prices({ [TEST_PRICE_IDS.annual_save]: stripePrice('annual_save', over) });
      expect(statusOf(await run(), 'stripe_exit_save_cheaper'), JSON.stringify(over)).toBe(status);
    }
  });

  it('launch variables must be unset and the web trial on', async () => {
    vi.stubEnv('STRIPE_COUPON_LAUNCH', SECRETS.STRIPE_COUPON_LAUNCH);
    vi.stubEnv('STRIPE_TRIAL_DAYS', '0');
    let r = await run();
    expect(check(r, 'stripe_launch_promo_unset')).toMatchObject({ status: 'fail', detail: 'Still set: the launch coupon variable.' });
    expect(statusOf(r, 'stripe_trial_days')).toBe('fail');
    vi.stubEnv('STRIPE_COUPON_LAUNCH', '');
    vi.stubEnv('NEXT_PUBLIC_LAUNCH_PROMO_TEST', SECRETS.NEXT_PUBLIC_LAUNCH_PROMO_TEST);
    r = await run();
    expect(check(r, 'stripe_launch_promo_unset').detail).toBe('Still set: the public launch-promo variable.');
  });
});

describe('RevenueCat', () => {
  const RC_IDS = ['revenuecat_primary_offering', 'revenuecat_exit_save_offering', 'revenuecat_products_entitled'];

  it('unknown without a key, on a refused key and on an unexpected answer; the store lookups follow', async () => {
    vi.stubEnv('REVENUECAT_SECRET_API_KEY', '');
    const api = revenueCat();
    const cases = [
      await run({ fetch: api.fetch }),
      await (vi.stubEnv('REVENUECAT_SECRET_API_KEY', SECRETS.REVENUECAT_SECRET_API_KEY), run({ fetch: revenueCat({ status: 403 }).fetch })),
      await run({ fetch: (async () => new Response('{"items":"no"}')) as typeof fetch }),
    ];
    expect(api.calls).toEqual([]);
    for (const r of cases) {
      for (const id of [...RC_IDS, 'store_ios_primary_trial', 'store_android_exit_save']) expect(statusOf(r, id), id).toBe('unknown');
      expect(statusOf(r, 'stripe_price_annual')).toBe('pass');
      expect(sw(r, 'trial_comeback').ready).toBe(false);
    }
  });

  it('a missing offering, a missing annual package and an unattached product fail', async () => {
    let r = await run({ fetch: revenueCat({ offerings: { q5_annual_3999_7d: {} } }).fetch });
    expect(check(r, 'revenuecat_primary_offering')).toMatchObject({ status: 'fail', detail: 'q5_annual_3999_7d has no annual package with a product.' });
    expect(check(r, 'revenuecat_exit_save_offering').detail).toBe('q5_exit_save_2999 does not exist.');
    r = await run({ fetch: revenueCat({ entitled: ['p_ios', 'p_play', 's_ios'] }).fetch });
    expect(statusOf(r, 'revenuecat_exit_save_offering')).toBe('pass');
    expect(check(r, 'revenuecat_products_entitled')).toMatchObject({ status: 'fail', detail: expect.stringMatching(/^1 annual product/) });
  });

  it('reads every page', async () => {
    const api = revenueCat({ pageSize: 1 });
    const r = await run({ fetch: api.fetch });
    for (const id of RC_IDS) expect(statusOf(r, id), id).toBe('pass');
    expect(api.calls.some((c) => c.url.includes('starting_after='))).toBe(true);
  });

  it('follows the offering that is configured', async () => {
    set('paywall_exit_save_offering_id', 'q5_exit_save_2999_notrial');
    const r = await run();
    expect(check(r, 'revenuecat_exit_save_offering').detail).toBe('q5_exit_save_2999_notrial does not exist.');
  });
});

describe('stores and trial_days', () => {
  it('unknown without store credentials or on a store error', async () => {
    const r = await run({ trialSync: async () => storeStatus({ apple: { configured: false }, play: { error: 'boom' } }) });
    for (const id of ['store_ios_primary_trial', 'store_ios_exit_save', 'store_android_primary_trial', 'store_android_exit_save', 'config_trial_days_ios', 'config_trial_days_android', 'config_trial_days_web']) {
      expect(statusOf(r, id), id).toBe('unknown');
    }
  });

  it('a wrong trial, an uncovered territory, a missing product and a product trial sync would rewrite all fail', async () => {
    let r = await run({
      trialSync: async () => storeStatus({ apple: { subscriptions: [appleSub(APPLE.primary, 3), appleSub(APPLE.save, 3)] }, play: { basePlans: [playPlan(PLAY.save, 7, { excluded: true })] } }),
    });
    expect(statusOf(r, 'store_ios_primary_trial')).toBe('fail');
    expect(check(r, 'store_ios_exit_save')).toMatchObject({ status: 'fail', detail: 'Exit-save plan: it is not in trial_sync_excluded_products.' });
    expect(check(r, 'store_android_primary_trial').detail).toMatch(/^No Google Play product matches/);
    expect(check(r, 'store_android_exit_save').detail).toBe('Exit-save plan: it does not have a 3-day trial.');
    r = await run({ trialSync: async () => storeStatus({ apple: { subscriptions: [appleSub(APPLE.primary, 7, {}, ['USA']), appleSub(APPLE.save, 3, { excluded: true })] } }) });
    expect(check(r, 'store_ios_primary_trial')).toMatchObject({ status: 'fail', detail: expect.stringContaining('1 of the trial territories') });
  });

  it('trial_days is compared per platform; the web needs both stores', async () => {
    const r = await run({ trialSync: async () => storeStatus({ effective: { ios: 7, android: 3, web: 14 } }) });
    expect(statusOf(r, 'config_trial_days_ios')).toBe('pass');
    expect(statusOf(r, 'config_trial_days_android')).toBe('fail');
    expect(statusOf(r, 'config_trial_days_web')).toBe('fail');
    const half = await run({ trialSync: async () => storeStatus({ play: { configured: false } }) });
    expect(statusOf(half, 'config_trial_days_web')).toBe('unknown');
    const mixed = await run({ trialSync: async () => storeStatus({ apple: { days: null, consistent: false } }) });
    expect(statusOf(mixed, 'config_trial_days_ios')).toBe('fail');
  });

  it('works on the real Trial Sync status shape, with no store configured', async () => {
    const service = new TrialSyncService({ asc: null, play: { canRead: false, canWrite: false } as never, now: () => NOW, env: {} });
    const r = await run({ trialSync: () => service.status() });
    expect(statusOf(r, 'store_ios_primary_trial')).toBe('unknown');
    expect(statusOf(r, 'config_trial_days_web')).toBe('unknown');
    expect(db.writes).toEqual([]);
  });
});

describe('pricing keys and deadline rules', () => {
  it('names the platforms where the exit-save offer is not sold', async () => {
    addRule('paywall_exit_save_enabled', { platforms: ['android'] }, 'off');
    expect(check(await run(), 'config_exit_save_keys')).toMatchObject({ status: 'fail', detail: expect.stringMatching(/not set for: android\.$/) });
    configure([]);
    expect(check(await run(), 'config_exit_save_keys').detail).toMatch(/ios, android, web\.$/);
  });

  it('a deadline rule without its recorded check fails, even one for a single tester', async () => {
    configure([...PRICING_ON], [
      rcRule('trial_comeback_deadline_copy', { platforms: ['ios'], userIds: ['11111111-2222-4333-8444-555555555555'] }, 'on'),
      rcRule('trial_comeback_deadline_copy', { platforms: ['android'] }, 'on'),
    ]);
    let r = await run();
    expect(statusOf(r, 'config_deadline_ios')).toBe('fail');
    expect(statusOf(r, 'config_deadline_android')).toBe('fail');
    expect(sw(r, 'trial_comeback_deadline_copy:android')).toMatchObject({ value: 'on', ready: false });
    expect(sw(r, 'trial_comeback_deadline_copy:web').value).toBe('off');
    set('conversion_manual_checks', ['play_resubscribe_off_annual_save']);
    r = await run();
    expect(statusOf(r, 'config_deadline_android')).toBe('pass');
    expect(statusOf(r, 'config_deadline_ios')).toBe('fail');
  });

  it('a default of on counts for both apps; a disabled rule counts for nobody', async () => {
    configure([...PRICING_ON, rc('trial_comeback_deadline_copy', 'on')]);
    let r = await run();
    expect(statusOf(r, 'config_deadline_ios')).toBe('fail');
    expect(statusOf(r, 'config_deadline_android')).toBe('fail');
    configure(PRICING_ON, [{ ...rcRule('trial_comeback_deadline_copy', {}, 'on'), enabled: false }]);
    r = await run();
    expect(statusOf(r, 'config_deadline_ios')).toBe('pass');
  });

  it('lockout days under 30 fail only where a deadline rule is on', async () => {
    addRule('trial_comeback_lockout_days', { platforms: ['ios'] }, 7);
    expect(statusOf(await run(), 'config_deadline_lockout_days')).toBe('pass');
    addRule('trial_comeback_deadline_copy', { platforms: ['android'] }, 'on');
    expect(statusOf(await run(), 'config_deadline_lockout_days')).toBe('pass');
    addRule('trial_comeback_lockout_days', { platforms: ['android'], countries: ['CA'] }, 29);
    expect(check(await run(), 'config_deadline_lockout_days')).toMatchObject({ status: 'fail', detail: expect.stringMatching(/android\.$/) });
  });
});

describe('safety', () => {
  it('every system down: still every check, none of them passed, no throw', async () => {
    vi.mocked(createAdminSupabase).mockImplementation(() => {
      throw new Error('no database');
    });
    resetRemoteConfigCache();
    const r = await run({
      fetch: (async () => Promise.reject(new Error('down'))) as typeof fetch,
      trialSync: async () => Promise.reject(new Error('down')),
      price: async () => Promise.reject(new Error('down')),
    });
    expect(r.checks.map((c) => c.id)).toEqual([...CODE_CHECK_IDS, ...CONVERSION_MANUAL_CHECK_IDS]);
    expect(r.checks.filter((c) => c.system !== 'manual').every((c) => c.status === 'unknown')).toBe(true);
    expect(r.checks.filter((c) => c.system === 'manual').every((c) => c.status === 'manual')).toBe(true);
    expect(sw(r, 'web_funnel')).toMatchObject({ value: null, ready: false });
  });

  it('a system that hangs is unknown after the time limit', async () => {
    const r = await run({ trialSync: () => new Promise(() => undefined), timeoutMs: 200 });
    expect(statusOf(r, 'store_ios_primary_trial')).toBe('unknown');
    expect(statusOf(r, 'db_migration_153')).toBe('pass');
  });

  it('never returns or logs an env value, a Stripe id or a vendor message', async () => {
    for (const [k, v] of Object.entries(SECRETS)) vi.stubEnv(k, v);
    vi.stubEnv('STRIPE_TRIAL_DAYS', '987');
    const answers = [
      await run(),
      await run({ fetch: revenueCat({ status: 500 }).fetch, trialSync: async () => storeStatus({ apple: { error: `denied for ${SECRETS.STRIPE_SECRET_KEY}` } }), price: async () => Promise.reject(new Error(TEST_PRICE_IDS.annual)) }),
    ];
    const printed = [...vi.mocked(console.warn).mock.calls, ...vi.mocked(console.error).mock.calls].flat().map(String).join('\n');
    const text = JSON.stringify(answers) + printed;
    for (const secret of [...Object.values(SECRETS), ...Object.values(TEST_PRICE_IDS), '987']) expect(text).not.toContain(secret);
  });
});
