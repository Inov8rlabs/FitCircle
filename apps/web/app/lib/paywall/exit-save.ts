/**
 * Tiered annual pricing + exit-save offer: the one server decision (docs/PAYWALL_DEFAULT_PLAN.md §6).
 *
 * Three callers share it so they can never disagree:
 *  - GET /api/mobile/paywall/config passes the values it already read to decidePaywallPricing,
 *  - the web offer route and the web checkout gate call resolvePaywallPricing with platform 'web'.
 *
 * What it decides:
 *  - offeringId: the RevenueCat offering a paywall loads. The tiered ($39.99) offerings are withheld
 *    from callers that do not declare paywall_exit_save@1: for them a tiered value is skipped at every
 *    level (arm, remote-config rule, admin default) as if it did not exist, so a legacy override that
 *    still resolves underneath keeps being served, and otherwise there is no override at all
 *    (RevenueCat's current offering). A legacy value that was REPLACED by a tiered one is gone.
 *  - anchorMode: the struck-through comparison. Only for a capable caller and only together with a
 *    tiered offering; absent = the paywall renders exactly as before.
 *  - exitSave: the exit-save offer. Its only gates are the capability, paywall_exit_save_enabled and
 *    the offering id (remote config, or the user's onboarding_paywall arm). It is NOT under the
 *    Wave 0 master, the primary offering, the rewarded suppression for hard arms or onboarding state.
 *    That independence is safe only because every client compares real prices before showing it
 *    (same currency, exit plan at least 5 percent cheaper than the annual plan on screen).
 *
 * Fail closed: anything unknown, invalid or unreadable means "absent". In particular, when the
 * person's experiment arm cannot be read (or their credentials could not be verified) no exit-save
 * offer is served for that request: the arm may say `none`. Nothing here names a store product; the
 * offering ids below are RevenueCat offering ids.
 *
 * Comeback lockout (docs/CONVERSION_SPRINT_SPEC.md §4.2, seam S1): after a comeback offer expired
 * unredeemed, the exit-save price is not offered to that person again until the row's
 * `lockout_until`. `exitSave` is then forced to null in two places only, both through
 * exitSaveLockedOut below: inside resolvePaywallPricing, and in the mobile config route right after
 * its decidePaywallPricing call. decidePaywallPricing knows nothing about it. The reader is the leaf
 * module lib/conversion/comeback-state.ts, and that is the ONLY module this file may import from
 * lib/conversion: the offers service imports this file, so any other import would close a cycle.
 */
import { inComebackLockout } from '../conversion/comeback-state';
import { ONBOARDING_PAYWALL_KEY } from '../experiments/onboarding-forced-trial';
import { ExperimentService } from '../experiments/service';
import { hasClientFeature } from '../integrity/contract';
import { codeDefault, validValue } from '../remote-config/registry';
import { RemoteConfigService, type RemoteConfigContext } from '../remote-config/service';
import { Wave0Flags } from '../wave0/flags';

/** Declared in X-Client-Features by iOS and Android 1.2.2 and later. */
export const PAYWALL_EXIT_SAVE_CLIENT_FEATURE = 'paywall_exit_save@1';

/** Offerings whose annual plan is the tiered primary. Served only to capable callers. */
export const TIERED_PRIMARY_OFFERING_IDS: readonly string[] = ['q5_annual_3999_7d', 'q5_annual_3999_3d'];

/**
 * The paywall_offering_id options every shipped app may be served (what the key held before the
 * tiered ids). Every option of that key must be `default`, in this list or in the tiered list: a
 * test fails when a new option is added without deciding whether old apps may receive it.
 */
export const LEGACY_PRIMARY_OFFERING_IDS: readonly string[] = ['q5_trial_14d', 'q5_trial_7d'];

/** The exit-save offering whose product carries no free trial. */
export const EXIT_SAVE_NO_TRIAL_OFFERING_ID = 'q5_exit_save_2999_notrial';

export type PaywallAnchorMode = 'monthly_12x' | 'reference_annual' | 'none';
export type PaywallExitSavePlacements = 'onboarding_only' | 'onboarding_and_gates' | 'all_closable';

export interface PaywallExitSaveDto {
  enabled: true;
  offeringId: string;
  placements: PaywallExitSavePlacements;
  triggerOnCancel: boolean;
  cooldownDays: number;
}

export interface PaywallPricingInput {
  capable: boolean;
  wave0Master: boolean;
  /** Resolved paywall_offering_id. */
  rcOfferingId: string;
  /** arm?.payload?.offering_id, raw. */
  armOfferingId: unknown;
  /** Resolved paywall_anchor_mode. */
  anchorMode: string;
  /** Resolved paywall_exit_save_enabled. */
  exitSaveEnabled: string;
  /** Resolved paywall_exit_save_offering_id. */
  exitSaveOfferingId: string;
  /** arm?.payload?.exit_save_offering_id, raw. */
  armExitSaveOfferingId: unknown;
  /** Resolved paywall_exit_save_placements. */
  placements: string;
  /** Resolved paywall_exit_save_on_cancel. */
  onCancel: string;
  /** Resolved paywall_exit_save_cooldown_days. */
  cooldownDays: number;
  /**
   * The person's onboarding_paywall arm could not be read (a failed read, or credentials that were
   * sent but could not be verified). The arm may remove or replace the exit offer, so no exit-save
   * offer is served for this request. The offering and anchor keep their remote-config fallback.
   */
  armUnreadable?: boolean;
}

export interface PaywallPricingDecision {
  offeringId: string | null;
  anchorMode: PaywallAnchorMode | null;
  exitSave: PaywallExitSaveDto | null;
  warnings: string[];
}

/** The six values only a capable caller needs (what readTieredPaywallConfig returns). */
export type TieredPaywallConfig = Pick<PaywallPricingInput, 'anchorMode' | 'exitSaveEnabled' | 'exitSaveOfferingId' | 'placements' | 'onCancel' | 'cooldownDays'>;

type HeaderSource = { headers: { get(name: string): string | null } };

const NOTHING: Omit<PaywallPricingDecision, 'warnings'> = { offeringId: null, anchorMode: null, exitSave: null };

/** The caller declared `X-Client-Features: …,paywall_exit_save@1` (exact token, never a substring). */
export function declaresPaywallExitSave(request: Request | HeaderSource): boolean {
  return hasClientFeature(request.headers.get('x-client-features'), PAYWALL_EXIT_SAVE_CLIENT_FEATURE);
}

export function isTieredPrimaryOffering(id: string | null | undefined): boolean {
  return typeof id === 'string' && TIERED_PRIMARY_OFFERING_IDS.includes(id);
}

/** One of the exit-save offerings (an option of paywall_exit_save_offering_id other than `none`). */
export function isExitSaveOffering(id: string | null | undefined): boolean {
  return typeof id === 'string' && id !== 'none' && validValue('paywall_exit_save_offering_id', id) === id;
}

/** A usable offering override: a non-empty string other than `default`. */
function offeringCandidate(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const v = raw.trim();
  return v && v !== 'default' ? v : null;
}

const describeRaw = (v: unknown) => (typeof v === 'string' ? JSON.stringify(v.slice(0, 80)) : `a ${Array.isArray(v) ? 'list' : typeof v}`);

/** The code defaults: every new key off. What a caller that is not capable is decided with. */
export function tieredPaywallConfigDefaults(): TieredPaywallConfig {
  return {
    anchorMode: codeDefault('paywall_anchor_mode') as string,
    exitSaveEnabled: codeDefault('paywall_exit_save_enabled') as string,
    exitSaveOfferingId: codeDefault('paywall_exit_save_offering_id') as string,
    placements: codeDefault('paywall_exit_save_placements') as string,
    onCancel: codeDefault('paywall_exit_save_on_cancel') as string,
    cooldownDays: codeDefault('paywall_exit_save_cooldown_days') as number,
  };
}

/**
 * The resolved paywall_offering_id for one caller. Never throws.
 *
 * For a caller that is not capable, rules and admin defaults whose value is a tiered offering are
 * skipped as if they did not exist, so the next matching rule, the admin default or the code
 * default (`default`) applies. A live legacy override (q5_trial_*) under a tiered rule therefore
 * keeps reaching shipped apps. It cannot bring back a value that was overwritten.
 */
export function readPrimaryOfferingId(ctx: RemoteConfigContext, capable: boolean): Promise<string> {
  return RemoteConfigService.enumValue('paywall_offering_id', ctx, capable ? {} : { accept: (value) => typeof value !== 'string' || !isTieredPrimaryOffering(value) });
}

/** The six new remote-config reads. Read ONLY for a capable caller. Never throws (the service falls back to code defaults). */
export async function readTieredPaywallConfig(ctx: RemoteConfigContext): Promise<TieredPaywallConfig> {
  const [anchorMode, exitSaveEnabled, exitSaveOfferingId, placements, onCancel, cooldownDays] = await Promise.all([
    RemoteConfigService.enumValue('paywall_anchor_mode', ctx),
    RemoteConfigService.enumValue('paywall_exit_save_enabled', ctx),
    RemoteConfigService.enumValue('paywall_exit_save_offering_id', ctx),
    RemoteConfigService.enumValue('paywall_exit_save_placements', ctx),
    RemoteConfigService.enumValue('paywall_exit_save_on_cancel', ctx),
    RemoteConfigService.value('paywall_exit_save_cooldown_days', ctx),
  ]);
  return { anchorMode, exitSaveEnabled, exitSaveOfferingId, placements, onCancel, cooldownDays };
}

function decide(input: PaywallPricingInput): PaywallPricingDecision {
  const warnings: string[] = [];
  const capable = input.capable === true;

  // Offering. Arm first, then remote config; a tiered id is skipped for a caller that can't render it
  // honestly, so that caller falls through to the next legacy value (or to offerings.current).
  // An exit-save offering is never a primary offering, for any caller: it would sell the lower price
  // to everyone and leave nothing for the exit offer to be cheaper than (a payload key mix-up).
  let offeringId: string | null = null;
  if (input.wave0Master === true) {
    const candidates: Array<[string, string | null]> = [
      ['onboarding_paywall arm payload offering_id', offeringCandidate(input.armOfferingId)],
      ['paywall_offering_id', offeringCandidate(input.rcOfferingId)],
    ];
    for (const [where, candidate] of candidates) {
      if (!candidate) continue;
      if (isExitSaveOffering(candidate)) {
        warnings.push(`${where} ${describeRaw(candidate)} is an exit-save offering, not a primary offering; ignored`);
        continue;
      }
      if (!capable && isTieredPrimaryOffering(candidate)) continue;
      offeringId = candidate;
      break;
    }
  }

  // Anchor: never without a tiered offering on the same response.
  let anchorMode: PaywallAnchorMode | null = null;
  if (capable && isTieredPrimaryOffering(offeringId)) {
    const mode = validValue('paywall_anchor_mode', input.anchorMode);
    if (typeof mode === 'string') anchorMode = mode as PaywallAnchorMode;
    else warnings.push(`paywall_anchor_mode ${describeRaw(input.anchorMode)} is not a known mode; no anchor served`);
  }

  // Exit-save offer: its own kill switch, nothing else.
  let exitSave: PaywallExitSaveDto | null = null;
  if (capable && input.exitSaveEnabled === 'on' && input.armUnreadable === true) {
    // The arm may say `none` or name the other offering; not knowing it means no offer.
    warnings.push('the onboarding_paywall arm could not be read; no exit-save offer served for this request');
  } else if (capable && input.exitSaveEnabled === 'on') {
    let effective: unknown = input.exitSaveOfferingId;
    const armRaw = input.armExitSaveOfferingId;
    if (armRaw !== undefined && armRaw !== null) {
      const armValue = typeof armRaw === 'string' ? validValue('paywall_exit_save_offering_id', armRaw.trim()) : null;
      if (typeof armValue === 'string') effective = armValue;
      else warnings.push(`onboarding_paywall arm payload exit_save_offering_id ${describeRaw(armRaw)} is not a known offering; ignored`);
    }
    const offering = validValue('paywall_exit_save_offering_id', effective);
    const placements = validValue('paywall_exit_save_placements', input.placements);
    if (typeof offering !== 'string') {
      warnings.push(`paywall_exit_save_offering_id ${describeRaw(effective)} is not a known offering; no exit-save offer served`);
    } else if (typeof placements !== 'string') {
      warnings.push(`paywall_exit_save_placements ${describeRaw(input.placements)} is not a known value; no exit-save offer served`);
    } else if (offering !== 'none') {
      const days = validValue('paywall_exit_save_cooldown_days', input.cooldownDays);
      exitSave = {
        enabled: true,
        offeringId: offering,
        placements: placements as PaywallExitSavePlacements,
        triggerOnCancel: input.onCancel === 'on',
        cooldownDays: typeof days === 'number' ? days : (codeDefault('paywall_exit_save_cooldown_days') as number),
      };
    }
  }

  return { offeringId, anchorMode, exitSave, warnings };
}

/** Pure. Rules S2 to S5 of the addendum (docs/PAYWALL_DEFAULT_PLAN.md §6.2). Never throws. */
export function decidePaywallPricing(input: PaywallPricingInput): PaywallPricingDecision {
  try {
    return decide(input);
  } catch (error: unknown) {
    return { ...NOTHING, warnings: [`paywall pricing decision failed: ${error instanceof Error ? error.message : String(error)}`] };
  }
}

/** A person's persisted onboarding_paywall arm, as far as it could be read. */
export interface PaywallArmRead {
  /** The arm's payload; null when the person has no assignment, the experiment or arm is gone, or the read failed. */
  payload: Record<string, unknown> | null;
  /**
   * true when a read FAILED, so "no arm" cannot be told apart from "an arm we could not see".
   * Pass it to the decision as `armUnreadable`: it withholds the exit-save offer for the request.
   */
  unreadable: boolean;
}

/**
 * The user's PERSISTED onboarding_paywall arm (no status or reason check), for the mobile route and
 * for resolvePaywallPricing. Never rejects: a failed read is logged and reported as `unreadable`
 * instead of being passed off as "no assignment".
 */
export async function readPaywallArm(userId: string): Promise<PaywallArmRead> {
  type Read<T> = { ok: true; value: T } | { ok: false };
  // The call sits inside the try, so a synchronous throw (no service-role client) is a failed read too.
  const read = async <T>(what: string, load: () => Promise<T>): Promise<Read<T>> => {
    try {
      return { ok: true, value: await load() };
    } catch (error: unknown) {
      console.warn(`[paywall] ${what} read failed; the arm is treated as unreadable:`, error instanceof Error ? error.message : String(error));
      return { ok: false };
    }
  };
  const [assignment, experiment] = await Promise.all([
    read('experiment_assignments', () => ExperimentService.getAssignment(userId, ONBOARDING_PAYWALL_KEY)),
    read('experiments', () => ExperimentService.get(ONBOARDING_PAYWALL_KEY)),
  ]);
  if (!assignment.ok) return { payload: null, unreadable: true };
  const assigned = assignment.value;
  if (!assigned) return { payload: null, unreadable: false }; // no assignment: the experiment row does not matter
  if (!experiment.ok) return { payload: null, unreadable: true };
  const arm = experiment.value ? experiment.value.arms.find((a) => a.key === assigned.arm) : null;
  return { payload: arm?.payload ?? null, unreadable: false };
}

/**
 * Is the exit-save price withheld from this person by a comeback lockout right now
 * (docs/CONVERSION_SPRINT_SPEC.md §4.2)? Call it only when a decision carries an `exitSave` to
 * withhold, so a caller with no exit offer pays no read. False for a signed-out caller.
 * `ctx` is the request's own: `trial_comeback_lockout_days` is read with it, so a window that has
 * closed locks the price out at once, before the offers service or the cron stores `lockout_until`.
 *
 * Never throws. A lockout read that fails is NOT a lockout: the pricing decision stands as it was
 * made, and the failure is logged (by the reader, and here if the reader itself rejects).
 */
export async function exitSaveLockedOut(userId: string | null | undefined, ctx: RemoteConfigContext): Promise<boolean> {
  if (!userId) return false;
  try {
    const fallback = codeDefault('trial_comeback_lockout_days') as number;
    const days = await RemoteConfigService.value('trial_comeback_lockout_days', ctx).catch(() => fallback);
    return (await inComebackLockout(userId, new Date(), typeof days === 'number' && Number.isFinite(days) ? days : fallback)) === true;
  } catch (error: unknown) {
    console.warn('[paywall] comeback lockout read failed; the exit-save decision stands without it:', error instanceof Error ? error.message : String(error));
    return false;
  }
}

/**
 * Reads remote config (the seven paywall keys), Wave0Flags and the user's persisted
 * onboarding_paywall arm for the given context, then calls decidePaywallPricing.
 * Never throws: on any failure returns { offeringId: null, anchorMode: null, exitSave: null, warnings: [...] }.
 *
 * `appVersion` / `country` left undefined are filled from the current request's headers by the
 * remote-config service (a browser sends no app version; the country is Vercel's geo header).
 *
 * Platform `web`: the arm's `offering_id` is NOT applied. It names a RevenueCat offering for the
 * apps; on the web the "offering" only switches the tiered presentation of /upgrade on, and that is
 * controlled by remote config for platform web alone (the web price is one env var and cannot
 * follow a per-user arm). The arm's `exit_save_offering_id` does apply on the web.
 *
 * `fresh: true` is for a decision that takes money (the web checkout gate for the exit-save plan):
 * remote config is reloaded first when the instance's copy is older than its fresh window, and
 * nothing is decided when that reload fails. Without it the usual stale-while-revalidate copy is used.
 *
 * Comeback lockout (docs/CONVERSION_SPRINT_SPEC.md §4.2): while the person is locked out, the
 * decision is returned with `exitSave: null` (offering and anchor untouched), so the web offer omits
 * the exit plan and checkout refuses it. `ignoreComebackLockout: true` skips that one step and is
 * for the comeback offer's own eligibility call ONLY (§4.1 rule 1): a second ended trial during a
 * lockout is judged without the lockout there and refused by it when the offer would be served.
 * The option bypasses nothing else: with paywall_exit_save_enabled off there is no `exitSave`.
 */
export async function resolvePaywallPricing(opts: {
  userId: string | null;
  platform: 'ios' | 'android' | 'web' | null;
  appVersion?: string | null;
  country?: string | null;
  capable: boolean;
  fresh?: boolean;
  /** Default false. Only the comeback offer's eligibility call sets it. */
  ignoreComebackLockout?: boolean;
}): Promise<PaywallPricingDecision> {
  try {
    if (opts.fresh === true && !(await RemoteConfigService.ensureFresh())) {
      return { ...NOTHING, warnings: ['remote config could not be reloaded; nothing is decided for this request'] };
    }
    const ctx: RemoteConfigContext = { userId: opts.userId, platform: opts.platform, appVersion: opts.appVersion, country: opts.country };
    const [rcOfferingId, wave0, tiered, arm] = await Promise.all([
      readPrimaryOfferingId(ctx, opts.capable),
      Wave0Flags.resolve(ctx),
      opts.capable ? readTieredPaywallConfig(ctx) : Promise.resolve(tieredPaywallConfigDefaults()),
      opts.userId ? readPaywallArm(opts.userId) : Promise.resolve<PaywallArmRead>({ payload: null, unreadable: false }),
    ]);

    const decision = decidePaywallPricing({
      capable: opts.capable,
      wave0Master: wave0.master,
      rcOfferingId,
      armOfferingId: opts.platform === 'web' ? undefined : arm.payload?.offering_id,
      ...tiered,
      armExitSaveOfferingId: arm.payload?.exit_save_offering_id,
      armUnreadable: arm.unreadable,
    });
    // Comeback lockout: read only when there is an exit offer to withhold.
    if (decision.exitSave && opts.ignoreComebackLockout !== true && (await exitSaveLockedOut(opts.userId, ctx))) {
      return { ...decision, exitSave: null };
    }
    return decision;
  } catch (error: unknown) {
    return { ...NOTHING, warnings: [`paywall pricing could not be resolved: ${error instanceof Error ? error.message : String(error)}`] };
  }
}
