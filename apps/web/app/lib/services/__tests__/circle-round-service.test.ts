import { beforeEach, describe, expect, it, vi } from 'vitest';

// Minimal in-memory PostgREST stand-in: select/insert/update/upsert with eq/in filters.
type Row = Record<string, any>;
let tables: Record<string, Row[]>;
let seq = 0;
class Q implements PromiseLike<any> {
  private op = 'select';
  private filters: Array<(r: Row) => boolean> = [];
  private payload: any = null;
  private one = false;
  private maybe = false;
  private returning = false;
  private count = false;
  constructor(private table: string) {}
  select(_c?: string, o?: { count?: string; head?: boolean }) { if (this.op === 'select') this.op = 'select'; else this.returning = true; if (o?.count) this.count = true; return this; }
  insert(p: any) { this.op = 'insert'; this.payload = p; return this; }
  update(p: any) { this.op = 'update'; this.payload = p; return this; }
  upsert(p: any) { this.op = 'upsert'; this.payload = p; return this; }
  eq(c: string, v: any) { this.filters.push((r) => r[c] === v); return this; }
  in(c: string, v: any[]) { this.filters.push((r) => v.includes(r[c])); return this; }
  maybeSingle() { this.maybe = true; return this; }
  single() { this.one = true; return this; }
  order() { return this; }
  then<A = any, B = never>(res?: ((v: any) => A | PromiseLike<A>) | null, rej?: ((e: any) => B | PromiseLike<B>) | null): PromiseLike<A | B> { return Promise.resolve(this.run()).then(res, rej); }
  private rows() { return (tables[this.table] ??= []); }
  private run() {
    const match = () => this.rows().filter((r) => this.filters.every((f) => f(r)));
    if (this.op === 'insert' || this.op === 'upsert') {
      const list: Row[] = (Array.isArray(this.payload) ? this.payload : [this.payload]).map((p: Row) => ({ id: p.id ?? `id-${++seq}`, ...p }));
      for (const r of list) {
        const dup = this.op === 'upsert' && this.rows().find((x) => x.challenge_id === r.challenge_id && x.user_id === r.user_id);
        if (dup) Object.assign(dup, r); else this.rows().push(r);
      }
      return { data: this.one ? list[0] : list, error: null };
    }
    if (this.op === 'update') {
      const hit = match();
      for (const r of hit) Object.assign(r, structuredClone(this.payload));
      return { data: hit.map((r) => ({ id: r.id })), error: null };
    }
    const hit = match().map((r) => structuredClone(r));
    if (this.count) return { data: null, count: hit.length, error: null };
    if (this.maybe || this.one) return { data: hit[0] ?? null, error: null };
    return { data: hit, error: null };
  }
}

vi.mock('@/lib/supabase-admin', () => ({ createAdminSupabase: () => ({ from: (t: string) => new Q(t) }) }));
const pushes: Array<[string, string, Row]> = [];
vi.mock('../notification-orchestrator', () => ({ NotificationOrchestrator: { send: async (u: string, t: string, d: Row) => { pushes.push([u, t, d]); return { sent: true }; } } }));
vi.mock('../chat-activity-hooks', () => ({ ChatActivityHooks: { onNewChallenge: async () => {} } }));
vi.mock('../circle-wrapup-service', () => ({ CircleWrapupService: { computeSnapshot: async () => null } }));

import { CircleRoundService, RoundError } from '../circle-round-service';

const C = 'circle-1';
const SNAP = { version: 1, finalized_at: '2026-12-01T12:00:00Z', first_day: '2026-11-02', last_day: '2026-11-30', total_days: 29, metric: { key: 'total_steps', label: 'Total steps', unit: 'steps' }, daily_goal_label: null, member_count: 3, combined_value: 1, combined_label: '1 steps', combined_goal_days: null, standings: [{ rank: 1, user_id: 'a', display_name: 'Sandy', avatar_url: null, value: 10, value_label: '10 steps', days_goal_met: 1 }] };

beforeEach(() => {
  seq = 0;
  pushes.length = 0;
  tables = {
    fitcircles: [{ id: C, name: 'Nov steps challenge', type: 'step_count', status: 'completed', start_date: '2026-11-02 00:00:00+00', end_date: '2026-11-30 00:00:00+00', timezone: 'America/New_York', metadata: { wrapup: SNAP, keep: 1 } }],
    fitcircle_members: ['a', 'b', 'c'].map((u) => ({ id: `m-${u}`, fitcircle_id: C, user_id: u, status: 'active', metadata: u === 'b' ? { wrapup_seen_at: 'x' } : {} })),
    profiles: [{ id: 'a', display_name: 'Ani Bajirao', timezone: 'America/Toronto' }, { id: 'b', timezone: 'Asia/Kolkata' }, { id: 'c', timezone: 'America/Toronto' }],
    challenges: [{ id: 'old', fitcircle_id: C, template_id: 'steps-8k-daily', unit: 'steps', status: 'completed', starts_at: '2026-11-02T05:00:00Z' }],
    challenge_participants: [],
  };
});

describe('CircleRoundService.startRound', () => {
  it('starts the December round: dates move, history archived, everyone in, others pushed', async () => {
    vi.setSystemTime(new Date('2026-12-03T15:00:00Z'));
    await CircleRoundService.startRound(C, 'a', {}, 'America/Toronto');
    const circle = tables.fitcircles[0];
    expect(circle.start_date).toBe('2026-12-01');
    expect(circle.end_date).toBe('2026-12-31');
    expect(circle.status).toBe('active');
    expect(circle.metadata.keep).toBe(1);
    expect(circle.metadata.wrapup).toBeUndefined();
    expect(circle.metadata.round).toMatchObject({ number: 2, name: 'December round', daily_goal_steps: 8000, started_by: 'a', opted_out: [] });
    expect(circle.metadata.rounds[0]).toMatchObject({ number: 1, name: 'Round 1', first_day: '2026-11-02', last_day: '2026-11-30', winner_names: ['Sandy'] });
    expect(circle.metadata.rounds[0].wrapup.round).toEqual({ number: 1, name: 'Round 1' });

    const ch = tables.challenges.find((c) => c.id !== 'old')!;
    expect(ch).toMatchObject({ template_id: 'steps-8k-daily', unit: 'steps', goal_amount: 8000 * 31, status: 'active', starts_at: '2026-12-01T05:00:00.000Z', ends_at: '2027-01-01T05:00:00.000Z' });
    expect(circle.metadata.round.challenge_id).toBe(ch.id);
    expect(tables.challenge_participants.map((p) => p.user_id).sort()).toEqual(['a', 'b', 'c']);

    expect(tables.fitcircle_members.find((m) => m.user_id === 'b')!.metadata.wrapup_seen_at).toBeUndefined();
    expect(pushes.map(([u, t]) => [u, t])).toEqual([['b', 'circle_round_started'], ['c', 'circle_round_started']]);
    expect(pushes[0][2]).toMatchObject({ circleId: C, starterName: 'Ani', roundName: 'December round', dedupeKey: `circle_round_started:${C}:2` });
    vi.useRealTimers();
  });

  it('refuses while the round is still going, for non-members, and bad dates', async () => {
    vi.setSystemTime(new Date('2026-11-30T20:00:00Z')); // Nov 30, 3pm Toronto
    await expect(CircleRoundService.startRound(C, 'a', {}, 'America/Toronto')).rejects.toMatchObject({ code: 'ROUND_IN_PROGRESS', status: 409 });
    vi.setSystemTime(new Date('2026-12-03T15:00:00Z'));
    await expect(CircleRoundService.startRound(C, 'zz', {}, 'America/Toronto')).rejects.toBeInstanceOf(RoundError);
    await expect(CircleRoundService.startRound(C, 'a', { first_day: '2026-11-29' }, 'America/Toronto')).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(tables.fitcircles[0].end_date).toBe('2026-11-30 00:00:00+00');
    vi.useRealTimers();
  });

  it('opt-out keeps membership, leaves the round and its challenge; opt-in rejoins', async () => {
    vi.setSystemTime(new Date('2026-12-03T15:00:00Z'));
    await CircleRoundService.startRound(C, 'a', {}, 'America/Toronto');
    const out = await CircleRoundService.setOptOut(C, 'c', true);
    expect(out).toMatchObject({ number: 2, participant_count: 2, me_opted_out: true });
    const chId = tables.fitcircles[0].metadata.round.challenge_id;
    expect(tables.challenge_participants.find((p) => p.challenge_id === chId && p.user_id === 'c')!.status).toBe('withdrawn');
    const back = await CircleRoundService.setOptOut(C, 'c', false);
    expect(back).toMatchObject({ participant_count: 3, me_opted_out: false });
    vi.useRealTimers();
  });

  it('fields: completed circle offers the next round; active round does not', async () => {
    vi.setSystemTime(new Date('2026-12-03T15:00:00Z'));
    const f = await CircleRoundService.fieldsFor(tables.fitcircles[0] as any, 'a', 'America/Toronto');
    expect(f).toMatchObject({ can_start_round: true, round: { number: 1 }, next_round: { name: 'December round', daily_goal_steps: 8000, member_count: 3 } });
    await CircleRoundService.startRound(C, 'a', {}, 'America/Toronto');
    const g = await CircleRoundService.fieldsFor(tables.fitcircles[0] as any, 'a', 'America/Toronto');
    expect(g).toMatchObject({ can_start_round: false, next_round: null, round: { number: 2, name: 'December round' }, past_rounds: [{ number: 1, has_results: true }] });
    vi.useRealTimers();
  });
});
