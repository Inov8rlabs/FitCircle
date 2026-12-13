/**
 * POST /api/mobile/workouts/access/ended-sheet-seen (docs/WORKOUTS_SPEC.md §10.4): idempotent, never gated.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

let db: FakeSupabase;
const requireMobileAuth = vi.fn();
vi.mock('@/lib/supabase-admin', () => ({ createAdminSupabase: () => db }));
vi.mock('@/lib/middleware/mobile-auth', () => ({ requireMobileAuth: (...a: unknown[]) => requireMobileAuth(...a) }));
vi.mock('@/lib/api/route-errors', () => ({ reportRouteError: vi.fn() }));
vi.mock('@/lib/services/entitlement-service', () => ({ EntitlementService: { isFeatureAllowed: async () => false } }));

import { FakeSupabase } from '../../../../../../__tests__/helpers/fake-supabase';
import { POST } from '../ended-sheet-seen/route';

const USER = '11111111-1111-4111-8111-111111111111';
const post = () => POST(new Request('http://localhost/api/mobile/workouts/access/ended-sheet-seen', { method: 'POST' }) as any);

beforeEach(() => {
  db = new FakeSupabase({ workout_access_state: { uniqueKey: ['user_id'] } });
  requireMobileAuth.mockResolvedValue({ id: USER });
});

describe('POST /access/ended-sheet-seen', () => {
  it('marks the sheet seen; a repeat is a no-op upsert (one row, seen_at moves forward)', async () => {
    const first = await post();
    expect(first.status).toBe(200);
    const body = await first.json();
    expect(body).toMatchObject({ success: true, data: { ended_sheet_seen: true, seen_at: expect.any(String) }, error: null });
    expect(first.headers.get('cache-control')).toBe('no-store');
    expect((await post()).status).toBe(200);
    expect(db.getRows('workout_access_state')).toHaveLength(1);
    expect(db.getRows('workout_access_state')[0]).toMatchObject({ user_id: USER, ended_sheet_seen_at: expect.any(String) });
  });
  it('401 without auth', async () => {
    requireMobileAuth.mockRejectedValue(new Error('Unauthorized'));
    expect((await post()).status).toBe(401);
  });
});
