import { NextResponse } from 'next/server';

import { UNAVAILABLE_WEB_OFFER } from '@/lib/billing/offer-dto';
import { buildWebOffer, hasPaidTier } from '@/lib/billing/web-offer';
import { createServerSupabase } from '@/lib/supabase-server';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };

/**
 * GET /api/billing/offer (web session): everything the pricing page /upgrade may show to this
 * person. Flat JSON, like GET /api/billing/trial.
 *
 *   { currency, defaultPlan, plans: { monthly, annual, lifetime? } | null, anchor | null, exitSave? }
 *
 * - Every amount is an integer in the currency's minor unit, read from the live Stripe Price that
 *   Checkout will charge (never a constant). No Stripe id is returned.
 * - `trialDays` per plan is what a checkout started now would carry for this person.
 * - `defaultPlan` and `anchor` change only when the tiered presentation is on for platform web
 *   (remote config); otherwise the page looks as it always did.
 * - `exitSave` is OMITTED unless POST /api/billing/checkout {plan:'annual_save'} would be accepted
 *   for this person right now. The page must never synthesize it.
 * - Pricing unavailable (Stripe unreachable, an env id unset, an invalid Price, subscriptions off):
 *   { currency: null, defaultPlan: 'monthly', plans: null, anchor: null } with status 200. The page
 *   then shows no figure and no checkout button.
 *
 * POST /api/billing/checkout requires the amount, currency and trial days shown here to be echoed
 * back (`expect`), so a person is never charged something this route did not show them.
 */
export async function GET() {
  try {
    const supabase = await createServerSupabase();
    const {
      data: { user },
    } = await supabase.auth.getUser();
    if (!user) return NextResponse.json({ error: 'Not authenticated' }, { status: 401, headers: NO_STORE });

    // The same tier test checkout uses for its 409. A failed read shows no exit offer (fail closed).
    const { data: profile, error: profileError } = await supabase
      .from('profiles')
      .select('subscription_tier')
      .eq('id', user.id)
      .single();
    if (profileError) console.warn('[billing/offer] profile tier read failed; no exit offer:', profileError.message);
    const onFreeTier = !profileError && !hasPaidTier(profile);

    return NextResponse.json(await buildWebOffer({ userId: user.id, onFreeTier }), { headers: NO_STORE });
  } catch (error: unknown) {
    console.error('[billing/offer] failed:', error instanceof Error ? error.message : 'unknown error');
    return NextResponse.json(UNAVAILABLE_WEB_OFFER, { headers: NO_STORE });
  }
}
