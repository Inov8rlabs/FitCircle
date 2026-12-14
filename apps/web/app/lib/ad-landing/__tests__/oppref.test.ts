import { describe, expect, it } from 'vitest';

import {
  OPPREF_COOKIE,
  OPPREF_MAX_AGE_SECONDS,
  applyMarketingConsent,
  captureOppref,
  clearStoredOppref,
  readOpprefFromSearch,
  readStoredOppref,
  storeOppref,
} from '../oppref';

/** Records cookie writes; `cookie` reads back name=value pairs like a browser would. */
function fakeDoc(initial: Record<string, string> = {}) {
  const jar = new Map(Object.entries(initial));
  const writes: string[] = [];
  return {
    writes,
    get cookie() {
      return [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
    },
    set cookie(raw: string) {
      writes.push(raw);
      const [pair, ...attrs] = raw.split(';');
      const [name, value] = [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)];
      if (attrs.some((a) => a.trim() === 'max-age=0')) jar.delete(name);
      else jar.set(name, value);
    },
  };
}

describe('readOpprefFromSearch', () => {
  it('reads the click id ChatGPT ads append to the landing URL', () => {
    expect(readOpprefFromSearch('?oppref=gAAAAAb123')).toBe('gAAAAAb123');
    expect(readOpprefFromSearch('?utm_source=chatgpt&oppref=gAAAAAb123-x_y.z~')).toBe('gAAAAAb123-x_y.z~');
    expect(readOpprefFromSearch(new URLSearchParams({ oppref: 'abc' }))).toBe('abc');
  });

  it('ignores a missing, empty, malformed or oversized value', () => {
    expect(readOpprefFromSearch('')).toBeNull();
    expect(readOpprefFromSearch('?oppref=')).toBeNull();
    expect(readOpprefFromSearch('?oppref=%3Cscript%3E')).toBeNull();
    expect(readOpprefFromSearch('?oppref=a%3Bdomain%3Devil.com')).toBeNull();
    expect(readOpprefFromSearch(`?oppref=${'a'.repeat(513)}`)).toBeNull();
  });
});

describe('oppref cookie', () => {
  it('stores it first-party for 7 days', () => {
    const doc = fakeDoc();
    expect(storeOppref('gAAAAAb123', doc, true)).toBe(true);
    expect(doc.writes[0]).toBe(`${OPPREF_COOKIE}=gAAAAAb123;max-age=${OPPREF_MAX_AGE_SECONDS};path=/;samesite=lax;secure`);
    expect(OPPREF_MAX_AGE_SECONDS).toBe(604800);
    expect(readStoredOppref(doc.cookie)).toBe('gAAAAAb123');
  });

  it('never writes an invalid value', () => {
    const doc = fakeDoc();
    expect(storeOppref('bad value;', doc, true)).toBe(false);
    expect(doc.writes).toEqual([]);
  });

  it('clears it', () => {
    const doc = fakeDoc({ [OPPREF_COOKIE]: 'abc' });
    clearStoredOppref(doc, true);
    expect(readStoredOppref(doc.cookie)).toBeNull();
  });
});

describe('captureOppref (consent)', () => {
  it('without marketing consent: keeps the id in memory only, writes nothing', () => {
    const doc = fakeDoc();
    const result = captureOppref({ search: '?oppref=abc', marketingConsent: false, doc, secure: true });
    expect(result).toEqual({ oppref: 'abc', fromUrl: true, stored: false });
    expect(doc.writes).toEqual([]);
  });

  it('without consent it does not read a stored id either', () => {
    const doc = fakeDoc({ [OPPREF_COOKIE]: 'old' });
    expect(captureOppref({ search: '', marketingConsent: false, doc }).oppref).toBeNull();
  });

  it('with marketing consent: stores the URL id (a new click replaces the old one)', () => {
    const doc = fakeDoc({ [OPPREF_COOKIE]: 'old' });
    const result = captureOppref({ search: '?oppref=new1', marketingConsent: true, doc, secure: true });
    expect(result).toEqual({ oppref: 'new1', fromUrl: true, stored: true });
    expect(readStoredOppref(doc.cookie)).toBe('new1');
  });

  it('with consent and no id in the URL: returns the stored one from an earlier click', () => {
    const doc = fakeDoc({ [OPPREF_COOKIE]: 'old' });
    expect(captureOppref({ search: '?utm_source=chatgpt', marketingConsent: true, doc })).toEqual({ oppref: 'old', fromUrl: false, stored: false });
  });

  it('withdrawing marketing consent deletes a stored id; granting leaves it', () => {
    const doc = fakeDoc({ [OPPREF_COOKIE]: 'abc' });
    applyMarketingConsent(true, doc);
    expect(readStoredOppref(doc.cookie)).toBe('abc');
    applyMarketingConsent(false, doc);
    expect(readStoredOppref(doc.cookie)).toBeNull();
  });
});
