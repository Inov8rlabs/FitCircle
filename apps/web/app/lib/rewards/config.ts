/** Rewarded Pro knobs from remote config (docs/REWARDED_PRO_SPEC.md §1). Never throws. */
import { RemoteConfigService, type RemoteConfigContext } from '../remote-config/service';

import type { AdTargeting, RewardedConfig } from './types';

export async function loadRewardedConfig(ctx: RemoteConfigContext): Promise<RewardedConfig> {
  const v = (k: Parameters<typeof RemoteConfigService.value>[0]) => RemoteConfigService.value(k, ctx);
  const [enabled, hours, windowDays, passMax, fitzyCount, fitzyMax, shieldMax, requireSsv, skip, winnerDays, feedOffer] = await Promise.all([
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
    RemoteConfigService.enumValue('rewarded_feed_offer', ctx),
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
    feedOffer: feedOffer === 'pro_pass' ? 'pro_pass' : 'auto',
  };
}

/**
 * Contextual ad request signals for the apps (remote config ads_keywords / ads_content_urls):
 * the first URL is the content URL, the rest are neighboring. Never throws (empty on error).
 */
export async function loadAdTargeting(ctx: RemoteConfigContext): Promise<AdTargeting> {
  try {
    const [keywords, urls] = await Promise.all([RemoteConfigService.listValue('ads_keywords', ctx), RemoteConfigService.listValue('ads_content_urls', ctx)]);
    const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim() !== '').map((x) => x.trim()) : []);
    const u = list(urls);
    return { keywords: list(keywords), contentUrl: u[0] ?? null, neighboringContentUrls: u.slice(1) };
  } catch {
    return { keywords: [], contentUrl: null, neighboringContentUrls: [] };
  }
}
