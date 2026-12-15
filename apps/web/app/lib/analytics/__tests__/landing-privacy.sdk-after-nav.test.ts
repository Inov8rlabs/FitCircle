/** Ad landing privacy, real Amplitude SDK, fetch intercepted: opt-in after leaving the landing page, or a reload of another page, in the same tab. Harness: sdk-intercept.ts. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { AD_LANDING_TAB_FLAG } from '../landing-privacy';

import * as h from './sdk-intercept';

beforeEach(() => h.installIntercept());
afterEach(() => h.removeIntercept());

const noSecrets = (text: string) => {
  for (const secret of h.SECRETS) expect(text).not.toContain(secret);
};
const sentText = () => h.sent.map((s) => s.body).join('\n');

describe('after the landing page, same tab (opt-in later, or reload)', () => {
  it('the ad referrer the browser still reports is neither sent nor stored', async () => {
    h.session.setItem(AD_LANDING_TAB_FLAG, '1'); // set by the landing page as it loaded
    window.history.replaceState(null, '', '/pricing');
    h.setReferrer('https://chatgpt.com/'); // kept by the browser across in-tab navigation and reload
    const provider = await h.startProvider(1);
    provider.track('Pricing Viewed', {});
    await h.flushAndCollect(provider, 'Pricing Viewed');
    noSecrets(sentText());
    expect(h.events().some((e) => e.event_type === '$identify')).toBe(false);
    const pageView = h.events().find((e) => e.event_type === '[Amplitude] Page Viewed');
    expect(pageView?.event_properties['[Amplitude] Page Location']).toBe(`${h.ORIGIN}/pricing`);
    noSecrets(h.storageDump());
  });
});
