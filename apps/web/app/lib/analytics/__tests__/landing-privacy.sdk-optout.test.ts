/** Ad landing privacy at the SDK boundary: without analytics consent the SDK never loads. Harness: sdk-intercept.ts. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { AD_LANDING_TAB_FLAG } from '../landing-privacy';

import * as h from './sdk-intercept';

beforeEach(() => h.installIntercept());
afterEach(() => h.removeIntercept());

const noSecrets = (text: string) => {
  for (const secret of h.SECRETS) expect(text).not.toContain(secret);
};
const sentText = () => h.sent.map((s) => s.body).join('\n');

import { vi } from 'vitest';

describe('opt-out', () => {
  it('without analytics consent the SDK is never loaded and nothing is sent or stored', async () => {
    window.history.replaceState(null, '', h.LANDING_URL);
    h.setReferrer('https://chatgpt.com/');
    const load = vi.fn();
    vi.doMock('@amplitude/analytics-browser', async (orig) => {
      load();
      return orig();
    });
    const { AnalyticsClient } = await import('../client');
    const { AmplitudeProvider } = await import('../providers/amplitude');
    const client = new AnalyticsClient({
      createProviders: () => [new AmplitudeProvider({ apiKey: 'intercepted-test-key', appBuild: 'test', globals: h.GLOBALS, replaySampleRate: 0 })],
      globals: h.GLOBALS,
      readConsent: () => false,
    });
    client.track({ name: 'Ad Landing Viewed', properties: { campaign: 'chatgpt_newyear' } });
    client.identify('00000000-0000-4000-8000-000000000001', {});
    client.flush();
    await new Promise((r) => setTimeout(r, 500));
    expect(load).not.toHaveBeenCalled();
    expect(h.sent).toHaveLength(0);
    expect(document.cookie).not.toMatch(/AMP/);
    expect(Object.keys(h.local.dump()).some((k) => k.startsWith('AMP'))).toBe(false);
    vi.doUnmock('@amplitude/analytics-browser');
  });
});
