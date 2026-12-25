import * as Sentry from '@sentry/nextjs';

import { createAdminSupabase } from '../supabase-admin';

import { ComplimentaryGrantService } from './complimentary-grant-service';
import { PromoService } from './promo-service';

/**
 * SubscriptionService — the ONLY code that writes subscription state (MONETIZATION-PLAN.md).
 *
 * RevenueCat is the source of truth for purchases across App Store / Play / Stripe;
 * profiles.subscription_* is our entitlement cache, written exclusively by
 * `processRevenueCatEvent` (called from POST /api/webhooks/revenuecat and the daily
 * reconcile cron). The Stripe webhook never writes entitlement state — it only
 * forwards receipts to RevenueCat, which then emits the events handled here.
 *
 * Guarantees:
 *  - Idempotent: each RevenueCat event id is processed at most once
 *    (subscription_events PK insert is the check).
 *  - Ordered: events older than profiles.subscription_synced_at are skipped.
 *  - Fail-closed identity: app_user_id must be a UUID matching a profile row;
 *    anything else is recorded and skipped (200 to RevenueCat — retrying won't fix it).
 */

/** The subset of a RevenueCat webhook body's `event` object we consume. */
export interface RevenueCatEvent {
  id: string;
  type: string;
  app_user_id: string;
  product_id?: string;
  period_type?: string; // NORMAL | TRIAL | INTRO | PROMOTIONAL
  event_timestamp_ms?: number;
  purchased_at_ms?: number;
  expiration_at_ms?: number | null;
  grace_period_expiration_at_ms?: number | null;
  store?: string; // APP_STORE | MAC_APP_STORE | PLAY_STORE | STRIPE | PROMOTIONAL | AMAZON
  environment?: string; // SANDBOX | PRODUCTION
  cancel_reason?: string; // UNSUBSCRIBE | BILLING_ERROR | DEVELOPER_INITIATED | PRICE_INCREASE | CUSTOMER_SUPPORT | UNKNOWN
  new_product_id?: string;
  price?: number | null; // USD
  price_in_purchased_currency?: number | null;
  currency?: string | null;
  transaction_id?: string | null;
  transferred_from?: string[];
  transferred_to?: string[];
  /** RENEWAL only: true when this renewal is a free trial converting to paid. */
  is_trial_conversion?: boolean;
  /**
   * The RevenueCat offering the purchase was made from. Not read here: it is stored with the event
   * (`subscription_events.raw`) and read there by the comeback offer rules
   * (lib/conversion/offers/rules.ts), which never key on a product id.
   */
  presented_offering_id?: string | null;
  /** RevenueCat customer attributes, e.g. `$mediaSource: { value, updated_at_ms }` (ads attribution fallback). */
  subscriber_attributes?: Record<string, { value?: string | null } | undefined>;
  country_code?: string | null;
}

export type ProcessOutcome =
  | 'applied'
  | 'already_processed'
  | 'stale_event'
  | 'unknown_user'
  | 'ignored';

/**
 * RevenueCat event types that never change entitlement state. Anything that is
 * neither handled in `mapEvent` nor listed here is a type we have not reviewed:
 * it is recorded and reported to Sentry so a new event can't be silently dropped.
 */
const NO_ENTITLEMENT_EFFECT = new Set([
  'TEST',
  'INVOICE_ISSUANCE', // Web Billing invoice created; the RENEWAL/INITIAL_PURCHASE carries the state
  'VIRTUAL_CURRENCY_TRANSACTION',
  'EXPERIMENT_ENROLLMENT',
]);

/**
 * A purchase by the person in a store: the events the comeback offer reconcile follows
 * (docs/CONVERSION_SPRINT_SPEC.md §4.4). PRODUCT_CHANGE and UNCANCELLATION are not purchases by a
 * lapsed trialist, and PROMOTIONAL (grants) is not a store. Never keyed on a product id.
 */
const COMEBACK_PURCHASE_TYPES = new Set(['INITIAL_PURCHASE', 'RENEWAL', 'NON_RENEWING_PURCHASE']);
const COMEBACK_PURCHASE_STORES = new Set(['APP_STORE', 'MAC_APP_STORE', 'PLAY_STORE', 'STRIPE']);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface RevenueCatState {
  active: boolean;
  trialing: boolean;
  expiresAt: string | null;
  willRenew: boolean;
  platform: 'app_store' | 'play_store' | 'stripe' | 'promotional' | null;
  productId: string | null;
  /** The subscription giving access is a store sandbox (test) purchase. */
  sandbox?: boolean;
  /** Renewal payment failed; access continues through the store's grace / billing retry. */
  billingIssue?: boolean;
}

function mapStore(store: string | undefined): string | null {
  switch (store) {
    case 'APP_STORE':
    case 'MAC_APP_STORE':
      return 'app_store';
    case 'PLAY_STORE':
      return 'play_store';
    case 'STRIPE':
      return 'stripe';
    case 'PROMOTIONAL':
      return 'promotional';
    default:
      return null;
  }
}

function toIso(ms: number | null | undefined): string | null {
  return typeof ms === 'number' && Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

interface EntitlementPatch {
  subscription_tier?: 'free' | 'premium';
  subscription_status?: 'trialing' | 'active' | 'cancelled' | 'past_due';
  subscription_expires_at?: string | null;
  subscription_will_renew?: boolean;
  subscription_platform?: string | null;
  subscription_product_id?: string | null;
}

interface PaymentInsert {
  amount: number;
  status: 'succeeded' | 'refunded';
  type: 'subscription' | 'refund';
  description: string;
}

export interface PriorTrial {
  trial_started_at: string | null;
  trial_ends_at: string | null;
  trial_converted_at: string | null;
}

/**
 * A RENEWAL counts as the trial's conversion only this long after the trial
 * ended (store billing retry). Later renewals belong to a subscription bought
 * after the trial lapsed.
 */
export const TRIAL_CONVERSION_WINDOW_MS = 30 * 86_400_000;

/**
 * Pure trial bookkeeping for one RevenueCat event (ONBOARDING_V2 §3.2):
 *  - INITIAL_PURCHASE + period_type TRIAL → a new trial: started/ends set,
 *    converted + reminder cleared (a later trial on another store is a new trial).
 *  - the first RENEWAL after a trial (RevenueCat's is_trial_conversion, or a
 *    trial on record that hasn't converted) → trial_converted_at.
 *  - INTRO / NORMAL purchases and everything else → no change.
 */
export function trialPatchFor(event: RevenueCatEvent, prior: PriorTrial | null): Record<string, string | null> | null {
  const at = toIso(event.event_timestamp_ms) ?? toIso(event.purchased_at_ms) ?? new Date().toISOString();
  if (event.type === 'INITIAL_PURCHASE' && event.period_type === 'TRIAL') {
    return {
      trial_started_at: toIso(event.purchased_at_ms) ?? at,
      trial_ends_at: toIso(event.expiration_at_ms),
      trial_converted_at: null,
      trial_reminder_sent_at: null,
    };
  }
  if (event.type === 'RENEWAL') {
    if (prior?.trial_converted_at) return null;
    // is_trial_conversion also covers a trial we never saw start (webhook gap).
    if (event.is_trial_conversion === true) return { trial_converted_at: at };
    if (prior?.trial_started_at) {
      const endsMs = prior.trial_ends_at ? Date.parse(prior.trial_ends_at) : Date.parse(prior.trial_started_at);
      if (Date.parse(at) <= endsMs + TRIAL_CONVERSION_WINDOW_MS) return { trial_converted_at: at };
    }
  }
  return null;
}

function reportUnhandledEvent(event: RevenueCatEvent): void {
  console.warn('[SubscriptionService] unhandled RevenueCat event type:', event.type, event.id);
  try {
    Sentry.captureMessage(`revenuecat_unhandled_event: ${event.type}`, {
      level: 'warning',
      fingerprint: ['revenuecat-unhandled-event', event.type],
      tags: { rc_event_type: event.type, store: event.store ?? 'unknown' },
      extra: { event_id: event.id, user_id: event.app_user_id },
    });
  } catch {
    // Reporting must never fail the webhook.
  }
}

export class SubscriptionService {
  /**
   * Apply one RevenueCat webhook event. Returns the outcome (all outcomes except
   * transient DB failures should be answered with HTTP 200 so RevenueCat stops retrying).
   * With `apply: false` the event is recorded for audit but no state changes
   * (used for SANDBOX events reaching production).
   */
  static async processRevenueCatEvent(
    event: RevenueCatEvent,
    options: { apply?: boolean } = {}
  ): Promise<ProcessOutcome> {
    const apply = options.apply !== false;
    const supabase = createAdminSupabase();

    // 0. Resolve the subject user up front. subscription_events.user_id has a FK to
    // profiles, so an app_user_id that is not (or no longer) a profile — RevenueCat's
    // "send test event" uses a random UUID — must be recorded with user_id = null
    // rather than failing the insert.
    const profile = UUID_RE.test(event.app_user_id)
      ? (
          await supabase
            .from('profiles')
            .select('id, subscription_synced_at')
            .eq('id', event.app_user_id)
            .maybeSingle()
        ).data
      : null;

    // 1. Idempotency: the PK insert is the check. A duplicate delivery conflicts and we stop.
    const { error: insertError } = await supabase.from('subscription_events').insert({
      id: event.id,
      user_id: profile?.id ?? null,
      type: event.type,
      store: event.store ?? null,
      environment: event.environment ?? null,
      event_timestamp: toIso(event.event_timestamp_ms),
      raw: event,
    });
    if (insertError) {
      if (insertError.code === '23505') return 'already_processed'; // unique_violation
      throw new Error(`subscription_events insert failed: ${insertError.message}`);
    }

    if (!apply || event.type === 'TEST') return 'ignored';

    // TRANSFER moves entitlements between app_user_ids and has no single subject user.
    if (event.type === 'TRANSFER') {
      return this.applyTransfer(event);
    }

    // 2. Resolve the user. app_user_id is always our profiles.id (clients call logIn(userId)
    // before purchase); anonymous RevenueCat ids ($RCAnonymousID:...) are recorded + skipped.
    if (!UUID_RE.test(event.app_user_id)) {
      console.warn('[SubscriptionService] non-UUID app_user_id, skipping:', event.app_user_id, event.type);
      return 'unknown_user';
    }
    if (!profile) {
      console.warn('[SubscriptionService] no profile for app_user_id, skipping:', event.app_user_id);
      return 'unknown_user';
    }

    // 3. Out-of-order guard: never apply an event older than what we've already applied.
    const eventIso = toIso(event.event_timestamp_ms);
    if (
      eventIso &&
      profile.subscription_synced_at &&
      new Date(eventIso).getTime() <= new Date(profile.subscription_synced_at).getTime()
    ) {
      // RevenueCat delivers concurrent events in any order (BILLING_ISSUE + CANCELLATION
      // are emitted in the same second; the later one can land first). Never apply an
      // older event on top of a newer one — re-read the customer's truth instead, so the
      // dropped event's state isn't lost. Best effort: the daily reconcile is the backstop.
      if (event.type !== 'TEST') {
        try {
          await this.syncFromRevenueCat(profile.id);
        } catch (err: any) {
          console.warn('[SubscriptionService] stale-event resync failed:', profile.id, event.type, err?.message);
        }
      }
      // The purchase event is stored (step 1) even though it is not applied here. This is the
      // usual path of an in-app purchase: the app's sync call lands before the webhook.
      await this.reconcileComebackOffer(profile.id, event);
      return 'stale_event';
    }

    // REFUND_REVERSED: the store undid a refund, so access comes back. The event
    // doesn't carry a reliable expiry, so re-read the truth from RevenueCat.
    if (event.type === 'REFUND_REVERSED') {
      await this.syncFromRevenueCat(profile.id);
      return 'applied';
    }

    // 4. Map event type → entitlement patch (+ optional payments row).
    const mapped = this.mapEvent(event);
    if (!mapped) {
      if (!NO_ENTITLEMENT_EFFECT.has(event.type)) reportUnhandledEvent(event);
      return 'ignored';
    }

    const { patch, payment } = mapped;
    // A backend-issued complimentary grant outranks any store downgrade
    // (expiration, cancellation, refund): re-pin the grant and only record the
    // payment row, never drop the user to free.
    if (patch.subscription_tier === 'free' && (await ComplimentaryGrantService.holdIfGranted(profile.id))) {
      console.log('[SubscriptionService] downgrade held by complimentary grant:', profile.id, event.type);
      return 'applied';
    }
    // Strip undefined keys — they mean "leave unchanged", never "overwrite with null".
    const update: Record<string, unknown> = {
      subscription_synced_at: eventIso ?? new Date().toISOString(),
    };
    for (const [key, value] of Object.entries(patch)) {
      if (value !== undefined) update[key] = value;
    }
    const { error: updateError } = await supabase
      .from('profiles')
      .update(update)
      .eq('id', profile.id);
    if (updateError) throw new Error(`profiles update failed: ${updateError.message}`);

    // Trial bookkeeping (migration 112): best-effort, never fails the event.
    await this.applyTrialBookkeeping(profile.id, event);

    // Promo conversion hook (pro_value → Subscription Started). No-op while promos are off; never throws.
    if (event.type === 'INITIAL_PURCHASE') await PromoService.recordConversion(profile.id, 'subscription_started');

    // 1.1.5 streak save backstop (ENGAGEMENT_115_SPEC §5.3): a user who opened a save offer and then
    // went Pro gets that day protected even if the app never calls activate. Never throws.
    if (patch.subscription_tier === 'premium') {
      await import('./streak-save-service')
        .then(({ StreakSaveService }) => StreakSaveService.applyAfterPurchase(profile.id))
        .catch((err: any) => console.error('[SubscriptionService] streak save backstop failed:', err?.message));
    }

    if (payment) {
      const { error: paymentError } = await supabase.from('payments').insert({
        user_id: profile.id,
        amount: payment.amount,
        currency: event.currency ?? 'USD',
        status: payment.status,
        type: payment.type,
        description: payment.description,
        processed_at: toIso(event.purchased_at_ms) ?? new Date().toISOString(),
        metadata: {
          rc_event_id: event.id,
          rc_event_type: event.type,
          store: event.store ?? null,
          product_id: event.product_id ?? null,
          period_type: event.period_type ?? null,
          transaction_id: event.transaction_id ?? null,
        },
      });
      // A payments failure shouldn't lose the entitlement write; log loudly instead.
      if (paymentError) {
        console.error('[SubscriptionService] payments insert failed:', paymentError.message, event.id);
      }
    }

    // After the grant and the payments row, so nothing above depends on it.
    await this.reconcileComebackOffer(profile.id, event);

    return 'applied';
  }

  /**
   * Comeback offer follower (docs/CONVERSION_SPRINT_SPEC.md §4.4): after a STORED store purchase
   * event, close the person's live comeback offer (`redeemed` when the purchase followed a claim,
   * else `void`). It is decided from stored subscription_events rows, so it gives the same result
   * on the `stale_event` exit as on the applied one. For a person with no live offer it is one
   * indexed read.
   *
   * A follower, like the streak save backstop: lazy import with `.catch`. It never throws into the
   * webhook and never changes the outcome.
   */
  private static async reconcileComebackOffer(userId: string, event: RevenueCatEvent): Promise<void> {
    if (!COMEBACK_PURCHASE_TYPES.has(event.type) || !COMEBACK_PURCHASE_STORES.has(event.store ?? '')) return;
    await import('../conversion/offers/service')
      .then(({ ConversionOfferService }) => ConversionOfferService.reconcilePurchases(userId))
      .catch((err: unknown) => console.error('[SubscriptionService] comeback offer reconcile failed:', err instanceof Error ? err.message : String(err)));
  }

  /**
   * The event-mapping table (see docs plan §A Phase 1). Returns null for event
   * types we deliberately ignore.
   */
  private static mapEvent(
    event: RevenueCatEvent
  ): { patch: EntitlementPatch; payment: PaymentInsert | null } | null {
    const platform = mapStore(event.store);
    const expiresAt = toIso(event.expiration_at_ms);
    const price = typeof event.price === 'number' ? event.price : 0;
    const common = {
      subscription_platform: platform,
      subscription_product_id: event.product_id ?? null,
    };

    switch (event.type) {
      case 'INITIAL_PURCHASE': {
        // period_type: TRIAL = free trial (length set by the store offer; the end is expiration_at_ms); INTRO = a
        // PAID introductory price (pay-up-front / discounted first period) —
        // recorded at its real price and treated as an active subscription,
        // never as a trial; NORMAL / PROMOTIONAL = full price.
        const isTrial = event.period_type === 'TRIAL';
        const isIntro = event.period_type === 'INTRO';
        return {
          patch: {
            ...common,
            subscription_tier: 'premium',
            subscription_status: isTrial ? 'trialing' : 'active',
            subscription_expires_at: expiresAt,
            subscription_will_renew: true,
          },
          payment: {
            amount: isTrial ? 0 : price,
            status: 'succeeded',
            type: 'subscription',
            description: isTrial
              ? 'Pro trial started'
              : isIntro
                ? 'Pro subscription started (intro offer)'
                : 'Pro subscription started',
          },
        };
      }

      case 'RENEWAL':
        return {
          patch: {
            ...common,
            subscription_tier: 'premium',
            subscription_status: 'active',
            subscription_expires_at: expiresAt,
            subscription_will_renew: true,
          },
          payment: {
            amount: price,
            status: 'succeeded',
            type: 'subscription',
            description: 'Pro subscription renewed',
          },
        };

      case 'CANCELLATION': {
        // UNSUBSCRIBE = auto-renew turned off: access is retained until expiry
        // (EXPIRATION downgrades later). Refund-shaped reasons downgrade immediately.
        const isRefund =
          event.cancel_reason === 'CUSTOMER_SUPPORT' || event.cancel_reason === 'DEVELOPER_INITIATED';
        if (!isRefund) {
          return { patch: { subscription_will_renew: false }, payment: null };
        }
        return {
          patch: {
            ...common,
            subscription_tier: 'free',
            subscription_status: 'cancelled',
            subscription_expires_at: new Date().toISOString(),
            subscription_will_renew: false,
          },
          payment: {
            amount: price,
            status: 'refunded',
            type: 'refund',
            description: 'Pro subscription refunded',
          },
        };
      }

      case 'UNCANCELLATION':
        return { patch: { subscription_will_renew: true }, payment: null };

      case 'EXPIRATION':
        return {
          patch: {
            subscription_tier: 'free',
            subscription_status: 'cancelled',
            subscription_will_renew: false,
          },
          payment: null,
        };

      case 'BILLING_ISSUE':
        return {
          patch: {
            subscription_status: 'past_due',
            subscription_will_renew: true,
            // While in grace the store keeps access alive until this date.
            subscription_expires_at: toIso(event.grace_period_expiration_at_ms) ?? undefined,
          },
          payment: null,
        };

      case 'PRODUCT_CHANGE':
        // Takes effect at next renewal (a RENEWAL event follows); record the pending product.
        return {
          patch: {
            subscription_product_id: event.new_product_id ?? event.product_id ?? null,
            subscription_will_renew: true,
          },
          payment: null,
        };

      case 'NON_RENEWING_PURCHASE':
        // Lifetime: premium forever (expires_at NULL), nothing to renew.
        return {
          patch: {
            ...common,
            subscription_tier: 'premium',
            subscription_status: 'active',
            subscription_expires_at: null,
            subscription_will_renew: false,
          },
          payment: {
            amount: price,
            status: 'succeeded',
            type: 'subscription',
            description: 'Pro lifetime purchased',
          },
        };

      case 'SUBSCRIPTION_PAUSED':
        return { patch: { subscription_will_renew: false }, payment: null };

      case 'SUBSCRIPTION_EXTENDED': {
        // The store moved the expiry out: Google Play defers a renewal charge by up
        // to 24 h (a RENEWAL or BILLING_ISSUE follows), or a developer/App Store
        // extension. Access continues to the new date; the period type is unchanged.
        if (!expiresAt) return null;
        return {
          patch: {
            subscription_tier: 'premium',
            subscription_status: event.period_type === 'TRIAL' ? 'trialing' : 'active',
            subscription_expires_at: expiresAt,
          },
          payment: null,
        };
      }

      case 'TEMPORARY_ENTITLEMENT_GRANT':
        // Store outage: RevenueCat grants short access until it can validate the
        // purchase. INITIAL_PURCHASE or EXPIRATION follows; nothing was paid yet.
        if (!expiresAt) return null;
        return {
          patch: {
            ...common,
            subscription_tier: 'premium',
            subscription_status: 'active',
            subscription_expires_at: expiresAt,
          },
          payment: null,
        };

      default:
        return null;
    }
  }

  /**
   * profiles.trial_* (migration 112) from one applied event. Reads the prior
   * trial state and writes in their own queries so a missing column (migration
   * not yet applied) or any error is logged, never thrown.
   */
  private static async applyTrialBookkeeping(userId: string, event: RevenueCatEvent): Promise<void> {
    if (event.type !== 'INITIAL_PURCHASE' && event.type !== 'RENEWAL') return;
    // Sandbox (test) purchases never count as trials: they still grant access
    // (App Review buys in sandbox against production) but must not inflate
    // trial counts or use up the account's trial eligibility.
    if (event.environment === 'SANDBOX') return;
    try {
      const supabase = createAdminSupabase();
      let prior: PriorTrial | null = null;
      if (event.type === 'RENEWAL') {
        const { data, error } = await supabase
          .from('profiles')
          .select('trial_started_at, trial_ends_at, trial_converted_at')
          .eq('id', userId)
          .maybeSingle();
        if (error) throw new Error(error.message);
        prior = (data as PriorTrial | null) ?? null;
      }
      const patch = trialPatchFor(event, prior);
      if (!patch) return;
      const { error } = await supabase.from('profiles').update(patch).eq('id', userId);
      if (error) throw new Error(error.message);
    } catch (err: any) {
      console.error('[SubscriptionService] trial bookkeeping failed:', err?.message, event.id);
    }
  }

  /**
   * TRANSFER: entitlements moved between RevenueCat app_user_ids (e.g. the same
   * store account restored purchases into a second FitCircle account). The losing
   * side downgrades; the gaining side is recomputed from RevenueCat's REST API so
   * exactly one profile ends up Pro.
   */
  private static async applyTransfer(event: RevenueCatEvent): Promise<ProcessOutcome> {
    const supabase = createAdminSupabase();
    const from = (event.transferred_from ?? []).filter((id) => UUID_RE.test(id));
    const to = (event.transferred_to ?? []).filter((id) => UUID_RE.test(id));

    for (const userId of from) {
      // A complimentary grant on the source account survives the transfer.
      if (await ComplimentaryGrantService.holdIfGranted(userId)) continue;
      await supabase
        .from('profiles')
        .update({
          subscription_tier: 'free',
          subscription_status: 'cancelled',
          subscription_will_renew: false,
          subscription_synced_at: toIso(event.event_timestamp_ms) ?? new Date().toISOString(),
        })
        .eq('id', userId);
    }
    for (const userId of to) {
      await this.syncFromRevenueCat(userId);
    }
    return 'applied';
  }

  /**
   * Pull a user's current state from the RevenueCat REST API (v2) and re-apply
   * it. Used for TRANSFER targets, the daily reconcile cron, and the mobile
   * post-purchase sync fallback.
   *
   * Requires REVENUECAT_SECRET_API_KEY (a v2 secret key, `sk_…`) and
   * REVENUECAT_PROJECT_ID (`proj…`). The entitlement is matched by lookup key
   * (REVENUECAT_ENTITLEMENT, default "fitcircle_pro"). A customer RevenueCat has never
   * seen is simply free.
   */
  static async syncFromRevenueCat(userId: string): Promise<void> {
    const state = await this.fetchRevenueCatState(userId);
    const supabase = createAdminSupabase();
    const now = new Date().toISOString();

    if (!state.active) {
      // No store subscription — but a complimentary grant keeps the user premium.
      if (await ComplimentaryGrantService.holdIfGranted(userId)) return;
      await supabase
        .from('profiles')
        .update({
          subscription_tier: 'free',
          subscription_status: 'cancelled',
          subscription_will_renew: false,
          subscription_synced_at: now,
        })
        .eq('id', userId);
      return;
    }

    await supabase
      .from('profiles')
      .update({
        subscription_tier: 'premium',
        subscription_status: state.billingIssue ? 'past_due' : state.trialing ? 'trialing' : 'active',
        subscription_expires_at: state.expiresAt,
        subscription_will_renew: state.willRenew,
        subscription_platform: state.platform,
        subscription_product_id: state.productId,
        subscription_synced_at: now,
      })
      .eq('id', userId);

    // Webhook dropped during a trial: backfill the trial dates (best-effort, migration 112).
    if (state.trialing && state.expiresAt && !state.sandbox) {
      try {
        const { data, error } = await supabase.from('profiles').select('trial_started_at, trial_ends_at').eq('id', userId).maybeSingle();
        if (!error && data && (!data.trial_started_at || data.trial_ends_at !== state.expiresAt)) {
          // The stored trial is over and this one ends at another time: a second trial, which
          // starts now. Keeping the old start would count days and meals from before it.
          const storedEnd = Date.parse(data.trial_ends_at ?? '');
          const secondTrial = storedEnd < Date.parse(now) && storedEnd !== Date.parse(state.expiresAt);
          const { error: backfillError } = await supabase
            .from('profiles')
            .update({ trial_started_at: secondTrial ? now : (data.trial_started_at ?? now), trial_ends_at: state.expiresAt })
            .eq('id', userId);
          if (backfillError) throw backfillError;
        }
      } catch (err: any) {
        console.warn('[SubscriptionService] trial backfill failed:', err?.message);
      }
    }
  }

  /**
   * Resolve the user's Pro state from RevenueCat v2: active subscriptions
   * (status trialing/active/in_grace_period/in_billing_retry give access) or an
   * unrevoked one-time purchase, filtered to the entitlement we care about.
   */
  static async fetchRevenueCatState(userId: string): Promise<RevenueCatState> {
    const apiKey = process.env.REVENUECAT_SECRET_API_KEY;
    const projectId = process.env.REVENUECAT_PROJECT_ID;
    if (!apiKey) throw new Error('REVENUECAT_SECRET_API_KEY is not configured');
    if (!projectId) throw new Error('REVENUECAT_PROJECT_ID is not configured');
    const entitlementKey = process.env.REVENUECAT_ENTITLEMENT || 'fitcircle_pro';
    const base = `https://api.revenuecat.com/v2/projects/${encodeURIComponent(projectId)}`;
    const headers = { Authorization: `Bearer ${apiKey}` };
    const free: RevenueCatState = { active: false, trialing: false, expiresAt: null, willRenew: false, platform: null, productId: null };

    const get = async (path: string): Promise<any | null> => {
      const res = await fetch(`${base}${path}`, { headers });
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`RevenueCat v2 ${path} failed: ${res.status}`);
      return res.json();
    };

    // RevenueCat customer ids are CASE-SENSITIVE and the apps log in with the
    // profile uuid in different casings (iOS uses UUID().uuidString = upper).
    // Resolve whichever casing RevenueCat knows; an unknown customer is free.
    const customerPath = await this.resolveCustomerPath(userId, get);
    if (!customerPath) return { ...free };

    // Subscriptions/purchases embed their entitlements inline; `expand` is not
    // supported on these endpoints (400).
    const [subs, purchases, products] = await Promise.all([
      get(`${customerPath}/subscriptions?limit=100`),
      get(`${customerPath}/purchases?limit=100`),
      get('/products?limit=100'),
    ]);

    const storeIdOf = (rcProductId: string | null | undefined): string | null => {
      const hit = (products?.items ?? []).find((p: any) => p.id === rcProductId);
      return hit?.store_identifier ?? rcProductId ?? null;
    };
    const grants = (item: any): boolean =>
      Array.isArray(item?.entitlements?.items) &&
      item.entitlements.items.some((e: any) => e.lookup_key === entitlementKey);

    // Lifetime: an unrevoked one-time purchase for the entitlement.
    const lifetime = (purchases?.items ?? []).find((p: any) => !p.revoked_at && grants(p));
    if (lifetime) {
      return {
        active: true,
        trialing: false,
        expiresAt: null,
        willRenew: false,
        platform: mapStore(String(lifetime.store ?? '').toUpperCase()) as RevenueCatState['platform'],
        productId: storeIdOf(lifetime.product_id),
      };
    }

    const ACCESS = new Set(['trialing', 'active', 'in_grace_period', 'in_billing_retry']);
    const live = (subs?.items ?? [])
      .filter((s: any) => grants(s) && (s.gives_access === true || ACCESS.has(s.status)))
      .sort((a: any, b: any) => (b.current_period_ends_at ?? 0) - (a.current_period_ends_at ?? 0));
    const sub = live[0];
    if (!sub) return { ...free };

    const endsMs: number | null = typeof sub.current_period_ends_at === 'number' ? sub.current_period_ends_at : null;
    return {
      active: true,
      trialing: sub.status === 'trialing',
      billingIssue: sub.status === 'in_grace_period' || sub.status === 'in_billing_retry',
      expiresAt: endsMs ? new Date(endsMs).toISOString() : null,
      willRenew: ['will_renew', 'will_change_product', 'has_already_renewed'].includes(sub.auto_renewal_status),
      platform: mapStore(String(sub.store ?? '').toUpperCase()) as RevenueCatState['platform'],
      productId: storeIdOf(sub.product_id),
      sandbox: String(sub.environment ?? '').toLowerCase() === 'sandbox',
    };
  }

  /** Try the id as given, then upper- and lower-case; returns the customer path or null. */
  private static async resolveCustomerPath(
    userId: string,
    get: (path: string) => Promise<any | null>
  ): Promise<string | null> {
    const candidates = [...new Set([userId, userId.toUpperCase(), userId.toLowerCase()])];
    for (const id of candidates) {
      const customer = await get(`/customers/${encodeURIComponent(id)}`);
      if (customer) return `/customers/${encodeURIComponent(id)}`;
    }
    return null;
  }

}
