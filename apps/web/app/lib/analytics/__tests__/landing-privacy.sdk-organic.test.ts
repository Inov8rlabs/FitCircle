/** Ad landing privacy, real Amplitude SDK, fetch intercepted: other traffic keeps today's analytics. Harness: sdk-intercept.ts. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { AD_LANDING_TAB_FLAG } from '../landing-privacy';

import * as h from './sdk-intercept';

beforeEach(() => h.installIntercept());
afterEach(() => h.removeIntercept());

const noSecrets = (text: string) => {
  for (const secret of h.SECRETS) expect(text).not.toContain(secret);
};
const sentText = () => h.sent.map((s) => s.body).join('\n');

describe('other traffic is unchanged', () => {
  it('a newsletter visit in a fresh tab still records its campaign and page URL', async () => {
    window.history.replaceState(null, '', '/get?utm_source=newsletter&utm_medium=email&utm_campaign=dec');
    h.setReferrer('https://news.example.org/');
    const provider = await h.startProvider();
    provider.track('Pricing Viewed', {});
    await h.flushAndCollect(provider, 'Pricing Viewed');
    const pageView = h.events().find((e) => e.event_type === '[Amplitude] Page Viewed');
    expect(pageView?.event_properties['[Amplitude] Page Location']).toBe(`${h.ORIGIN}/get?utm_source=newsletter&utm_medium=email&utm_campaign=dec`);
    expect(pageView?.event_properties.utm_source).toBe('newsletter');
    const identify = h.events().find((e) => e.event_type === '$identify');
    expect(JSON.stringify(identify?.user_properties ?? {})).toContain('newsletter');
  });
});
