/** Ad landing privacy, real Amplitude SDK, fetch intercepted: SDK started on an ordinary page, then an in-app move to a landing page and on. Harness: sdk-intercept.ts. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { markAdLandingTab } from '../landing-privacy';

import * as h from './sdk-intercept';

beforeEach(() => h.installIntercept());
afterEach(() => h.removeIntercept());

describe('SDK started on an ordinary page, then an in-app move to the landing page', () => {
  it('everything sent from the landing page on is scrubbed, and its URL never reaches SDK storage', async () => {
    window.history.replaceState(null, '', '/');
    const provider = await h.startProvider();
    provider.track('Pricing Viewed', {});
    await h.flushAndCollect(provider, 'Pricing Viewed');
    const before = h.sent.length;

    // Client-side navigation (Next.js uses pushState); the landing page marks the tab as it mounts.
    window.history.pushState(null, '', h.LANDING_URL);
    markAdLandingTab();
    provider.track('Ad Landing Viewed', { campaign: 'chatgpt_newyear' });
    await h.flushAndCollect(provider, 'Ad Landing Viewed');
    window.history.pushState(null, '', '/pricing');
    provider.identify('00000000-0000-4000-8000-000000000001', { plan: 'free' }, {});
    provider.track('Pricing Viewed', { step: 2 });
    await h.flushAndCollect(provider, 'Pricing Viewed');

    const after = h.sent.slice(before).map((s) => s.body).join('\n');
    expect(after).toContain('Ad Landing Viewed');
    for (const secret of h.SECRETS) expect(after).not.toContain(secret);
    const landingViews = h.events().filter(
      (e) => e.event_type === '[Amplitude] Page Viewed' && String(e.event_properties['[Amplitude] Page Path']).startsWith('/new-year')
    );
    for (const v of landingViews) expect(v.event_properties['[Amplitude] Page Location']).toBe(`${h.ORIGIN}/new-year`);
    for (const secret of h.SECRETS) expect(h.storageDump()).not.toContain(secret);
    if (process.env.DEBUG_SDK) console.log('LANDING PAGE VIEWS', landingViews.length);
  });
});
