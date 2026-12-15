/** Ad landing privacy, real Amplitude SDK, fetch intercepted: opt-in on arrival on a landing page. Harness: sdk-intercept.ts. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { AD_LANDING_TAB_FLAG } from '../landing-privacy';

import * as h from './sdk-intercept';

beforeEach(() => h.installIntercept());
afterEach(() => h.removeIntercept());

const noSecrets = (text: string) => {
  for (const secret of h.SECRETS) expect(text).not.toContain(secret);
};
const sentText = () => h.sent.map((s) => s.body).join('\n');

describe('Amplitude on an ad landing page (opt-in on arrival)', () => {
  it('sends no URL query, referrer, UTM or click id, and stores none', async () => {
    window.history.replaceState(null, '', h.LANDING_URL);
    h.setReferrer('https://chatgpt.com/');
    const provider = await h.startProvider(1); // Session Replay requested, but must not load here
    provider.track('Ad Landing Viewed', { campaign: 'chatgpt_newyear', chatgpt_tagged: true, utm_source_class: 'chatgpt' });
    await h.flushAndCollect(provider, 'Ad Landing Viewed');

    expect(h.sent.length).toBeGreaterThan(0);
    expect(h.sent.every((s) => new URL(s.url).hostname.endsWith('amplitude.com'))).toBe(true); // intercepted, never sent
    noSecrets(sentText());

    const pageView = h.events().find((e) => e.event_type === '[Amplitude] Page Viewed');
    expect(pageView?.event_properties['[Amplitude] Page Location']).toBe(`${h.ORIGIN}/new-year`);
    expect(pageView?.event_properties['[Amplitude] Page URL']).toBe(`${h.ORIGIN}/new-year`);
    expect(h.events().some((e) => e.event_type === '$identify')).toBe(false); // attribution off
    expect(h.sent.some((s) => s.url.includes('replay'))).toBe(false);
    noSecrets(h.storageDump()); // so a reload or a later page cannot read it back
    expect(h.session.getItem(AD_LANDING_TAB_FLAG)).toBeNull(); // the page component sets it, not the SDK
  });
});
