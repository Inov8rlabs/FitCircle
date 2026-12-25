// Feature switches as they are in production, so tests see what customers see.
// Compare with production now and then; last checked 2026-12-25.
const EVERYONE = ['free', 'premium', 'enterprise'];
export const FLAGS = [
  { name: 'app_update_policy', is_enabled: false }, // no "update your app" prompts in tests
  { name: 'food_logging', is_enabled: true, rollout_percentage: 100, allowed_tiers: ['premium', 'enterprise'] },
  { name: 'ga4_conversions_without_att', is_enabled: false },
  { name: 'referrals', is_enabled: true, rollout_percentage: 100, allowed_tiers: EVERYONE },
  { name: 'subscriptions', is_enabled: true, rollout_percentage: 100, allowed_tiers: EVERYONE },
];
export const FREE_GATES = ['body_comp_logging'];

/** Unreleased features, off in production. `testenv.mjs features on` turns them on here only. */
export const FEATURES = {
  trial_comeback: 'on',
  web_funnel: 'on',
  web_checkout_terms_consent: 'on',
  paywall_exit_save_enabled: 'on',
  paywall_exit_save_offering_id: 'q5_exit_save_2999',
  paywall_offering_id: 'q5_annual_3999_7d',
};
