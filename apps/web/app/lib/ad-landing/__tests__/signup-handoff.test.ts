import { describe, expect, it } from 'vitest';

import {
  SIGNUP_HANDOFF_KEY,
  SIGNUP_HANDOFF_MAX_AGE_MS,
  clearSignupHandoff,
  isMacDesktop,
  parseLandingParam,
  parseLandingTagged,
  signupHref,
  takeSignupHandoff,
  textMeLinkHref,
  writeSignupHandoff,
} from '../signup-handoff';

/** In-memory sessionStorage stand-in. */
function fakeStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (k: string) => (data.has(k) ? data.get(k)! : null),
    setItem: (k: string, v: string) => void data.set(k, String(v)),
    removeItem: (k: string) => void data.delete(k),
  };
}
const throwing = {
  getItem: () => {
    throw new Error('blocked');
  },
  setItem: () => {
    throw new Error('blocked');
  },
  removeItem: () => {
    throw new Error('blocked');
  },
};
const NOW = Date.UTC(2026, 11, 18, 12, 0, 0);

describe('lp / lpt query values', () => {
  it('accepts only known landing page keys', () => {
    expect(parseLandingParam('food_log')).toBe('food_log');
    expect(parseLandingParam(' new_year ')).toBe('new_year');
    expect(parseLandingParam(['workouts', 'food_log'])).toBe('workouts');
    for (const bad of [null, undefined, '', 'FOOD_LOG', 'food_log;', 'jane@example.com', '__proto__', 'toString']) {
      expect(parseLandingParam(bad as string)).toBeNull();
    }
  });

  it('treats only lpt=1 as tagged', () => {
    expect(parseLandingTagged('1')).toBe(true);
    for (const v of [null, undefined, '', '0', 'true', '1 ', 'yes']) expect(parseLandingTagged(v as string)).toBe(false);
  });

  it('builds the sign-up link with the page key and the tagged flag only', () => {
    expect(signupHref('food_log')).toBe('/register?lp=food_log');
    expect(signupHref('new_year', true)).toBe('/register?lp=new_year&lpt=1');
  });
});

describe('sign-up handoff note (sessionStorage)', () => {
  it('is not written without marketing consent', () => {
    const storage = fakeStorage();
    expect(writeSignupHandoff('food_log', { marketingConsent: false, storage, now: NOW })).toBe(false);
    expect(storage.data.size).toBe(0);
  });

  it('holds only the page key and the time', () => {
    const storage = fakeStorage();
    expect(writeSignupHandoff('food_log', { marketingConsent: true, storage, now: NOW })).toBe(true);
    expect(JSON.parse(storage.data.get(SIGNUP_HANDOFF_KEY)!)).toEqual({ page: 'food_log', at: NOW });
  });

  it('is read once: the second read (a reload) gets nothing', () => {
    const storage = fakeStorage();
    writeSignupHandoff('new_year', { marketingConsent: true, storage, now: NOW });
    expect(takeSignupHandoff({ storage, now: NOW + 5_000 })).toBe('new_year');
    expect(storage.data.has(SIGNUP_HANDOFF_KEY)).toBe(false);
    expect(takeSignupHandoff({ storage, now: NOW + 6_000 })).toBeNull();
  });

  it('ignores and removes a stale, future-dated, malformed or unknown note', () => {
    const cases = [
      JSON.stringify({ page: 'food_log', at: NOW - SIGNUP_HANDOFF_MAX_AGE_MS - 1 }),
      JSON.stringify({ page: 'food_log', at: NOW + 10 * 60_000 }),
      JSON.stringify({ page: 'somewhere_else', at: NOW }),
      JSON.stringify({ page: 'food_log' }),
      '{not json',
    ];
    for (const raw of cases) {
      const storage = fakeStorage({ [SIGNUP_HANDOFF_KEY]: raw });
      expect(takeSignupHandoff({ storage, now: NOW })).toBeNull();
      expect(storage.data.has(SIGNUP_HANDOFF_KEY)).toBe(false);
    }
  });

  it('accepts a note right at the age limit', () => {
    const storage = fakeStorage({ [SIGNUP_HANDOFF_KEY]: JSON.stringify({ page: 'workouts', at: NOW - SIGNUP_HANDOFF_MAX_AGE_MS }) });
    expect(takeSignupHandoff({ storage, now: NOW })).toBe('workouts');
  });

  it('survives blocked or missing storage', () => {
    expect(writeSignupHandoff('food_log', { marketingConsent: true, storage: throwing, now: NOW })).toBe(false);
    expect(takeSignupHandoff({ storage: throwing, now: NOW })).toBeNull();
    expect(takeSignupHandoff({ storage: null, now: NOW })).toBeNull();
    expect(() => clearSignupHandoff(throwing)).not.toThrow();
  });
});

describe('"Text it to my phone"', () => {
  it('opens Messages with no recipient and the link in the body', () => {
    const href = textMeLinkHref('https://apps.apple.com/app/id6811432467');
    expect(href.startsWith('sms:?&body=')).toBe(true);
    expect(decodeURIComponent(href.slice('sms:?&body='.length))).toBe('Get FitCircle: https://apps.apple.com/app/id6811432467');
  });

  it('is offered on a Mac only (not an iPad that says Mac, not Windows or phones)', () => {
    const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';
    expect(isMacDesktop(MAC, 0)).toBe(true);
    expect(isMacDesktop(MAC, 5)).toBe(false); // iPadOS reports a Mac UA with touch points
    expect(isMacDesktop('Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0', 0)).toBe(false);
    expect(isMacDesktop('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Safari/604.1', 5)).toBe(false);
    expect(isMacDesktop('', 0)).toBe(false);
    expect(isMacDesktop(null, 0)).toBe(false);
  });
});
