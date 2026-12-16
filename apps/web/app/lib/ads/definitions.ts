/**
 * One-line KPI definitions for UI tooltips (overview.definitions). Keys are
 * AdsMetrics fields. Full definitions: docs/ADS_METRICS_METHODOLOGY.md — keep
 * the two in sync.
 */
import type { AdsMetrics } from './types';

type MetricKey = Exclude<keyof AdsMetrics, 'currency' | 'mixedCurrency' | 'spendIncomplete' | 'spendUnverified' | 'incomplete' | 'attributionCoverageBasis'>;

export const METRIC_DEFINITIONS: Record<MetricKey, string> = {
  spend: 'Network-reported spend for days in the range (Apple: localSpend, org time zone), campaign level, summed in the account currency. Marked ≥ (a lower bound) when a day’s spend is not yet confirmed (ChatGPT ads report spend after impressions and clicks); spend-based costs and ROAS are then hidden.',
  impressions: 'Network-reported ad impressions for days in the range.',
  taps: 'Network-reported taps (Apple) / clicks (Meta, all clicks) for days in the range.',
  installs: 'Network-reported installs on days in the range. Apple: totalInstalls = tap- + view-through, new downloads + redownloads.',
  users: 'Sign-ups (profiles.created_at, report time zone) in the range attributed to this slice; test/internal accounts excluded. Totals count paid-channel users only.',
  activated: 'Users with a food log (not a Health import) or a manual check-in within 7×24 h of sign-up.',
  trials: 'Users whose PRODUCTION INITIAL_PURCHASE was a free trial (period_type TRIAL).',
  payers: 'Users with ≥1 paid PRODUCTION charge (purchase, renewal incl. trial conversion, lifetime) not cancelled out by a refund, to date.',
  revenueD7: 'Net revenue (price × (1 − tax − store commission), refunds subtracted) from events within 7×24 h of each user’s sign-up.',
  revenueD30: 'Net revenue from events within 30×24 h of each user’s sign-up.',
  revenueToDate: 'Net revenue of the cohort’s users from all events so far (cash basis: an annual plan counts in full at purchase).',
  cpt: 'Cost per tap = spend ÷ taps.',
  ttr: 'Tap-through rate = taps ÷ impressions.',
  cpi: 'Cost per install = spend ÷ network-reported installs (Apple totalAvgCPI basis).',
  costPerUser: 'Spend ÷ attributed sign-ups.',
  costPerActivated: 'Spend ÷ attributed activated users.',
  costPerPayer: 'CAC = spend ÷ attributed payers (to date).',
  costPerTrial: 'Spend ÷ attributed users who started a free trial (PRODUCTION INITIAL_PURCHASE with period_type TRIAL).',
  conversionRate: 'Install conversion rate = network-reported installs ÷ taps (Google Ads: app install conversions ÷ clicks).',
  roasD7: 'Revenue D7 ÷ spend. Incomplete until every cohort day is 7 days old.',
  roasD30: 'Revenue D30 ÷ spend. Incomplete until every cohort day is 30 days old.',
  roasToDate: 'Revenue to date ÷ spend (no LTV projection).',
  installToUser: 'Attributed sign-ups ÷ network installs (low while attribution coverage is partial).',
  userToActivated: 'Activated ÷ users.',
  userToPayer: 'Payers ÷ users.',
  networkSignUps: 'Sign-ups the network itself reports for days in the range (Google Ads: the GA4 sign_up conversion, all conversions, campaign level; matched by advertising id, incl. view-through). — when the network reports no sign-up conversion.',
  networkTrials: 'Trials the network itself reports for days in the range (Google Ads: the GA4 trial_start conversion, all conversions). — when the network reports no trial conversion.',
  attributionCoverage: 'Attributed sign-ups ÷ network-reported sign-ups (÷ network installs when the network reports no sign-ups). Low = the network claims users we cannot tie to it; they show as Organic / Unknown.',
};

/**
 * Virality tooltips (virality.definitions). Keys are ViralityMetrics fields.
 * Full definitions: docs/ADS_METRICS_METHODOLOGY.md §8 — keep the two in sync.
 */
export const VIRALITY_DEFINITIONS: Record<string, string> = {
  users: 'Sign-ups in the range (report time zone), all channels; test/internal accounts excluded.',
  sociallyActivated: 'In a non-public circle with ≥ 1 other real (non-test) member, both in the circle at the same time, within 7×24 h of sign-up. Public circles (incl. the demo circle) never count.',
  invited: 'Invited by any route the database sees within 7×24 h of sign-up: sent an email/SMS invite, someone joined through their referral link/code, or someone joined a non-public circle with invited_by = them. Share-sheet shares are not in the database.',
  invitesPerInviter: 'Email/SMS invites sent in the window (delivery failures excluded) ÷ users who sent ≥ 1.',
  inviteJoinRate: 'Invites now joined/qualified whose invitee is a real account ÷ invites sent.',
  friendsBroughtIn: 'Distinct real accounts created after the inviter that joined through the inviter’s referral or into the inviter’s non-public circle within 7×24 h of the inviter’s sign-up. Each friend counts once (referral inviter first).',
  kFactor: 'Friends brought in ÷ sign-ups (window: 7 days after each sign-up).',
  kFactorToDate: 'Friends brought in so far (no window) ÷ sign-ups.',
  blendedCac: 'Spend ÷ (paid-channel users + friends those users brought in, 7-day window). — without spend.',
  circles: 'Circle state in the first 7 days: social, alone in a private circle, only in a public circle, or no circle.',
};

/**
 * Keyword funnel tooltips (keywords.definitions). Keys are FunnelMetrics fields.
 * Full definitions: docs/ADS_METRICS_METHODOLOGY.md §10 — keep the two in sync.
 */
export const FUNNEL_DEFINITIONS: Record<string, string> = {
  spend: 'Network-reported spend for days in the range on this keyword / ad group (Apple: localSpend). The unattributed row is campaign spend not reported on any keyword / ad group (e.g. Search Match), so rows add up to the campaign total.',
  taps: 'Network-reported taps (Apple) / clicks (Google Ads) for days in the range.',
  installs: 'Network-reported installs for days in the range (Apple: tap- + view-through, new downloads + redownloads).',
  signUps: 'Sign-ups (profiles.created_at, report time zone) in the range whose install attribution names this keyword / ad group; test/internal accounts excluded. Same users as the overview.',
  paywall: 'Of those sign-ups, how many reached the onboarding paywall (profiles.onboarding_paywall_at set). Clients older than the trial-first onboarding do not record it.',
  trials: 'Sign-ups whose PRODUCTION INITIAL_PURCHASE was a free trial (period_type TRIAL), to date.',
  payers: 'Sign-ups with ≥ 1 paid PRODUCTION charge (purchase, renewal incl. trial conversion, lifetime) not cancelled out by a refund, to date.',
  revenue: 'Net revenue to date of those sign-ups: price × (1 − tax − store commission), refunds subtracted.',
  costPerSignUp: 'Spend ÷ attributed sign-ups. — when there are none.',
  costPerTrial: 'Spend ÷ attributed trials. — when there are none.',
  costPerPayer: 'Spend ÷ attributed payers (CAC). — when there are none.',
  signUpToTrial: 'Trials ÷ sign-ups.',
  signUpToPaywall: 'Reached paywall ÷ sign-ups.',
  lowSample: `Fewer than 10 attributed sign-ups: one more trial would swing every ratio, so the row is marked “too few to judge”.`,
  unattributed: 'Apple: delivery with no keyword (Search Match) plus sign-ups whose attribution has no keyword id (Search Match taps, users who declined ad attribution). Google Ads: sign-ups without an ad group id (GA4-matched users, campaign-only attribution).',
};

/**
 * Channel funnel tooltips (funnel.definitions). Keys are AdsFunnelStage / AdsFunnelCoreEvent keys and
 * cost fields. Full definitions: docs/ADS_METRICS_METHODOLOGY.md §12 — keep the two in sync.
 */
export const CHANNEL_FUNNEL_DEFINITIONS: Record<string, string> = {
  impressions: 'Network-reported ad impressions for days in the range (campaign level). Paid channels only; All = their sum.',
  clicks: 'Network-reported taps (Apple Ads) / clicks (Google Ads, Meta, ChatGPT ads) for days in the range. Step rate = clicks ÷ impressions.',
  installs:
    'Network-reported installs for days in the range: Apple totalInstalls (tap- + view-through, incl. redownloads), Google Ads app-install conversions, Meta mobile_app_install. ChatGPT ads report none. Step rate = installs ÷ clicks of the networks that report installs.',
  signUps:
    'Users who signed up in the range (profiles.created_at, report time zone) whose install attribution names this channel; All = every sign-up incl. organic / unknown. Test and internal accounts excluded. Step rate = sign-ups ÷ installs (attribution coverage, not a strict conversion).',
  activated: 'Sign-ups with a food log (not a Health import) or a manual check-in within 7×24 h of sign-up — the overview’s Activated.',
  trials: 'Sign-ups whose PRODUCTION INITIAL_PURCHASE was a free trial (period_type TRIAL), to date. Stages are counted on their own, not nested, so a step can exceed 100%.',
  subscribed: 'Sign-ups with ≥ 1 paid PRODUCTION charge (purchase, renewal incl. trial conversion, lifetime) not cancelled out by a refund, to date — the overview’s Payers. Includes buyers without a trial.',
  loggedMeal: 'Logged a meal (food_log_entries entry_type food, confirmed, not a Health import) within 7×24 h of sign-up. Water / supplement logs count toward Activated but not here.',
  checkedIn: 'Saved a daily check-in (daily_tracking row not created by a step auto-sync) within 7×24 h of sign-up.',
  loggedWorkout: 'Logged a workout by hand (exercise_logs source manual, completed, not deleted; Health imports excluded) within 7×24 h of sign-up.',
  joinedCircle: 'Was in a non-public, live circle (joined or created) at some point within 7×24 h of sign-up. Public circles incl. the demo circle never count. Same rule as Virality.',
  circleWithFriend: 'In a non-public circle with ≥ 1 other real member at the same time, within 7×24 h of sign-up — Virality’s “socially activated”.',
  invitedFriend: 'Sent an email/SMS invite, or someone joined through their referral link/code or into their non-public circle, within 7×24 h of sign-up — Virality’s “invited”.',
  atMost:
    'ChatGPT ads only: the most a cohort stage can be. iPhone installs carry nothing that ties them to the ad, so their users count as Organic / unknown; “at most” = attributed ChatGPT users + every Organic / unknown sign-up in the range on a platform the campaigns target (plus web and no attribution) from the first ChatGPT delivery day. A ceiling, not an estimate (it also holds ordinary organic users). Not covered: sign-ups after the range end, existing accounts, purchases not linked to an account, users another paid channel claims; complete only under All platforms.',
  spend: 'Network-reported spend for days in the range, in USD (ChatGPT ads CAD converted, lib/ads/fx.ts). Same as the overview.',
  perSignUp: 'Spend ÷ sign-ups. All: blended over every sign-up incl. organic; the overview tile (paid-attributed users only) is shown next to it.',
  perTrial: 'Spend ÷ trials.',
  perSubscriber: 'Spend ÷ subscribers (CAC).',
  lowSample: `Fewer than 10 people behind a rate: one more user would swing it, so it is greyed out as “too few to judge”.`,
};
