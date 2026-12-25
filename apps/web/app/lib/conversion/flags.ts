/**
 * Conversion sprint master and pillar switches (docs/CONVERSION_SPRINT_SPEC.md §3.2), the same
 * shape as lib/wave0/flags.ts.
 *
 * `conversion_sprint_enabled = off` removes every app and web surface of the sprint without a
 * deploy. Two things outlive it on purpose:
 *  - the web billing changes, which have their own keys (webBillingV2, webBillingEmails,
 *    webCheckoutTermsConsent are NOT under the master);
 *  - a comeback offer that is open and whose deadline sentence was shown (§4.9). That exception is
 *    decided by the offers service and by EntitlementService from lib/conversion/comeback-state.ts;
 *    the flags here only say what the switches say.
 *
 * A read failure resolves to the code default of the key (never throws).
 *
 * Also here: the readers of `conversion_manual_checks`, the owner's record of setup checks that
 * cannot be read from code (§12.4). Pure functions over the resolved list.
 */
import {
  RemoteConfigService,
  codeDefault,
  type EnumConfigKey,
  type IntConfigKey,
  type ListConfigKey,
  type RemoteConfigContext,
} from '@/lib/remote-config';

export interface ResolvedConversionFlags {
  /** Master kill switch (`conversion_sprint_enabled`). */
  master: boolean;

  // --- §4 comeback offer -------------------------------------------------------------------
  /**
   * `trial_comeback` under the master. False stops NEW offers, cards and pushes. Offers that are
   * already open stay honoured until they expire while the master is on (the soft stop, §4.9).
   */
  trialComeback: boolean;
  /** `trial_comeback_window_hours`: window length, counted from the first view. */
  trialComebackWindowHours: number;
  /** `trial_comeback_open_days`: days after the trial ended in which the offer can first be opened. */
  trialComebackOpenDays: number;
  /** `trial_comeback_lockout_days`, as set. A row whose deadline sentence was shown uses at least 90 (§4.6). */
  trialComebackLockoutDays: number;
  /**
   * `trial_comeback_deadline_copy` under `trialComeback`. Condition 1 of §4.6 only: the offers
   * service still withholds the sentence unless every other condition holds.
   */
  trialComebackDeadlineCopy: boolean;
  /** `trial_comeback_auto_present` under `trialComeback`. */
  trialComebackAutoPresent: boolean;
  /** `trial_comeback_push`; `off` whenever `trialComeback` is false. */
  trialComebackPush: 'off' | 'saved_plan';
  /** `trial_comeback_prior_price` (§4.1 rule 4). */
  trialComebackPriorPrice: 'any' | 'current_ladder';

  // --- §7.1 trial recap ----------------------------------------------------------------------
  /** `trial_recap`: who gets the recap card; `off` while the master is off. */
  trialRecap: 'off' | 'conversion_clients' | 'all_clients';
  /**
   * `trial_recap_push` under the master, and only while the card is served: the push says
   * "See your recap", which must be true for the person who gets it.
   */
  trialRecapPush: boolean;

  // --- §6 first-meal result, Fitzy tile; §5.11 prefill -----------------------------------------
  /** `first_meal_result` under the master. */
  firstMealResult: boolean;
  /** `first_meal_result_wait_s`. */
  firstMealResultWaitSeconds: number;
  /** `onboarding_web_prefill` under the master. */
  onboardingWebPrefill: boolean;
  /**
   * `paywall_fitzy_tile` under the master. The switch only: whether the highlight may be SENT also
   * depends on the workouts AI switch and gate (lib/conversion/highlights.ts).
   */
  paywallFitzyTile: boolean;

  // --- §8 contextual paywalls and quotas -------------------------------------------------------
  /** `paywall_trigger_heroes` under the master. */
  paywallTriggerHeroes: boolean;
  /** `scan_meter_surfaces`; `legacy` while the master is off. */
  scanMeterSurfaces: 'legacy' | 'all';
  /** `pass_keep_pro_hours`; 0 (no banner) while the master is off. */
  passKeepProHours: number;

  // --- §5 web funnel and web billing -----------------------------------------------------------
  /** `web_funnel` under the master. */
  webFunnel: boolean;
  /** `web_funnel_trial_countries`: where the funnel shows its paid step. */
  webFunnelTrialCountries: string[];
  /** `web_checkout_terms_consent`. NOT under the master. */
  webCheckoutTermsConsent: boolean;
  /** `web_billing_v2`. NOT under the master (§13: live at deploy for the existing /upgrade checkout). */
  webBillingV2: boolean;
  /** `web_billing_emails`. NOT under the master. */
  webBillingEmails: boolean;

  /** `conversion_manual_checks` as stored. Read it with hasManualCheck / renewalNoticeDays. */
  manualChecks: string[];
}

const enumOf = (key: EnumConfigKey, ctx: RemoteConfigContext): Promise<string> =>
  RemoteConfigService.enumValue(key, ctx).catch(() => codeDefault(key) as string);

const intOf = (key: IntConfigKey, ctx: RemoteConfigContext): Promise<number> =>
  RemoteConfigService.value(key, ctx).catch(() => codeDefault(key) as number);

const listOf = (key: ListConfigKey, ctx: RemoteConfigContext): Promise<string[]> =>
  RemoteConfigService.listValue(key, ctx).catch(() => codeDefault(key) as string[]);

/** The enum switches of §3.2 that are plain on / off pillars under the master. */
export type ConversionPillarKey =
  | 'trial_comeback'
  | 'first_meal_result'
  | 'onboarding_web_prefill'
  | 'paywall_fitzy_tile'
  | 'paywall_trigger_heroes'
  | 'web_funnel';

export class ConversionFlags {
  /** Every switch of §3.2 for one caller. Never throws. */
  static async resolve(ctx: RemoteConfigContext): Promise<ResolvedConversionFlags> {
    const [
      master,
      comeback,
      windowHours,
      openDays,
      lockoutDays,
      deadlineCopy,
      autoPresent,
      comebackPush,
      priorPrice,
      recap,
      recapPush,
      firstMeal,
      firstMealWait,
      webPrefill,
      fitzyTile,
      triggerHeroes,
      scanMeter,
      keepProHours,
      webFunnel,
      trialCountries,
      termsConsent,
      billingV2,
      billingEmails,
      manualChecks,
    ] = await Promise.all([
      enumOf('conversion_sprint_enabled', ctx),
      enumOf('trial_comeback', ctx),
      intOf('trial_comeback_window_hours', ctx),
      intOf('trial_comeback_open_days', ctx),
      intOf('trial_comeback_lockout_days', ctx),
      enumOf('trial_comeback_deadline_copy', ctx),
      enumOf('trial_comeback_auto_present', ctx),
      enumOf('trial_comeback_push', ctx),
      enumOf('trial_comeback_prior_price', ctx),
      enumOf('trial_recap', ctx),
      enumOf('trial_recap_push', ctx),
      enumOf('first_meal_result', ctx),
      intOf('first_meal_result_wait_s', ctx),
      enumOf('onboarding_web_prefill', ctx),
      enumOf('paywall_fitzy_tile', ctx),
      enumOf('paywall_trigger_heroes', ctx),
      enumOf('scan_meter_surfaces', ctx),
      intOf('pass_keep_pro_hours', ctx),
      enumOf('web_funnel', ctx),
      listOf('web_funnel_trial_countries', ctx),
      enumOf('web_checkout_terms_consent', ctx),
      enumOf('web_billing_v2', ctx),
      enumOf('web_billing_emails', ctx),
      listOf('conversion_manual_checks', ctx),
    ]);
    const isMasterOn = master !== 'off';
    // Keys whose default is off turn on only for the exact value 'on'; keys whose default is on
    // turn off only for the exact value 'off' (an unexpected value keeps the code default).
    const trialComeback = isMasterOn && comeback === 'on';
    const trialRecap = !isMasterOn ? 'off' : recap === 'off' ? 'off' : recap === 'all_clients' ? 'all_clients' : 'conversion_clients';
    return {
      master: isMasterOn,
      trialComeback,
      trialComebackWindowHours: windowHours,
      trialComebackOpenDays: openDays,
      trialComebackLockoutDays: lockoutDays,
      trialComebackDeadlineCopy: trialComeback && deadlineCopy === 'on',
      trialComebackAutoPresent: trialComeback && autoPresent !== 'off',
      trialComebackPush: trialComeback && comebackPush === 'saved_plan' ? 'saved_plan' : 'off',
      trialComebackPriorPrice: priorPrice === 'current_ladder' ? 'current_ladder' : 'any',
      trialRecap,
      trialRecapPush: trialRecap !== 'off' && recapPush !== 'off',
      firstMealResult: isMasterOn && firstMeal !== 'off',
      firstMealResultWaitSeconds: firstMealWait,
      onboardingWebPrefill: isMasterOn && webPrefill !== 'off',
      paywallFitzyTile: isMasterOn && fitzyTile !== 'off',
      paywallTriggerHeroes: isMasterOn && triggerHeroes !== 'off',
      scanMeterSurfaces: isMasterOn && scanMeter !== 'legacy' ? 'all' : 'legacy',
      passKeepProHours: isMasterOn ? keepProHours : 0,
      webFunnel: isMasterOn && webFunnel === 'on',
      webFunnelTrialCountries: trialCountries,
      webCheckoutTermsConsent: termsConsent === 'on',
      webBillingV2: billingV2 !== 'off',
      webBillingEmails: billingEmails !== 'off',
      manualChecks,
    };
  }

  /**
   * One pillar under the master (two reads instead of twenty-four), for callers that need a single
   * switch: the paywall highlights, the /start pages. Same values as `resolve`. Never throws.
   */
  static async pillar(key: ConversionPillarKey, ctx: RemoteConfigContext): Promise<boolean> {
    const [master, value] = await Promise.all([enumOf('conversion_sprint_enabled', ctx), enumOf(key, ctx)]);
    if (master === 'off') return false;
    return codeDefault(key) === 'off' ? value === 'on' : value !== 'off';
  }
}

// ---------------------------------------------------------------------------------------------
// conversion_manual_checks (§12.4)
// ---------------------------------------------------------------------------------------------

/** The check that carries a number: `stripe_renewal_notice_days=<n>`. */
export const RENEWAL_NOTICE_CHECK_ID = 'stripe_renewal_notice_days';
/** The renewal-notice check passes only for a lead time in this range (days). */
export const RENEWAL_NOTICE_MIN_DAYS = 15;
export const RENEWAL_NOTICE_MAX_DAYS = 45;

/** Every id §12.4 lists. An id that is not here is ignored wherever the list is read. */
export const CONVERSION_MANUAL_CHECK_IDS = [
  'stripe_terms_url',
  'terms_trial_section',
  'counsel_consent_text',
  RENEWAL_NOTICE_CHECK_ID,
  'stripe_portal_no_save_switch',
  'stripe_statement_descriptor',
  'apps_122_live',
  'd11_funnel_free_path',
  'play_resubscribe_off_annual_save',
  'd3_apple_gap_accepted',
  'web_rules_reviewed',
  'lifecycle_copy_reviewed',
] as const;

export type ConversionManualCheckId = (typeof CONVERSION_MANUAL_CHECK_IDS)[number];

export function isConversionManualCheckId(id: string): id is ConversionManualCheckId {
  return (CONVERSION_MANUAL_CHECK_IDS as readonly string[]).includes(id);
}

/**
 * The lead time the owner recorded for Stripe's upcoming-renewal email
 * (`stripe_renewal_notice_days=<n>`), whatever its value, or null when it is not recorded (or is
 * recorded without a number). When several entries exist the last one wins.
 */
export function renewalNoticeDays(items: readonly string[] | null | undefined): number | null {
  let days: number | null = null;
  for (const item of items ?? []) {
    const m = /^stripe_renewal_notice_days=([0-9]{1,3})$/.exec(item);
    if (m) days = Number(m[1]);
  }
  return days;
}

/**
 * Has the owner recorded this setup check? False for an id §12.4 does not list.
 *  - `stripe_renewal_notice_days` passes only with a recorded number from 15 to 45;
 *  - every other id passes only as the bare id (an entry with `=<n>` is not that check).
 */
export function hasManualCheck(items: readonly string[] | null | undefined, id: string): boolean {
  if (!isConversionManualCheckId(id)) return false;
  if (id === RENEWAL_NOTICE_CHECK_ID) {
    const days = renewalNoticeDays(items);
    return days !== null && days >= RENEWAL_NOTICE_MIN_DAYS && days <= RENEWAL_NOTICE_MAX_DAYS;
  }
  return (items ?? []).includes(id);
}
