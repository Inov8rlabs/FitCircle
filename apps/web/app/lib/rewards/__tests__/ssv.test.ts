/**
 * AdMob SSV verification (docs/REWARDED_PRO_SPEC.md §3.4) against a locally generated P-256 key
 * pair, signed exactly the way AdMob does it (DER ECDSA-SHA256 over the query string up to
 * `&signature=`, base64url, then `&key_id=` last).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { rawQueryOf, setVerifierKeyFetcher, verifyAdMobSsv, type VerifierKey } from '../ssv';

import { otherPair as other, pemOf as pem, signAdMobQuery, testPair as pair } from './ssv-signer';

const MESSAGE =
  'ad_network=5450213213286189855&ad_unit=1234567890&custom_data=7c9e6679-7425-40de-944b-e07fc1f90ae7&reward_amount=1&reward_item=Reward&timestamp=1733400000000&transaction_id=123456789&user_id=11111111-2222-3333-4444-555555555555';

let fetcher: ReturnType<typeof vi.fn>;
beforeEach(() => {
  fetcher = vi.fn(async (): Promise<VerifierKey[]> => [{ keyId: '3335741209', pem: pem(pair) }]);
  setVerifierKeyFetcher(fetcher);
});
afterEach(() => setVerifierKeyFetcher(null));

describe('verifyAdMobSsv', () => {
  it('accepts a valid signature and parses the params', async () => {
    const res = await verifyAdMobSsv(signAdMobQuery(MESSAGE, '3335741209'));
    expect(res).toEqual({
      ok: true,
      params: {
        adNetwork: '5450213213286189855',
        adUnit: '1234567890',
        customData: '7c9e6679-7425-40de-944b-e07fc1f90ae7',
        rewardAmount: 1,
        rewardItem: 'Reward',
        timestamp: '1733400000000',
        transactionId: '123456789',
        userId: '11111111-2222-3333-4444-555555555555',
        keyId: '3335741209',
      },
    });
  });

  it('rejects a tampered message, a wrong key and a malformed query', async () => {
    const signed = signAdMobQuery(MESSAGE, '3335741209');
    expect(await verifyAdMobSsv(signed.replace('user_id=1111', 'user_id=9999'))).toEqual({ ok: false, reason: 'bad_signature' });
    expect(await verifyAdMobSsv(signAdMobQuery(MESSAGE, '3335741209', other.privateKey))).toEqual({ ok: false, reason: 'bad_signature' });
    expect(await verifyAdMobSsv(MESSAGE)).toEqual({ ok: false, reason: 'malformed' });
    expect(await verifyAdMobSsv(`${MESSAGE}&signature=abc`)).toEqual({ ok: false, reason: 'malformed' });
    expect(await verifyAdMobSsv(signed.replace('signature=', 'signature=AAAA'))).toEqual({ ok: false, reason: 'bad_signature' });
  });

  it('signature covers the raw (still percent-encoded) query', async () => {
    const encoded = MESSAGE.replace('reward_item=Reward', 'reward_item=Pro%20pass');
    const res = await verifyAdMobSsv(signAdMobQuery(encoded, '3335741209'));
    expect(res.ok && res.params.rewardItem).toBe('Pro pass');
  });

  it('caches the keys for 24 h and refetches once for an unknown key id (rotation)', async () => {
    const t0 = Date.parse('2026-12-05T12:00:00Z');
    await verifyAdMobSsv(signAdMobQuery(MESSAGE, '3335741209'), t0);
    await verifyAdMobSsv(signAdMobQuery(MESSAGE, '3335741209'), t0 + 3_600_000);
    expect(fetcher).toHaveBeenCalledTimes(1);
    await verifyAdMobSsv(signAdMobQuery(MESSAGE, '3335741209'), t0 + 25 * 3_600_000);
    expect(fetcher).toHaveBeenCalledTimes(2);

    // Rotation: a new key id appears in Google's set.
    fetcher.mockResolvedValue([{ keyId: '3335741209', pem: pem(pair) }, { keyId: '42', pem: pem(other) }]);
    const rotated = await verifyAdMobSsv(signAdMobQuery(MESSAGE, '42', other.privateKey), t0 + 26 * 3_600_000);
    expect(rotated.ok).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(3);
    // A key id nobody published → unknown_key (no refetch storm within a minute).
    expect(await verifyAdMobSsv(signAdMobQuery(MESSAGE, '7'), t0 + 26 * 3_600_000 + 1_000)).toEqual({ ok: false, reason: 'unknown_key' });
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it('keys endpoint down → keys_unavailable (the route answers 503 so AdMob retries)', async () => {
    setVerifierKeyFetcher(async () => {
      throw new Error('HTTP 500');
    });
    expect(await verifyAdMobSsv(signAdMobQuery(MESSAGE, '3335741209'))).toEqual({ ok: false, reason: 'keys_unavailable' });
  });

  it('rawQueryOf keeps the query untouched', () => {
    expect(rawQueryOf('https://x.test/api/ads/admob-ssv?a=1%20b&signature=x_-&key_id=2')).toBe('a=1%20b&signature=x_-&key_id=2');
    expect(rawQueryOf('https://x.test/api/ads/admob-ssv')).toBe('');
  });
});
