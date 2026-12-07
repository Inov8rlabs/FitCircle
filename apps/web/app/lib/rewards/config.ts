/** Rewarded Pro knobs from remote config (docs/REWARDED_PRO_SPEC.md §1). Never throws. */
import { RemoteConfigService, type RemoteConfigContext } from '../remote-config/service';

import type { RewardedConfig } from './types';

export async function loadRewardedConfig(ctx: RemoteConfigContext): Promise<RewardedConfig> {
  const v = (k: Parameters<typeof RemoteConfigService.value>[0]) => RemoteConfigService.value(k, ctx);
  const [enabled, hours, windowDays, passMax, fitzyCount, fitzyMax, shieldMax, requireSsv, skip, winnerDays] = await Promise.all([
    v('rewarded_ads_enabled'),
    v('rewarded_pro_pass_hours'),
    v('rewarded_pro_pass_window_days'),
    v('rewarded_pro_pass_max_per_day'),
    v('rewarded_fitzy_messages'),
    v('rewarded_fitzy_max_per_day'),
    v('rewarded_shield_max_per_week'),
    v('rewarded_require_ssv'),
    v('onboarding_paywall_skip_allowed'),
    v('winner_pro_days'),
  ]);
  return {
    enabled: enabled === 1,
    proPassHours: hours,
    proPassWindowDays: windowDays,
    proPassMaxPerDay: passMax,
    fitzyMessages: fitzyCount,
    fitzyMaxPerDay: fitzyMax,
    shieldMaxPerWeek: shieldMax,
    requireSsv: requireSsv === 1,
    skipAllowed: skip === 1,
    winnerProDays: winnerDays,
  };
}
