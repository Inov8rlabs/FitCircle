/**
 * A starter squad's `creator_id` is only whoever was matched in first (fitcircles.creator_id
 * is NOT NULL and there is no system account). That person must not get an owner's powers or
 * an owner's restrictions: they can leave like any member, and nobody edits or deletes the pod.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { CircleFakeDb, getCircleDb, setCircleDb } from '@/lib/services/__tests__/circle-fake-db';

const requireMobileAuth = vi.fn();

vi.mock('@/lib/middleware/mobile-auth', () => ({
  requireMobileAuth: (...args: unknown[]) => requireMobileAuth(...args),
}));
vi.mock('@/lib/middleware/mobile-auto-refresh', () => ({
  addAutoRefreshHeaders: async (_request: unknown, response: unknown) => response,
}));
vi.mock('@/lib/supabase-admin', () => ({ createAdminSupabase: () => getCircleDb().client() }));

import { POST as LEAVE } from '../leave/route';
import { DELETE, PUT } from '../route';

const CIRCLE = '11111111-1111-4111-8111-111111111111';
const FIRST_IN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

const DAY = 86_400_000;
const stored = (days: number) =>
  new Date(Math.floor((Date.now() + days * DAY) / 1000) * 1000).toISOString().replace('.000Z', '+00:00');
const ctx = { params: Promise.resolve({ id: CIRCLE }) };
const req = (method: string, body?: unknown) =>
  new Request(`http://localhost/api/mobile/circles/${CIRCLE}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }) as any;

let db: CircleFakeDb;

function seed(starterSquad: boolean, startInDays = -3) {
  db = new CircleFakeDb();
  db.tables.fitcircles.push({
    id: CIRCLE,
    creator_id: FIRST_IN,
    name: starterSquad ? '21-Day Consistency Circle #1' : 'Morning Crew',
    description: 'Show up daily',
    type: 'step_count',
    status: startInDays > 0 ? 'upcoming' : 'active',
    visibility: 'private',
    start_date: stored(startInDays),
    end_date: stored(startInDays + 20),
    participant_count: 5,
    invite_code: 'FITABC234',
    is_official: starterSquad,
    metadata: starterSquad ? { is_starter_squad: true, squad_track: 'consistency_habit' } : {},
  });
  db.tables.fitcircle_members.push({ id: 'm1', fitcircle_id: CIRCLE, user_id: FIRST_IN, status: 'active', dropped_at: null });
  setCircleDb(db);
  return db.tables.fitcircles[0];
}

beforeEach(() => {
  vi.clearAllMocks();
  requireMobileAuth.mockResolvedValue({ id: FIRST_IN });
});

describe('the first person matched into a starter squad', () => {
  it('can leave it like any other member', async () => {
    const circle = seed(true);
    const res = await LEAVE(req('POST'), ctx);

    expect(res.status).toBe(200);
    expect(db.tables.fitcircle_members[0]).toMatchObject({ status: 'dropped' });
    expect(circle.participant_count).toBe(4);
  });

  it('cannot edit the pod for everyone', async () => {
    const circle = seed(true);
    const res = await PUT(req('PUT', { name: 'My circle now' }), ctx);

    expect(res.status).toBe(403);
    expect(circle.name).toBe('21-Day Consistency Circle #1');
  });

  it('cannot delete the pod, even before it starts', async () => {
    seed(true, 5);
    const res = await DELETE(req('DELETE'), ctx);

    expect(res.status).toBe(403);
    expect(db.tables.fitcircles).toHaveLength(1);
  });
});

describe('an ordinary circle is unchanged', () => {
  it('its creator still cannot leave', async () => {
    seed(false);
    const res = await LEAVE(req('POST'), ctx);

    expect(res.status).toBe(403);
    expect(db.tables.fitcircle_members[0]).toMatchObject({ status: 'active' });
  });

  it('its creator can still edit it', async () => {
    const circle = seed(false, 5);
    const res = await PUT(req('PUT', { name: 'Evening Crew' }), ctx);

    expect(res.status).toBe(200);
    expect(circle.name).toBe('Evening Crew');
  });
});
