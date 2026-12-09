import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { FakeSupabase } from '../../../../../__tests__/helpers/fake-supabase';
import { WorkoutReminderService, decideWorkoutReminder, inReminderWindow, type ReminderFacts } from '../reminders-service';
import { WorkoutSessionService } from '../sessions-service';
import { WorkoutShareService, buildWorkoutCard, shareBody } from '../share-service';

import { DAY_A, EX, PLAN, USER, exercise, finishInput, makeDb, seedPlan, set, uid } from './sessions-fixtures';

let db: FakeSupabase;
const isFeatureAllowed = vi.fn();
const emitSystemPost = vi.fn();
const notifySystemEvent = vi.fn();
const send = vi.fn();

vi.mock('@/lib/supabase-admin', () => ({ createAdminSupabase: () => db }));
vi.mock('@/lib/services/entitlement-service', () => ({
  EntitlementService: { isFeatureAllowed: (...a: unknown[]) => isFeatureAllowed(...a) },
}));
vi.mock('@/lib/services/exercise-service', () => ({ ExerciseService: { estimateCalories: () => 100 } }));
vi.mock('../sessions-side-effects', () => ({ afterWorkoutCompleted: vi.fn(), claimStreakForLog: vi.fn().mockResolvedValue(null) }));
vi.mock('@/lib/services/circle-chat-service', () => ({ CircleChatService: { emitSystemPost: (...a: unknown[]) => emitSystemPost(...a) } }));
vi.mock('@/lib/services/chat-notification-service', () => ({ ChatNotificationService: { notifySystemEvent: (...a: unknown[]) => notifySystemEvent(...a) } }));
vi.mock('@/lib/services/notification-orchestrator', () => ({ NotificationOrchestrator: { send: (...a: unknown[]) => send(...a) } }));


const sb = () => db as never;
const CS = uid('8001');
const CIRCLE = uid('6001');
const CIRCLE_2 = uid('6002');

beforeEach(() => {
  db = makeDb();
  vi.clearAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  isFeatureAllowed.mockResolvedValue(false);
  emitSystemPost.mockImplementation(async (p: { fitcircleId: string }) => ({ id: uid(`61${p.fitcircleId.slice(-2)}`) }));
  notifySystemEvent.mockResolvedValue([]);
  send.mockResolvedValue({ sent: true });
});

async function finishedSession(endedAt = new Date().toISOString()) {
  seedPlan(db);
  const startedAt = new Date(Date.parse(endedAt) - 45 * 60_000).toISOString();
  return WorkoutSessionService.finish(
    USER,
    CS,
    finishInput([exercise(EX.bench, [set(8, 70), set(8, 70)]), exercise(EX.squat, [set(5, 100)], { position: 1 })], { mode: 'plan', planDayId: DAY_A, startedAt, endedAt }),
    { timezone: 'UTC' },
    sb()
  );
}

describe('share to circle', () => {
  it('card: sets hidden by default; working sets only when included', async () => {
    const { session, summary } = await finishedSession();
    const card = buildWorkoutCard(session, summary!, false);
    expect(card).toMatchObject({ title: 'Push', exercise_count: 2, set_count: 3, sets_visible: false, exercises: null, muscles: ['chest', 'front_delts', 'quads', 'triceps', 'glutes'] });
    const open = buildWorkoutCard(session, summary!, true);
    expect(open.exercises).toEqual([
      { name: 'Barbell Bench Press', sets: [{ reps: 8, weight_kg: 70 }, { reps: 8, weight_kg: 70 }] },
      { name: 'Barbell Back Squat', sets: [{ reps: 5, weight_kg: 100 }] },
    ]);
    expect(shareBody('Anki', null)).toBe('Anki finished a workout');
  });

  it('upgrades the session’s own workout_done post, inserts elsewhere, skips non-member circles', async () => {
    const { session } = await finishedSession();
    db.seed('fitcircle_members', [
      { fitcircle_id: CIRCLE, user_id: USER, status: 'active' },
      { fitcircle_id: CIRCLE_2, user_id: USER, status: 'active' },
    ]);
    db.seed('circle_messages', [
      { id: uid('6101'), fitcircle_id: CIRCLE, system_event_type: 'workout_done', system_event_ref: session.id, deleted_at: null, system_payload: { render_hint: 'text', actors: [{ id: USER }] } },
    ]);
    const res = await WorkoutShareService.share(USER, CS, { circleIds: [CIRCLE, CIRCLE_2, uid('6003')], includeSets: false }, sb());

    expect(res.shared).toEqual([
      { circle_id: CIRCLE, message_id: uid('6101') },
      { circle_id: CIRCLE_2, message_id: expect.any(String) },
    ]);
    expect(res.skipped).toEqual([{ circle_id: uid('6003'), reason: 'not_member' }]);
    const updated = db.getRows('circle_messages')[0];
    expect(updated.system_payload).toMatchObject({ render_hint: 'workout_card', actors: [{ id: USER }], workout: { title: 'Push', sets_visible: false } });
    expect(emitSystemPost).toHaveBeenCalledTimes(1);
    expect(emitSystemPost.mock.calls[0][0]).toMatchObject({ fitcircleId: CIRCLE_2, eventType: 'workout_done', renderHint: 'workout_card', body: 'Anki finished Push', refId: session.id, actorUserIds: [USER] });
    // A chat push for the inserted post only (recent session).
    expect(notifySystemEvent).toHaveBeenCalledTimes(1);
    expect(notifySystemEvent.mock.calls[0][0]).toHaveLength(1);
  });

  it('a bundled post is left alone (a member post is inserted instead)', async () => {
    const { session } = await finishedSession();
    db.seed('fitcircle_members', [{ fitcircle_id: CIRCLE, user_id: USER, status: 'active' }]);
    db.seed('circle_messages', [
      { id: uid('6101'), fitcircle_id: CIRCLE, system_event_type: 'workout_done', system_event_ref: session.id, deleted_at: null, system_payload: { actors: [{ id: USER }, { id: uid('42') }], bundle_of_ref_ids: [session.id, uid('43')] } },
    ]);
    await WorkoutShareService.share(USER, CS, { circleIds: [CIRCLE], includeSets: true }, sb());
    expect(db.getRows('circle_messages')[0].system_payload.workout).toBeUndefined();
    expect(emitSystemPost).toHaveBeenCalledTimes(1);
  });

  it('404 for an unknown session', async () => {
    await expect(WorkoutShareService.share(USER, uid('8999'), { circleIds: [CIRCLE], includeSets: false }, sb())).rejects.toMatchObject({ status: 404 });
  });
});

describe('training-day reminder', () => {
  const base: ReminderFacts = {
    localDate: '2026-12-09', // Wednesday
    isoWeekday: 3,
    minutesNow: 18 * 60 + 30,
    preferredTime: '18:30:00',
    plan: { schedule_mode: 'rotation', skipped_on: null },
    day: { id: DAY_A, name: 'Push' },
    scheduleMode: 'rotation',
    daysPerWeek: 3,
    trainedToday: false,
    inProgress: false,
    sessionsThisWeek: 1,
    trainedYesterday: false,
  };

  it('15-minute window, wrapping past midnight', () => {
    expect(inReminderWindow(18 * 60 + 30, '18:30')).toBe(true);
    expect(inReminderWindow(18 * 60 + 44, '18:30')).toBe(true);
    expect(inReminderWindow(18 * 60 + 45, '18:30')).toBe(false);
    expect(inReminderWindow(18 * 60 + 29, '18:30')).toBe(false);
    expect(inReminderWindow(5, '23:55')).toBe(true);
  });

  it('decision table (§11.7)', () => {
    expect(decideWorkoutReminder(base)).toEqual({ send: true });
    expect(decideWorkoutReminder({ ...base, minutesNow: 600 })).toEqual({ send: false, skip: 'outside_window' });
    expect(decideWorkoutReminder({ ...base, plan: null })).toEqual({ send: false, skip: 'no_plan' });
    expect(decideWorkoutReminder({ ...base, plan: { schedule_mode: 'rotation', skipped_on: '2026-12-09' } })).toEqual({ send: false, skip: 'skipped_today' });
    expect(decideWorkoutReminder({ ...base, trainedToday: true })).toEqual({ send: false, skip: 'trained_today' });
    expect(decideWorkoutReminder({ ...base, inProgress: true })).toEqual({ send: false, skip: 'in_progress' });
    expect(decideWorkoutReminder({ ...base, sessionsThisWeek: 3 })).toEqual({ send: false, skip: 'week_done' });
    // Trained yesterday, 2 remaining, 5 days left → not urgent (a rest day is fine).
    expect(decideWorkoutReminder({ ...base, trainedYesterday: true })).toEqual({ send: false, skip: 'not_urgent' });
    // Saturday with 2 remaining and 2 days left → send even after training yesterday.
    expect(decideWorkoutReminder({ ...base, isoWeekday: 6, trainedYesterday: true })).toEqual({ send: true });
    // Fixed mode: only on a plan day.
    expect(decideWorkoutReminder({ ...base, scheduleMode: 'fixed', day: null })).toEqual({ send: false, skip: 'rest_day' });
    expect(decideWorkoutReminder({ ...base, scheduleMode: 'fixed', trainedYesterday: true })).toEqual({ send: true });
  });

  it('run(): sends once in the window with day name + estimate + dedupe key', async () => {
    seedPlan(db);
    db.seed('training_profiles', [{ user_id: USER, reminders_enabled: true, preferred_time: '18:30:00', timezone: 'UTC', days_per_week: 3 }]);
    const summary = await WorkoutReminderService.run({ now: new Date('2026-12-09T18:31:00Z') }, sb());
    expect(summary).toMatchObject({ candidates: 1, due: 1, sent: 1 });
    expect(send).toHaveBeenCalledWith(USER, 'workout_reminder', expect.objectContaining({ dayName: 'Push', minutes: 10, dedupeKey: 'workout_reminder:2026-12-09', deepLink: 'workouts/today', planDayId: DAY_A }));

    send.mockClear();
    db.seed('exercise_logs', [{ id: uid('7001'), user_id: USER, status: 'completed', is_deleted: false, has_exercise_log: true, exercise_date: '2026-12-09' }]);
    const again = await WorkoutReminderService.run({ now: new Date('2026-12-09T18:31:00Z') }, sb());
    expect(again.skipped).toEqual({ trained_today: 1 });
    expect(send).not.toHaveBeenCalled();
    expect(db.getRows('workout_plans')[0].id).toBe(PLAN);
  });

  it('weekly(): recap push only with ≥ 1 session that week', async () => {
    db.seed('training_profiles', [{ user_id: USER, timezone: 'UTC', completed_at: '2026-11-01T00:00:00Z', days_per_week: 3 }]);
    const sunday = new Date('2026-12-13T17:20:00Z');
    const none = await WorkoutReminderService.weekly({ now: sunday }, sb());
    expect(none.skipped).toEqual({ no_sessions: 1 });
    db.seed('exercise_logs', [{ id: uid('7001'), user_id: USER, status: 'completed', is_deleted: false, has_exercise_log: true, exercise_date: '2026-12-09' }]);
    await WorkoutReminderService.weekly({ now: sunday }, sb());
    expect(send).toHaveBeenCalledWith(USER, 'workout_recap', expect.objectContaining({ done: 1, week: '2026-12-07', dedupeKey: 'workout_recap:2026-12-07' }));
    // Recap cached for the (complete) week.
    expect(db.getRows('workout_weekly_recaps')).toHaveLength(0); // week not over before Sunday ends
    send.mockClear();
    await WorkoutReminderService.weekly({ now: new Date('2026-12-13T12:00:00Z') }, sb());
    expect(send).not.toHaveBeenCalled(); // not Sunday 17:xx
  });
});
