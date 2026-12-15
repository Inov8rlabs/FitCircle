/** Ad landing privacy, real Amplitude SDK, fetch intercepted: identify after the landing page. Harness: sdk-intercept.ts. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { AD_LANDING_TAB_FLAG } from '../landing-privacy';

import * as h from './sdk-intercept';

beforeEach(() => h.installIntercept());
afterEach(() => h.removeIntercept());

const noSecrets = (text: string) => {
  for (const secret of h.SECRETS) expect(text).not.toContain(secret);
};
const sentText = () => h.sent.map((s) => s.body).join('\n');

describe('identify in a landing-derived tab', () => {
  it('carries only the properties we pass', async () => {
    h.session.setItem(AD_LANDING_TAB_FLAG, '1');
    window.history.replaceState(null, '', '/');
    h.setReferrer('https://chatgpt.com/');
    const provider = await h.startProvider();
    provider.identify('00000000-0000-4000-8000-000000000001', { plan: 'free' }, {});
    await h.flushAndCollect(provider, '$identify');
    const identify = h.events().filter((e) => e.event_type === '$identify');
    expect(identify).toHaveLength(1);
    expect(identify[0].user_properties).toEqual({ $set: { plan: 'free' } });
    noSecrets(sentText());
  });
});
