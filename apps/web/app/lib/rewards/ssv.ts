import { createHmac } from 'crypto';
/**
 * AdMob rewarded-ad server-side verification (docs/REWARDED_PRO_SPEC.md §3.4).
 *
 * AdMob calls our SSV callback with
 *   ?ad_network=…&ad_unit=…&custom_data=…&reward_amount=…&reward_item=…&timestamp=…
 *    &transaction_id=…&user_id=…&signature=…&key_id=…
 * `signature` and `key_id` are always the last two parameters. The signed message is the raw
 * query string up to (not including) `&signature=`; the signature is a base64url DER
 * ECDSA-P256-SHA256 signature; `key_id` picks the public key from Google's published set
 * (https://www.gstatic.com/admob/reward/verifier-keys.json), cached 24 h.
 *
 * Node `crypto` only. The key fetcher is injectable for tests.
 */
import { createPublicKey, verify, type KeyObject } from 'crypto';

export const ADMOB_VERIFIER_KEYS_URL = 'https://www.gstatic.com/admob/reward/verifier-keys.json';
const KEYS_TTL_MS = 24 * 3_600_000;
/** An unknown key_id forces a refetch (key rotation), at most this often. */
const UNKNOWN_KEY_REFETCH_MS = 60_000;

export interface VerifierKey {
  keyId: string;
  pem: string;
}

export type VerifierKeyFetcher = () => Promise<VerifierKey[]>;

export const fetchAdMobVerifierKeys: VerifierKeyFetcher = async () => {
  const res = await fetch(ADMOB_VERIFIER_KEYS_URL, { cache: 'no-store', signal: AbortSignal.timeout(5_000) });
  if (!res.ok) throw new Error(`verifier keys HTTP ${res.status}`);
  const body = (await res.json()) as { keys?: Array<{ keyId?: number | string; pem?: string }> };
  return (body.keys ?? [])
    .filter((k) => k.keyId !== undefined && typeof k.pem === 'string')
    .map((k) => ({ keyId: String(k.keyId), pem: k.pem as string }));
};

interface KeyCache {
  keys: Map<string, KeyObject>;
  fetchedAt: number;
}

let cache: KeyCache | null = null;
let fetcher: VerifierKeyFetcher = fetchAdMobVerifierKeys;

/** Test hook: swap the fetcher and clear the cache. */
export function setVerifierKeyFetcher(f: VerifierKeyFetcher | null): void {
  fetcher = f ?? fetchAdMobVerifierKeys;
  cache = null;
}

async function loadKeys(now: number): Promise<KeyCache> {
  const raw = await fetcher();
  const keys = new Map<string, KeyObject>();
  for (const k of raw) {
    try {
      keys.set(k.keyId, createPublicKey(k.pem));
    } catch {
      // A malformed key in the set must not disable the others.
    }
  }
  cache = { keys, fetchedAt: now };
  return cache;
}

async function keyFor(keyId: string, now: number): Promise<KeyObject | null> {
  let c = cache;
  if (!c || now - c.fetchedAt > KEYS_TTL_MS) c = await loadKeys(now);
  const hit = c.keys.get(keyId);
  if (hit) return hit;
  if (now - c.fetchedAt > UNKNOWN_KEY_REFETCH_MS) c = await loadKeys(now);
  return c.keys.get(keyId) ?? null;
}

export interface SsvParams {
  adNetwork: string | null;
  adUnit: string | null;
  customData: string | null;
  rewardAmount: number | null;
  rewardItem: string | null;
  timestamp: string | null;
  transactionId: string | null;
  userId: string | null;
  keyId: string;
}

export type SsvResult = { ok: true; params: SsvParams } | { ok: false; reason: 'malformed' | 'unknown_key' | 'bad_signature' | 'keys_unavailable' };

function base64UrlDecode(s: string): Buffer {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/');
  return Buffer.from(b64 + '='.repeat((4 - (b64.length % 4)) % 4), 'base64');
}

/** The query string (no leading `?`) of a full URL, untouched (no re-encoding). */
export function rawQueryOf(url: string): string {
  const q = url.indexOf('?');
  if (q === -1) return '';
  const hash = url.indexOf('#', q);
  return url.slice(q + 1, hash === -1 ? undefined : hash);
}

/**
 * Verify one callback. `rawQuery` must be the query exactly as received (no leading `?`).
 * Never throws.
 */
export async function verifyAdMobSsv(rawQuery: string, now: number = Date.now()): Promise<SsvResult> {
  const sigAt = rawQuery.indexOf('&signature=');
  if (sigAt <= 0) return { ok: false, reason: 'malformed' };
  const message = rawQuery.slice(0, sigAt);
  const params = new URLSearchParams(rawQuery);
  const signature = params.get('signature');
  const keyId = params.get('key_id');
  if (!signature || !keyId) return { ok: false, reason: 'malformed' };

  let key: KeyObject | null;
  try {
    key = await keyFor(keyId, now);
  } catch (err: any) {
    console.error('[admob-ssv] verifier keys unavailable:', err?.message ?? err);
    return { ok: false, reason: 'keys_unavailable' };
  }
  if (!key) return { ok: false, reason: 'unknown_key' };

  let valid = false;
  try {
    valid = verify('sha256', Buffer.from(message, 'utf8'), { key, dsaEncoding: 'der' }, base64UrlDecode(signature));
  } catch {
    valid = false;
  }
  if (!valid) return { ok: false, reason: 'bad_signature' };

  const amount = params.get('reward_amount');
  return {
    ok: true,
    params: {
      adNetwork: params.get('ad_network'),
      adUnit: params.get('ad_unit'),
      customData: params.get('custom_data'),
      rewardAmount: amount !== null && /^\d+$/.test(amount) ? Number(amount) : null,
      rewardItem: params.get('reward_item'),
      timestamp: params.get('timestamp'),
      transactionId: params.get('transaction_id'),
      userId: params.get('user_id'),
      keyId,
    },
  };
}

/**
 * The `userIdentifier` the apps hand to AdMob for a claim. It is a per-claim token
 * (HMAC of the claim id), never the account id: Google only ever sees an opaque value
 * that differs for every ad view, so it cannot link ad views to one person
 * (no user ID is shared with the ad network — Play Data safety / App Store privacy).
 * The callback is matched to its claim by `custom_data` and checked against this token.
 */
export function ssvUserToken(claimId: string): string {
  const secret =
    process.env.REWARDS_SSV_SECRET ||
    process.env.JWT_SECRET ||
    (process.env.NODE_ENV === 'test' || process.env.VITEST ? 'test-ssv-secret' : '');
  if (!secret) throw new Error('REWARDS_SSV_SECRET (or JWT_SECRET) is not configured');
  return createHmac('sha256', secret).update(`admob-ssv:${claimId.toLowerCase()}`).digest('base64url').slice(0, 32);
}
