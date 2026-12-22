/**
 * StarterSquadService against an in-memory DB, with every row it writes checked against the
 * production schema snapshot and the CHECK / enum values production allows.
 *
 * The fake DB accepts any column and any value. That is how this service first shipped with a
 * circle type the `challenge_type` enum rejects (strength pods could never be created), a
 * member status the CHECK rejects (the rebalancer left people in two squads), and a chat
 * insert into columns that do not exist (2026-12-21).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/supabase-admin', async () => {
  const { getHomeFeedDb } = await import('@/lib/home-feed/__tests__/fake-db');
  return { createAdminSupabase: () => getHomeFeedDb().client() };
});
vi.mock('../../supabase-admin', async () => {
  const { getHomeFeedDb } = await import('@/lib/home-feed/__tests__/fake-db');
  return { createAdminSupabase: () => getHomeFeedDb().client() };
});
vi.mock('../../wave0/flags', () => ({
  Wave0Flags: {
    resolve: async () => ({ master: true, onboardingBlueprint: true, starterSquad: true, quickSave: true, webWorkouts: true }),
  },
}));
vi.mock('../circle-service', () => ({ CircleService: { generateInviteCode: async () => 'SQUAD1' } }));
const kickoff = vi.fn(async (..._a: unknown[]) => {});
vi.mock('../chat-activity-hooks', () => ({ ChatActivityHooks: { onCircleKickoff: (...a: unknown[]) => kickoff(...a) } }));
const send = vi.fn(async (..._a: unknown[]) => ({}));
vi.mock('../notification-orchestrator', () => ({ NotificationOrchestrator: { send: (...a: unknown[]) => send(...a) } }));


import { HomeFeedFakeDb, setHomeFeedDb } from '@/lib/home-feed/__tests__/fake-db';
import { SQUAD_TRACK_DEFS } from '@/lib/squads/matching';
import { SQUAD_TRACKS } from '@/lib/squads/types';

import snapshot from '../../../../__tests__/fixtures/db-schema-snapshot.json';
import { StarterSquadService, starterSquadOwnerId } from '../starter-squad-service';

const relations = snapshot.relations as Record<string, string[]>;
/** Read from production on 2026-12-21 (pg_enum challenge_type; challenge_participants_status_check). */
const FITCIRCLE_TYPES = ['weight_loss', 'step_count', 'workout_minutes', 'custom'];
const MEMBER_STATUSES = ['pending', 'active', 'completed', 'dropped', 'disqualified'];

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const C = '33333333-3333-4333-8333-333333333333';
const D = '44444444-4444-4444-8444-444444444444';
const E = '55555555-5555-4555-8555-555555555555';
const NOW = new Date('2027-01-08T15:00:00Z');

let db: HomeFeedFakeDb;

/** Every stored row uses only real columns and allowed values. */
function expectRowsFitProduction() {
  for (const table of ['fitcircles', 'fitcircle_members']) {
    for (const row of db.rows(table)) {
      expect(Object.keys(row).filter((k) => !relations[table].includes(k))).toEqual([]);
    }
  }
  for (const c of db.rows('fitcircles')) expect(FITCIRCLE_TYPES).toContain(c.type);
  for (const m of db.rows('fitcircle_members')) expect(MEMBER_STATUSES).toContain(m.status);
}

beforeEach(() => {
  db = new HomeFeedFakeDb();
  Object.assign(db.tables, { fitcircles: [], fitcircle_members: [], user_commitments: [], profiles: [], streak_claims: [] });
  setHomeFeedDb(db);
  kickoff.mockClear();
  send.mockClear();
});

describe('track definitions', () => {
  it('give every track a circle type the fitcircles.type enum accepts', () => {
    for (const track of SQUAD_TRACKS) expect(FITCIRCLE_TYPES).toContain(SQUAD_TRACK_DEFS[track].circleType);
  });
});

describe('resolveTrack', () => {
  it('uses the active commitment goal first', async () => {
    db.rows('user_commitments').push({ user_id: A, goal: 'build_muscle', status: 'active' });
    db.rows('profiles').push({ id: A, goals: ['lose_weight'] });
    expect(await StarterSquadService.resolveTrack(A)).toBe('strength_starter');
  });

  it('falls back to the profile goals (string or { type } entries), not to consistency for everyone', async () => {
    db.rows('profiles').push({ id: A, goals: ['lose_weight'] }, { id: B, goals: [{ type: 'build_muscle' }] }, { id: C, goals: [] });
    expect(await StarterSquadService.resolveTrack(A)).toBe('weight_loss_reset');
    expect(await StarterSquadService.resolveTrack(B)).toBe('strength_starter');
    expect(await StarterSquadService.resolveTrack(C)).toBe('consistency_habit');
  });
});

describe('joinMatch', () => {
  it.each(SQUAD_TRACKS)('creates a %s pod production would accept, enrolls the user and posts the kickoff', async (track) => {
    const res = await StarterSquadService.joinMatch(A, { track, timezone: 'America/New_York', now: NOW });

    expect(res.already_member).toBe(false);
    expect(res.track).toBe(track);
    const [pod] = db.rows('fitcircles');
    expect(pod.is_official).toBe(true);
    expect(pod.metadata.is_starter_squad).toBe(true);
    expect(pod.metadata.squad_track).toBe(track);
    expect(db.rows('fitcircle_members')).toMatchObject([{ fitcircle_id: pod.id, user_id: A, status: 'active' }]);
    expectRowsFitProduction();
    // Through the chat engine (a circle_kickoff system event), never a raw circle_messages insert.
    expect(kickoff).toHaveBeenCalledWith(String(pod.id), pod.name, 1, 'manual');
  });

  it('is idempotent: a second join returns the same squad', async () => {
    const first = await StarterSquadService.joinMatch(A, { track: 'strength_starter', timezone: 'America/New_York', now: NOW });
    const again = await StarterSquadService.joinMatch(A, { track: 'strength_starter', timezone: 'America/New_York', now: NOW });
    expect(again).toMatchObject({ circle_id: first.circle_id, already_member: true });
    expect(db.rows('fitcircles')).toHaveLength(1);
    expect(db.rows('fitcircle_members')).toHaveLength(1);
  });
});

describe('the squad owner account (STARTER_SQUAD_OWNER_ID)', () => {
  const OWNER = '99999999-9999-4999-8999-999999999999';

  it('reads a profile id and ignores anything else', () => {
    expect(starterSquadOwnerId({ STARTER_SQUAD_OWNER_ID: ` ${OWNER.toUpperCase()} ` })).toBe(OWNER);
    for (const bad of [undefined, '', 'true', 'ani', '1234', `${OWNER}x`]) {
      expect(starterSquadOwnerId({ STARTER_SQUAD_OWNER_ID: bad })).toBeNull();
    }
  });

  it('when set, the pod belongs to it and the first person matched in is an ordinary member', async () => {
    const res = await StarterSquadService.joinMatch(A, {
      track: 'consistency_habit', timezone: 'America/New_York', now: NOW, env: { STARTER_SQUAD_OWNER_ID: OWNER },
    });

    const [pod] = db.rows('fitcircles');
    expect(pod.creator_id).toBe(OWNER);
    // The owner is not enrolled and not counted; the joiner is the only member.
    expect(db.rows('fitcircle_members')).toMatchObject([{ fitcircle_id: pod.id, user_id: A, status: 'active' }]);
    expect(pod.participant_count).toBe(1);
    expect(res).toMatchObject({ member_count: 1, already_member: false });
    expectRowsFitProduction();
  });

  it('when unset or invalid, the first person matched in is the creator, as before', async () => {
    await StarterSquadService.joinMatch(A, { track: 'consistency_habit', timezone: 'America/New_York', now: NOW, env: {} });
    await StarterSquadService.joinMatch(B, {
      track: 'strength_starter', timezone: 'America/New_York', now: NOW, env: { STARTER_SQUAD_OWNER_ID: 'not-an-id' },
    });
    expect(db.rows('fitcircles').map((c) => c.creator_id)).toEqual([A, B]);
  });
});

describe('rebalanceQuietSquads', () => {
  const ON = { STARTER_SQUAD_REBALANCE_ENABLED: 'true' };
  const pod = (id: string, name: string) => ({
    id,
    name,
    type: 'step_count',
    is_official: true,
    start_date: '2027-01-04', // day 4 on NOW
    end_date: '2027-01-24',
    participant_count: 0,
    metadata: { is_starter_squad: true, squad_cohort_key: 'fresh_start_2027_w01', squad_track: 'consistency_habit' },
  });
  const member = (circle: string, user: string) => ({ id: `${circle}:${user}`, fitcircle_id: circle, user_id: user, status: 'active' });
  const claimed = (user: string) => ({ user_id: user, claim_date: '2027-01-06' });

  beforeEach(() => {
    db.rows('fitcircles').push({ ...pod('quiet', 'Quiet #1'), participant_count: 2 }, { ...pod('busy', 'Busy #2'), participant_count: 3 });
    // Quiet pod: A is active, B never showed up. Busy pod: C, D, E all active.
    db.rows('fitcircle_members').push(member('quiet', A), member('quiet', B), member('busy', C), member('busy', D), member('busy', E));
    db.rows('streak_claims').push(claimed(A), claimed(C), claimed(D), claimed(E));
  });

  it('moves the active member out with a status the CHECK allows, into exactly one squad', async () => {
    const out = await StarterSquadService.rebalanceQuietSquads({ now: NOW, env: ON });

    expect(out).toMatchObject({ enabled: true, movedMembers: 1, moves: [{ userId: A, fromCircleId: 'quiet', toCircleId: 'busy' }] });
    const mine = db.rows('fitcircle_members').filter((m) => m.user_id === A);
    expect(mine.find((m) => m.fitcircle_id === 'quiet')).toMatchObject({ status: 'dropped' });
    expect(mine.filter((m) => m.status === 'active').map((m) => m.fitcircle_id)).toEqual(['busy']);
    expectRowsFitProduction();
    // Both pods' counts follow the move.
    expect(db.rows('fitcircles').find((c) => c.id === 'busy')!.participant_count).toBe(4);
    expect(db.rows('fitcircles').find((c) => c.id === 'quiet')!.participant_count).toBe(1);
    expect(send).toHaveBeenCalledWith(A, 'squad_rebalanced', expect.objectContaining({ circleId: 'busy' }));
  });

  it('does not enroll the member elsewhere when moving them out fails', async () => {
    db.failNext.push({ table: 'fitcircle_members', op: 'update' });
    const out = await StarterSquadService.rebalanceQuietSquads({ now: NOW, env: ON });

    expect(out.movedMembers).toBe(0);
    expect(out.moves).toEqual([]);
    expect(db.rows('fitcircle_members').filter((m) => m.user_id === A)).toMatchObject([{ fitcircle_id: 'quiet', status: 'active' }]);
    expect(send).not.toHaveBeenCalled();
  });

  it('a dry run reports the move and writes nothing', async () => {
    const out = await StarterSquadService.rebalanceQuietSquads({ now: NOW, env: {}, dryRun: true });
    expect(out.movedMembers).toBe(1);
    expect(db.rows('fitcircle_members').filter((m) => m.user_id === A)).toMatchObject([{ fitcircle_id: 'quiet', status: 'active' }]);
    expect(send).not.toHaveBeenCalled();
  });
});
