/**
 * FunnelConversionPixel on /start/done (docs/CONVERSION_SPRINT_SPEC.md §5.9): off until an event
 * name is configured, only with marketing consent, once per checkout session, and the call says
 * nothing about the person or the plan.
 */
import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { memoryStorage } from '@/components/nutrition/__tests__/conversion-test-kit';
import { OPENAI_PIXEL_SRC, openAiTrialEvent } from '@/lib/ad-landing/openai-pixel';
import { announceConsentChange } from '@/lib/analytics';
import { cookieConsent, pixelCalls, pixelScripts, resetPixel } from '@/start/__tests__/funnel-test-kit';

import { FunnelConversionPixel, funnelConversionMarkerKey } from '../FunnelConversionPixel';

const SESSION = 'cs_test_a1B2c3D4e5F6';
const scripts = () => pixelScripts(OPENAI_PIXEL_SRC).length;
const measures = () => pixelCalls().filter((c) => c[0] === 'measure');
let storage: ReturnType<typeof memoryStorage>;

beforeEach(() => {
  storage = memoryStorage();
  vi.stubGlobal('localStorage', storage);
  vi.stubEnv('NEXT_PUBLIC_OPENAI_ADS_PIXEL_ID', 'px_test');
  vi.stubEnv('NEXT_PUBLIC_OPENAI_TRIAL_EVENT', 'subscription_created');
  cookieConsent({ analytics: false, marketing: true });
  resetPixel(OPENAI_PIXEL_SRC);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  cookieConsent(null);
});

describe('the configured event name', () => {
  it('unset, blank or malformed is off', () => {
    for (const v of [undefined, null, '', '  ', 'Trial Started', '1trial', '<script>', 'a'.repeat(80)]) expect(openAiTrialEvent(v ?? '')).toBeNull();
    expect(openAiTrialEvent(' trial_started ')).toBe('trial_started');
  });
});

describe('<FunnelConversionPixel>', () => {
  it.each(['trial_started', 'active'])('%s: reports the configured event with an event id and nothing else', (state) => {
    render(<FunnelConversionPixel sessionId={SESSION} state={state} />);
    expect(scripts()).toBe(1);
    expect(measures()).toEqual([['measure', 'subscription_created', { type: 'customer_action' }, { event_id: expect.any(String) as string }]]);
    const everything = JSON.stringify([pixelCalls(), storage.dump()]);
    expect(everything).not.toMatch(/cs_test|a1B2c3|amount|annual|monthly|usd|@/i);
  });

  it.each(['processing', 'failed', 'none', null])('%s: no pixel, and the session stays unreported', (state) => {
    render(<FunnelConversionPixel sessionId={SESSION} state={state} />);
    expect(scripts()).toBe(0);
    expect(storage.dump()).toEqual({});
  });

  it.each([
    ['no event name', () => void vi.stubEnv('NEXT_PUBLIC_OPENAI_TRIAL_EVENT', '')],
    ['no marketing consent', () => cookieConsent({ analytics: true, marketing: false })],
    ['no cookie choice yet', () => cookieConsent(null)],
    ['no pixel id', () => void vi.stubEnv('NEXT_PUBLIC_OPENAI_ADS_PIXEL_ID', '')],
  ])('%s: the script is not requested and nothing is marked', (_why, arrange) => {
    arrange();
    render(<FunnelConversionPixel sessionId={SESSION} state="trial_started" />);
    expect(scripts()).toBe(0);
    expect(pixelCalls()).toEqual([]);
    expect(storage.dump()).toEqual({});
  });

  it('without a known session, or without storage, nothing is reported', () => {
    render(<FunnelConversionPixel sessionId={null} state="trial_started" />);
    storage.setItem.mockImplementation(() => {
      throw new Error('blocked');
    });
    render(<FunnelConversionPixel sessionId={SESSION} state="trial_started" />);
    expect(scripts()).toBe(0);
  });

  it('once per checkout session; another session is reported on its own', () => {
    const first = render(<FunnelConversionPixel sessionId={SESSION} state="trial_started" />);
    first.rerender(<FunnelConversionPixel sessionId={SESSION} state="active" />);
    first.unmount();
    render(<FunnelConversionPixel sessionId={SESSION} state="trial_started" />).unmount();
    expect(measures()).toHaveLength(1);
    render(<FunnelConversionPixel sessionId="cs_test_another12345" state="active" />);
    expect(measures()).toHaveLength(2);
    expect(funnelConversionMarkerKey(SESSION)).not.toBe(funnelConversionMarkerKey('cs_test_another12345'));
  });

  it('withdrawing marketing consent on the page stops the pixel', () => {
    render(<FunnelConversionPixel sessionId={SESSION} state="trial_started" />);
    act(() => announceConsentChange({ essential: true, analytics: false, marketing: false }));
    expect(pixelCalls().at(-1)).toEqual(['consent', false]);
  });
});
