// Fake people for the local and staging test environments. Never used on production.
const DAY = 86_400_000;
const iso = (days) => new Date(Date.now() + days * DAY).toISOString();

const paid = (over) => ({
  subscription_tier: 'premium',
  subscription_status: 'active',
  subscription_platform: 'app_store',
  subscription_product_id: 'com.inov8rlabs.fitcircle.pro.annual',
  subscription_expires_at: iso(300),
  subscription_will_renew: true,
  subscription_synced_at: iso(0),
  ...over,
});

export const TEST_EMAIL_DOMAIN = 'fitcircle.test';

/** key → email `<key>@fitcircle.test`. `history` is the number of complete days before today. */
export const PERSONAS = [
  { key: 'new', name: 'New Person', onboarded: false, history: 0, profile: {} },
  { key: 'free', name: 'Free Person', history: 3, profile: {} },
  {
    key: 'trial', name: 'Trial Person', history: 5,
    profile: paid({ subscription_status: 'trialing', subscription_expires_at: iso(2), trial_started_at: iso(-5), trial_ends_at: iso(2) }),
  },
  { key: 'pro', name: 'Pro Person', history: 60, profile: paid({ trial_started_at: iso(-72), trial_ends_at: iso(-65), trial_converted_at: iso(-65) }) },
  {
    key: 'web-pro', name: 'Web Pro Person', history: 5,
    profile: paid({ subscription_platform: 'stripe', subscription_product_id: 'annual' }),
  },
  {
    key: 'lapsed', name: 'Lapsed Trial Person', history: 8,
    profile: {
      subscription_tier: 'free', subscription_status: 'cancelled', subscription_platform: 'app_store',
      subscription_product_id: 'com.inov8rlabs.fitcircle.pro.annual_3999', subscription_expires_at: iso(-1),
      subscription_will_renew: false, trial_started_at: iso(-8), trial_ends_at: iso(-1),
    },
  },
  { key: 'admin', name: 'Admin Person', history: 1, profile: { is_admin: true } },
];
