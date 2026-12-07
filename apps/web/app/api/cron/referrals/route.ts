import { type NextRequest, NextResponse } from 'next/server';

import { reportRouteError } from '@/lib/api/route-errors';
import { ComplimentaryGrantService } from '@/lib/services/complimentary-grant-service';
import { ProLifecyclePushService } from '@/lib/services/pro-lifecycle-push-service';
import { ReferralInviteService } from '@/lib/services/referral-invite-service';
import { ReferralRewardService } from '@/lib/services/referral-reward-service';
import { ReferralService } from '@/lib/services/referral-service';
import { RewardedProService } from '@/lib/services/rewarded-pro-service';
import { SubscriptionService } from '@/lib/services/subscription-service';
import { verifyCronSecret, createAdminSupabase } from '@/lib/utils/api-auth';

export const dynamic = 'force-dynamic';

/**
 * GET /api/cron/referrals (hourly) — referral safety net.
 *  1. Re-evaluate pending referrals (activity-hook misses; 30-day window expiry).
 *  2. Apply banked referral days for users whose store subscription lapsed
 *     without a webhook reaching holdIfGranted.
 *  3. End expired promotional Pro on time: a referral week is a week, not
 *     "a week plus up to 30h" waiting for the daily reconcile.
 *     Then the "your Pro ended" push (ProLifecyclePushService.notifyExpired:
 *     only when the user really is free now; quiet hours → the hourly
 *     /api/cron/pro-lifecycle retries). ?dryRun=true reports it without sending.
 *  4. Re-send referral pushes that weren't delivered (quiet hours, no device).
 *  5. Forget plaintext emails of invites that never converted (45 days).
 */
export async function GET(request: NextRequest) {
  if (!verifyCronSecret(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const supabase = createAdminSupabase();
  const result: Record<string, unknown> = {};

  try {
    result.evaluate = await ReferralService.evaluatePending();
  } catch (err: any) {
    console.error('[cron/referrals] evaluate failed:', err?.message);
    result.evaluate = { error: err?.message };
  }

  try {
    const { data: banked } = await supabase
      .from('referral_rewards')
      .select('user_id')
      .eq('status', 'banked')
      .limit(1000);
    const users = Array.from(new Set((banked ?? []).map((r: { user_id: string }) => r.user_id)));
    let applied = 0;
    for (const userId of users) {
      try {
        const out = await ReferralRewardService.applyBanked(userId);
        if (out.appliedDays > 0 || out.lifetime) applied++;
      } catch (err: any) {
        console.error('[cron/referrals] applyBanked failed:', userId, err?.message);
      }
    }
    result.banked = { users: users.length, applied };
  } catch (err: any) {
    reportRouteError('cron/referrals banked', err);
    result.banked = { error: err?.message };
  }

  try {
    const { data: expired } = await supabase
      .from('profiles')
      .select('id, subscription_product_id, subscription_expires_at')
      .eq('subscription_platform', 'promotional')
      .neq('subscription_tier', 'free')
      .not('subscription_expires_at', 'is', null)
      .lt('subscription_expires_at', new Date().toISOString())
      .limit(500);
    let ended = 0;
    const endedPushes: Array<{ userId: string; outcome: string }> = [];
    const pushDryRun = ['1', 'true', 'yes'].includes((request.nextUrl.searchParams.get('dryRun') ?? '').toLowerCase());
    for (const row of (expired ?? []) as Array<{ id: string; subscription_product_id?: string | null; subscription_expires_at?: string | null }>) {
      try {
        try {
          // A store purchase we never heard about wins; otherwise hold/downgrade.
          await SubscriptionService.syncFromRevenueCat(row.id);
        } catch (syncErr: any) {
          console.warn('[cron/referrals] RevenueCat sync failed; holding/downgrading expired promo:', row.id, syncErr?.message);
          if (!(await ComplimentaryGrantService.holdIfGranted(row.id))) {
            await supabase
              .from('profiles')
              .update({
                subscription_tier: 'free',
                subscription_status: 'cancelled',
                subscription_platform: null,
                subscription_product_id: null,
                subscription_will_renew: false,
                subscription_synced_at: new Date().toISOString(),
              })
              .eq('id', row.id);
          }
        }
        ended++;
        // A rewarded video pass ended (REWARDED_PRO_SPEC §6.7): server Pro Pass Expired (deduped with the lazy path).
        // holdIfGranted keeps running rewarded time, and notifyExpired skips users with no grant, so
        // passes never get the generic "your free Pro ended" push.
        if (row.subscription_product_id === 'rewarded_pass' && row.subscription_expires_at) {
          RewardedProService.recordPassExpired(row.id, row.subscription_expires_at);
        }
        const push = await ProLifecyclePushService.notifyExpired(row.id, { dryRun: pushDryRun });
        if (push) endedPushes.push({ userId: row.id, outcome: push.outcome });
      } catch (err: any) {
        console.error('[cron/referrals] expiry sync failed:', row.id, err?.message);
      }
    }
    result.expired = { checked: expired?.length ?? 0, ended, pushes: endedPushes };
  } catch (err: any) {
    reportRouteError('cron/referrals expired', err);
    result.expired = { error: err?.message };
  }

  try {
    result.pushRetries = await ReferralService.retryUndeliveredPushes();
  } catch (err: any) {
    reportRouteError('cron/referrals push-retries', err);
    result.pushRetries = { error: err?.message };
  }

  try {
    result.purgedEmails = await ReferralInviteService.purgeStale();
  } catch (err: any) {
    reportRouteError('cron/referrals purge-emails', err);
    result.purgedEmails = { error: err?.message };
  }

  return NextResponse.json(result);
}
