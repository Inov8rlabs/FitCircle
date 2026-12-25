/**
 * lib/paywall/exit-save.ts: the pure pricing decision (docs/PAYWALL_DEFAULT_PLAN.md §6.2) and the
 * resolver the web offer route and checkout gate call.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as ComebackStateModule from '@/lib/conversion/comeback-state';
import { inComebackLockout, resetComebackStateLog } from '@/lib/conversion/comeback-state';
import { ExperimentService } from '@/lib/experiments/service';
import { remoteConfigCache, resetRemoteConfigCache } from '@/lib/remote-config';
import { keyDef } from '@/lib/remote-config/registry';
import { createAdminSupabase } from '@/lib/supabase-admin';

import { FakeSupabase } from '../../../../__tests__/helpers/fake-supabase';
import {
  EXIT_SAVE_NO_TRIAL_OFFERING_ID,
  LEGACY_PRIMARY_OFFERING_IDS,
  PAYWALL_EXIT_SAVE_CLIENT_FEATURE,
  TIERED_PRIMARY_OFFERING_IDS,
  decidePaywallPricing,
  declaresPaywallExitSave,
  exitSaveLockedOut,
  isExitSaveOffering,
  isTieredPrimaryOffering,
  readPaywallArm,
  readPrimaryOfferingId,
  resolvePaywallPricing,
  tieredPaywallConfigDefaults,
  type PaywallPricingInput,
} from '../exit-save';

vi.mock('@/lib/supabase-admin', () => ({ createAdminSupabase: vi.fn() }));
// The comeback lockout reader (the leaf module lib/conversion/comeback-state.ts). It stays the REAL
// reader unless a test stubs it, so every test in this file runs against the code that ships; the
// lockout tests at the end stub it (the offers service that writes the rows is a later slice).
vi.mock('@/lib/conversion/comeback-state', async (importOriginal) => {
  const actual = await importOriginal<typeof ComebackStateModule>();
  return { ...actual, inComebackLockout: vi.fn(actual.inComebackLockout) };
});

/** Code defaults: Wave 0 master on, nothing flipped. */
const input = (over: Partial<PaywallPricingInput> = {}): PaywallPricingInput => ({
  capable: true,
  wave0Master: true,
  rcOfferingId: 'default',
  armOfferingId: undefined,
  anchorMode: 'monthly_12x',
  exitSaveEnabled: 'off',
  exitSaveOfferingId: 'none',
  armExitSaveOfferingId: undefined,
  placements: 'onboarding_and_gates',
  onCancel: 'on',
  cooldownDays: 30,
  ...over,
});
/** Every new key switched on. */
const ALL_ON: Partial<PaywallPricingInput> = { rcOfferingId: 'q5_annual_3999_7d', exitSaveEnabled: 'on', exitSaveOfferingId: 'q5_exit_save_2999' };
const EXIT = { enabled: true, offeringId: 'q5_exit_save_2999', placements: 'onboarding_and_gates', triggerOnCancel: true, cooldownDays: 30 };

describe('capability token', () => {
  const req = (features?: string) => new Request('https://api.test/x', { headers: features === undefined ? {} : { 'x-client-features': features } });

  it('is the exact string the apps declare', () => {
    expect(PAYWALL_EXIT_SAVE_CLIENT_FEATURE).toBe('paywall_exit_save@1');
  });

  it('matches the exact token only (comma separated, trimmed, case-insensitive)', () => {
    expect(declaresPaywallExitSave(req('icon_keys,rewarded@1,paywall_exit_save@1'))).toBe(true);
    expect(declaresPaywallExitSave(req(' Paywall_Exit_Save@1 '))).toBe(true);
    for (const no of [undefined, '', 'paywall_exit_save', 'paywall_exit_save@10', 'xpaywall_exit_save@1', 'paywall_exit_save@1x', 'rewarded@1,meta_event_id@1']) {
      expect(declaresPaywallExitSave(req(no))).toBe(false);
    }
  });

  it('the tiered ids are registry options of paywall_offering_id', () => {
    const def = keyDef('paywall_offering_id');
    expect([...TIERED_PRIMARY_OFFERING_IDS]).toEqual(['q5_annual_3999_7d', 'q5_annual_3999_3d']);
    for (const id of TIERED_PRIMARY_OFFERING_IDS) expect(def.type === 'enum' && def.options.includes(id)).toBe(true);
    expect(isTieredPrimaryOffering('q5_annual_3999_3d')).toBe(true);
    for (const no of ['q5_trial_7d', 'default', '', null, undefined, 'q5_exit_save_2999']) expect(isTieredPrimaryOffering(no)).toBe(false);
  });

  it('every option of paywall_offering_id is classified: default, legacy (old apps may get it) or tiered (withheld)', () => {
    // Adding an option to the registry without deciding who may receive it fails here. A new offering
    // whose annual price differs from today's belongs in TIERED_PRIMARY_OFFERING_IDS, or every shipped
    // app is served it.
    const def = keyDef('paywall_offering_id');
    const options = def.type === 'enum' ? [...def.options] : [];
    expect(options).toEqual(['default', ...LEGACY_PRIMARY_OFFERING_IDS, ...TIERED_PRIMARY_OFFERING_IDS]);
    expect(LEGACY_PRIMARY_OFFERING_IDS.filter((id) => TIERED_PRIMARY_OFFERING_IDS.includes(id))).toEqual([]);
    expect([...LEGACY_PRIMARY_OFFERING_IDS]).toEqual(['q5_trial_14d', 'q5_trial_7d']);
  });

  it('the exit-save offerings are the options of paywall_exit_save_offering_id other than none, and never a primary option', () => {
    const exit = keyDef('paywall_exit_save_offering_id');
    const primary = keyDef('paywall_offering_id');
    const exitIds = exit.type === 'enum' ? exit.options.filter((o) => o !== 'none') : [];
    expect(exitIds).toEqual(['q5_exit_save_2999', 'q5_exit_save_2999_notrial']);
    expect(exitIds).toContain(EXIT_SAVE_NO_TRIAL_OFFERING_ID);
    for (const id of exitIds) {
      expect(isExitSaveOffering(id)).toBe(true);
      expect(primary.type === 'enum' && primary.options.includes(id)).toBe(false);
    }
    for (const no of ['none', 'default', '', ' q5_exit_save_2999', 'q5_exit_save_2999_typo', 'q5_annual_3999_7d', 'q5_trial_7d', null, undefined]) expect(isExitSaveOffering(no)).toBe(false);
  });
});

describe('decidePaywallPricing: caller without the capability', () => {
  it('never gets anchorMode or exitSave, in every state of the new keys', () => {
    for (const over of [{}, ALL_ON, { ...ALL_ON, armOfferingId: 'q5_annual_3999_3d', armExitSaveOfferingId: 'q5_exit_save_2999_notrial' }, { ...ALL_ON, wave0Master: false }]) {
      const d = decidePaywallPricing(input({ ...over, capable: false }));
      expect(d.anchorMode).toBeNull();
      expect(d.exitSave).toBeNull();
      expect(isTieredPrimaryOffering(d.offeringId)).toBe(false);
      expect(d.warnings).toEqual([]);
    }
  });

  it('a tiered id is withheld at each level and the next legacy value applies', () => {
    expect(decidePaywallPricing(input({ capable: false, rcOfferingId: 'q5_annual_3999_7d' })).offeringId).toBeNull();
    expect(decidePaywallPricing(input({ capable: false, armOfferingId: 'q5_annual_3999_7d', rcOfferingId: 'q5_trial_7d' })).offeringId).toBe('q5_trial_7d');
    expect(decidePaywallPricing(input({ capable: false, armOfferingId: 'q5_annual_3999_3d', rcOfferingId: 'q5_annual_3999_7d' })).offeringId).toBeNull();
    expect(decidePaywallPricing(input({ capable: false, armOfferingId: 'q5_trial_14d', rcOfferingId: 'q5_annual_3999_7d' })).offeringId).toBe('q5_trial_14d');
  });
});

describe('decidePaywallPricing: offering (legacy ids behave as before, capable or not)', () => {
  /** The route's logic before this feature, kept here as the reference. */
  const legacy = (master: boolean, rc: string, arm: unknown): string | null => {
    let offeringId: string | null = master && rc && rc !== 'default' ? rc : null;
    if (master) {
      const armOffering = typeof arm === 'string' ? arm.trim() : '';
      if (armOffering && armOffering !== 'default') offeringId = armOffering;
    }
    return offeringId;
  };

  it('master off gives null; default gives null; an override is served; the arm wins', () => {
    expect(decidePaywallPricing(input({ wave0Master: false, rcOfferingId: 'q5_trial_7d', armOfferingId: 'q5_trial_14d' })).offeringId).toBeNull();
    expect(decidePaywallPricing(input({ rcOfferingId: 'default' })).offeringId).toBeNull();
    expect(decidePaywallPricing(input({ rcOfferingId: 'q5_trial_7d' })).offeringId).toBe('q5_trial_7d');
    expect(decidePaywallPricing(input({ rcOfferingId: 'q5_trial_7d', armOfferingId: ' q5_trial_14d ' })).offeringId).toBe('q5_trial_14d');
    // The arm value is a free string today (not validated); that stays.
    expect(decidePaywallPricing(input({ armOfferingId: 'some_future_offering' })).offeringId).toBe('some_future_offering');
  });

  it('an arm value that is blank, default or not a string is ignored', () => {
    for (const arm of ['', '   ', 'default', ' default ', 42, null, undefined, true, ['q5_trial_14d'], { id: 'q5_trial_14d' }]) {
      expect(decidePaywallPricing(input({ rcOfferingId: 'q5_trial_7d', armOfferingId: arm })).offeringId).toBe('q5_trial_7d');
      expect(decidePaywallPricing(input({ rcOfferingId: 'default', armOfferingId: arm })).offeringId).toBeNull();
    }
  });

  it('equals the previous logic for every legacy combination, with and without the capability', () => {
    const rcs = ['default', 'q5_trial_14d', 'q5_trial_7d'];
    const arms = [undefined, null, '', 'default', 'q5_trial_14d', ' q5_trial_7d ', 'custom_offering', 7, false];
    for (const capable of [true, false]) {
      for (const master of [true, false]) {
        for (const rc of rcs) {
          for (const arm of arms) {
            expect(decidePaywallPricing(input({ capable, wave0Master: master, rcOfferingId: rc, armOfferingId: arm })).offeringId).toBe(legacy(master, rc, arm));
          }
        }
      }
    }
  });

  it('an exit-save offering is never served as the primary offering, to any caller, and says why', () => {
    // The two payload keys are easy to mix up: offering_id: q5_exit_save_2999 would sell the lower
    // price to the whole arm (shipped apps included) and leave no exit offer.
    for (const capable of [true, false]) {
      for (const exitId of ['q5_exit_save_2999', ' q5_exit_save_2999_notrial ']) {
        const mixedUp = decidePaywallPricing(input({ capable, armOfferingId: exitId, rcOfferingId: 'q5_trial_7d' }));
        expect(mixedUp.offeringId).toBe('q5_trial_7d'); // the next value applies
        expect(mixedUp.warnings).toHaveLength(1);
        expect(mixedUp.warnings[0]).toMatch(/offering_id .*exit-save offering/);
        expect(decidePaywallPricing(input({ capable, armOfferingId: exitId })).offeringId).toBeNull();
      }
    }
    // With the exit offer on, the mix-up no longer hides the offer behind an equal price.
    const capable = decidePaywallPricing(input({ armOfferingId: 'q5_exit_save_2999', exitSaveEnabled: 'on', exitSaveOfferingId: 'q5_exit_save_2999' }));
    expect(capable).toMatchObject({ offeringId: null, anchorMode: null, exitSave: EXIT });
    // `none` is not an offering of either kind; it stays the free string it was before.
    expect(decidePaywallPricing(input({ armOfferingId: 'none' })).offeringId).toBe('none');
  });

  it('a capable caller gets the tiered id from either level', () => {
    expect(decidePaywallPricing(input({ rcOfferingId: 'q5_annual_3999_7d' })).offeringId).toBe('q5_annual_3999_7d');
    expect(decidePaywallPricing(input({ rcOfferingId: 'q5_trial_7d', armOfferingId: 'q5_annual_3999_3d' })).offeringId).toBe('q5_annual_3999_3d');
    expect(decidePaywallPricing(input({ wave0Master: false, rcOfferingId: 'q5_annual_3999_7d' })).offeringId).toBeNull();
  });
});

describe('decidePaywallPricing: anchor', () => {
  it('only for a capable caller together with a tiered offering', () => {
    expect(decidePaywallPricing(input()).anchorMode).toBeNull(); // every key at its default: dark
    expect(decidePaywallPricing(input({ rcOfferingId: 'q5_trial_7d' })).anchorMode).toBeNull();
    expect(decidePaywallPricing(input({ armOfferingId: 'custom_offering' })).anchorMode).toBeNull();
    expect(decidePaywallPricing(input({ rcOfferingId: 'q5_annual_3999_7d', wave0Master: false })).anchorMode).toBeNull();
    expect(decidePaywallPricing(input({ rcOfferingId: 'q5_annual_3999_7d', capable: false })).anchorMode).toBeNull();
    expect(decidePaywallPricing(input({ rcOfferingId: 'q5_annual_3999_7d' })).anchorMode).toBe('monthly_12x');
    expect(decidePaywallPricing(input({ armOfferingId: 'q5_annual_3999_3d' })).anchorMode).toBe('monthly_12x');
    // A legacy arm beats a tiered remote value: no tiered offering on the response, so no anchor.
    expect(decidePaywallPricing(input({ rcOfferingId: 'q5_annual_3999_7d', armOfferingId: 'q5_trial_14d' }))).toMatchObject({ offeringId: 'q5_trial_14d', anchorMode: null });
  });

  it('all three modes pass through; an unknown mode serves no anchor', () => {
    for (const mode of ['monthly_12x', 'reference_annual', 'none']) {
      expect(decidePaywallPricing(input({ rcOfferingId: 'q5_annual_3999_7d', anchorMode: mode })).anchorMode).toBe(mode);
    }
    const bad = decidePaywallPricing(input({ rcOfferingId: 'q5_annual_3999_7d', anchorMode: 'weekly_52x' }));
    expect(bad.anchorMode).toBeNull();
    expect(bad.offeringId).toBe('q5_annual_3999_7d');
    expect(bad.warnings).toHaveLength(1);
  });
});

describe('decidePaywallPricing: exit-save offer', () => {
  const on = (over: Partial<PaywallPricingInput> = {}) => decidePaywallPricing(input({ exitSaveEnabled: 'on', exitSaveOfferingId: 'q5_exit_save_2999', ...over }));

  it('off gives null, whatever the offering', () => {
    expect(decidePaywallPricing(input({ exitSaveOfferingId: 'q5_exit_save_2999' })).exitSave).toBeNull();
    expect(decidePaywallPricing(input({ exitSaveEnabled: 'ON', exitSaveOfferingId: 'q5_exit_save_2999' })).exitSave).toBeNull();
    expect(decidePaywallPricing(input({ exitSaveEnabled: 'true', exitSaveOfferingId: 'q5_exit_save_2999' })).exitSave).toBeNull();
  });

  it('on with none gives null; never an enabled object without an offering', () => {
    expect(decidePaywallPricing(input({ exitSaveEnabled: 'on' })).exitSave).toBeNull();
    for (const id of ['', 'default', 'q5_trial_7d', 'q5_annual_3999_7d']) {
      const d = on({ exitSaveOfferingId: id });
      expect(d.exitSave).toBeNull();
      expect(d.warnings).toHaveLength(1);
    }
  });

  it('on with an id gives the exact object', () => {
    const d = on();
    expect(d.exitSave).toEqual(EXIT);
    expect(d.warnings).toEqual([]);
    expect(on({ exitSaveOfferingId: 'q5_exit_save_2999_notrial' }).exitSave).toEqual({ ...EXIT, offeringId: 'q5_exit_save_2999_notrial' });
  });

  it('placements, on-cancel and cooldown flow through', () => {
    expect(on({ onCancel: 'off' }).exitSave).toEqual({ ...EXIT, triggerOnCancel: false });
    for (const placements of ['onboarding_only', 'onboarding_and_gates', 'all_closable']) expect(on({ placements }).exitSave).toEqual({ ...EXIT, placements });
    for (const cooldownDays of [1, 14, 90]) expect(on({ cooldownDays }).exitSave).toEqual({ ...EXIT, cooldownDays });
  });

  it('an unknown placements value serves no offer; an out-of-range cooldown serves the code default', () => {
    expect(on({ placements: 'everywhere' }).exitSave).toBeNull();
    for (const cooldownDays of [0, 91, 1.5, Number.NaN]) expect(on({ cooldownDays }).exitSave).toEqual(EXIT);
  });

  it('arm override: a valid id replaces the remote value', () => {
    const d = on({ armExitSaveOfferingId: ' q5_exit_save_2999_notrial ' });
    expect(d.exitSave).toEqual({ ...EXIT, offeringId: 'q5_exit_save_2999_notrial' });
    expect(d.warnings).toEqual([]);
    // Also when remote config itself says none: the arm supplies the offering, the switch stays the gate.
    expect(decidePaywallPricing(input({ exitSaveEnabled: 'on', armExitSaveOfferingId: 'q5_exit_save_2999' })).exitSave).toEqual(EXIT);
  });

  it('arm override: none removes the offer for that arm', () => {
    const d = on({ armExitSaveOfferingId: 'none' });
    expect(d.exitSave).toBeNull();
    expect(d.warnings).toEqual([]);
  });

  it('arm override: an invalid value is ignored with one warning and the remote value stands', () => {
    for (const bad of ['q5_exit_save_2999_typo', '', 'default', 'q5_trial_7d', 42, true, ['q5_exit_save_2999'], { id: 'q5_exit_save_2999' }]) {
      const d = on({ armExitSaveOfferingId: bad });
      expect(d.exitSave).toEqual(EXIT);
      expect(d.warnings).toHaveLength(1);
      expect(d.warnings[0]).toMatch(/exit_save_offering_id/);
    }
  });

  it('the arm cannot enable the offer while the switch is off', () => {
    const d = decidePaywallPricing(input({ exitSaveEnabled: 'off', exitSaveOfferingId: 'q5_exit_save_2999', armExitSaveOfferingId: 'q5_exit_save_2999' }));
    expect(d.exitSave).toBeNull();
    expect(d.warnings).toEqual([]);
  });

  it('an arm that could not be read withholds the offer (it may say none); offering and anchor keep their fallback', () => {
    const d = on({ rcOfferingId: 'q5_annual_3999_7d', armUnreadable: true });
    expect(d).toMatchObject({ offeringId: 'q5_annual_3999_7d', anchorMode: 'monthly_12x', exitSave: null });
    expect(d.warnings).toHaveLength(1);
    expect(d.warnings[0]).toMatch(/arm could not be read/);
    // Readable again: served. `false` and absent mean the same.
    expect(on({ armUnreadable: false }).exitSave).toEqual(EXIT);
    // Nothing to withhold, so nothing to warn about: switch off, or a caller that is not capable.
    expect(decidePaywallPricing(input({ armUnreadable: true }))).toEqual({ offeringId: null, anchorMode: null, exitSave: null, warnings: [] });
    expect(decidePaywallPricing(input({ ...ALL_ON, capable: false, rcOfferingId: 'q5_trial_7d', armUnreadable: true }))).toEqual({ offeringId: 'q5_trial_7d', anchorMode: null, exitSave: null, warnings: [] });
  });

  it('is independent of the Wave 0 master and of the primary offering', () => {
    expect(on({ wave0Master: false, rcOfferingId: 'q5_annual_3999_7d' })).toMatchObject({ offeringId: null, anchorMode: null, exitSave: EXIT });
    expect(on({ rcOfferingId: 'default' })).toMatchObject({ offeringId: null, anchorMode: null, exitSave: EXIT });
    expect(on({ rcOfferingId: 'q5_trial_7d' })).toMatchObject({ offeringId: 'q5_trial_7d', anchorMode: null, exitSave: EXIT });
    expect(on({ rcOfferingId: 'q5_annual_3999_7d' })).toMatchObject({ offeringId: 'q5_annual_3999_7d', anchorMode: 'monthly_12x', exitSave: EXIT });
  });
});

describe('decidePaywallPricing: never throws', () => {
  it('garbage input decides nothing', () => {
    for (const bad of [null, undefined, 'x', 7]) {
      expect(decidePaywallPricing(bad as unknown as PaywallPricingInput)).toMatchObject({ offeringId: null, anchorMode: null, exitSave: null });
    }
    expect(decidePaywallPricing({} as PaywallPricingInput)).toEqual({ offeringId: null, anchorMode: null, exitSave: null, warnings: [] });
  });

  it('the defaults helper is every new key at its code default (dark)', () => {
    expect(tieredPaywallConfigDefaults()).toEqual({ anchorMode: 'monthly_12x', exitSaveEnabled: 'off', exitSaveOfferingId: 'none', placements: 'onboarding_and_gates', onCancel: 'on', cooldownDays: 30 });
    expect(decidePaywallPricing({ capable: true, wave0Master: true, rcOfferingId: 'default', armOfferingId: undefined, armExitSaveOfferingId: undefined, ...tieredPaywallConfigDefaults() })).toEqual({
      offeringId: null,
      anchorMode: null,
      exitSave: null,
      warnings: [],
    });
  });
});

describe('resolvePaywallPricing (web offer route + checkout gate)', () => {
  const USER = '11111111-2222-4333-8444-555555555555';
  let db: FakeSupabase;
  const def = (key: string, value: unknown) => ({ config_key: key, value, updated_by: 'a@x', updated_at: '2026-12-24T00:00:00Z' });
  const rule = (id: string, key: string, audience: Record<string, unknown>, value: unknown) => ({
    id: `00000000-0000-4000-8000-${id.padStart(12, '0')}`,
    config_key: key,
    name: `rule ${id}`,
    enabled: true,
    priority: 1,
    audience,
    value,
    created_by: null,
    created_at: '2026-12-24T00:00:00Z',
    updated_by: null,
    updated_at: '2026-12-24T00:00:00Z',
  });
  const experiment = (payload: Record<string, unknown>) => ({
    key: 'onboarding_paywall',
    name: 'Onboarding paywall',
    description: null,
    status: 'running',
    salt: 's',
    arms: [
      { key: 'control', name: 'Plans', weight: 50, payload: { layout: 'plans', paywall: 'soft' } },
      { key: 'variantA', name: 'Test arm', weight: 50, payload },
    ],
    traffic_pct: 100,
    audience: {},
    fallback_arm: 'control',
    winner_arm: null,
  });

  beforeEach(() => {
    db = new FakeSupabase({
      remote_config_rules: {},
      remote_config_defaults: { uniqueKey: ['config_key'] },
      experiments: { uniqueKey: ['key'] },
      experiment_assignments: { uniqueKey: ['experiment_key', 'user_id'] },
      user_attribution: {},
      profiles: {},
    });
    vi.mocked(createAdminSupabase).mockReset().mockReturnValue(db as any);
    resetRemoteConfigCache();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('nothing configured: nothing is decided (dark)', async () => {
    expect(await resolvePaywallPricing({ userId: USER, platform: 'web', capable: true })).toEqual({ offeringId: null, anchorMode: null, exitSave: null, warnings: [] });
    expect(await resolvePaywallPricing({ userId: null, platform: 'web', capable: true })).toEqual({ offeringId: null, anchorMode: null, exitSave: null, warnings: [] });
  });

  it('every key on: the tiered offering, its anchor and the exact exit-save object', async () => {
    db.seed('remote_config_defaults', [def('paywall_offering_id', 'q5_annual_3999_7d'), def('paywall_exit_save_enabled', 'on'), def('paywall_exit_save_offering_id', 'q5_exit_save_2999'), def('paywall_exit_save_cooldown_days', 14)]);
    expect(await resolvePaywallPricing({ userId: USER, platform: 'web', capable: true })).toEqual({
      offeringId: 'q5_annual_3999_7d',
      anchorMode: 'monthly_12x',
      exitSave: { ...EXIT, cooldownDays: 14 },
      warnings: [],
    });
    // Not capable: the six new keys are not read and nothing new is decided.
    expect(await resolvePaywallPricing({ userId: USER, platform: 'ios', capable: false })).toEqual({ offeringId: null, anchorMode: null, exitSave: null, warnings: [] });
  });

  it('platform rules are honoured: mobile flipped, web left as it is', async () => {
    db.seed('remote_config_rules', [
      rule('1', 'paywall_offering_id', { platforms: ['ios', 'android'] }, 'q5_annual_3999_7d'),
      rule('2', 'paywall_exit_save_enabled', { platforms: ['ios', 'android'] }, 'on'),
      rule('3', 'paywall_exit_save_offering_id', { platforms: ['ios', 'android'] }, 'q5_exit_save_2999'),
    ]);
    expect(await resolvePaywallPricing({ userId: USER, platform: 'web', capable: true })).toMatchObject({ offeringId: null, anchorMode: null, exitSave: null });
    expect(await resolvePaywallPricing({ userId: USER, platform: 'android', capable: true })).toMatchObject({ offeringId: 'q5_annual_3999_7d', anchorMode: 'monthly_12x', exitSave: EXIT });
    expect(await resolvePaywallPricing({ userId: USER, platform: null, capable: true })).toMatchObject({ offeringId: null, anchorMode: null, exitSave: null });
  });

  it("the user's persisted arm overrides the exit offering; none removes it; a typo is ignored with a warning", async () => {
    db.seed('remote_config_defaults', [def('paywall_exit_save_enabled', 'on'), def('paywall_exit_save_offering_id', 'q5_exit_save_2999')]);
    db.seed('experiment_assignments', [{ experiment_key: 'onboarding_paywall', user_id: USER, arm: 'variantA', reason: 'bucket' }]);
    db.seed('experiments', [experiment({ layout: 'plans', paywall: 'hard', exit_save_offering_id: 'q5_exit_save_2999_notrial' })]);
    expect((await resolvePaywallPricing({ userId: USER, platform: 'web', capable: true })).exitSave).toEqual({ ...EXIT, offeringId: 'q5_exit_save_2999_notrial' });
    // Another user (no assignment) and a signed-out caller keep the remote value.
    expect((await resolvePaywallPricing({ userId: '99999999-2222-4333-8444-555555555555', platform: 'web', capable: true })).exitSave).toEqual(EXIT);
    expect((await resolvePaywallPricing({ userId: null, platform: 'web', capable: true })).exitSave).toEqual(EXIT);

    db.getRows('experiments')[0].arms[1].payload = { exit_save_offering_id: 'none' };
    expect((await resolvePaywallPricing({ userId: USER, platform: 'web', capable: true })).exitSave).toBeNull();

    db.getRows('experiments')[0].arms[1].payload = { exit_save_offering_id: 'q5_exit_save_29999' };
    const typo = await resolvePaywallPricing({ userId: USER, platform: 'web', capable: true });
    expect(typo.exitSave).toEqual(EXIT);
    expect(typo.warnings).toHaveLength(1);
  });

  it('the arm cannot switch the offer on, and the Wave 0 master does not switch it off', async () => {
    db.seed('experiment_assignments', [{ experiment_key: 'onboarding_paywall', user_id: USER, arm: 'variantA', reason: 'bucket' }]);
    db.seed('experiments', [experiment({ exit_save_offering_id: 'q5_exit_save_2999', offering_id: 'q5_annual_3999_7d' })]);
    expect(await resolvePaywallPricing({ userId: USER, platform: 'ios', capable: true })).toMatchObject({ offeringId: 'q5_annual_3999_7d', anchorMode: 'monthly_12x', exitSave: null });
    resetRemoteConfigCache();
    db.seed('remote_config_defaults', [def('paywall_exit_save_enabled', 'on'), def('wave0_q5_enabled', 'off')]);
    expect(await resolvePaywallPricing({ userId: USER, platform: 'ios', capable: true })).toMatchObject({ offeringId: null, anchorMode: null, exitSave: EXIT });
    expect(await resolvePaywallPricing({ userId: USER, platform: 'web', capable: true })).toMatchObject({ offeringId: null, anchorMode: null, exitSave: EXIT });
  });

  it("platform web: the arm's offering_id is not applied (only web remote config switches /upgrade); its exit_save_offering_id is", async () => {
    db.seed('remote_config_defaults', [def('paywall_exit_save_enabled', 'on'), def('paywall_exit_save_offering_id', 'q5_exit_save_2999')]);
    db.seed('experiment_assignments', [{ experiment_key: 'onboarding_paywall', user_id: USER, arm: 'variantA', reason: 'bucket' }]);
    db.seed('experiments', [experiment({ offering_id: 'q5_annual_3999_7d', exit_save_offering_id: 'q5_exit_save_2999_notrial' })]);
    // The apps follow the arm.
    for (const platform of ['ios', 'android'] as const) {
      expect(await resolvePaywallPricing({ userId: USER, platform, capable: true })).toMatchObject({ offeringId: 'q5_annual_3999_7d', anchorMode: 'monthly_12x' });
    }
    // The web does not: no tiered presentation from a mobile arm. The exit offering of the arm still applies.
    expect(await resolvePaywallPricing({ userId: USER, platform: 'web', capable: true })).toEqual({
      offeringId: null,
      anchorMode: null,
      exitSave: { ...EXIT, offeringId: 'q5_exit_save_2999_notrial' },
      warnings: [],
    });
    // Web remote config is what switches the web on, arm or no arm.
    db.seed('remote_config_rules', [rule('9', 'paywall_offering_id', { platforms: ['web'] }, 'q5_annual_3999_3d')]);
    resetRemoteConfigCache();
    expect(await resolvePaywallPricing({ userId: USER, platform: 'web', capable: true })).toMatchObject({ offeringId: 'q5_annual_3999_3d', anchorMode: 'monthly_12x' });
    // A legacy arm value does not switch the web off either.
    db.getRows('experiments')[0].arms[1].payload = { offering_id: 'q5_trial_14d' };
    expect(await resolvePaywallPricing({ userId: USER, platform: 'web', capable: true })).toMatchObject({ offeringId: 'q5_annual_3999_3d', anchorMode: 'monthly_12x' });
    expect(await resolvePaywallPricing({ userId: USER, platform: 'ios', capable: true })).toMatchObject({ offeringId: 'q5_trial_14d', anchorMode: null });
  });

  describe('a failed arm read is not "no arm"', () => {
    const holdout = () => {
      db.seed('remote_config_defaults', [def('paywall_offering_id', 'q5_annual_3999_7d'), def('paywall_exit_save_enabled', 'on'), def('paywall_exit_save_offering_id', 'q5_exit_save_2999')]);
      db.seed('experiment_assignments', [{ experiment_key: 'onboarding_paywall', user_id: USER, arm: 'variantA', reason: 'bucket' }]);
      db.seed('experiments', [experiment({ exit_save_offering_id: 'none' })]);
    };

    it('baseline: the arm says none, so there is no offer', async () => {
      holdout();
      expect((await resolvePaywallPricing({ userId: USER, platform: 'web', capable: true })).exitSave).toBeNull();
    });

    it('the assignment read rejects: no exit offer, one warning, offering and anchor from remote config', async () => {
      holdout();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.spyOn(ExperimentService, 'getAssignment').mockRejectedValue(new Error('experiment_assignments read failed: timeout'));
      const d = await resolvePaywallPricing({ userId: USER, platform: 'ios', capable: true });
      expect(d).toMatchObject({ offeringId: 'q5_annual_3999_7d', anchorMode: 'monthly_12x', exitSave: null });
      expect(d.warnings).toEqual([expect.stringMatching(/arm could not be read/)]);
      // The outage is visible in the logs, not swallowed.
      expect(warn.mock.calls.some(([m]) => String(m).includes('experiment_assignments read failed'))).toBe(true);
    });

    it('the experiment read rejects for an assigned person: no exit offer', async () => {
      holdout();
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.spyOn(ExperimentService, 'get').mockRejectedValue(new Error('experiments read failed: timeout'));
      const d = await resolvePaywallPricing({ userId: USER, platform: 'web', capable: true });
      expect(d.exitSave).toBeNull();
      expect(d.warnings).toHaveLength(1);
    });

    it('a synchronous throw from the read counts as a failed read too', async () => {
      holdout();
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.spyOn(ExperimentService, 'getAssignment').mockImplementation(() => {
        throw new Error('no service role');
      });
      expect(await readPaywallArm(USER)).toEqual({ payload: null, unreadable: true });
      expect((await resolvePaywallPricing({ userId: USER, platform: 'web', capable: true })).exitSave).toBeNull();
    });

    it('a person with no assignment is readable even when the experiment row is not: the remote offer stands', async () => {
      holdout();
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.spyOn(ExperimentService, 'get').mockRejectedValue(new Error('experiments read failed: timeout'));
      const other = '99999999-2222-4333-8444-555555555555';
      expect(await readPaywallArm(other)).toEqual({ payload: null, unreadable: false });
      expect((await resolvePaywallPricing({ userId: other, platform: 'web', capable: true })).exitSave).toEqual(EXIT);
      // Signed out: there is no arm to read at all.
      expect((await resolvePaywallPricing({ userId: null, platform: 'web', capable: true })).exitSave).toEqual(EXIT);
    });

    it('readPaywallArm: the payload of the assigned arm; null when the arm or the experiment is gone', async () => {
      holdout();
      expect(await readPaywallArm(USER)).toEqual({ payload: { exit_save_offering_id: 'none' }, unreadable: false });
      db.getRows('experiment_assignments')[0].arm = 'retired_arm';
      expect(await readPaywallArm(USER)).toEqual({ payload: null, unreadable: false });
      db.getRows('experiments').length = 0;
      expect(await readPaywallArm(USER)).toEqual({ payload: null, unreadable: false });
    });
  });

  describe('paywall_offering_id for a caller that is not capable: tiered values are skipped at every remote level', () => {
    const tieredRule = (audience: Record<string, unknown>) => rule('1', 'paywall_offering_id', audience, 'q5_annual_3999_7d');
    const notCapable = (appVersion = '1.2.1') => resolvePaywallPricing({ userId: USER, platform: 'ios', appVersion, capable: false });
    const capable = () => resolvePaywallPricing({ userId: USER, platform: 'ios', appVersion: '1.2.2', capable: true });

    it('not capable, tiered rule over legacy default gives the legacy default', async () => {
      db.seed('remote_config_defaults', [def('paywall_offering_id', 'q5_trial_7d')]);
      const before = await notCapable();
      expect(before.offeringId).toBe('q5_trial_7d');
      // The owner adds the tiered offering as a platform rule with no version floor.
      db.seed('remote_config_rules', [tieredRule({ platforms: ['ios', 'android'] })]);
      resetRemoteConfigCache();
      expect(await notCapable()).toEqual(before);
      expect(await readPrimaryOfferingId({ userId: USER, platform: 'ios', appVersion: '1.2.1' }, false)).toBe('q5_trial_7d');
      // The capable app gets the rule.
      expect(await capable()).toMatchObject({ offeringId: 'q5_annual_3999_7d', anchorMode: 'monthly_12x' });
      expect(await readPrimaryOfferingId({ userId: USER, platform: 'ios', appVersion: '1.2.2' }, true)).toBe('q5_annual_3999_7d');
    });

    it('a tiered rule over a lower legacy rule gives the legacy rule', async () => {
      db.seed('remote_config_rules', [
        { ...tieredRule({ platforms: ['ios'] }), priority: 10 },
        { ...rule('2', 'paywall_offering_id', { platforms: ['ios'] }, 'q5_trial_14d'), priority: 5 },
      ]);
      expect((await notCapable()).offeringId).toBe('q5_trial_14d');
      expect((await capable()).offeringId).toBe('q5_annual_3999_7d');
    });

    it('a tiered default cannot bring back the value it replaced: no override at all', async () => {
      // The hazard the key description warns about: the legacy default was overwritten.
      db.seed('remote_config_defaults', [def('paywall_offering_id', 'q5_annual_3999_7d')]);
      expect(await notCapable()).toEqual({ offeringId: null, anchorMode: null, exitSave: null, warnings: [] });
      expect(await readPrimaryOfferingId({ userId: USER, platform: 'ios', appVersion: '1.2.1' }, false)).toBe('default');
      expect((await capable()).offeringId).toBe('q5_annual_3999_7d');
    });

    it('nothing tiered configured: the filter changes nothing', async () => {
      db.seed('remote_config_defaults', [def('paywall_offering_id', 'q5_trial_7d')]);
      db.seed('remote_config_rules', [rule('3', 'paywall_offering_id', { platforms: ['android'] }, 'q5_trial_14d')]);
      expect((await notCapable()).offeringId).toBe('q5_trial_7d');
      expect((await resolvePaywallPricing({ userId: USER, platform: 'android', appVersion: '1.2.1', capable: false })).offeringId).toBe('q5_trial_14d');
    });
  });

  describe('fresh: a money decision never answers from a stale copy of remote config', () => {
    const ON = [def('paywall_exit_save_enabled', 'on'), def('paywall_exit_save_offering_id', 'q5_exit_save_2999')];
    const ask = (fresh: boolean) => resolvePaywallPricing({ userId: USER, platform: 'web', capable: true, fresh });

    /** Replaces the stored row (a new object: the cached snapshot keeps the row it read). */
    const store = (key: string, value: unknown) => {
      const rows = db.getRows('remote_config_defaults');
      rows.splice(rows.findIndex((r) => r.config_key === key), 1, def(key, value));
    };

    it('the kill switch flipped more than 30 s ago is honoured at once; without `fresh` the old copy answers first', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-12-24T10:00:00Z'));
      db.seed('remote_config_defaults', ON);
      expect((await ask(false)).exitSave).toEqual(EXIT); // this instance now holds the "on" copy
      // The owner switches the offer off (on another instance); this one sits idle for five minutes.
      store('paywall_exit_save_enabled', 'off');
      vi.setSystemTime(new Date('2026-12-24T10:05:00Z'));
      // Without `fresh` the old copy answers this request (stale-while-revalidate).
      expect((await ask(false)).exitSave).toEqual(EXIT);

      // The same situation again, asked with `fresh`: the reload happens first.
      resetRemoteConfigCache();
      store('paywall_exit_save_enabled', 'on');
      vi.setSystemTime(new Date('2026-12-24T11:00:00Z'));
      expect((await ask(false)).exitSave).toEqual(EXIT);
      store('paywall_exit_save_enabled', 'off');
      vi.setSystemTime(new Date('2026-12-24T11:05:00Z'));
      expect((await ask(true)).exitSave).toBeNull();
    });

    it('inside the 30 s fresh window nothing is reloaded', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-12-24T10:00:00Z'));
      db.seed('remote_config_defaults', ON);
      await ask(false);
      const from = vi.spyOn(db, 'from');
      vi.setSystemTime(new Date('2026-12-24T10:00:20Z'));
      expect((await ask(true)).exitSave).toEqual(EXIT);
      expect(from.mock.calls.map(([t]) => t).filter((t) => t.startsWith('remote_config'))).toEqual([]);
    });

    it('a reload that fails decides nothing (fail closed), even though an old copy exists', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-12-24T10:00:00Z'));
      db.seed('remote_config_defaults', [...ON, def('paywall_offering_id', 'q5_annual_3999_7d')]);
      expect(await ask(false)).toMatchObject({ offeringId: 'q5_annual_3999_7d', exitSave: EXIT });
      expect(remoteConfigCache.peek()).toBeDefined();
      vi.setSystemTime(new Date('2026-12-24T10:02:00Z'));
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.mocked(createAdminSupabase).mockImplementation(() => {
        throw new Error('no service role');
      });
      const d = await ask(true);
      expect(d).toMatchObject({ offeringId: null, anchorMode: null, exitSave: null });
      expect(d.warnings).toEqual([expect.stringMatching(/could not be reloaded/)]);
    });
  });

  it('never throws: an unreachable store decides nothing', async () => {
    vi.mocked(createAdminSupabase).mockImplementation(() => {
      throw new Error('no service role');
    });
    await expect(resolvePaywallPricing({ userId: USER, platform: 'web', capable: true })).resolves.toMatchObject({ offeringId: null, anchorMode: null, exitSave: null });
  });
});

/**
 * Comeback lockout (docs/CONVERSION_SPRINT_SPEC.md §4.2, seam S1). After a comeback offer expired
 * unredeemed, the exit-save price does not come back for that person until `lockout_until`:
 * resolvePaywallPricing returns `exitSave: null`, so the web offer omits the exit plan and checkout
 * refuses it. `ignoreComebackLockout` skips that one step for the offer's own eligibility call (§4.1
 * rule 1). The reader is stubbed where a test says so, and is the real leaf module over seeded
 * conversion_offers rows (migration 153 columns) where it says "stored rows".
 */
describe('resolvePaywallPricing: comeback lockout (CONVERSION_SPRINT_SPEC §4.2, seam S1)', () => {
  const USER = '11111111-2222-4333-8444-555555555555';
  const OTHER = '99999999-2222-4333-8444-555555555555';
  const lockout = vi.mocked(inComebackLockout);
  const TIERED = { offeringId: 'q5_annual_3999_7d', anchorMode: 'monthly_12x' };
  let db: FakeSupabase;
  const def = (key: string, value: unknown) => ({ config_key: key, value, updated_by: null, updated_at: '2026-12-24T00:00:00Z' });
  const setConfig = (rows: Array<ReturnType<typeof def>>) => {
    db.getRows('remote_config_defaults').length = 0;
    db.seed('remote_config_defaults', rows);
    resetRemoteConfigCache();
  };
  const EXIT_ON = [def('paywall_exit_save_enabled', 'on'), def('paywall_exit_save_offering_id', 'q5_exit_save_2999')];
  const ALL = [def('paywall_offering_id', 'q5_annual_3999_7d'), ...EXIT_ON];

  let seq = 0;
  /** A conversion_offers row as migration 153 stores it: opened, expired unredeemed, locked out. */
  const offerRow = (over: Record<string, unknown> = {}) => ({
    id: `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`,
    user_id: USER,
    kind: 'trial_comeback',
    anchor_at: '2026-12-10T12:00:00.000Z',
    variant: 'generic',
    status: 'expired',
    created_via: 'fetch',
    open_by: '2026-12-24T12:00:00.000Z',
    window_hours: 48,
    opened_at: '2026-12-11T12:00:00.000Z',
    opened_surface: 'card',
    deadline_shown_at: null,
    expires_at: '2026-12-13T12:00:00.000Z',
    lockout_until: '2027-01-12T12:00:00.000Z',
    ...over,
  });
  /** Every read of conversion_offers answers with this error; every other table is the fake database. */
  const failOffersRead = (error: { code?: string; message: string }) => {
    vi.mocked(createAdminSupabase).mockReturnValue({
      from(table: string) {
        if (table !== 'conversion_offers') return db.from(table);
        const failed = { data: null, error };
        const query: any = { then: (ok: any, no: any) => Promise.resolve(failed).then(ok, no) };
        for (const method of ['select', 'eq', 'order', 'limit']) query[method] = () => query;
        return query;
      },
    } as any);
  };
  const tablesRead = () => vi.spyOn(db, 'from');
  const web = (over: Partial<Parameters<typeof resolvePaywallPricing>[0]> = {}) => resolvePaywallPricing({ userId: USER, platform: 'web', capable: true, ...over });

  beforeEach(() => {
    seq = 0;
    db = new FakeSupabase({
      remote_config_rules: {},
      remote_config_defaults: { uniqueKey: ['config_key'] },
      experiments: { uniqueKey: ['key'] },
      experiment_assignments: { uniqueKey: ['experiment_key', 'user_id'] },
      user_attribution: {},
      profiles: {},
      conversion_offers: { uniqueKey: ['user_id', 'kind', 'anchor_at'] },
    });
    vi.mocked(createAdminSupabase).mockReset().mockReturnValue(db as any);
    setConfig(ALL);
    resetComebackStateLog();
    lockout.mockReset(); // back to the real reader
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    lockout.mockReset();
  });

  describe('reader stubbed', () => {
    it('in a lockout exitSave is null; the offering, the anchor and the warnings are untouched', async () => {
      lockout.mockResolvedValue(true);
      expect(await web()).toEqual({ ...TIERED, exitSave: null, warnings: [] });
      expect(lockout).toHaveBeenCalledTimes(1);
      expect(lockout.mock.calls[0][0]).toBe(USER);
      // Every platform that resolves through here, and the money path (`fresh`).
      for (const platform of ['ios', 'android', 'web'] as const) {
        expect((await resolvePaywallPricing({ userId: USER, platform, capable: true })).exitSave).toBeNull();
      }
      expect(await web({ fresh: true })).toEqual({ ...TIERED, exitSave: null, warnings: [] });
    });

    it('no lockout: the pricing decision is returned as it was made', async () => {
      lockout.mockResolvedValue(false);
      expect(await web()).toEqual({ ...TIERED, exitSave: EXIT, warnings: [] });
      expect(lockout).toHaveBeenCalledTimes(1);
    });

    it('ignoreComebackLockout: true returns exitSave during a lockout and reads nothing; false or absent does not', async () => {
      lockout.mockResolvedValue(true);
      expect(await web({ ignoreComebackLockout: true })).toEqual({ ...TIERED, exitSave: EXIT, warnings: [] });
      expect(lockout).not.toHaveBeenCalled();
      // The eligibility call of §4.1 rule 1, as the offers service makes it.
      const rule1 = await resolvePaywallPricing({ userId: USER, platform: 'ios', appVersion: null, country: 'US', capable: true, ignoreComebackLockout: true });
      expect(rule1.exitSave).toEqual(EXIT);
      expect(isTieredPrimaryOffering(rule1.offeringId)).toBe(true);
      expect(lockout).not.toHaveBeenCalled();

      expect((await web({ ignoreComebackLockout: false })).exitSave).toBeNull();
      expect((await web({ ignoreComebackLockout: undefined })).exitSave).toBeNull();
      expect((await web()).exitSave).toBeNull();
      expect(lockout).toHaveBeenCalledTimes(3);
    });

    it('a failed lockout read is not a lockout: the pricing decision stands and the failure is logged', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      lockout.mockRejectedValue(new Error('statement timeout'));
      expect(await web()).toEqual({ ...TIERED, exitSave: EXIT, warnings: [] });
      expect(warn.mock.calls.filter(([m]) => String(m).includes('comeback lockout read failed'))).toHaveLength(1);
      expect(warn.mock.calls.some((args) => args.some((a) => String(a).includes('statement timeout')))).toBe(true);

      // A reader that throws before it returns a promise is a failed read too.
      warn.mockClear();
      lockout.mockImplementation(() => {
        throw new Error('no service role');
      });
      expect((await web({ fresh: true })).exitSave).toEqual(EXIT);
      expect(warn.mock.calls.filter(([m]) => String(m).includes('comeback lockout read failed'))).toHaveLength(1);
    });

    it('only a real `true` is a lockout', async () => {
      for (const answer of [undefined, null, 'true', 1, {}]) {
        lockout.mockResolvedValue(answer as never);
        expect((await web()).exitSave).toEqual(EXIT);
      }
    });

    it('paywall_exit_save_enabled off: no exitSave, whatever the lockout state and whatever the option', async () => {
      setConfig([def('paywall_offering_id', 'q5_annual_3999_7d'), def('paywall_exit_save_enabled', 'off'), def('paywall_exit_save_offering_id', 'q5_exit_save_2999')]);
      for (const lockedOut of [true, false]) {
        lockout.mockResolvedValue(lockedOut);
        for (const ignoreComebackLockout of [true, false, undefined]) {
          for (const fresh of [true, false]) {
            expect(await web({ ignoreComebackLockout, fresh })).toEqual({ ...TIERED, exitSave: null, warnings: [] });
          }
        }
      }
      // Nothing to withhold, so nothing was read.
      expect(lockout).not.toHaveBeenCalled();
    });

    it('is read only when there is an exit offer to withhold, and never for a signed-out caller', async () => {
      lockout.mockResolvedValue(true);
      const from = tablesRead();
      // Signed out: there is nobody to lock out; the offer is decided as before.
      expect((await web({ userId: null })).exitSave).toEqual(EXIT);
      // Not capable (every shipped app): nothing new is decided.
      expect((await resolvePaywallPricing({ userId: USER, platform: 'ios', appVersion: '1.2.1', capable: false })).exitSave).toBeNull();
      // Offering `none`.
      setConfig([def('paywall_exit_save_enabled', 'on')]);
      expect((await web()).exitSave).toBeNull();
      // The arm could not be read: the offer is already withheld.
      setConfig(ALL);
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.spyOn(ExperimentService, 'getAssignment').mockRejectedValue(new Error('experiment_assignments read failed: timeout'));
      expect((await web()).exitSave).toBeNull();
      expect(lockout).not.toHaveBeenCalled();
      expect(from.mock.calls.map(([table]) => table)).not.toContain('conversion_offers');
    });

    it('decidePaywallPricing knows nothing about the lockout (pure, no read)', () => {
      lockout.mockResolvedValue(true);
      expect(decidePaywallPricing(input(ALL_ON))).toEqual({ ...TIERED, exitSave: EXIT, warnings: [] });
      expect(lockout).not.toHaveBeenCalled();
    });

    it('exitSaveLockedOut: the one question both callers ask; never throws', async () => {
      lockout.mockResolvedValue(true);
      expect(await exitSaveLockedOut(USER, { userId: USER, platform: 'web' })).toBe(true);
      for (const nobody of [null, undefined, '']) expect(await exitSaveLockedOut(nobody, { userId: nobody ?? null, platform: 'web' })).toBe(false);
      expect(lockout).toHaveBeenCalledTimes(1);
      lockout.mockResolvedValue(false);
      expect(await exitSaveLockedOut(USER, { userId: USER, platform: 'web' })).toBe(false);
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      lockout.mockRejectedValue(new Error('boom'));
      await expect(exitSaveLockedOut(USER, { userId: USER, platform: 'web' })).resolves.toBe(false);
    });
  });

  describe('stored rows (the real reader)', () => {
    it('no exitSave until lockout_until, for that person only; it returns at lockout_until', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-12-24T12:00:00.000Z'));
      // Before any offer exists the price is offered.
      expect((await web()).exitSave).toEqual(EXIT);

      db.seed('conversion_offers', [offerRow()]);
      expect(await web()).toEqual({ ...TIERED, exitSave: null, warnings: [] });
      expect(await web({ fresh: true })).toEqual({ ...TIERED, exitSave: null, warnings: [] });
      // Another person, and a signed-out caller, are not affected.
      expect((await web({ userId: OTHER })).exitSave).toEqual(EXIT);
      expect((await web({ userId: null })).exitSave).toEqual(EXIT);

      vi.setSystemTime(new Date('2027-01-12T11:59:59.999Z'));
      resetRemoteConfigCache();
      expect((await web()).exitSave).toBeNull();
      vi.setSystemTime(new Date('2027-01-12T12:00:00.000Z'));
      expect(await web()).toEqual({ ...TIERED, exitSave: EXIT, warnings: [] });
    });

    it('an offer that expired without ever being opened carries no lockout', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-12-26T12:00:00.000Z'));
      db.seed('conversion_offers', [offerRow({ opened_at: null, opened_surface: null, expires_at: null, lockout_until: null })]);
      expect((await web()).exitSave).toEqual(EXIT);
    });

    it('a second ended trial during a lockout: eligibility is judged without the lockout, the price is still refused where it is served', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-12-24T12:00:00.000Z'));
      db.seed('conversion_offers', [
        offerRow(),
        // The second trial ended: a new anchor, a new row, not opened yet.
        offerRow({ anchor_at: '2026-12-23T12:00:00.000Z', status: 'ready', open_by: '2027-01-06T12:00:00.000Z', opened_at: null, opened_surface: null, expires_at: null, lockout_until: null }),
      ]);
      const eligibility = await resolvePaywallPricing({ userId: USER, platform: 'android', appVersion: null, country: 'US', capable: true, ignoreComebackLockout: true });
      expect(eligibility.exitSave).toEqual(EXIT);
      expect(isTieredPrimaryOffering(eligibility.offeringId)).toBe(true);
      // Served: the paywall and the web still get no exit price.
      expect((await resolvePaywallPricing({ userId: USER, platform: 'android', capable: true })).exitSave).toBeNull();
      expect((await web()).exitSave).toBeNull();
    });

    it('the discount switch off beats every offer state, the option included', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-12-24T12:00:00.000Z'));
      setConfig([def('paywall_exit_save_offering_id', 'q5_exit_save_2999')]); // paywall_exit_save_enabled at its default: off
      const states = [
        [],
        [offerRow({ status: 'ready', opened_at: null, opened_surface: null, expires_at: null, lockout_until: null })],
        // An open offer whose deadline sentence was shown.
        [offerRow({ status: 'open', opened_at: '2026-12-24T00:00:00.000Z', expires_at: '2026-12-26T00:00:00.000Z', deadline_shown_at: '2026-12-24T00:00:00.000Z', lockout_until: null })],
        [offerRow()],
      ];
      for (const rows of states) {
        db.getRows('conversion_offers').length = 0;
        db.seed('conversion_offers', rows);
        for (const ignoreComebackLockout of [true, false]) {
          expect((await web({ ignoreComebackLockout })).exitSave).toBeNull();
          expect((await web({ ignoreComebackLockout, fresh: true })).exitSave).toBeNull();
        }
      }
    });

    it('the read fails: the pricing behaviour applies and the reader logs it', async () => {
      db.seed('conversion_offers', [offerRow()]);
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      failOffersRead({ code: '57014', message: 'canceling statement due to statement timeout' });
      expect(await web()).toEqual({ ...TIERED, exitSave: EXIT, warnings: [] });
      expect(error.mock.calls.filter(([m]) => String(m).includes('comeback state read failed'))).toHaveLength(1);
    });

    it('migration 153 not applied (no table): the pricing behaviour applies, logged once per process', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      failOffersRead({ code: '42P01', message: 'relation "public.conversion_offers" does not exist' });
      expect((await web()).exitSave).toEqual(EXIT);
      expect((await web({ fresh: true })).exitSave).toEqual(EXIT);
      expect(warn.mock.calls.filter(([m]) => String(m).includes('conversion_offers is not available'))).toHaveLength(1);
    });
  });

  it('lib/paywall/exit-save.ts imports the leaf reader from lib/conversion and nothing else there (no import cycle)', () => {
    const source = readFileSync(join(__dirname, '..', 'exit-save.ts'), 'utf8');
    const imports = [...source.matchAll(/^import\s[^;]*?from\s+'([^']+)';/gm)].map((m) => m[1]);
    expect(imports.length).toBeGreaterThan(3);
    expect(imports.filter((path) => path.includes('conversion'))).toEqual(['../conversion/comeback-state']);
    expect(source).not.toMatch(/\bimport\(/);
    expect(source).not.toMatch(/\brequire\(/);
  });

  it('only the comeback offer service may pass ignoreComebackLockout (its eligibility call, §4.1 rule 1)', () => {
    // Any other caller that sets it would bring the exit-save price back inside a lockout.
    const appDir = join(__dirname, '..', '..', '..');
    const sources = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        if (entry.isDirectory()) return entry.name === '__tests__' || entry.name === 'node_modules' ? [] : sources(join(dir, entry.name));
        return /\.tsx?$/.test(entry.name) ? [join(dir, entry.name)] : [];
      });
    // Code only: a comment may mention the option anywhere.
    const code = (file: string) => readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    const users = sources(appDir)
      .filter((file) => /\bignoreComebackLockout\b/.test(code(file)))
      .map((file) => relative(appDir, file).split(sep).join('/'));
    expect(users).toContain('lib/paywall/exit-save.ts');
    const elsewhere = users.filter((file) => file !== 'lib/paywall/exit-save.ts' && !file.startsWith('lib/conversion/offers/'));
    expect(elsewhere, 'ignoreComebackLockout belongs to the eligibility call in lib/conversion/offers/ only (docs/CONVERSION_SPRINT_SPEC.md §4.2)').toEqual([]);
  });
});
