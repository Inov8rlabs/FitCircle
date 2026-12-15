import { describe, expect, it } from 'vitest';

import { buildStoreTrialStarts, isStoreTrialStart, isUnlinked, storeTrialQueryWindow, trialKey, type StoreTrialEventRow } from '../store-trials';

const TZ = 'America/Toronto';
const NOW = new Date('2026-12-15T17:00:00Z'); // 12:00 in Toronto
const RECENT = '2026-12-15T12:00:00Z';

let n = 0;
function trial(over: Partial<StoreTrialEventRow> & { raw?: Record<string, any> } = {}): StoreTrialEventRow {
  n += 1;
  const { raw, ...rest } = over;
  return {
    id: `evt_${n}`,
    user_id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
    type: 'INITIAL_PURCHASE',
    store: 'APP_STORE',
    environment: 'PRODUCTION',
    event_timestamp: '2026-12-14T15:00:00Z',
    processed_at: '2026-12-14T15:00:05Z',
    ...rest,
    raw: { period_type: 'TRIAL', price: 0, store: rest.store ?? 'APP_STORE', original_transaction_id: `otx_${n}`, app_user_id: 'user', ...raw },
  };
}

const build = (rows: StoreTrialEventRow[] | null, over: Partial<Parameters<typeof buildStoreTrialStarts>[0]> = {}) =>
  buildStoreTrialStarts({ rows, lastReceivedAt: RECENT, start: '2026-12-14', end: '2026-12-14', today: '2026-12-15', timeZone: TZ, platform: 'ios', now: NOW, ...over });

describe('definition', () => {
  it('counts production INITIAL_PURCHASE with a trial period only', () => {
    expect(isStoreTrialStart(trial())).toBe(true);
    expect(isStoreTrialStart(trial({ environment: 'SANDBOX' }))).toBe(false);
    expect(isStoreTrialStart(trial({ type: 'RENEWAL' }))).toBe(false); // a conversion, not a start
    expect(isStoreTrialStart(trial({ raw: { period_type: 'NORMAL', price: 9.99 } }))).toBe(false); // paid straight away
    expect(isStoreTrialStart(trial({ raw: { period_type: 'INTRO' } }))).toBe(false);
    expect(isStoreTrialStart(trial({ raw: { is_family_share: true } }))).toBe(false);
    expect(isStoreTrialStart(trial({ store: 'PROMOTIONAL' }))).toBe(false);
  });

  it('environment read from the payload when the column is empty', () => {
    expect(isStoreTrialStart(trial({ environment: null, raw: { environment: 'PRODUCTION' } }))).toBe(true);
  });

  it('result is labelled all-source with its definition', () => {
    const r = build([trial()]);
    expect(r.scope).toBe('all_sources');
    expect(r.definition).toMatch(/not a ChatGPT/);
    expect(r.caveats[0]).toMatch(/not a ChatGPT or campaign conversion count/);
  });
});

describe('deduplication', () => {
  it('the same store transaction counts once, under another event id or user', () => {
    const a = trial({ raw: { original_transaction_id: 'otx_same' } });
    const b = trial({ raw: { original_transaction_id: 'otx_same' }, event_timestamp: '2026-12-14T16:00:00Z' });
    const r = build([b, a]);
    expect(r.observed).toBe(1);
    expect(r.duplicatesMerged).toBe(1);
  });

  it('the same event id twice counts once', () => {
    const a = trial();
    const r = build([a, { ...a }]);
    expect(r.observed).toBe(1);
    expect(r.duplicatesMerged).toBe(1);
  });

  it('same transaction id in two stores is two trials', () => {
    expect(trialKey(trial({ store: 'APP_STORE', raw: { original_transaction_id: '1' } }))).not.toBe(
      trialKey(trial({ store: 'PLAY_STORE', raw: { original_transaction_id: '1', store: 'PLAY_STORE' } }))
    );
  });

  it('no transaction id: keyed by event id', () => {
    expect(trialKey(trial({ id: 'evt_x', raw: { original_transaction_id: null, transaction_id: null } }))).toBe('id:evt_x');
  });
});

describe('date window and time zone', () => {
  it('placed by the event’s calendar date in the report time zone, not UTC', () => {
    // 2026-12-15 03:00 UTC = 2026-12-14 22:00 in Toronto → in range
    const late = trial({ event_timestamp: '2026-12-15T03:00:00Z' });
    // 2026-12-14 04:00 UTC = 2026-12-13 23:00 in Toronto → out of range
    const early = trial({ event_timestamp: '2026-12-14T04:00:00Z' });
    // exactly midnight Toronto on the 14th (05:00 UTC) → in
    const edge = trial({ event_timestamp: '2026-12-14T05:00:00Z' });
    // exactly midnight Toronto on the 15th → out
    const after = trial({ event_timestamp: '2026-12-15T05:00:00Z' });
    expect(build([late, early, edge, after]).observed).toBe(2);
  });

  it('a trial delivered days later belongs to the day it started', () => {
    expect(build([trial({ processed_at: '2026-12-15T16:00:00Z' })]).observed).toBe(1);
  });

  it('falls back to the payload’s event time; undated rows are reported, not counted', () => {
    const fromRaw = trial({ event_timestamp: null, raw: { event_timestamp_ms: Date.parse('2026-12-14T18:00:00Z') } });
    const undated = trial({ event_timestamp: null });
    const r = build([fromRaw, undated]);
    expect(r.observed).toBe(1);
    expect(r.undated).toBe(1);
    expect(r.caveats.join(' ')).toMatch(/no event time/);
  });

  it('query window pads a day on each side so no zone offset can drop an event', () => {
    expect(storeTrialQueryWindow('2026-12-14', '2026-12-14')).toEqual({ from: '2026-12-13T00:00:00Z', to: '2026-12-16T00:00:00Z' });
  });

  it('flags a range that includes today', () => {
    expect(build([], { end: '2026-12-15' }).partialDay).toBe(true);
    expect(build([]).partialDay).toBe(false);
  });
});

describe('linked and anonymous purchases', () => {
  it('counts trials not linked to an account separately and keeps them in the total', () => {
    const anon = trial({ user_id: null, raw: { app_user_id: '$RCAnonymousID:abc' } });
    const anonWithRow = trial({ raw: { app_user_id: '$RCAnonymousID:def' } });
    const r = build([trial(), anon, anonWithRow]);
    expect(r.observed).toBe(3);
    expect(r.linked).toBe(1);
    expect(r.unlinked).toBe(2);
    expect(r.caveats.join(' ')).toMatch(/not linked to a FitCircle account/);
    expect(isUnlinked(anon)).toBe(true);
  });
});

describe('platform filter', () => {
  it('iOS counts App Store only, Android Play only, all counts every store', () => {
    const rows = [trial(), trial({ store: 'PLAY_STORE', raw: { store: 'PLAY_STORE' } }), trial({ store: 'STRIPE', raw: { store: 'STRIPE' } })];
    expect(build(rows, { platform: 'ios' }).byStore).toEqual({ APP_STORE: 1 });
    expect(build(rows, { platform: 'android' }).byStore).toEqual({ PLAY_STORE: 1 });
    expect(build(rows, { platform: 'all' }).observed).toBe(3);
  });
});

describe('incomplete or stale delivery: never a zero or an upper bound', () => {
  it('load failure → unknown, count null (not 0)', () => {
    const r = build(null);
    expect(r.status).toBe('unknown');
    expect(r.unknownReason).toBe('load_failed');
    expect(r.observed).toBeNull();
  });

  it('freshness check failed to load → unknown', () => {
    expect(build([trial()], { lastReceivedAt: undefined }).status).toBe('unknown');
  });

  it('no RevenueCat event ever received → unknown, not 0', () => {
    const r = build([], { lastReceivedAt: null });
    expect(r.status).toBe('unknown');
    expect(r.unknownReason).toBe('no_deliveries');
    expect(r.observed).toBeNull();
  });

  it('0 observed stays "observed", with the floor caveat', () => {
    const r = build([]);
    expect(r.status).toBe('observed');
    expect(r.observed).toBe(0);
    expect(r.caveats.join(' ')).toMatch(/0 observed does not mean none/);
    expect(r.caveats.join(' ')).toMatch(/never a total or an upper bound/);
  });

  it('no delivery for 48 h → possibly stale, with where to check', () => {
    const r = build([], { lastReceivedAt: '2026-12-13T16:00:00Z' });
    expect(r.possiblyStale).toBe(true);
    expect(r.hoursSinceLastDelivery).toBe(49);
    expect(r.caveats.join(' ')).toMatch(/Webhooks \(delivery log\)/);
    expect(r.status).toBe('observed'); // still observed: a floor, never turned into a zero
  });

  it('42 h without a delivery is not yet flagged', () => {
    const r = build([], { lastReceivedAt: '2026-12-13T22:45:00Z' }); // Dec 13 17:45 Toronto
    expect(r.hoursSinceLastDelivery).toBe(42.3);
    expect(r.possiblyStale).toBe(false);
  });
});
