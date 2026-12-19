import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  OPENAI_PIXEL_SRC,
  REGISTRATION_EVENT,
  STORE_TAP_EVENT,
  loadOpenAiPixel,
  measurePageView,
  measureRegistration,
  measureStoreTap,
  openAiPixelId,
  revokeOpenAiPixel,
  shouldLoadOpenAiPixel,
} from '../openai-pixel';

type W = Window & { oaiq?: ((...a: unknown[]) => void) & { q?: ArrayLike<unknown>[] } };

const pixelScripts = () => document.querySelectorAll(`script[src="${OPENAI_PIXEL_SRC}"]`);
const queued = () => ((window as W).oaiq?.q ?? []).map((args) => Array.from(args));

beforeEach(() => {
  delete (window as W).oaiq;
  pixelScripts().forEach((s) => s.remove());
});
afterEach(() => vi.unstubAllEnvs());

describe('pixel id (NEXT_PUBLIC_OPENAI_ADS_PIXEL_ID)', () => {
  it('is off when the env var is unset or blank', () => {
    vi.stubEnv('NEXT_PUBLIC_OPENAI_ADS_PIXEL_ID', '');
    expect(openAiPixelId()).toBeNull();
    expect(openAiPixelId(undefined)).toBeNull();
    expect(openAiPixelId('   ')).toBeNull();
  });

  it('reads the env var', () => {
    vi.stubEnv('NEXT_PUBLIC_OPENAI_ADS_PIXEL_ID', 'px_abc123');
    expect(openAiPixelId()).toBe('px_abc123');
  });

  it('rejects anything that is not a plain id', () => {
    expect(openAiPixelId('abc"></script>')).toBeNull();
  });

  it('loads only with an id AND marketing consent', () => {
    expect(shouldLoadOpenAiPixel(null, true)).toBe(false);
    expect(shouldLoadOpenAiPixel('px_1', false)).toBe(false);
    expect(shouldLoadOpenAiPixel('px_1', true)).toBe(true);
  });
});

describe('loadOpenAiPixel', () => {
  it('adds the OpenAI SDK script once and queues consent + init', () => {
    expect(loadOpenAiPixel('px_1')).toBe(true);
    expect(loadOpenAiPixel('px_1')).toBe(true);
    expect(pixelScripts()).toHaveLength(1);
    expect((pixelScripts()[0] as HTMLScriptElement).async).toBe(true);
    expect(queued()).toEqual([
      ['consent', true],
      ['init', { pixelId: 'px_1' }],
      ['consent', true],
      ['init', { pixelId: 'px_1' }],
    ]);
  });

  it('refuses a malformed id', () => {
    expect(loadOpenAiPixel('bad id')).toBe(false);
    expect(pixelScripts()).toHaveLength(0);
  });

  it('page view, store tap and revoke are queued only once the pixel exists', () => {
    expect(measurePageView({ id: 'chatgpt_newyear', name: 'New Year landing' })).toBe(false);
    expect(measureStoreTap('evt-1')).toBe(false);
    revokeOpenAiPixel(); // no-op, no throw

    loadOpenAiPixel('px_1');
    measurePageView({ id: 'chatgpt_newyear', name: 'New Year landing' });
    measureStoreTap('evt-1');
    revokeOpenAiPixel();
    expect(queued().slice(2)).toEqual([
      ['measure', 'page_viewed', { type: 'contents', contents: [{ id: 'chatgpt_newyear', name: 'New Year landing', content_type: 'page' }] }],
      ['measure', STORE_TAP_EVENT, { type: 'customer_action' }, { event_id: 'evt-1' }],
      ['consent', false],
    ]);
    expect(STORE_TAP_EVENT).toBe('lead_created');
  });
});

describe('measureRegistration', () => {
  it('is a no-op until the pixel exists, then queues the standard registration_completed once', () => {
    expect(measureRegistration('evt-r')).toBe(false);
    loadOpenAiPixel('px_1');
    expect(measureRegistration('evt-r')).toBe(true);
    expect(queued().slice(2)).toEqual([['measure', 'registration_completed', { type: 'customer_action' }, { event_id: 'evt-r' }]]);
    expect(REGISTRATION_EVENT).toBe('registration_completed');
  });
});
