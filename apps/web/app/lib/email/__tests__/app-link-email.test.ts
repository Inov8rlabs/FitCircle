import { describe, expect, it } from 'vitest';

import { appLinkEmail } from '../app-link-email';

const base = {
  appStoreUrl: 'https://apps.apple.com/app/id6811432467',
  playStoreUrl: 'https://play.google.com/store/apps/details?id=com.inov8rlabs.apps.fitcircle',
  email: 'owner@example.test',
  postalAddress: '123 Test Street, Testville, CA 94000, USA',
};

describe('appLinkEmail', () => {
  it('has both store links in the HTML and the plain-text part', () => {
    const r = appLinkEmail(base);
    expect(r.subject).toBe('Your FitCircle app link');
    for (const url of [base.appStoreUrl, base.playStoreUrl]) {
      expect(r.html).toContain(url.replace(/&/g, '&amp;'));
      expect(r.text).toContain(url);
    }
    expect(r.text).toContain('Then sign in with owner@example.test');
    expect(r.text).toContain(base.postalAddress);
  });

  it('escapes the address it shows', () => {
    const r = appLinkEmail({ ...base, email: '<b>x</b>@example.test' });
    expect(r.html).not.toContain('<b>x</b>');
    expect(r.html).toContain('&lt;b&gt;x&lt;/b&gt;@example.test');
  });

  it('says why it was sent and how to ignore it', () => {
    const r = appLinkEmail(base);
    expect(r.text).toMatch(/you asked for the FitCircle app link/i);
    expect(r.text).toMatch(/Didn.t ask for this\? You can ignore it/);
  });
});
