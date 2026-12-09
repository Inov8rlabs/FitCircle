import { describe, expect, it } from 'vitest';

import { NOTIFICATION_TEMPLATES, REQUIRED_CLIENT_FEATURE, TYPE_SCREEN_MAP } from '@/lib/services/notification-orchestrator';
import { forDevice, parseClientFeatures, type PushNotification } from '@/lib/services/push-service';

describe('workout pushes only reach workouts@1 devices (§3.12.10)', () => {
  it('versioned capability tokens survive registration parsing', () => {
    expect(parseClientFeatures('chat_badge, workouts@1, workout_today@1, bad@x')).toEqual(['chat_badge', 'workouts@1', 'workout_today@1']);
  });

  it('forDevice skips devices without the required feature and strips the marker', () => {
    const n: PushNotification = { title: 'Training day', body: 'Push is ready.', requiredClientFeature: 'workouts@1' };
    expect(forDevice({ client_features: ['chat_badge'] }, n)).toBeNull();
    expect(forDevice({ client_features: null }, n)).toBeNull();
    expect(forDevice({ client_features: ['workouts@1'] }, n)).toEqual({ title: 'Training day', body: 'Push is ready.' });
    // Other pushes are unaffected.
    expect(forDevice({ client_features: [] }, { title: 'a', body: 'b' })).toEqual({ title: 'a', body: 'b' });
  });

  it('types, screens and copy (no emoji, no digits invented)', () => {
    expect(REQUIRED_CLIENT_FEATURE.workout_reminder).toBe('workouts@1');
    expect(REQUIRED_CLIENT_FEATURE.workout_recap).toBe('workouts@1');
    expect(TYPE_SCREEN_MAP.workout_reminder).toBe('exercise_log');
    expect(NOTIFICATION_TEMPLATES.workout_reminder({ dayName: 'Push', minutes: 45 })).toEqual({ title: 'Training day', body: 'Push is ready. About 45 minutes.', category: 'momentum' });
    expect(NOTIFICATION_TEMPLATES.workout_reminder({ dayName: 'Push' }).body).toBe('Push is ready.');
    expect(NOTIFICATION_TEMPLATES.workout_recap({ done: 2, planned: 3 })).toEqual({ title: 'Your training week is in', body: '2 of 3 sessions. See your recap.', category: 'momentum' });
    expect(NOTIFICATION_TEMPLATES.workout_recap({ done: 1 }).body).toBe('1 session this week. See your recap.');
  });
});
