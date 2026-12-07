/**
 * reward_claims access (migration 140). The service talks to this interface so its logic is
 * unit-testable with an in-memory store; `supabaseRewardClaimStore` is the real one.
 *
 * Missing table (42P01 / PGRST205, migration not applied) → RewardStoreUnavailableError, which
 * the service turns into "offers unavailable"; the read helpers at the bottom (used by the
 * entitlement / Fitzy / grant paths) return "nothing" instead, so those never fail.
 */
import { createAdminSupabase } from '../supabase-admin';

import type { ClaimOffer, ClaimStatus, RewardClaimRow } from './types';

export class RewardStoreUnavailableError extends Error {
  constructor(message = 'reward_claims unavailable') {
    super(message);
    this.name = 'RewardStoreUnavailableError';
  }
}

export interface ClaimQuery {
  offers?: ClaimOffer[];
  statuses?: ClaimStatus[];
  localDay?: string;
  createdSince?: string;
  grantedSince?: string;
  limit?: number;
}

export type RecordSsvOutcome = 'recorded' | 'duplicate_transaction' | 'already_verified';

export interface RewardClaimStore {
  insert(row: RewardClaimRow): Promise<RewardClaimRow>;
  get(id: string): Promise<RewardClaimRow | null>;
  list(userId: string, q?: ClaimQuery): Promise<RewardClaimRow[]>;
  /** Update only while the claim is in one of `from` (atomic). The updated row, or null when nothing matched. */
  transition(id: string, from: ClaimStatus[], patch: Partial<RewardClaimRow>): Promise<RewardClaimRow | null>;
  update(id: string, patch: Partial<RewardClaimRow>): Promise<void>;
  /** Stamp the SSV transaction on a claim that has none yet. */
  recordSsv(id: string, transactionId: string, verifiedAt: string): Promise<RecordSsvOutcome>;
  findByDedupeKey(key: string): Promise<RewardClaimRow | null>;
}

const MISSING_TABLE = new Set(['42P01', 'PGRST205']);
const isMissing = (e: { code?: string; message?: string } | null | undefined) =>
  !!e && (MISSING_TABLE.has(e.code ?? '') || /reward_claims/.test(e.message ?? '') && /does not exist|schema cache/i.test(e.message ?? ''));

function check(error: { code?: string; message?: string } | null | undefined, what: string): void {
  if (!error) return;
  if (isMissing(error)) throw new RewardStoreUnavailableError();
  throw new Error(`reward_claims ${what}: ${error.message ?? error.code}`);
}

export const supabaseRewardClaimStore: RewardClaimStore = {
  async insert(row) {
    const { data, error } = await createAdminSupabase().from('reward_claims').insert(row).select('*').single();
    check(error, 'insert');
    return data as RewardClaimRow;
  },
  async get(id) {
    const { data, error } = await createAdminSupabase().from('reward_claims').select('*').eq('id', id).maybeSingle();
    check(error, 'get');
    return (data as RewardClaimRow | null) ?? null;
  },
  async list(userId, q = {}) {
    let query = createAdminSupabase().from('reward_claims').select('*').eq('user_id', userId);
    if (q.offers?.length) query = query.in('offer', q.offers);
    if (q.statuses?.length) query = query.in('status', q.statuses);
    if (q.localDay) query = query.eq('local_day', q.localDay);
    if (q.createdSince) query = query.gte('created_at', q.createdSince);
    if (q.grantedSince) query = query.gte('granted_at', q.grantedSince);
    const { data, error } = await query.order('created_at', { ascending: false }).limit(q.limit ?? 100);
    check(error, 'list');
    return (data ?? []) as RewardClaimRow[];
  },
  async transition(id, from, patch) {
    const { data, error } = await createAdminSupabase().from('reward_claims').update(patch).eq('id', id).in('status', from).select('*');
    check(error, 'transition');
    return ((data ?? []) as RewardClaimRow[])[0] ?? null;
  },
  async update(id, patch) {
    const { error } = await createAdminSupabase().from('reward_claims').update(patch).eq('id', id);
    check(error, 'update');
  },
  async recordSsv(id, transactionId, verifiedAt) {
    const { data, error } = await createAdminSupabase()
      .from('reward_claims')
      .update({ ssv_transaction_id: transactionId, ssv_verified_at: verifiedAt })
      .eq('id', id)
      .is('ssv_transaction_id', null)
      .select('id');
    if (error?.code === '23505') return 'duplicate_transaction';
    check(error, 'recordSsv');
    return (data ?? []).length > 0 ? 'recorded' : 'already_verified';
  },
  async findByDedupeKey(key) {
    const { data, error } = await createAdminSupabase().from('reward_claims').select('*').eq('dedupe_key', key).maybeSingle();
    check(error, 'findByDedupeKey');
    return (data as RewardClaimRow | null) ?? null;
  },
};

// ---------------------------------------------------------------- fail-soft reads

/** Rewarded Pro time still running (pass or winner days): the latest end, or null. Never throws. */
export async function activeRewardPro(
  userId: string,
  now: Date = new Date(),
  store: RewardClaimStore = supabaseRewardClaimStore
): Promise<{ expiresAt: string; product: 'rewarded_pass' | 'winner_pro' } | null> {
  try {
    const rows = await store.list(userId, { offers: ['pro_pass', 'winner_pro'], statuses: ['granted'], limit: 50 });
    let best: { expiresAt: string; product: 'rewarded_pass' | 'winner_pro'; t: number } | null = null;
    for (const r of rows) {
      const exp = typeof r.reward?.expiresAt === 'string' ? Date.parse(r.reward.expiresAt) : NaN;
      if (Number.isNaN(exp) || exp <= now.getTime()) continue;
      if (!best || exp > best.t) best = { expiresAt: new Date(exp).toISOString(), product: r.offer === 'pro_pass' ? 'rewarded_pass' : 'winner_pro', t: exp };
    }
    return best ? { expiresAt: best.expiresAt, product: best.product } : null;
  } catch (err: any) {
    if (!(err instanceof RewardStoreUnavailableError)) console.warn('[rewards] activeRewardPro failed:', err?.message ?? err);
    return null;
  }
}

/** Fitzy messages unlocked by videos granted since `since`. Never throws (0). */
export async function fitzyBonusSince(userId: string, since: Date, store: RewardClaimStore = supabaseRewardClaimStore): Promise<number> {
  try {
    const rows = await store.list(userId, { offers: ['fitzy_messages'], statuses: ['granted'], grantedSince: since.toISOString(), limit: 50 });
    return rows.reduce((sum, r) => sum + (typeof r.reward?.count === 'number' ? (r.reward.count) : 0), 0);
  } catch (err: any) {
    if (!(err instanceof RewardStoreUnavailableError)) console.warn('[rewards] fitzyBonusSince failed:', err?.message ?? err);
    return 0;
  }
}
