/**
 * Comeback offer rules, pure (docs/CONVERSION_SPRINT_SPEC.md §4.1, §4.2, §4.4, §4.6).
 * The same rules through the service and a database are in service.test.ts, redemption.test.ts
 * and deadline.test.ts.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { REVIEW_EMAILS, TEST_LAB_DOMAINS } from '@/lib/ads/test-users';
import type { PaywallPricingDecision } from '@/lib/paywall/exit-save';

import {
  CLAIM_VALID_MS,
  chooseVariant,
  clampWindowHours,
  comebackPricingOf,
  deadlineDecision,
  decideRedemption,
  effectiveStatus,
  endedTrialEvent,
  excludedAccount,
  expiryPatch,
  heroOf,
  isStorePurchase,
  lapsedTrialOf,
  lockoutUntilFor,
  openByFor,
  openPatch,
  platformOnHold,
  presentedOffering,
  purchasedSince,
  purchasesAfter,
  softStop,
  soldUnderCurrentLadder,
  storePlatform,
  toOfferDto,
} from '../rules';
import type { OfferRow, StoredSubscriptionEvent } from '../types';

import { EXIT_OFFERING, LEGACY_OFFERING, NOW, PRIMARY_OFFERING, TRIAL_ENDED, TRIAL_STARTED, at, offerRow, openOfferRow, storeEvent } from './fake-db';

const now = new Date(NOW);
const anchorMs = Date.parse(TRIAL_ENDED);
const ev = (over: Parameters<typeof storeEvent>[0] = {}) => storeEvent(over) as unknown as StoredSubscriptionEvent;
const row = (over: Record<string, unknown> = {}) => offerRow(over) as unknown as OfferRow;
const openRow = (over: Record<string, unknown> = {}, hoursAgo = 1) => openOfferRow(over, hoursAgo) as unknown as OfferRow;

const ALL_CHECKS = ['stripe_portal_no_save_switch', 'play_resubscribe_off_annual_save'];

describe('rule 2: a lapsed trialist, defined directly', () => {
  const profile = { trial_started_at: TRIAL_STARTED, trial_ends_at: TRIAL_ENDED, trial_converted_at: null };

  it('a trial that ended within the open days and never converted', () => {
    expect(lapsedTrialOf(profile, now, 14)).toEqual({ ok: true, anchorMs, anchorAt: TRIAL_ENDED });
  });

  it('no trial, a running trial, a converted trial, and one that ended too long ago', () => {
    expect(lapsedTrialOf({ trial_ends_at: null }, now, 14)).toEqual({ ok: false, reason: 'no_trial' });
    expect(lapsedTrialOf({ trial_ends_at: 'not a date' }, now, 14)).toEqual({ ok: false, reason: 'no_trial' });
    expect(lapsedTrialOf({ trial_ends_at: at(2) }, now, 14)).toEqual({ ok: false, reason: 'trial_running' });
    expect(lapsedTrialOf({ ...profile, trial_converted_at: at(-3) }, now, 14)).toEqual({ ok: false, reason: 'trial_converted' });
    expect(lapsedTrialOf(profile, now, 2)).toEqual({ ok: false, reason: 'outside_open_days' });
  });

  it('the last open day is inside; a moment later is not', () => {
    expect(lapsedTrialOf({ trial_ends_at: at(-14) }, now, 14).ok).toBe(true);
    expect(lapsedTrialOf({ trial_ends_at: at(-14, -1) }, now, 14)).toEqual({ ok: false, reason: 'outside_open_days' });
  });

  it('a store purchase after the trial ended disqualifies; nothing else does', () => {
    for (const store of ['APP_STORE', 'MAC_APP_STORE', 'PLAY_STORE', 'STRIPE']) {
      for (const type of ['INITIAL_PURCHASE', 'RENEWAL', 'NON_RENEWING_PURCHASE']) {
        expect(purchasedSince([ev({ store, type, event_timestamp: at(-1) })], anchorMs), `${store} ${type}`).toBe(true);
      }
    }
    // A grant is not a purchase. Neither is a plan change, a resumed renewal, a cancellation or an expiry.
    expect(purchasedSince([ev({ store: 'PROMOTIONAL', type: 'INITIAL_PURCHASE', event_timestamp: at(-1) })], anchorMs)).toBe(false);
    for (const type of ['PRODUCT_CHANGE', 'UNCANCELLATION', 'CANCELLATION', 'EXPIRATION', 'BILLING_ISSUE']) {
      expect(purchasedSince([ev({ type, event_timestamp: at(-1) })], anchorMs), type).toBe(false);
    }
    // The trial's own purchase event, and one at the very moment the trial ended, are not "since".
    expect(purchasedSince([ev({ event_timestamp: TRIAL_STARTED }), ev({ event_timestamp: TRIAL_ENDED })], anchorMs)).toBe(false);
    expect(purchasedSince([], anchorMs)).toBe(false);
  });

  it('purchasesAfter returns store purchases after the anchor, earliest first', () => {
    const later = ev({ id: 'later', event_timestamp: at(-1) });
    const first = ev({ id: 'first', event_timestamp: at(-2) });
    const grant = ev({ id: 'grant', store: 'PROMOTIONAL', event_timestamp: at(-2, -1) });
    expect(purchasesAfter([later, grant, first], anchorMs).map((e) => e.id)).toEqual(['first', 'later']);
  });

  it('reads the event time from the raw event when the column is empty', () => {
    const e = { ...ev({}), event_timestamp: null, raw: { event_timestamp_ms: Date.parse(at(-1)) } } as StoredSubscriptionEvent;
    expect(purchasedSince([e], anchorMs)).toBe(true);
  });

  it('a purchase is a store and a type, never a product id', () => {
    expect(isStorePurchase(ev({ raw: { product_id: 'anything' } }))).toBe(true);
    expect(isStorePurchase(ev({ store: 'PROMOTIONAL', raw: { product_id: 'anything' } }))).toBe(false);
    expect(presentedOffering(ev({ offering: `  ${EXIT_OFFERING} ` }))).toBe(EXIT_OFFERING);
    expect(presentedOffering(ev({ raw: { presented_offering_id: 42 } }))).toBeNull();
    expect(presentedOffering(ev({}))).toBeNull();
  });
});

describe('the ended trial and its store', () => {
  it('the latest trial start at or before the anchor, in one of the four stores', () => {
    const old = ev({ id: 'old', period: 'TRIAL', event_timestamp: at(-200), store: 'PLAY_STORE' });
    const trial = ev({ id: 'trial', period: 'TRIAL', event_timestamp: TRIAL_STARTED, store: 'STRIPE' });
    const paid = ev({ id: 'paid', period: 'NORMAL', event_timestamp: at(-5) });
    const after = ev({ id: 'after', period: 'TRIAL', event_timestamp: at(-1) });
    const grant = ev({ id: 'grant', period: 'TRIAL', event_timestamp: at(-4), store: 'PROMOTIONAL' });
    expect(endedTrialEvent([old, trial, paid, after, grant], anchorMs)?.id).toBe('trial');
    expect(endedTrialEvent([paid, grant], anchorMs)).toBeNull();
  });

  it('maps the store to the platform the cron resolves rule 1 for', () => {
    expect(storePlatform('APP_STORE')).toBe('ios');
    expect(storePlatform('MAC_APP_STORE')).toBe('ios');
    expect(storePlatform('PLAY_STORE')).toBe('android');
    expect(storePlatform('STRIPE')).toBe('web');
    expect(storePlatform('PROMOTIONAL')).toBeNull();
    expect(storePlatform(null)).toBeNull();
  });
});

describe('rule 5: store-review and robot accounts', () => {
  const none = { reviewerListed: false, env: {} };

  it('excludes the review account, test-lab robots, Play testers and listed reviewer addresses', () => {
    expect(excludedAccount({ email: REVIEW_EMAILS[0] }, none)).toBe(true);
    expect(excludedAccount({ email: `robot@${TEST_LAB_DOMAINS[0]}` }, none)).toBe(true);
    expect(excludedAccount({ email: 'janedoe.12345@gmail.com' }, none)).toBe(true);
    expect(excludedAccount({ email: 'person@example.test' }, { reviewerListed: true, env: {} })).toBe(true);
  });

  it('keeps everyone else, and admin and team accounts even when listed', () => {
    expect(excludedAccount({ email: 'person@example.test' }, none)).toBe(false);
    expect(excludedAccount({ email: null }, none)).toBe(false);
    expect(excludedAccount({ email: REVIEW_EMAILS[0], is_admin: true }, { reviewerListed: true, env: {} })).toBe(false);
    const team = { reviewerListed: true, env: { ADS_TEST_EMAIL_DOMAINS: 'team.example.test' } };
    expect(excludedAccount({ email: 'someone@team.example.test' }, team)).toBe(false);
  });
});

describe('rule 4 in current_ladder mode', () => {
  const sold = (trialEvent: StoredSubscriptionEvent | null, extra: Partial<Parameters<typeof soldUnderCurrentLadder>[0]> = {}) =>
    soldUnderCurrentLadder({ trialEvent, anchorMs, ledger: [], liveAnnual: null, ...extra });

  it('App Store and Play: the presented offering decides', () => {
    for (const store of ['APP_STORE', 'PLAY_STORE']) {
      expect(sold(ev({ store, period: 'TRIAL', offering: PRIMARY_OFFERING })), store).toBe(true);
      expect(sold(ev({ store, period: 'TRIAL', offering: EXIT_OFFERING })), store).toBe(true);
      expect(sold(ev({ store, period: 'TRIAL', offering: LEGACY_OFFERING })), store).toBe(false);
      expect(sold(ev({ store, period: 'TRIAL', offering: 'some_other_offering' })), store).toBe(false);
      expect(sold(ev({ store, period: 'TRIAL' })), store).toBe(false);
    }
    expect(sold(null)).toBe(false);
  });

  it('the same product id under two offerings gives two answers', () => {
    const raw = { product_id: 'one.shared.subscription' };
    expect(sold(ev({ store: 'PLAY_STORE', period: 'TRIAL', offering: PRIMARY_OFFERING, raw }))).toBe(true);
    expect(sold(ev({ store: 'PLAY_STORE', period: 'TRIAL', offering: LEGACY_OFFERING, raw }))).toBe(false);
  });

  it('Stripe: a ledger row of that trial that sold annual_save, or the live annual amount in the same currency', () => {
    const stripe = ev({ store: 'STRIPE', period: 'TRIAL' });
    const ledger = (over: Record<string, unknown>) => [{ plan: 'annual', currency: 'usd', annual_amount_at_checkout: 3999, trial_ends_at: TRIAL_ENDED, ...over }];
    const liveAnnual = { amount: 3999, currency: 'USD' };
    expect(sold(stripe, { ledger: ledger({ plan: 'annual_save', annual_amount_at_checkout: null }) })).toBe(true);
    expect(sold(stripe, { ledger: ledger({}), liveAnnual })).toBe(true);
    expect(sold(stripe, { ledger: ledger({ plan: 'monthly' }), liveAnnual })).toBe(true);
    // An older annual price, another currency, an unreadable live price, or no ledger row at all.
    expect(sold(stripe, { ledger: ledger({ annual_amount_at_checkout: 5999 }), liveAnnual })).toBe(false);
    expect(sold(stripe, { ledger: ledger({ currency: 'cad' }), liveAnnual })).toBe(false);
    expect(sold(stripe, { ledger: ledger({}), liveAnnual: null })).toBe(false);
    expect(sold(stripe, { ledger: [], liveAnnual })).toBe(false);
    // A ledger row of some other trial does not vouch for this one.
    expect(sold(stripe, { ledger: ledger({ plan: 'annual_save', trial_ends_at: at(-90) }) })).toBe(false);
    expect(sold(stripe, { ledger: ledger({ plan: 'annual_save', trial_ends_at: null }) })).toBe(false);
  });
});

describe('variant and hero', () => {
  it('a saved plan with a name and a week number wins', () => {
    expect(chooseVariant({ plan: { planName: 'Full Body 3x', weekNumber: 2, nextDayName: 'Day B' }, counts: { mealsLogged: 9, workoutsCompleted: 4 } })).toEqual({
      variant: 'saved_plan',
      facts: { planName: 'Full Body 3x', weekNumber: 2, nextDayName: 'Day B' },
    });
    expect(chooseVariant({ plan: { planName: 'Full Body 3x', weekNumber: 1, nextDayName: null }, counts: null })).toEqual({
      variant: 'saved_plan',
      facts: { planName: 'Full Body 3x', weekNumber: 1 },
    });
  });

  it('a plan without a name or a week falls back to the counts, zero fields omitted', () => {
    const counts = { mealsLogged: 7, workoutsCompleted: 0 };
    expect(chooseVariant({ plan: { planName: 'Full Body 3x', weekNumber: null, nextDayName: 'Day B' }, counts })).toEqual({ variant: 'trial_activity', facts: { mealsLogged: 7 } });
    expect(chooseVariant({ plan: { planName: '  ', weekNumber: 2, nextDayName: null }, counts })).toEqual({ variant: 'trial_activity', facts: { mealsLogged: 7 } });
    expect(chooseVariant({ plan: null, counts: { mealsLogged: 0, workoutsCompleted: 3 } })).toEqual({ variant: 'trial_activity', facts: { workoutsCompleted: 3 } });
  });

  it('nothing to say is generic, with no facts', () => {
    expect(chooseVariant({ plan: null, counts: { mealsLogged: 0, workoutsCompleted: 0 } })).toEqual({ variant: 'generic', facts: {} });
    expect(chooseVariant({ plan: null, counts: null })).toEqual({ variant: 'generic', facts: {} });
  });

  it('labels are cut to a bounded length', () => {
    const { facts } = chooseVariant({ plan: { planName: 'P'.repeat(300), weekNumber: 3, nextDayName: 'D'.repeat(300) }, counts: null });
    expect(facts.planName).toHaveLength(80);
    expect(facts.nextDayName).toHaveLength(80);
  });

  it('a stored row whose facts do not carry what its variant needs is served as generic', () => {
    expect(heroOf({ variant: 'saved_plan', facts: { planName: 'Full Body 3x', weekNumber: 2, nextDayName: 'Day B' } })).toEqual({
      variant: 'saved_plan',
      hero: { kind: 'saved_plan', planName: 'Full Body 3x', weekNumber: 2, nextDayName: 'Day B' },
    });
    expect(heroOf({ variant: 'saved_plan', facts: { planName: 'Full Body 3x' } })).toEqual({ variant: 'generic' });
    expect(heroOf({ variant: 'trial_activity', facts: { mealsLogged: 0, workoutsCompleted: 0 } })).toEqual({ variant: 'generic' });
    expect(heroOf({ variant: 'trial_activity', facts: { mealsLogged: 5 } })).toEqual({ variant: 'trial_activity', hero: { kind: 'trial_activity', mealsLogged: 5 } });
    expect(heroOf({ variant: 'generic', facts: { mealsLogged: 5 } })).toEqual({ variant: 'generic' });
    expect(heroOf({ variant: 'saved_plan', facts: null })).toEqual({ variant: 'generic' });
  });
});

describe('lifecycle', () => {
  it('expiry is computed from the stamps on every read', () => {
    expect(effectiveStatus(row({ open_by: at(1) }), now)).toBe('ready');
    expect(effectiveStatus(row({ open_by: at(0) }), now)).toBe('expired');
    expect(effectiveStatus(openRow({ expires_at: at(0, 1) }), now)).toBe('open');
    expect(effectiveStatus(openRow({ expires_at: at(0) }), now)).toBe('expired');
    expect(effectiveStatus(openRow({ expires_at: null }), now)).toBe('expired');
    for (const status of ['redeemed', 'expired', 'void']) expect(effectiveStatus(row({ status }), now)).toBe(status);
  });

  it('the first view stamps the window once: now plus window_hours', () => {
    const patch = openPatch(row({ window_hours: 48 }), { now, surface: 'card', platform: 'ios', deadlineCopy: false });
    expect(patch).toEqual({ status: 'open', opened_at: NOW, opened_surface: 'card', opened_platform: 'ios', expires_at: at(2), deadline_shown_at: null, updated_at: NOW });
    expect(openPatch(row({ window_hours: 72 }), { now, surface: 'push', platform: 'android', deadlineCopy: true })).toMatchObject({ expires_at: at(3), deadline_shown_at: NOW });
  });

  it('window hours stay inside the column CHECK', () => {
    expect(clampWindowHours(48)).toBe(48);
    expect(clampWindowHours(1)).toBe(24);
    expect(clampWindowHours(9999)).toBe(168);
    expect(clampWindowHours(Number.NaN)).toBe(48);
    expect(openByFor(anchorMs, 14)).toBe(at(11));
  });

  it('the lockout after an unredeemed expiry: lockout days, and at least 90 when a deadline was shown', () => {
    const plain = openRow({ expires_at: at(-1) });
    const dated = openRow({ expires_at: at(-1), deadline_shown_at: at(-3) });
    expect(lockoutUntilFor(plain, 30)).toBe(at(29));
    expect(lockoutUntilFor(plain, 0)).toBeNull();
    expect(lockoutUntilFor(dated, 30)).toBe(at(89));
    expect(lockoutUntilFor(dated, 0)).toBe(at(89));
    expect(lockoutUntilFor(dated, 120)).toBe(at(119));
    expect(lockoutUntilFor(row(), 30)).toBeNull();
  });

  it('a ready offer past open_by expires with no lockout; an opened one gets its lockout', () => {
    expect(expiryPatch(row({ open_by: at(-1) }), { now, lockoutDays: 30 })).toEqual({ status: 'expired', lockout_until: null, updated_at: NOW });
    expect(expiryPatch(openRow({ expires_at: at(-1) }), { now, lockoutDays: 30 })).toEqual({ status: 'expired', lockout_until: at(29), updated_at: NOW });
  });

  it('the soft stop: who is still honoured when a switch is turned off', () => {
    const on = { master: true, trialComeback: true };
    const comebackOff = { master: true, trialComeback: false };
    const masterOff = { master: false, trialComeback: false };
    const ready = row();
    const open = openRow();
    const dated = openRow({ deadline_shown_at: at(0, -1) });
    for (const r of [ready, open, dated]) expect(softStop(r, on)).toBe('ok');
    expect(softStop(ready, comebackOff)).toBe('comeback_off');
    expect(softStop(open, comebackOff)).toBe('ok');
    expect(softStop(dated, comebackOff)).toBe('ok');
    expect(softStop(ready, masterOff)).toBe('master_off');
    expect(softStop(open, masterOff)).toBe('master_off');
    expect(softStop(dated, masterOff)).toBe('ok');
  });
});

describe('the deadline sentence', () => {
  const base = { platform: 'android' as const, keyOn: true, lockoutDays: 30, manualChecks: ALL_CHECKS, events: [] as StoredSubscriptionEvent[] };

  it('is allowed when every condition holds', () => {
    expect(deadlineDecision(base)).toEqual({ allowed: true, failed: [] });
    expect(deadlineDecision({ ...base, platform: 'web' })).toEqual({ allowed: true, failed: [] });
    // Play purchases that were all sold from a tiered primary offering pass.
    const events = [ev({ store: 'PLAY_STORE', offering: PRIMARY_OFFERING }), ev({ store: 'PLAY_STORE', type: 'RENEWAL' })];
    expect(deadlineDecision({ ...base, events }).allowed).toBe(true);
  });

  it('each condition failing alone refuses it', () => {
    expect(deadlineDecision({ ...base, keyOn: false }).failed).toEqual(['key_off']);
    expect(deadlineDecision({ ...base, lockoutDays: 29 }).failed).toEqual(['lockout_too_short']);
    expect(deadlineDecision({ ...base, platform: 'ios' }).failed).toEqual(['apple']);
    expect(deadlineDecision({ ...base, platform: null }).failed).toEqual(['apple']);
    expect(deadlineDecision({ ...base, events: [ev({ store: 'APP_STORE', type: 'EXPIRATION' })] }).failed).toEqual(['apple']);
    expect(deadlineDecision({ ...base, events: [ev({ store: 'MAC_APP_STORE' })] }).failed).toEqual(['apple']);
    expect(deadlineDecision({ ...base, manualChecks: ['stripe_portal_no_save_switch'] }).failed).toEqual(['play_resubscribe_unchecked']);
    expect(deadlineDecision({ ...base, manualChecks: ['play_resubscribe_off_annual_save'] }).failed).toEqual(['stripe_portal_unchecked']);
  });

  it('a Play purchase from a legacy, exit-save, missing or unknown offering refuses it on every platform', () => {
    for (const offering of [LEGACY_OFFERING, EXIT_OFFERING, 'some_other_offering', null]) {
      const events = [ev({ store: 'PLAY_STORE', offering: PRIMARY_OFFERING }), ev({ store: 'PLAY_STORE', offering })];
      for (const platform of ['android', 'web'] as const) {
        expect(deadlineDecision({ ...base, platform, events }).failed, `${offering} ${platform}`).toEqual(['play_history']);
      }
    }
  });

  it('the recorded Apple decision lifts the Apple condition, and only that one', () => {
    const accepted = [...ALL_CHECKS, 'd3_apple_gap_accepted'];
    expect(deadlineDecision({ ...base, platform: 'ios', manualChecks: accepted }).allowed).toBe(true);
    expect(deadlineDecision({ ...base, platform: 'web', manualChecks: accepted, events: [ev({ store: 'APP_STORE' })] }).allowed).toBe(true);
    expect(deadlineDecision({ ...base, platform: 'ios', manualChecks: accepted, keyOn: false }).failed).toEqual(['key_off']);
  });

  it('the web does not need the Play Console check; Android does', () => {
    expect(deadlineDecision({ ...base, platform: 'web', manualChecks: ['stripe_portal_no_save_switch'] }).allowed).toBe(true);
    expect(deadlineDecision({ ...base, platform: 'android', manualChecks: ['stripe_portal_no_save_switch'] }).allowed).toBe(false);
  });
});

describe('redemption: the table of §4.4', () => {
  const claimed = openRow({ claimed_at: at(0, -1), claimed_platform: 'ios' });
  const unclaimed = openRow();
  const purchase = (over: Parameters<typeof storeEvent>[0] = {}) => ev({ id: 'buy', event_timestamp: NOW, ...over });

  it('App Store or Play, the exit-save offering, claimed within 24 hours: redeemed by offering', () => {
    for (const store of ['APP_STORE', 'MAC_APP_STORE', 'PLAY_STORE']) {
      expect(decideRedemption(claimed, purchase({ store, offering: EXIT_OFFERING }), [])).toEqual({ action: 'redeem', match: 'offering', eventId: 'buy', at: NOW });
    }
  });

  it('presented offering missing, claimed within 24 hours: redeemed by the claim', () => {
    expect(decideRedemption(claimed, purchase({}), [])).toEqual({ action: 'redeem', match: 'claim_only', eventId: 'buy', at: NOW });
  });

  it('a different presented offering: void, claimed or not', () => {
    const other = { action: 'void', reason: 'purchased_other', eventId: 'buy' };
    for (const offering of [PRIMARY_OFFERING, LEGACY_OFFERING, 'some_other_offering']) {
      expect(decideRedemption(claimed, purchase({ offering }), [])).toEqual(other);
      expect(decideRedemption(unclaimed, purchase({ offering }), [])).toEqual(other);
    }
  });

  it('no claim, or a claim older than 24 hours: void', () => {
    const other = { action: 'void', reason: 'purchased_other', eventId: 'buy' };
    expect(decideRedemption(unclaimed, purchase({ offering: EXIT_OFFERING }), [])).toEqual(other);
    const stale = openRow({ claimed_at: new Date(Date.parse(NOW) - CLAIM_VALID_MS - 1000).toISOString() });
    expect(decideRedemption(stale, purchase({ offering: EXIT_OFFERING }), [])).toEqual(other);
    const justInside = openRow({ claimed_at: new Date(Date.parse(NOW) - CLAIM_VALID_MS).toISOString() });
    expect(decideRedemption(justInside, purchase({ offering: EXIT_OFFERING }), [])).toMatchObject({ action: 'redeem' });
  });

  it('a purchase that came before its claim is not that claim (beyond a small clock skew)', () => {
    const claimedLater = openRow({ claimed_at: at(0, 2) });
    expect(decideRedemption(claimedLater, purchase({ offering: EXIT_OFFERING }), [])).toMatchObject({ action: 'void' });
    const skew = openRow({ claimed_at: new Date(Date.parse(NOW) + 60_000).toISOString() });
    expect(decideRedemption(skew, purchase({ offering: EXIT_OFFERING }), [])).toMatchObject({ action: 'redeem', match: 'offering' });
  });

  it('Stripe: the checkout ledger decides, not the claim', () => {
    const stripe = purchase({ store: 'STRIPE' });
    const mine = (status: string) => ({ status, offer_id: unclaimed.id });
    const other = (status: string) => ({ status, offer_id: null });
    expect(decideRedemption(unclaimed, stripe, [mine('completed')])).toEqual({ action: 'redeem', match: 'web_session', eventId: 'buy', at: NOW });
    // Our Stripe webhook has not completed the session yet: it reconciles again when it does.
    expect(decideRedemption(unclaimed, stripe, [mine('created')])).toEqual({ action: 'none' });
    // The offer's session was left behind; another plan was paid.
    expect(decideRedemption(unclaimed, stripe, [mine('created'), other('completed')])).toMatchObject({ action: 'void', reason: 'purchased_other' });
    expect(decideRedemption(unclaimed, stripe, [other('completed'), mine('completed')])).toMatchObject({ action: 'redeem' });
    expect(decideRedemption(claimed, stripe, [])).toEqual({ action: 'void', reason: 'purchased_other', eventId: 'buy' });
    // A session Stripe reported as expired did not produce this purchase.
    expect(decideRedemption(claimed, stripe, [{ status: 'expired', offer_id: claimed.id }])).toMatchObject({ action: 'void' });
    // The ledger could not be read: nothing is decided.
    expect(decideRedemption(claimed, stripe, null)).toEqual({ action: 'none' });
  });

  it('a lifetime purchase voids it in every store', () => {
    for (const store of ['APP_STORE', 'PLAY_STORE', 'STRIPE']) {
      const lifetime = purchase({ store, type: 'NON_RENEWING_PURCHASE', offering: EXIT_OFFERING });
      expect(decideRedemption(claimed, lifetime, [{ status: 'completed', offer_id: claimed.id }]), store).toEqual({ action: 'void', reason: 'purchased_other', eventId: 'buy' });
    }
  });

  it('no purchase, a grant, a plan change or a resumed renewal decide nothing', () => {
    expect(decideRedemption(claimed, null, [])).toEqual({ action: 'none' });
    expect(decideRedemption(claimed, purchase({ store: 'PROMOTIONAL' }), [])).toEqual({ action: 'none' });
    expect(decideRedemption(claimed, purchase({ type: 'PRODUCT_CHANGE', offering: EXIT_OFFERING }), [])).toEqual({ action: 'none' });
    expect(decideRedemption(claimed, purchase({ type: 'UNCANCELLATION', offering: EXIT_OFFERING }), [])).toEqual({ action: 'none' });
  });

  it('two purchases with one product id are told apart by the presented offering alone', () => {
    const raw = { product_id: 'one.shared.subscription' };
    expect(decideRedemption(claimed, purchase({ store: 'PLAY_STORE', offering: EXIT_OFFERING, raw }), [])).toMatchObject({ action: 'redeem' });
    expect(decideRedemption(claimed, purchase({ store: 'PLAY_STORE', offering: PRIMARY_OFFERING, raw }), [])).toMatchObject({ action: 'void' });
  });
});

describe('platform hold', () => {
  const report = (over: Record<string, unknown>) => ({ platform: 'ios', event: 'unavailable', reason: 'offering_missing', created_at: at(0, -1), ...over });

  it('a definitive reason holds that platform for 24 hours', () => {
    for (const reason of ['offering_missing', 'not_cheaper', 'currency_mismatch']) {
      expect(platformOnHold([report({ reason })], 'ios', now), reason).toBe(true);
    }
    expect(platformOnHold([report({ created_at: at(-1, 1) })], 'ios', now)).toBe(true);
    expect(platformOnHold([report({ created_at: at(-1) })], 'ios', now)).toBe(false);
  });

  it('a transient reason, another platform, another event or no platform hold nothing', () => {
    for (const reason of ['store_unavailable', 'offline', 'purchases_not_allowed', null]) {
      expect(platformOnHold([report({ reason })], 'ios', now), String(reason)).toBe(false);
    }
    expect(platformOnHold([report({})], 'android', now)).toBe(false);
    expect(platformOnHold([report({})], 'web', now)).toBe(false);
    expect(platformOnHold([report({ event: 'dismissed' })], 'ios', now)).toBe(false);
    expect(platformOnHold([report({})], null, now)).toBe(false);
    expect(platformOnHold([], 'ios', now)).toBe(false);
  });
});

describe('rule 1 read off a pricing decision', () => {
  const exitSave = { enabled: true, offeringId: EXIT_OFFERING, placements: 'onboarding_and_gates', triggerOnCancel: true, cooldownDays: 30 };
  const decision = (over: Record<string, unknown>) => ({ offeringId: PRIMARY_OFFERING, anchorMode: 'monthly_12x', exitSave, warnings: [], ...over }) as unknown as PaywallPricingDecision;

  it('needs the exit-save offer AND a tiered primary offering to compare it against', () => {
    expect(comebackPricingOf(decision({}))).toMatchObject({ ok: true, offeringId: EXIT_OFFERING, compareOfferingId: PRIMARY_OFFERING });
    expect(comebackPricingOf(decision({ exitSave: null }))).toMatchObject({ ok: false, reason: 'discount_off' });
    for (const offeringId of [null, 'default', LEGACY_OFFERING, EXIT_OFFERING]) {
      expect(comebackPricingOf(decision({ offeringId })), String(offeringId)).toMatchObject({ ok: false, reason: 'no_tiered_primary' });
    }
  });
});

describe('the served offer', () => {
  const live = { offeringId: EXIT_OFFERING, compareOfferingId: PRIMARY_OFFERING, deadlineCopy: false, autoPresent: true, platformHold: false };

  it('a ready offer has the shape of the spec example', () => {
    const ready = row({ id: '6f1c2a0e-3b7d-4c55-9d0a-2f6f8d1c4e11', variant: 'saved_plan', facts: { planName: 'Full Body 3x', weekNumber: 2, nextDayName: 'Day B' } });
    expect(toOfferDto(ready, live)).toEqual({
      id: '6f1c2a0e-3b7d-4c55-9d0a-2f6f8d1c4e11',
      kind: 'trial_comeback',
      status: 'ready',
      variant: 'saved_plan',
      offeringId: EXIT_OFFERING,
      compareOfferingId: PRIMARY_OFFERING,
      windowHours: 48,
      openBy: at(11),
      openedAt: null,
      expiresAt: null,
      deadlineCopy: false,
      autoPresent: true,
      hero: { kind: 'saved_plan', planName: 'Full Body 3x', weekNumber: 2, nextDayName: 'Day B' },
    });
  });

  it('an open offer carries its stamps, is never auto-presented, and names the hold only when there is one', () => {
    const open = openRow({ variant: 'trial_activity', facts: { mealsLogged: 12 } });
    const dto = toOfferDto(open, { ...live, deadlineCopy: true, platformHold: true });
    expect(dto).toMatchObject({ status: 'open', openedAt: at(0, -1), expiresAt: at(0, 47), deadlineCopy: true, autoPresent: false, platformHold: true });
    expect(dto.hero).toEqual({ kind: 'trial_activity', mealsLogged: 12 });
    expect(toOfferDto(open, live)).not.toHaveProperty('platformHold');
  });

  it('a generic offer has no hero key, and timestamps are normalised to ISO', () => {
    const dto = toOfferDto(row({ open_by: '2027-01-19T15:00:00+00:00' }), live);
    expect(dto).not.toHaveProperty('hero');
    expect(dto.variant).toBe('generic');
    expect(dto.openBy).toBe('2027-01-19T15:00:00.000Z');
  });

  it('carries no price, percent, trial length or product', () => {
    const keys = Object.keys(toOfferDto(openRow({ variant: 'saved_plan', facts: { planName: 'P', weekNumber: 1 } }), { ...live, platformHold: true }));
    expect(keys.sort()).toEqual(
      ['autoPresent', 'compareOfferingId', 'deadlineCopy', 'expiresAt', 'hero', 'id', 'kind', 'offeringId', 'openBy', 'openedAt', 'platformHold', 'status', 'variant', 'windowHours'].sort()
    );
  });
});

describe('what the offers code must not contain', () => {
  const appDir = join(__dirname, '..', '..', '..', '..');
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) return name === '__tests__' ? [] : files(path);
      return /\.ts$/.test(name) ? [path] : [];
    });
  /** Source without comments, so prose about a rule is not mistaken for code. */
  const code = (path: string) =>
    readFileSync(path, 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/(^|[^:])\/\/.*$/gm, '$1');
  const sources = [...files(join(appDir, 'lib', 'conversion', 'offers')), ...files(join(appDir, 'api', 'mobile', 'offers'))];

  it('scans the service, the rules and the four routes', () => {
    expect(sources.length).toBeGreaterThanOrEqual(9);
  });

  it('nothing keys on a product id, and no store product is named', () => {
    for (const path of sources) {
      const src = code(path);
      expect(src, path).not.toMatch(/(?<!subscription_)product_id/);
      expect(src, path).not.toMatch(/productId|productIdentifier|com\.inov8rlabs/);
    }
  });

  it('accessStateOf is not used (a pass or a grant after the trial would hide the lapsed trialist)', () => {
    for (const path of sources) expect(code(path), path).not.toMatch(/accessStateOf/);
  });

  it('no price, percent or trial length is written into a response or a row', () => {
    for (const path of sources) expect(code(path), path).not.toMatch(/\$\d|\d+\s?%|percentOff|trialDays|unit_amount/i);
  });

  it('writes only its own two tables: nothing here grants a tier, a trial or Pro time', () => {
    const written = new Set<string>();
    const write = /\.from\('([a-z_]+)'\)((?:(?!\.from\(|;)[\s\S])*?)\.(insert|update|upsert|delete)\(/g;
    for (const path of sources) {
      const src = code(path);
      for (let m = write.exec(src); m; m = write.exec(src)) written.add(m[1]);
    }
    expect([...written].sort()).toEqual(['conversion_offer_events', 'conversion_offers']);
  });
});
