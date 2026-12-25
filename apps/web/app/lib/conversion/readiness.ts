/**
 * Readiness of the conversion sprint switches (docs/CONVERSION_SPRINT_SPEC.md §12.4), for
 * GET /api/admin/conversion/readiness.
 *
 * Every row of the spec's table is one or more checks. A code check reads the live system and says
 * `pass`, `fail` or `unknown` (could not be read: never a guess). A manual check is something only
 * a person can confirm: `pass` when its id is recorded in remote config `conversion_manual_checks`,
 * `manual` otherwise. A switch is `ready` only when every check in its `blockedBy` is `pass`.
 *
 * Read-only: database selects, Stripe price reads, RevenueCat GETs and the Trial Sync status (store
 * GETs). Nothing is written anywhere, and turning a switch on stays the owner's act in Admin Tools.
 *
 * Details never hold an env value, a Stripe id, a key or a vendor's error text (which can quote
 * them); an error is logged by name only. No store product id is named here: the products are the
 * ones RevenueCat's offerings hold.
 */
import { EXIT_SAVE_MIN_PERCENT } from '@/lib/billing/web-offer';
import { livePrice, priceIdFor, type LivePrice, type WebPlan } from '@/lib/billing/web-prices';
import { priceComparison } from '@/lib/config/pricing';
import { webTrialEnabled } from '@/lib/config/trial';
import { EXIT_SAVE_NO_TRIAL_OFFERING_ID, TIERED_PRIMARY_OFFERING_IDS, isExitSaveOffering, isTieredPrimaryOffering } from '@/lib/paywall/exit-save';
import { audienceMismatch, audienceSchema, type RcAudience, type RcPlatform } from '@/lib/remote-config/audience';
import { REMOTE_CONFIG_REGISTRY, codeDefault, validValue, type RemoteConfigKey, type RemoteConfigValue } from '@/lib/remote-config/registry';
import { RemoteConfigService } from '@/lib/remote-config/service';
import { launchCouponId } from '@/lib/services/billing-service';
import { TrialSyncService, type TrialSyncStatus } from '@/lib/services/trial-sync';
import { createAdminSupabase } from '@/lib/supabase-admin';

import {
  CONVERSION_MANUAL_CHECK_IDS,
  RENEWAL_NOTICE_CHECK_ID,
  RENEWAL_NOTICE_MAX_DAYS,
  RENEWAL_NOTICE_MIN_DAYS,
  hasManualCheck,
  renewalNoticeDays,
  type ConversionManualCheckId,
} from './flags';
import { DEADLINE_MIN_LOCKOUT_DAYS } from './offers/rules';

// ---------------------------------------------------------------------------------------------
// Wire shapes
// ---------------------------------------------------------------------------------------------

export type ReadinessStatus = 'pass' | 'fail' | 'unknown' | 'manual';
export type ReadinessSystem = 'database' | 'stripe' | 'revenuecat' | 'stores' | 'config' | 'manual';

export interface ReadinessCheck {
  id: string;
  system: ReadinessSystem;
  status: ReadinessStatus;
  detail: string;
  /** Switch keys of `switches[]`, or `rollout_step_2` (the backend deploy, §16). */
  blocks: string[];
}

export interface ReadinessSwitch {
  /** A remote-config key; the deadline sentence is one entry per platform: `trial_comeback_deadline_copy:ios`. */
  key: string;
  /** What a 1.2.2 caller gets now ("ios=on, android=off, web=off" when platforms differ); null when remote config could not be read. */
  value: string | null;
  ready: boolean;
  /** Every check that must pass before the switch is turned on, passed or not. */
  blockedBy: string[];
}

export interface ConversionReadiness {
  generatedAt: string;
  checks: ReadinessCheck[];
  switches: ReadinessSwitch[];
}

// ---------------------------------------------------------------------------------------------
// Catalog
// ---------------------------------------------------------------------------------------------

const COMEBACK = 'trial_comeback';
const RECAP = 'trial_recap';
const CONSENT = 'web_checkout_terms_consent';
const BILLING_V2 = 'web_billing_v2';
const FUNNEL = 'web_funnel';
const DEADLINE = 'trial_comeback_deadline_copy';
export const ROLLOUT_STEP_2 = 'rollout_step_2';
const PLATFORMS: readonly RcPlatform[] = ['ios', 'android', 'web'];
const deadlineSwitch = (p: RcPlatform) => `${DEADLINE}:${p}`;
const ALL_DEADLINES = PLATFORMS.map(deadlineSwitch);

/** The code checks, in display order. Each one is always in the answer, whatever fails. */
const CODE_CHECKS = {
  db_migration_153: { system: 'database', blocks: [RECAP, COMEBACK, FUNNEL] },
  db_promo_seed_rows: { system: 'database', blocks: [RECAP, COMEBACK] },
  db_migration_154: { system: 'database', blocks: [BILLING_V2, FUNNEL] },
  stripe_price_monthly: { system: 'stripe', blocks: [FUNNEL] },
  stripe_price_annual: { system: 'stripe', blocks: [COMEBACK, FUNNEL] },
  stripe_price_annual_save: { system: 'stripe', blocks: [COMEBACK] },
  stripe_exit_save_cheaper: { system: 'stripe', blocks: [COMEBACK] },
  stripe_launch_promo_unset: { system: 'stripe', blocks: [COMEBACK, FUNNEL] },
  stripe_trial_days: { system: 'stripe', blocks: [FUNNEL] },
  revenuecat_primary_offering: { system: 'revenuecat', blocks: [COMEBACK] },
  revenuecat_exit_save_offering: { system: 'revenuecat', blocks: [COMEBACK] },
  revenuecat_products_entitled: { system: 'revenuecat', blocks: [COMEBACK] },
  store_ios_primary_trial: { system: 'stores', blocks: [COMEBACK] },
  store_ios_exit_save: { system: 'stores', blocks: [COMEBACK] },
  store_android_primary_trial: { system: 'stores', blocks: [COMEBACK] },
  store_android_exit_save: { system: 'stores', blocks: [COMEBACK] },
  config_trial_days_ios: { system: 'config', blocks: [COMEBACK] },
  config_trial_days_android: { system: 'config', blocks: [COMEBACK] },
  config_trial_days_web: { system: 'config', blocks: [FUNNEL] },
  config_exit_save_keys: { system: 'config', blocks: [COMEBACK] },
  config_deadline_lockout_days: { system: 'config', blocks: ALL_DEADLINES },
  config_deadline_ios: { system: 'config', blocks: [deadlineSwitch('ios')] },
  config_deadline_android: { system: 'config', blocks: [deadlineSwitch('android')] },
  config_web_checkout_terms_consent: { system: 'config', blocks: [FUNNEL] },
  config_web_billing_v2: { system: 'config', blocks: [FUNNEL] },
} as const satisfies Record<string, { system: ReadinessSystem; blocks: readonly string[] }>;

export type CodeCheckId = keyof typeof CODE_CHECKS;
export const CODE_CHECK_IDS = Object.keys(CODE_CHECKS) as CodeCheckId[];

/** What the owner confirms, and what waits for it (the second table of §12.4). */
const MANUAL_CHECKS: Record<ConversionManualCheckId, { confirms: string; blocks: readonly string[] }> = {
  stripe_terms_url: { confirms: 'The Terms of Service URL is set in the Stripe Dashboard.', blocks: [CONSENT, FUNNEL] },
  terms_trial_section: { confirms: 'The public Terms (section 11) state the free-trial and renewal terms.', blocks: [FUNNEL] },
  counsel_consent_text: { confirms: 'Counsel approved the disclosure and consent wording of the web checkout.', blocks: [FUNNEL] },
  [RENEWAL_NOTICE_CHECK_ID]: {
    confirms: `Stripe's upcoming-renewal email is on, ${RENEWAL_NOTICE_MIN_DAYS} to ${RENEWAL_NOTICE_MAX_DAYS} days ahead, with the billing-portal link.`,
    blocks: [FUNNEL],
  },
  // The offers service requires this one on every platform before it shows the sentence (deadlineDecision).
  stripe_portal_no_save_switch: { confirms: 'The Stripe customer portal does not offer the exit-save price as a plan switch.', blocks: ALL_DEADLINES },
  stripe_statement_descriptor: { confirms: 'The Stripe statement descriptor names FitCircle.', blocks: [FUNNEL] },
  apps_122_live: { confirms: '1.2.2 is live in both stores.', blocks: [FUNNEL] },
  d11_funnel_free_path: { confirms: 'Decision D11 (the free path of the funnel) is recorded.', blocks: [FUNNEL] },
  play_resubscribe_off_annual_save: { confirms: 'Resubscribe is off for the exit-save base plan in Play Console.', blocks: [deadlineSwitch('android')] },
  d3_apple_gap_accepted: {
    confirms: "Decision D3: the owner accepts that Apple's Manage Subscriptions still lists the exit-save product for a lapsed subscriber.",
    blocks: [deadlineSwitch('ios')],
  },
  web_rules_reviewed: { confirms: 'Remote-config rules scoped to platform web were reviewed before the deploy.', blocks: [ROLLOUT_STEP_2] },
  lifecycle_copy_reviewed: { confirms: 'Live Pro lifecycle copy has no "unlimited" claim about scans.', blocks: [] },
};

const SWITCHES: ReadonlyArray<{ key: string; configKey: RemoteConfigKey; platforms: readonly RcPlatform[] }> = [
  { key: 'conversion_sprint_enabled', configKey: 'conversion_sprint_enabled', platforms: PLATFORMS },
  { key: RECAP, configKey: RECAP, platforms: PLATFORMS },
  { key: COMEBACK, configKey: COMEBACK, platforms: PLATFORMS },
  ...PLATFORMS.map((p) => ({ key: deadlineSwitch(p), configKey: DEADLINE as RemoteConfigKey, platforms: [p] })),
  { key: BILLING_V2, configKey: BILLING_V2, platforms: ['web'] },
  { key: CONSENT, configKey: CONSENT, platforms: ['web'] },
  { key: FUNNEL, configKey: FUNNEL, platforms: ['web'] },
];

// ---------------------------------------------------------------------------------------------
// Dependencies and small helpers
// ---------------------------------------------------------------------------------------------

export interface ReadinessDeps {
  now?: Date;
  fetch?: typeof fetch;
  trialSync?: () => Promise<TrialSyncStatus>;
  price?: (plan: WebPlan) => Promise<LivePrice | null>;
  /** Longest wait for one outside system; past it, its checks are `unknown`. */
  timeoutMs?: number;
}

interface Finding {
  status: Exclude<ReadinessStatus, 'manual'>;
  detail: string;
}
type Findings = Partial<Record<CodeCheckId, Finding>>;

const pass = (detail: string): Finding => ({ status: 'pass', detail });
const fail = (detail: string): Finding => ({ status: 'fail', detail });
const unknown = (detail: string): Finding => ({ status: 'unknown', detail });
const passIf = (ok: boolean, yes: string, no: string): Finding => (ok ? pass(yes) : fail(no));

const DEFAULT_TIMEOUT_MS = 20_000;
const VENDOR_REQUEST_TIMEOUT_MS = 6_000;

/** The value, or null after a failure or a timeout. Logs the kind of error only: vendor messages can quote ids. */
async function attempt<T>(what: string, ms: number, run: () => Promise<T>): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      run(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('timed out')), ms);
      }),
    ]);
  } catch (error) {
    console.warn(`[conversion/readiness] ${what} could not be read (${error instanceof Error ? error.name : 'error'})`);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------------------------
// Remote config
// ---------------------------------------------------------------------------------------------

type ConfigKeys = Awaited<ReturnType<typeof RemoteConfigService.listKeys>>['keys'];

/** Every stored rule and default, as a caller of 1.2.2 (apps) or the web would meet them. */
class ConfigView {
  constructor(
    private readonly keys: ConfigKeys,
    private readonly now: Date
  ) {}

  private rules(key: RemoteConfigKey): Array<{ id: string; audience: RcAudience; value: RemoteConfigValue }> {
    return (this.keys.find((k) => k.key === key)?.rules ?? []).flatMap((r) => {
      const value = validValue(key, r.value);
      const audience = audienceSchema.safeParse(r.audience);
      return r.enabled && value !== null && audience.success ? [{ id: r.id, audience: audience.data, value }] : [];
    });
  }

  private base(key: RemoteConfigKey): RemoteConfigValue {
    const stored = this.keys.find((k) => k.key === key)?.default;
    return (stored ? validValue(key, stored.value) : null) ?? codeDefault(key);
  }

  /** What a signed-out caller of an unknown country gets. `platform: null` = the value that holds everywhere. */
  effective(key: RemoteConfigKey, platform: RcPlatform | null): RemoteConfigValue {
    const facts = { userId: null, now: this.now, platform, appVersion: platform === 'ios' || platform === 'android' ? '1.2.2' : null, country: null };
    const hit = this.rules(key).find((r) => audienceMismatch(r.audience, facts, r.id) === null);
    return hit ? hit.value : this.base(key);
  }

  /** Every value somebody on this platform can get: conditional rules, then the first unconditional one or the default. */
  reachable(key: RemoteConfigKey, platform: RcPlatform): RemoteConfigValue[] {
    const out: RemoteConfigValue[] = [];
    for (const r of this.rules(key)) {
      if (r.audience.platforms && !r.audience.platforms.includes(platform)) continue;
      out.push(r.value);
      if (Object.entries(r.audience).every(([field, v]) => field === 'platforms' || v === undefined)) return out;
    }
    out.push(this.base(key));
    return out;
  }
}

const CONFIG_UNREADABLE = 'Remote config could not be read.';

function configFindings(view: ConfigView | null): Findings {
  if (!view) {
    const u = unknown(CONFIG_UNREADABLE);
    return {
      config_exit_save_keys: u,
      config_deadline_lockout_days: u,
      config_deadline_ios: u,
      config_deadline_android: u,
      config_web_checkout_terms_consent: u,
      config_web_billing_v2: u,
    };
  }
  const recorded = manualRecords(view);
  const notSold = PLATFORMS.filter(
    (p) =>
      view.effective('paywall_exit_save_enabled', p) !== 'on' ||
      !isExitSaveOffering(String(view.effective('paywall_exit_save_offering_id', p))) ||
      !isTieredPrimaryOffering(String(view.effective('paywall_offering_id', p)))
  );
  const dated = PLATFORMS.filter((p) => view.reachable(DEADLINE, p).includes('on'));
  const shortLockout = dated.filter((p) => view.reachable('trial_comeback_lockout_days', p).some((d) => typeof d !== 'number' || d < DEADLINE_MIN_LOCKOUT_DAYS));
  const deadline = (p: 'ios' | 'android', id: ConversionManualCheckId, name: string): Finding => {
    if (!dated.includes(p)) return pass(`No ${name} deadline rule is on.`);
    return passIf(hasManualCheck(recorded, id), `A ${name} deadline rule is on and ${id} is recorded.`, `A ${name} deadline rule is on but ${id} is not recorded.`);
  };
  const alwaysOnForWeb = (key: typeof CONSENT | typeof BILLING_V2): Finding =>
    passIf(view.reachable(key, 'web').every((v) => v === 'on'), `${key} is on for every web visitor.`, `${key} is off for some or all web visitors.`);

  return {
    config_exit_save_keys: passIf(
      notSold.length === 0,
      'The tiered primary offering and the exit-save offering are set and on for every platform.',
      `paywall_offering_id, paywall_exit_save_enabled or paywall_exit_save_offering_id is not set for: ${notSold.join(', ')}.`
    ),
    config_deadline_lockout_days:
      dated.length === 0
        ? pass('No deadline rule is on.')
        : passIf(
            shortLockout.length === 0,
            `trial_comeback_lockout_days is at least ${DEADLINE_MIN_LOCKOUT_DAYS} wherever a deadline rule is on.`,
            `trial_comeback_lockout_days can be under ${DEADLINE_MIN_LOCKOUT_DAYS} while a deadline rule is on for: ${shortLockout.join(', ')}.`
          ),
    config_deadline_ios: deadline('ios', 'd3_apple_gap_accepted', 'iOS'),
    config_deadline_android: deadline('android', 'play_resubscribe_off_annual_save', 'Android'),
    config_web_checkout_terms_consent: alwaysOnForWeb(CONSENT),
    config_web_billing_v2: alwaysOnForWeb(BILLING_V2),
  };
}

/** The owner's record. Only a value that holds for everyone counts, so a scoped rule cannot fake one. */
function manualRecords(view: ConfigView): string[] {
  const v = view.effective('conversion_manual_checks', null);
  return Array.isArray(v) ? v : [];
}

function manualChecks(view: ConfigView | null): ReadinessCheck[] {
  const recorded = view ? manualRecords(view) : [];
  return CONVERSION_MANUAL_CHECK_IDS.map((id) => {
    const { confirms, blocks } = MANUAL_CHECKS[id];
    const done = hasManualCheck(recorded, id);
    let note = '';
    if (!view) note = ` ${CONFIG_UNREADABLE}`;
    else if (id === RENEWAL_NOTICE_CHECK_ID) {
      const days = renewalNoticeDays(recorded);
      if (days !== null) note = ` Recorded: ${days} days${done ? '' : ' (outside the range)'}.`;
    }
    return { id, system: 'manual', status: done ? 'pass' : 'manual', detail: `${confirms}${note}`, blocks: [...blocks] };
  });
}

/** The offering pair a platform sells. A key that is not set yet falls back to the registry's option. */
interface OfferingPair {
  primary: string;
  exitSave: string;
}
function offeringPair(view: ConfigView | null, platform: RcPlatform): OfferingPair {
  const primary = view ? String(view.effective('paywall_offering_id', platform)) : '';
  const exitSave = view ? String(view.effective('paywall_exit_save_offering_id', platform)) : '';
  return {
    primary: isTieredPrimaryOffering(primary) ? primary : TIERED_PRIMARY_OFFERING_IDS[0],
    exitSave: isExitSaveOffering(exitSave) ? exitSave : (REMOTE_CONFIG_REGISTRY.paywall_exit_save_offering_id.options as readonly string[]).find((o) => isExitSaveOffering(o))!,
  };
}

// ---------------------------------------------------------------------------------------------
// Database
// ---------------------------------------------------------------------------------------------

type Probe = 'there' | 'missing' | 'unknown';
const MISSING_TABLE_CODES = new Set(['42P01', 'PGRST205']);

function probeOf(what: string, error: { code?: string } | null): Probe {
  if (!error) return 'there';
  if (MISSING_TABLE_CODES.has(error.code ?? '')) return 'missing';
  console.warn(`[conversion/readiness] ${what} could not be read (${error.code ?? 'error'})`);
  return 'unknown';
}

const tableFinding = (migration: string, probes: Probe[]): Finding => {
  if (probes.includes('missing')) return fail(`Migration ${migration} is not applied.`);
  if (probes.includes('unknown')) return unknown('The database could not be read.');
  return pass(`Migration ${migration} is applied.`);
};

const PROMO_SEEDS = [RECAP, COMEBACK];

async function databaseFindings(): Promise<Findings> {
  const db = createAdminSupabase();
  const [offers, events, sessions, promos] = await Promise.all([
    db.from('conversion_offers').select('id').limit(1),
    db.from('conversion_offer_events').select('id').limit(1),
    db.from('web_checkout_sessions').select('id').limit(1),
    db.from('promos').select('key').in('key', PROMO_SEEDS),
  ]);
  const seeded = new Set(((promos.data ?? []) as Array<{ key: string }>).map((r) => r.key));
  const missing = PROMO_SEEDS.filter((k) => !seeded.has(k));
  const promoProbe = probeOf('promos', promos.error);
  return {
    db_migration_153: tableFinding('153', [probeOf('conversion_offers', offers.error), probeOf('conversion_offer_events', events.error)]),
    db_migration_154: tableFinding('154', [probeOf('web_checkout_sessions', sessions.error)]),
    db_promo_seed_rows:
      promoProbe === 'unknown'
        ? unknown('The database could not be read.')
        : passIf(promoProbe === 'there' && missing.length === 0, 'Both promo rows of migration 153 exist.', `Promo rows missing: ${missing.join(', ')}.`),
  };
}

// ---------------------------------------------------------------------------------------------
// Stripe
// ---------------------------------------------------------------------------------------------

/** Env names that would bring a launch promo price back on the web. Looked up by prefix; the values are never read out. */
const LAUNCH_PROMO_ENV_PREFIX = 'NEXT_PUBLIC_LAUNCH_PROMO';
const launchPromoSet = () => Object.keys(process.env).some((name) => name.startsWith(LAUNCH_PROMO_ENV_PREFIX) && !!process.env[name]?.trim());

async function stripeFindings(price: NonNullable<ReadinessDeps['price']>): Promise<Findings> {
  const [monthly, annual, save] = await Promise.all([price('monthly'), price('annual'), price('annual_save')]);
  // livePrice already requires an active, per-unit price that bills every month (monthly) or every year (annual, exit-save).
  const priceFinding = (plan: WebPlan, live: LivePrice | null, name: string, period: string): Finding => {
    if (live) return pass(`The ${name} price is readable and bills every ${period}.`);
    if (!priceIdFor(plan)) return fail(`No ${name} price is configured.`);
    // Not one price answered: that is Stripe being out of reach, not a bad price.
    if (!monthly && !annual && !save) return unknown('Stripe could not be read (no key here, or no answer).');
    return fail(`The ${name} price could not be read, or is not an active price billed every ${period}.`);
  };
  let cheaper: Finding;
  if (!annual || !save) {
    cheaper = unknown('The annual and exit-save prices must both be readable first.');
  } else if (annual.currency !== save.currency) {
    cheaper = fail('The annual and exit-save prices are in different currencies.');
  } else {
    const comparison = priceComparison({
      kind: 'plan',
      offerAmount: save.unitAmount,
      offerCurrency: save.currency,
      referenceAmount: annual.unitAmount,
      referenceCurrency: annual.currency,
      minPercent: EXIT_SAVE_MIN_PERCENT,
    });
    cheaper = comparison
      ? pass(`Same currency; the exit-save price is ${comparison.percent}% lower.`)
      : fail(`The exit-save price is not at least ${EXIT_SAVE_MIN_PERCENT}% lower than the annual price.`);
  }
  const stillSet = [...(launchCouponId() ? ['the launch coupon variable'] : []), ...(launchPromoSet() ? ['the public launch-promo variable'] : [])];
  return {
    stripe_price_monthly: priceFinding('monthly', monthly, 'monthly', 'month'),
    stripe_price_annual: priceFinding('annual', annual, 'annual', 'year'),
    stripe_price_annual_save: priceFinding('annual_save', save, 'exit-save', 'year'),
    stripe_exit_save_cheaper: cheaper,
    stripe_launch_promo_unset: passIf(stillSet.length === 0, 'The launch coupon and launch-promo variables are not set.', `Still set: ${stillSet.join(' and ')}.`),
    stripe_trial_days: passIf(webTrialEnabled(), 'The web trial is on.', 'STRIPE_TRIAL_DAYS is not above 0, so web checkout starts no trial.'),
  };
}

// ---------------------------------------------------------------------------------------------
// RevenueCat (API v2, GET only)
// ---------------------------------------------------------------------------------------------

const RC_PAGE = 100;
const RC_MAX_PAGES = 10;
const ANNUAL_PACKAGE = '$rc_annual';

interface RcProduct {
  id: string;
  storeId: string;
}
interface RcCatalog {
  /** Offering lookup key → products of its annual package; null = no annual package. A missing key = no such offering. */
  annual: Map<string, RcProduct[] | null>;
  /** RevenueCat product ids attached to the Pro entitlement. */
  entitled: Set<string>;
}

type JsonObject = Record<string, unknown>;
const isObject = (v: unknown): v is JsonObject => typeof v === 'object' && v !== null && !Array.isArray(v);

/** null when RevenueCat is not configured; throws when it cannot be read or answers in an unexpected shape. */
async function readRevenueCat(offerings: readonly string[], doFetch: typeof fetch): Promise<RcCatalog | null> {
  const apiKey = process.env.REVENUECAT_SECRET_API_KEY;
  const projectId = process.env.REVENUECAT_PROJECT_ID;
  if (!apiKey || !projectId) return null;
  const base = `https://api.revenuecat.com/v2/projects/${encodeURIComponent(projectId)}`;

  const list = async (path: string): Promise<JsonObject[]> => {
    const out: JsonObject[] = [];
    let after: string | null = null;
    for (let page = 0; page < RC_MAX_PAGES; page++) {
      const url: string = `${base}${path}?limit=${RC_PAGE}${after ? `&starting_after=${encodeURIComponent(after)}` : ''}`;
      const res = await doFetch(url, { method: 'GET', headers: { Authorization: `Bearer ${apiKey}` }, cache: 'no-store', signal: AbortSignal.timeout(VENDOR_REQUEST_TIMEOUT_MS) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body: unknown = await res.json();
      if (!isObject(body) || !Array.isArray(body.items) || !body.items.every(isObject)) throw new Error('unexpected shape');
      out.push(...body.items);
      if (!body.next_page) return out;
      // next_page is a relative URL; only its cursor is used, so a request never leaves `base`.
      after = typeof body.next_page === 'string' ? new URL(body.next_page, base).searchParams.get('starting_after') : null;
      if (!after) throw new Error('unexpected shape');
    }
    throw new Error('too many pages');
  };
  const idOf = (o: JsonObject): string => {
    if (typeof o.id !== 'string') throw new Error('unexpected shape');
    return encodeURIComponent(o.id);
  };

  const entitlementKey = process.env.REVENUECAT_ENTITLEMENT || 'fitcircle_pro';
  const [allOfferings, entitlements] = await Promise.all([list('/offerings'), list('/entitlements')]);

  const annual: RcCatalog['annual'] = new Map();
  for (const lookupKey of new Set(offerings)) {
    const offering = allOfferings.find((o) => o.lookup_key === lookupKey);
    if (!offering) continue;
    const pkg = (await list(`/offerings/${idOf(offering)}/packages`)).find((p) => p.lookup_key === ANNUAL_PACKAGE);
    if (!pkg) {
      annual.set(lookupKey, null);
      continue;
    }
    const products = (await list(`/packages/${idOf(pkg)}/products`)).map((item): RcProduct => {
      // A package lists { product, eligibility_criteria } pairs.
      const p = isObject(item.product) ? item.product : item;
      if (typeof p.id !== 'string' || typeof p.store_identifier !== 'string') throw new Error('unexpected shape');
      return { id: p.id, storeId: p.store_identifier };
    });
    annual.set(lookupKey, products);
  }

  const entitlement = entitlements.find((e) => e.lookup_key === entitlementKey);
  const entitled = new Set(entitlement ? (await list(`/entitlements/${idOf(entitlement)}/products`)).map((p) => String(p.id)) : []);
  return { annual, entitled };
}

const RC_UNREADABLE = 'RevenueCat offerings could not be read (missing or limited API key, or no answer).';

function revenueCatFindings(catalog: RcCatalog | null, pairs: readonly OfferingPair[]): Findings {
  if (!catalog) {
    const u = unknown(RC_UNREADABLE);
    return { revenuecat_primary_offering: u, revenuecat_exit_save_offering: u, revenuecat_products_entitled: u };
  }
  const offeringFinding = (ids: string[]): Finding => {
    const problems = ids.flatMap((id) => {
      const products = catalog.annual.get(id);
      if (products === undefined) return [`${id} does not exist`];
      return products === null || products.length === 0 ? [`${id} has no annual package with a product`] : [];
    });
    return passIf(problems.length === 0, `${ids.join(', ')}: exists with an annual package.`, `${problems.join('; ')}.`);
  };
  const primaries = [...new Set(pairs.map((p) => p.primary))];
  const exits = [...new Set(pairs.map((p) => p.exitSave))];
  const primary = offeringFinding(primaries);
  const exitSave = offeringFinding(exits);
  const products = [...primaries, ...exits].flatMap((id) => catalog.annual.get(id) ?? []);
  const loose = new Set(products.filter((p) => !catalog.entitled.has(p.id)).map((p) => p.id)).size;
  return {
    revenuecat_primary_offering: primary,
    revenuecat_exit_save_offering: exitSave,
    revenuecat_products_entitled:
      primary.status !== 'pass' || exitSave.status !== 'pass'
        ? fail('Both offerings need an annual package first.')
        : passIf(loose === 0, 'Every annual product of both offerings is attached to the Pro entitlement.', `${loose} annual product(s) of the offerings are not attached to the Pro entitlement.`),
  };
}

// ---------------------------------------------------------------------------------------------
// Stores (Trial Sync status) and trial_days
// ---------------------------------------------------------------------------------------------

/** The free trials the annual plan of the tiered primary and of the exit-save offering must carry (days). */
const PRIMARY_TRIAL_DAYS = 7;
const EXIT_SAVE_TRIAL_DAYS = 3;

interface StoreProduct {
  excluded: boolean;
  /** Length of each live introductory offer; null = not a free trial of whole days. */
  trials: Array<number | null>;
  /** Trial territories without a live free trial (App Store). */
  uncovered: number;
}

/** The store's products under the ids RevenueCat stores for them (Play: `productId:basePlanId`). */
function storeProducts(status: TrialSyncStatus, platform: 'ios' | 'android'): Map<string, StoreProduct> {
  if (platform === 'ios') {
    return new Map(
      status.appStore.subscriptions.map((s) => {
        const live = s.offers.filter((o) => o.timing === 'current');
        const free = new Set(live.filter((o) => o.offerMode === 'FREE_TRIAL').map((o) => o.territory));
        return [
          s.productId,
          {
            excluded: s.excluded === true,
            trials: live.map((o) => (o.offerMode === 'FREE_TRIAL' ? o.days : null)),
            uncovered: status.appStore.territories.filter((t) => !free.has(t)).length,
          },
        ];
      })
    );
  }
  return new Map(
    status.googlePlay.basePlans.map((b) => [
      `${b.productId}:${b.basePlanId}`,
      { excluded: b.excluded === true, trials: b.offers.filter((o) => o.state === 'ACTIVE' && o.trialDuration !== null).map((o) => o.trialDays), uncovered: 0 },
    ])
  );
}

function storeFindings(status: TrialSyncStatus | null, catalog: RcCatalog | null, pairFor: (p: RcPlatform) => OfferingPair): Findings {
  const forStore = (platform: 'ios' | 'android'): { primary: Finding; exitSave: Finding } => {
    const name = platform === 'ios' ? 'App Store' : 'Google Play';
    const store = platform === 'ios' ? status?.appStore : status?.googlePlay;
    const both = (f: Finding) => ({ primary: f, exitSave: f });
    if (!status || !store || !store.configured || store.error) return both(unknown(`${name} could not be read (no store credentials here, or no answer).`));
    if (!catalog) return both(unknown('The store products are looked up through the RevenueCat offerings, which could not be read.'));
    const products = storeProducts(status, platform);
    const pair = pairFor(platform);
    const find = (offering: string) => (catalog.annual.get(offering) ?? []).map((p) => products.get(p.storeId)).find((p) => p !== undefined);
    const hasTrial = (p: StoreProduct, days: number) => (days === 0 ? p.trials.length === 0 : p.trials.length > 0 && p.trials.every((t) => t === days));

    const primary = find(pair.primary);
    const exitSave = find(pair.exitSave);
    const exitDays = pair.exitSave === EXIT_SAVE_NO_TRIAL_OFFERING_ID ? 0 : EXIT_SAVE_TRIAL_DAYS;
    const exitTrial = exitDays === 0 ? 'no free trial' : `a ${exitDays}-day trial`;
    const exitProblems = exitSave
      ? [...(exitSave.excluded ? [] : ['it is not in trial_sync_excluded_products']), ...(hasTrial(exitSave, exitDays) ? [] : [`it does not have ${exitTrial}`])]
      : [];
    return {
      primary: !primary
        ? fail(`No ${name} product matches the annual package of ${pair.primary}.`)
        : passIf(
            hasTrial(primary, PRIMARY_TRIAL_DAYS) && primary.uncovered === 0,
            `The primary annual plan has a ${PRIMARY_TRIAL_DAYS}-day trial.`,
            hasTrial(primary, PRIMARY_TRIAL_DAYS)
              ? `The primary annual plan has no trial in ${primary.uncovered} of the trial territories.`
              : `The primary annual plan does not have a ${PRIMARY_TRIAL_DAYS}-day trial.`
          ),
      exitSave: !exitSave
        ? fail(`No ${name} product matches the annual package of ${pair.exitSave}.`)
        : passIf(exitProblems.length === 0, `The exit-save plan is excluded from trial sync and has ${exitTrial}.`, `Exit-save plan: ${exitProblems.join('; ')}.`),
    };
  };
  const ios = forStore('ios');
  const android = forStore('android');

  // trial_days is the length the apps write and the length Stripe Checkout uses; excluded products do not count.
  const ascDays = status && status.appStore.configured && !status.appStore.error ? status.appStore.days : undefined;
  const playDays = status && status.googlePlay.configured && !status.googlePlay.error ? status.googlePlay.days : undefined;
  const effective = status?.remoteConfig.effective ?? null;
  const matches = (platform: RcPlatform, stores: Array<number | null | undefined>): Finding => {
    if (!effective || stores.every((d) => d === undefined)) return unknown('The store trial length could not be read.');
    if (stores.some((d) => d === null)) return fail('The store has no single trial length to compare with.');
    if (stores.some((d) => d !== undefined && d !== effective[platform])) {
      return fail(`trial_days is ${effective[platform]} but the store trial is ${[...new Set(stores.filter((d) => d !== undefined))].join(' / ')} days.`);
    }
    // One of the two stores unread: what was read agrees, but that is not yet a pass.
    if (stores.includes(undefined)) return unknown('Only one store could be read.');
    return pass(`trial_days and the store trial are both ${effective[platform]} days.`);
  };
  return {
    store_ios_primary_trial: ios.primary,
    store_ios_exit_save: ios.exitSave,
    store_android_primary_trial: android.primary,
    store_android_exit_save: android.exitSave,
    config_trial_days_ios: matches('ios', [ascDays]),
    config_trial_days_android: matches('android', [playDays]),
    config_trial_days_web: matches('web', [ascDays, playDays]),
  };
}

// ---------------------------------------------------------------------------------------------
// The view
// ---------------------------------------------------------------------------------------------

function switchValue(view: ConfigView | null, key: RemoteConfigKey, platforms: readonly RcPlatform[]): string | null {
  if (!view) return null;
  // The value for everyone, and when a rule (country, percent, listed users) gives some people
  // another one, that too: a partial rollout must not read as "off".
  const values = platforms.map((p) => {
    const value = String(view.effective(key, p));
    const others = [...new Set(view.reachable(key, p).map(String))].filter((v) => v !== value);
    return others.length > 0 ? `${value} (${others.join(' / ')} for some)` : value;
  });
  return new Set(values).size === 1 ? values[0] : platforms.map((p, i) => `${p}=${values[i]}`).join(', ');
}

/** Every check and switch of §12.4. One system that cannot be read makes its own checks `unknown`, never the whole view. */
export async function conversionReadiness(deps: ReadinessDeps = {}): Promise<ConversionReadiness> {
  const now = deps.now ?? new Date();
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const config = attempt('remote config', timeoutMs, () => RemoteConfigService.listKeys()).then((r) => (r ? new ConfigView(r.keys, now) : null));
  const catalogOf = async () => {
    const view = await config;
    const offerings = PLATFORMS.map((p) => offeringPair(view, p)).flatMap((p) => [p.primary, p.exitSave]);
    return attempt('RevenueCat', timeoutMs, () => readRevenueCat(offerings, deps.fetch ?? fetch));
  };
  const [view, database, stripe, catalog, stores] = await Promise.all([
    config,
    attempt('the database', timeoutMs, databaseFindings),
    attempt('Stripe', timeoutMs, () => stripeFindings(deps.price ?? livePrice)),
    catalogOf(),
    attempt('the stores', timeoutMs, deps.trialSync ?? (() => TrialSyncService.fromEnv().status())),
  ]);
  const pairFor = (p: RcPlatform) => offeringPair(view, p);
  const findings: Findings = {
    ...database,
    ...stripe,
    ...revenueCatFindings(catalog, PLATFORMS.map(pairFor)),
    ...storeFindings(stores, catalog, pairFor),
    ...configFindings(view),
  };

  const checks: ReadinessCheck[] = [
    ...CODE_CHECK_IDS.map((id) => ({
      id,
      system: CODE_CHECKS[id].system,
      ...(findings[id] ?? unknown('This system could not be read.')),
      blocks: [...CODE_CHECKS[id].blocks],
    })),
    ...manualChecks(view),
  ];
  const switches = SWITCHES.map(({ key, configKey, platforms }) => {
    const blockers = checks.filter((c) => c.blocks.includes(key));
    return { key, value: switchValue(view, configKey, platforms), ready: blockers.every((c) => c.status === 'pass'), blockedBy: blockers.map((c) => c.id) };
  });
  return { generatedAt: now.toISOString(), checks, switches };
}
