/**
 * supabaseGa4Store for `tutorial_complete` (docs/GA4_SERVER_CONVERSIONS.md):
 * the profile reads behind the live send and the sweep, and the fail-soft claim
 * before migration 146 (the key column still references subscription_events).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createAdminSupabase } from '@/lib/supabase-admin';

import { FakeSupabase } from '../../../../__tests__/helpers/fake-supabase';
import { supabaseGa4Store } from '../services/ga4-conversion-service';

vi.mock('@/lib/supabase-admin', () => ({ createAdminSupabase: vi.fn() }));

const NOW = Date.parse('2026-12-14T12:00:00Z');
const A = '11111111-0000-4000-8000-000000000001';
const B = '11111111-0000-4000-8000-000000000002';
const C = '11111111-0000-4000-8000-000000000003';
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString();

let db: FakeSupabase;
let insertError: { code: string; message: string } | null = null;

beforeEach(() => {
  insertError = null;
  db = new FakeSupabase({
    profiles: {
      uniqueKey: ['id'],
      rows: [
        { id: A, onboarding_completed: true, onboarding_completed_at: iso(2 * 3_600_000), onboarding_flow: 'v3' },
        { id: B, onboarding_completed: true, onboarding_completed_at: iso(100 * 3_600_000), onboarding_flow: null },
        { id: C, onboarding_completed: false, onboarding_completed_at: null, onboarding_flow: null },
      ],
    },
    ga4_conversion_sends: { uniqueKey: ['subscription_event_id'] },
  });
  vi.mocked(createAdminSupabase).mockReturnValue({
    from(table: string) {
      const q = db.from(table) as any;
      if (table === 'ga4_conversion_sends' && insertError) {
        const err = insertError;
        q.insert = () => Promise.resolve({ data: null, error: err });
      }
      return q;
    },
  } as any);
});

describe('supabaseGa4Store onboarding', () => {
  it('loadOnboarding maps the profile; unknown user → null', async () => {
    const store = supabaseGa4Store();
    expect(await store.loadOnboarding(A)).toEqual({ userId: A, completed: true, completedAt: iso(2 * 3_600_000), flow: 'v3' });
    expect(await store.loadOnboarding(C)).toEqual({ userId: C, completed: false, completedAt: null, flow: null });
    expect(await store.loadOnboarding('22222222-0000-4000-8000-000000000009')).toBeNull();
  });

  it('recentOnboardingCompletions: completed inside the window only', async () => {
    const rows = await supabaseGa4Store().recentOnboardingCompletions(iso(72 * 3_600_000), 500);
    expect(rows.map((r) => r.userId)).toEqual([A]);
  });

  it('claims a synthetic onboarding key once (after migration 146)', async () => {
    const store = supabaseGa4Store();
    const meta = { userId: A, eventName: 'tutorial_complete', eventAt: iso(2 * 3_600_000) };
    expect(await store.claim(`onboarding:${A}`, meta, NOW)).toBe('claimed');
    expect(db.getRows('ga4_conversion_sends')[0]).toMatchObject({ subscription_event_id: `onboarding:${A}`, user_id: A, event_name: 'tutorial_complete', status: 'sending' });
    expect(await store.claim(`onboarding:${A}`, meta, NOW)).toBe('in_progress');
  });

  it('before migration 146 the FK violation is "unavailable", never a throw', async () => {
    insertError = {
      code: '23503',
      message: 'insert or update on table "ga4_conversion_sends" violates foreign key constraint "ga4_conversion_sends_subscription_event_id_fkey"',
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(await supabaseGa4Store().claim(`onboarding:${A}`, { userId: A, eventName: 'tutorial_complete', eventAt: null }, NOW)).toBe('unavailable');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('migration 146'));
    warn.mockRestore();
  });
});
