/**
 * resolvePaywallHighlights (docs/CONVERSION_SPRINT_SPEC.md §3.4, §6.2): `fitzy_plan_update` is sent only
 * when paywall_fitzy_tile and the master are on, WORKOUTS_AI_ENABLED is on and the workouts_ai_plans
 * gate is live. Remote config and the gate table are the real code over an in-memory database.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PAYWALL_HIGHLIGHT_FITZY_PLAN_UPDATE, resolvePaywallHighlights } from '@/lib/conversion/highlights';
import { resetRemoteConfigCache } from '@/lib/remote-config';
import { createAdminSupabase } from '@/lib/supabase-admin';

import { FakeSupabase } from '../../../../__tests__/helpers/fake-supabase';

vi.mock('@/lib/supabase-admin', () => ({ createAdminSupabase: vi.fn() }));

const USER = '11111111-1111-4111-8111-111111111111';
const CTX = { userId: USER, platform: 'ios' as const, appVersion: '1.2.2', country: 'US' };
const NOW = '2026-12-24T12:00:00.000Z';

let db: FakeSupabase;
let tablesRead: string[];
let gateReadError: { code: string; message: string } | null;
let gateReadThrows: boolean;

function setup(o: { gate?: string | null; config?: Record<string, unknown> } = {}) {
  const gate = o.gate === undefined ? 'premium' : o.gate;
  db = new FakeSupabase({
    feature_gates: {
      rows: [{ feature_key: 'food_ai_unlimited', required_tier: 'premium' }, ...(gate ? [{ feature_key: 'workouts_ai_plans', required_tier: gate }] : [])],
    },
    remote_config_defaults: {
      rows: Object.entries(o.config ?? {}).map(([config_key, value]) => ({ config_key, value, updated_by: null, updated_at: NOW })),
    },
    remote_config_rules: {},
  });
  tablesRead = [];
  gateReadError = null;
  gateReadThrows = false;
  resetRemoteConfigCache();
  vi.mocked(createAdminSupabase).mockReturnValue({
    from(table: string) {
      tablesRead.push(table);
      if (table === 'feature_gates' && gateReadThrows) throw new Error('fetch failed');
      if (table === 'feature_gates' && gateReadError) {
        const err = { data: null, error: gateReadError };
        const failing: any = { maybeSingle: async () => err, then: (r: any, j: any) => Promise.resolve(err).then(r, j) };
        for (const m of ['select', 'eq']) failing[m] = () => failing;
        return failing;
      }
      return db.from(table);
    },
  } as any);
}

beforeEach(() => {
  vi.stubEnv('WORKOUTS_AI_ENABLED', '');
  setup();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  resetRemoteConfigCache();
});

describe('resolvePaywallHighlights', () => {
  it('all four conditions hold (the defaults, with the gate live): fitzy_plan_update', async () => {
    expect(PAYWALL_HIGHLIGHT_FITZY_PLAN_UPDATE).toBe('fitzy_plan_update');
    expect(await resolvePaywallHighlights(CTX)).toEqual(['fitzy_plan_update']);
  });

  it('paywall_fitzy_tile off: nothing', async () => {
    setup({ config: { paywall_fitzy_tile: 'off' } });
    expect(await resolvePaywallHighlights(CTX)).toEqual([]);
  });

  it('master off: nothing, whatever the tile key says', async () => {
    setup({ config: { conversion_sprint_enabled: 'off', paywall_fitzy_tile: 'on' } });
    expect(await resolvePaywallHighlights(CTX)).toEqual([]);
  });

  it('WORKOUTS_AI_ENABLED=false: nothing, and nothing is read', async () => {
    for (const value of ['false', 'FALSE', ' False ']) {
      setup();
      vi.stubEnv('WORKOUTS_AI_ENABLED', value);
      expect(await resolvePaywallHighlights(CTX)).toEqual([]);
      expect(tablesRead).toEqual([]);
    }
  });

  it('WORKOUTS_AI_ENABLED unset, empty or anything but false counts as on (same rule as the workouts service)', async () => {
    for (const value of ['', 'true', '1', 'off']) {
      setup();
      vi.stubEnv('WORKOUTS_AI_ENABLED', value);
      expect(await resolvePaywallHighlights(CTX)).toEqual(['fitzy_plan_update']);
    }
    expect(await resolvePaywallHighlights(CTX, { env: {} as NodeJS.ProcessEnv })).toEqual(['fitzy_plan_update']);
    expect(await resolvePaywallHighlights(CTX, { env: { WORKOUTS_AI_ENABLED: 'false' } as unknown as NodeJS.ProcessEnv })).toEqual([]);
  });

  it('the workouts_ai_plans gate is not live (free for everyone, or no row): nothing', async () => {
    setup({ gate: 'free' });
    expect(await resolvePaywallHighlights(CTX)).toEqual([]);
    setup({ gate: null });
    expect(await resolvePaywallHighlights(CTX)).toEqual([]);
    // A paid tier other than 'premium' collapses to premium everywhere else (normalizeTier): live.
    setup({ gate: 'enterprise' });
    expect(await resolvePaywallHighlights(CTX)).toEqual(['fitzy_plan_update']);
  });

  it('a failed gate read is "not live": nothing, never a throw', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    setup();
    gateReadError = { code: 'XX000', message: 'connection refused' };
    expect(await resolvePaywallHighlights(CTX)).toEqual([]);
    setup();
    gateReadThrows = true;
    expect(await resolvePaywallHighlights(CTX)).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('is callable signed out with platform web, the way /start/plan resolves it', async () => {
    expect(await resolvePaywallHighlights({ userId: null, platform: 'web' })).toEqual(['fitzy_plan_update']);
    setup({ config: { paywall_fitzy_tile: 'off' } });
    expect(await resolvePaywallHighlights({ userId: null, platform: 'web' })).toEqual([]);
  });

  it('a rule scoped to one platform applies to that platform only', async () => {
    const rule = {
      id: '44444444-4444-4444-8444-444444444444',
      config_key: 'paywall_fitzy_tile',
      name: 'Web off',
      enabled: true,
      priority: 10,
      audience: { platforms: ['web'] },
      value: 'off',
      created_by: null,
      created_at: NOW,
      updated_by: null,
      updated_at: NOW,
    };
    db.seed('remote_config_rules', [rule]);
    resetRemoteConfigCache();
    expect(await resolvePaywallHighlights({ userId: null, platform: 'web' })).toEqual([]);
    expect(await resolvePaywallHighlights(CTX)).toEqual(['fitzy_plan_update']);
  });

  it('facts the caller already has are not read again', async () => {
    // Entitlements pass both: no remote-config read, no gate read.
    expect(await resolvePaywallHighlights(CTX, { flags: { paywallFitzyTile: true }, fitzyPlansGateLive: true })).toEqual(['fitzy_plan_update']);
    expect(tablesRead).toEqual([]);
    expect(await resolvePaywallHighlights(CTX, { flags: { paywallFitzyTile: false }, fitzyPlansGateLive: true })).toEqual([]);
    expect(await resolvePaywallHighlights(CTX, { flags: { paywallFitzyTile: true }, fitzyPlansGateLive: false })).toEqual([]);
    expect(tablesRead).toEqual([]);
    // Flags known, gate not: only the gate is read.
    expect(await resolvePaywallHighlights(CTX, { flags: { paywallFitzyTile: true } })).toEqual(['fitzy_plan_update']);
    expect(tablesRead).toEqual(['feature_gates']);
  });

  it('the gate is read only when the switches allow the highlight', async () => {
    setup({ config: { paywall_fitzy_tile: 'off' } });
    await resolvePaywallHighlights(CTX);
    expect(tablesRead).not.toContain('feature_gates');
  });
});
