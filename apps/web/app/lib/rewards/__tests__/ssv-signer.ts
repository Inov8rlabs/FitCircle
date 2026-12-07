/** Test-only AdMob SSV signer: a local P-256 key pair standing in for Google's verifier keys. */
import { generateKeyPairSync, sign, type KeyObject } from 'crypto';

import type { VerifierKey } from '../ssv';

export const TEST_KEY_ID = '3335741209';
export const testPair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
export const otherPair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });

export const pemOf = (k: { publicKey: KeyObject }) => k.publicKey.export({ type: 'spki', format: 'pem' }).toString();
export const testVerifierKeys = async (): Promise<VerifierKey[]> => [{ keyId: TEST_KEY_ID, pem: pemOf(testPair) }];

/** `message&signature=<base64url DER>&key_id=<id>`, exactly as AdMob sends it. */
export function signAdMobQuery(message: string, keyId = TEST_KEY_ID, privateKey: KeyObject = testPair.privateKey): string {
  const sig = sign('sha256', Buffer.from(message), { key: privateKey, dsaEncoding: 'der' }).toString('base64url');
  return `${message}&signature=${sig}&key_id=${keyId}`;
}

/** An AdMob callback query (unsigned part) for a claim. */
export function ssvMessage(p: { claimId: string; userId: string; transactionId: string; adUnit?: string }): string {
  return [
    'ad_network=5450213213286189855',
    `ad_unit=${p.adUnit ?? '1234567890'}`,
    `custom_data=${p.claimId}`,
    'reward_amount=1',
    'reward_item=Reward',
    'timestamp=1733400000000',
    `transaction_id=${p.transactionId}`,
    `user_id=${p.userId}`,
  ].join('&');
}
