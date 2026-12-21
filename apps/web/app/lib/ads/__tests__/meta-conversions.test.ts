import { describe, expect, it } from 'vitest';

import {
  buildMetaCapiPayload,
  mapRevenueCatToMeta,
  META_EVENT,
  metaCapiConfig,
  metaUserEligibility,
} from '../meta/conversions';
import type { RevenueEvent } from '../metrics';

const NOW_MS = Date.parse('2026-12-20T12:00:00Z');

function rcEvent(overrides: Partial<RevenueEvent> = {}): RevenueEvent {
  return {
    id: 'rc-evt-1',
    user_id: '11111111-2222-3333-4444-555555555555',
    type: 'INITIAL_PURCHASE',
    store: 'APP_STORE',
    environment: 'PRODUCTION',
    event_timestamp: '2026-12-20T11:55:00Z',
    raw: {
      period_type: 'TRIAL',
      price: 0,
      currency: 'USD',
      product_id: 'com.fitcircle.pro.annual',
      transaction_id: '2000000999',
    },
    ...overrides,
  };
}

describe('Meta CAPI Conversions', () => {
  it('stays disabled unless META_CAPI_ENABLED=true with dataset and token', () => {
    expect(metaCapiConfig({})).toBeNull();
    expect(metaCapiConfig({ META_CAPI_ENABLED: 'true', META_DATASET_ID: '1794378301771271' })).toBeNull();
    expect(
      metaCapiConfig({
        META_CAPI_ENABLED: 'true',
        META_DATASET_ID: '1794378301771271',
        META_CAPI_ACCESS_TOKEN: 'tok_123',
        META_CAPI_TEST_EVENT_CODE: 'TEST1234',
      }),
    ).toEqual({
      datasetId: '1794378301771271',
      accessToken: 'tok_123',
      testEventCode: 'TEST1234',
    });
  });

  it('maps INITIAL_PURCHASE TRIAL to StartTrial with value 0 and transaction_id as eventId', () => {
    const res = mapRevenueCatToMeta(rcEvent());
    expect(res.send).toBe(true);
    if (!res.send) return;
    expect(res.conversion.name).toBe(META_EVENT.startTrial);
    expect(res.conversion.value).toBe(0);
    expect(res.conversion.currency).toBe('USD');
    expect(res.conversion.eventId).toBe('2000000999');
    expect(res.conversion.platform).toBe('ios');
  });

  it('maps trial conversion RENEWAL to Subscribe and ignores subsequent renewals', () => {
    const converted = mapRevenueCatToMeta(
      rcEvent({
        type: 'RENEWAL',
        raw: {
          period_type: 'NORMAL',
          is_trial_conversion: true,
          price: 29.99,
          currency: 'USD',
          product_id: 'com.fitcircle.pro.annual',
          transaction_id: '2000001001',
        },
      }),
    );
    expect(converted.send).toBe(true);
    if (converted.send) {
      expect(converted.conversion.name).toBe(META_EVENT.subscribe);
      expect(converted.conversion.value).toBe(29.99);
    }

    const laterRenewal = mapRevenueCatToMeta(
      rcEvent({
        type: 'RENEWAL',
        raw: {
          period_type: 'NORMAL',
          is_trial_conversion: false,
          price: 29.99,
          currency: 'USD',
          transaction_id: '2000001002',
        },
      }),
    );
    expect(laterRenewal).toEqual({ send: false, reason: 'not_a_conversion' });
  });

  it('excludes sandbox, test/admin users, UK users, and users without fb_anon_id', () => {
    expect(mapRevenueCatToMeta(rcEvent({ environment: 'SANDBOX' }))).toEqual({
      send: false,
      reason: 'sandbox',
    });

    expect(
      metaUserEligibility(
        { email: 'ani@inov8rlabs.com', isAdmin: true, fbAnonId: 'fb_anon_123456', platform: 'ios', country: 'US', mockAttribution: false },
        'ios',
      ),
    ).toEqual({ ok: false, reason: 'test_user' });

    expect(
      metaUserEligibility(
        { email: 'user@gmail.com', isAdmin: false, fbAnonId: 'fb_anon_123456', platform: 'ios', country: 'GBR', mockAttribution: false },
        'ios',
      ),
    ).toEqual({ ok: false, reason: 'uk_excluded' });

    expect(
      metaUserEligibility(
        { email: 'user@gmail.com', isAdmin: false, fbAnonId: null, platform: 'ios', country: 'US', mockAttribution: false },
        'ios',
      ),
    ).toEqual({ ok: false, reason: 'no_fb_anon_id' });
  });

  it('builds a valid Meta App CAPI payload with 16-element extinfo and zero PII/health data', () => {
    const res = mapRevenueCatToMeta(rcEvent());
    expect(res.send).toBe(true);
    if (!res.send) return;
    const built = buildMetaCapiPayload(res.conversion, 'fb_anon_987654321', 'ios', NOW_MS, 'TEST99');
    expect(built.ok).toBe(true);
    if (!built.ok) return;

    expect(built.payload.test_event_code).toBe('TEST99');
    const item = built.payload.data[0];
    expect(item.event_name).toBe('StartTrial');
    expect(item.event_id).toBe('2000000999');
    expect(item.action_source).toBe('app');
    expect(item.user_data).toEqual({ anon_id: 'fb_anon_987654321' });
    expect(item.app_data.extinfo).toHaveLength(16);
    expect(item.app_data.extinfo[0]).toBe('i2');
    expect(item.custom_data).toEqual({
      currency: 'USD',
      value: 0,
      content_type: 'subscription',
      content_id: 'com.fitcircle.pro.annual',
    });
  });
});
