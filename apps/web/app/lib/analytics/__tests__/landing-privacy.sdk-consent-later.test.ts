/** Ad landing privacy, real Amplitude SDK, fetch intercepted: consent given after arrival on the landing page. Harness: sdk-intercept.ts. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { AD_LANDING_TAB_FLAG } from '../landing-privacy';

import * as h from './sdk-intercept';

beforeEach(() => h.installIntercept());
afterEach(() => h.removeIntercept());

const noSecrets = (text: string) => {
  for (const secret of h.SECRETS) expect(text).not.toContain(secret);
};
const sentText = () => h.sent.map((s) => s.body).join('\n');

describe('opt-in after arrival on the landing page', () => {
  it('the pre-consent event is dropped; everything after consent is scrubbed', async () => {
    window.history.replaceState(null, '', h.LANDING_URL);
    h.setReferrer('https://chatgpt.com/');
    const { AnalyticsClient } = await import('../client');
    const { AmplitudeProvider } = await import('../providers/amplitude');
    const client = new AnalyticsClient({
      createProviders: () => {
        const p = new AmplitudeProvider({ apiKey: 'intercepted-test-key', appBuild: 'test', globals: h.GLOBALS, replaySampleRate: 0 });
        h.live.push(p);
        return [p];
      },
      globals: h.GLOBALS,
      readConsent: () => false,
    });
    client.track({ name: 'Ad Landing Viewed', properties: { campaign: 'chatgpt_newyear' } }); // before consent
    expect(h.sent).toHaveLength(0);
    client.setOptOut(false); // the visitor accepts analytics in the banner
    client.track({ name: 'Ad Landing Store Clicked', properties: { campaign: 'chatgpt_newyear' } });
    await h.flushAndCollect(client, 'Ad Landing Store Clicked');
    expect(h.events().some((e) => e.event_type === 'Ad Landing Viewed')).toBe(false);
    noSecrets(sentText());
    noSecrets(h.storageDump());
  });
});
