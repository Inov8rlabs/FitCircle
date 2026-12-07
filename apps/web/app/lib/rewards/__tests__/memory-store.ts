/** In-memory RewardClaimStore for unit tests (same semantics as the Supabase one, incl. unique keys). */
import { RewardStoreUnavailableError, type ClaimQuery, type RecordSsvOutcome, type RewardClaimStore } from '../store';
import type { RewardClaimRow } from '../types';

export class MemoryRewardClaimStore implements RewardClaimStore {
  rows: RewardClaimRow[] = [];
  /** Simulate migration 140 not applied. */
  missing = false;

  private guard() {
    if (this.missing) throw new RewardStoreUnavailableError();
  }

  private dupe(row: Partial<RewardClaimRow>, self?: RewardClaimRow): boolean {
    return this.rows.some(
      (r) =>
        r !== self &&
        ((row.ssv_transaction_id != null && r.ssv_transaction_id === row.ssv_transaction_id) || (row.dedupe_key != null && r.dedupe_key === row.dedupe_key))
    );
  }

  async insert(row: RewardClaimRow) {
    this.guard();
    if (this.rows.some((r) => r.id === row.id) || this.dupe(row)) throw new Error('reward_claims insert: duplicate key value violates unique constraint');
    const copy = { ...row, reward: { ...row.reward } };
    this.rows.push(copy);
    return { ...copy };
  }

  async get(id: string) {
    this.guard();
    const r = this.rows.find((x) => x.id === id);
    return r ? { ...r } : null;
  }

  async list(userId: string, q: ClaimQuery = {}) {
    this.guard();
    return this.rows
      .filter((r) => r.user_id === userId)
      .filter((r) => !q.offers?.length || q.offers.includes(r.offer))
      .filter((r) => !q.statuses?.length || q.statuses.includes(r.status))
      .filter((r) => !q.localDay || r.local_day === q.localDay)
      .filter((r) => !q.createdSince || r.created_at >= q.createdSince)
      .filter((r) => !q.grantedSince || (r.granted_at !== null && r.granted_at >= q.grantedSince))
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
      .slice(0, q.limit ?? 100)
      .map((r) => ({ ...r }));
  }

  async transition(id: string, from: RewardClaimRow['status'][], patch: Partial<RewardClaimRow>) {
    this.guard();
    const r = this.rows.find((x) => x.id === id);
    if (!r || !from.includes(r.status)) return null;
    Object.assign(r, patch);
    return { ...r };
  }

  async update(id: string, patch: Partial<RewardClaimRow>) {
    this.guard();
    const r = this.rows.find((x) => x.id === id);
    if (r) Object.assign(r, patch);
  }

  async recordSsv(id: string, transactionId: string, verifiedAt: string): Promise<RecordSsvOutcome> {
    this.guard();
    const r = this.rows.find((x) => x.id === id);
    if (this.rows.some((x) => x !== r && x.ssv_transaction_id === transactionId)) return 'duplicate_transaction';
    if (!r || r.ssv_transaction_id) return 'already_verified';
    r.ssv_transaction_id = transactionId;
    r.ssv_verified_at = verifiedAt;
    return 'recorded';
  }

  async findByDedupeKey(key: string) {
    this.guard();
    const r = this.rows.find((x) => x.dedupe_key === key);
    return r ? { ...r } : null;
  }
}
