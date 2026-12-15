/** AdsFunnelService.storeTrialStarts: the query it runs and how load failures surface (never as 0). */
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Result = { data: any; error: { message: string } | null };
const calls: Array<{ op: string; args: unknown[] }> = [];
let rowsResult: Result;
let freshResult: Result;

function query(kind: 'rows' | 'fresh') {
  const q: any = {};
  for (const op of ['select', 'eq', 'or', 'order', 'limit', 'gte', 'lt', 'in']) {
    q[op] = (...args: unknown[]) => {
      calls.push({ op, args });
      if (op === 'limit') return Promise.resolve(freshResult);
      return q;
    };
  }
  q.range = () => Promise.resolve(kind === 'rows' ? rowsResult : freshResult);
  return q;
}

vi.mock('../db', async (orig) => {
  const actual: any = await orig();
  return {
    ...actual,
    db: () => ({
      from: (table: string) => {
        calls.push({ op: 'from', args: [table] });
        // The rows query selects raw; the freshness query selects processed_at only.
        return {
          select: (cols: string) => {
            calls.push({ op: 'select', args: [cols] });
            return query(cols.includes('raw') ? 'rows' : 'fresh');
          },
        };
      },
    }),
  };
});

const RANGE = { start: '2026-12-14', end: '2026-12-14', today: '2026-12-15', timeZone: 'America/Toronto', now: new Date('2026-12-15T17:00:00Z') };
const ROW = {
  id: 'evt_1',
  user_id: '00000000-0000-4000-8000-000000000001',
  type: 'INITIAL_PURCHASE',
  store: 'APP_STORE',
  environment: 'PRODUCTION',
  event_timestamp: '2026-12-14T15:00:00Z',
  processed_at: '2026-12-14T15:00:05Z',
  raw: { period_type: 'TRIAL', price: 0, original_transaction_id: 'otx_1' },
};

beforeEach(() => {
  calls.length = 0;
  rowsResult = { data: [ROW], error: null };
  freshResult = { data: [{ processed_at: '2026-12-15T12:00:00Z' }], error: null };
});

describe('AdsFunnelService.storeTrialStarts', () => {
  it('queries INITIAL_PURCHASE rows by padded event time, undated rows by received time', async () => {
    const { AdsFunnelService } = await import('../funnel-service');
    const r = await AdsFunnelService.storeTrialStarts(RANGE, 'ios');
    expect(r.status).toBe('observed');
    expect(r.observed).toBe(1);
    expect(calls).toContainEqual({ op: 'eq', args: ['type', 'INITIAL_PURCHASE'] });
    expect(calls).toContainEqual({
      op: 'or',
      args: ['and(event_timestamp.gte.2026-12-13T00:00:00Z,event_timestamp.lt.2026-12-16T00:00:00Z),and(event_timestamp.is.null,processed_at.gte.2026-12-13T00:00:00Z)'],
    });
    expect(calls.filter((c) => c.op === 'from').every((c) => c.args[0] === 'subscription_events')).toBe(true);
    // read-only
    expect(calls.some((c) => ['insert', 'update', 'upsert', 'delete'].includes(c.op))).toBe(false);
  });

  it('rows failing to load → unknown, not 0', async () => {
    rowsResult = { data: null, error: { message: 'boom' } };
    const { AdsFunnelService } = await import('../funnel-service');
    const r = await AdsFunnelService.storeTrialStarts(RANGE, 'ios');
    expect(r.status).toBe('unknown');
    expect(r.unknownReason).toBe('load_failed');
    expect(r.observed).toBeNull();
  });

  it('freshness failing to load → unknown, not 0', async () => {
    freshResult = { data: null, error: { message: 'boom' } };
    const { AdsFunnelService } = await import('../funnel-service');
    const r = await AdsFunnelService.storeTrialStarts(RANGE, 'ios');
    expect(r.status).toBe('unknown');
    expect(r.observed).toBeNull();
  });

  it('no RevenueCat event ever → unknown (no_deliveries)', async () => {
    rowsResult = { data: [], error: null };
    freshResult = { data: [], error: null };
    const { AdsFunnelService } = await import('../funnel-service');
    const r = await AdsFunnelService.storeTrialStarts(RANGE, 'all');
    expect(r.unknownReason).toBe('no_deliveries');
    expect(r.observed).toBeNull();
  });
});
