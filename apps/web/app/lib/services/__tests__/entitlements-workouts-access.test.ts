/**
 * GET /api/mobile/entitlements — Workouts 1.2.0 (docs/WORKOUTS_SPEC.md §10.4): the
 * `features.workouts_training` gate and the additive `workouts_access` block. The block's own
 * mapping is unit-tested in lib/workouts/__tests__/access.test.ts; this checks the wiring.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const block = vi.fn();
vi.mock('../../supabase-admin', async () => {
  const { getDb } = await import('./fake-supabase-admin');
  return { createAdminSupabase: () => getDb().client() };
});
vi.mock('../../workouts/services/access-service', () => ({ WorkoutAccessService: { block: (...a: unknown[]) => block(...a) } }));

import { resetRemoteConfigCache } from '../../remote-config/service';
import { EntitlementService } from '../entitlement-service';

import { FakeDb, getDb, setDb } from './fake-supabase-admin';

const USER = '11111111-2222-3333-4444-555555555555';
const SAMPLE = { state: 'trial_ended', trial_eligible: false, trial_days: 7, ended_at: '2026-12-10T10:00:00.000Z', has_plan: true, plan_name: 'Full Body 3x', next_day_name: 'Full Body A', ended_sheet_seen: false, locked: true };

beforeEach(() => {
  const db = new FakeDb();
  db.profiles.set(USER, { id: USER, subscription_tier: 'free', subscription_platform: null, trial_started_at: null, created_at: '2026-10-01T00:00:00Z' });
  setDb(db);
  resetRemoteConfigCache();
  block.mockReset().mockResolvedValue(SAMPLE);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('entitlements: workouts_training + workouts_access', () => {
  it('gate row premium + free member → features.workouts_training not allowed; the block is asked with locked = true', async () => {
    getDb().feature_gates.set('workouts_training', 'premium');
    const e = await EntitlementService.getEntitlements(USER);
    expect(e.features.workouts_training).toEqual({ allowed: false, requiredTier: 'premium' });
    expect(block).toHaveBeenCalledWith(USER, expect.objectContaining({ locked: true }));
    expect(e.workouts_access).toEqual(SAMPLE);
  });

  it('Pro member → allowed, locked = false', async () => {
    getDb().feature_gates.set('workouts_training', 'premium');
    getDb().profiles.get(USER)!.subscription_tier = 'premium';
    const e = await EntitlementService.getEntitlements(USER);
    expect(e.features.workouts_training.allowed).toBe(true);
    expect(block).toHaveBeenCalledWith(USER, expect.objectContaining({ locked: false }));
  });

  it('no gate row (migration 144 not applied) → open for everyone (fail open), never locked', async () => {
    const e = await EntitlementService.getEntitlements(USER);
    expect(e.features.workouts_training).toEqual({ allowed: true, requiredTier: 'free' });
    expect(block).toHaveBeenCalledWith(USER, expect.objectContaining({ locked: false }));
  });

  it('a failing block is omitted; the entitlement read still succeeds', async () => {
    block.mockRejectedValue(new Error('boom'));
    const e = await EntitlementService.getEntitlements(USER);
    expect(e).not.toHaveProperty('workouts_access');
    expect(e.tier).toBe('free');
  });
});
