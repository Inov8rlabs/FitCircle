/**
 * Stripe checkout context for the purchase funnel. Stripe Checkout is a full
 * page redirect, so the paywall `source` is kept in sessionStorage (same tab,
 * same origin) and read back on /upgrade/success or the cancel return to
 * /upgrade. This is checkout context, not queued analytics events.
 */
import type { Plan } from './events.generated';
import { planFromProductId } from './helpers';

const KEY = 'fc_checkout_context';
const MAX_AGE_MS = 6 * 60 * 60 * 1000;
const SOURCE_TOKEN = /^[a-z0-9_]{1,40}$/;

/**
 * What the web sells. `annual_save` is the exit-save offer: a second annual product. The analytics
 * `Plan` enum is unchanged, so it reports as plan `annual` with its own product id.
 */
export type WebCheckoutPlan = Plan | 'annual_save';

/**
 * Which flow started a checkout. The same four values the server writes on the Stripe session
 * (`metadata.flow`, docs/CONVERSION_SPRINT_SPEC.md §5.6): `comeback` is the comeback offer's own
 * checkout (plan `annual_save` with an offer id), `keep_pro` a rewarded-pass holder buying a plan
 * from /upgrade, `funnel` the /start funnel, `upgrade` everything else.
 */
export type WebCheckoutFlow = 'upgrade' | 'funnel' | 'comeback' | 'keep_pro';

const NAMED_FLOWS: ReadonlySet<string> = new Set(['funnel', 'comeback', 'keep_pro']);

export interface CheckoutContext {
  /** Analytics plan (`annual_save` reports as `annual`). */
  plan: Plan;
  /** The plan that was checked out; names the product (webProductId). */
  webPlan: WebCheckoutPlan;
  source: string;
  /**
   * The flow that started the checkout, when it was not the plain /upgrade one (absent = `upgrade`).
   * It is context for the return pages only: no analytics event has a flow property, and the
   * events keep telling the flows apart by `source` (`trial_comeback`, `pass_keep_pro`).
   */
  flow?: Exclude<WebCheckoutFlow, 'upgrade'>;
}

/** A stored flow value, if it is one of the named flows. Anything else reads as the plain /upgrade flow. */
export function webCheckoutFlowFrom(value: unknown): Exclude<WebCheckoutFlow, 'upgrade'> | undefined {
  return typeof value === 'string' && NAMED_FLOWS.has(value) ? (value as Exclude<WebCheckoutFlow, 'upgrade'>) : undefined;
}

/** A plan value from the return URL or from storage, if it is one the web sells. */
export function webPlanFrom(value: string | null | undefined): WebCheckoutPlan | undefined {
  return value === 'annual_save' ? value : planFromProductId(value);
}

/** The analytics plan of a web plan. */
export function analyticsPlanFor(webPlan: WebCheckoutPlan): Plan {
  return webPlan === 'annual_save' ? 'annual' : webPlan;
}

/**
 * Web purchases go through Stripe; product_id names the web product by plan
 * (`stripe_pro_annual_save` for the exit-save offer).
 */
export function webProductId(plan: WebCheckoutPlan): string {
  return `stripe_pro_${plan}`;
}

/** Normalises a `?source=` query value into a safe token. */
export function paywallSource(raw: string | null | undefined, fallback = 'pricing_page'): string {
  const value = (raw ?? '').trim().toLowerCase();
  return SOURCE_TOKEN.test(value) ? value : fallback;
}

export function rememberCheckout(context: { plan: WebCheckoutPlan; source: string; flow?: WebCheckoutFlow }): void {
  // The plain /upgrade flow stores exactly what it always did (plan, source, time).
  const flow = webCheckoutFlowFrom(context.flow);
  try {
    sessionStorage.setItem(KEY, JSON.stringify({ plan: context.plan, source: context.source, ...(flow ? { flow } : {}), at: Date.now() }));
  } catch {
    // Storage unavailable (private mode): the return page falls back to defaults.
  }
}

/**
 * Reads and clears the stored context. `planHint` (from the return URL) wins for the plan.
 * `flow` is present only when the stored checkout named one.
 */
export function takeCheckout(planHint?: string | null): CheckoutContext | null {
  let stored: { plan?: string; source?: string; flow?: unknown; at?: number } = {};
  try {
    const raw = sessionStorage.getItem(KEY);
    sessionStorage.removeItem(KEY);
    if (raw) stored = JSON.parse(raw) as typeof stored;
  } catch {
    stored = {};
  }
  const fresh = typeof stored.at === 'number' && Date.now() - stored.at < MAX_AGE_MS;
  const webPlan = webPlanFrom(planHint) ?? (fresh ? webPlanFrom(stored.plan) : undefined);
  if (!webPlan) return null;
  // The flow belongs to the stored checkout: a stale or missing context has none.
  const flow = fresh ? webCheckoutFlowFrom(stored.flow) : undefined;
  return { plan: analyticsPlanFor(webPlan), webPlan, source: fresh ? paywallSource(stored.source) : 'pricing_page', ...(flow ? { flow } : {}) };
}

/** Fires once per Stripe session id (survives reloads of the success page). */
export function firstTimeFor(sessionId: string | null): boolean {
  if (!sessionId) return true;
  const key = `fc_checkout_done_${sessionId}`;
  try {
    if (sessionStorage.getItem(key)) return false;
    sessionStorage.setItem(key, '1');
  } catch {
    // ignore
  }
  return true;
}
