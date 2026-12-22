/**
 * "Something changed" (docs/WORKOUTS_SPEC.md §8.10): reading the model's answer, comparing it with the
 * profile, the PUT body it becomes and the "what changed" list. Pure, no model.
 */
import { describe, expect, it } from 'vitest';

import { trainingProfileUpdateSchema } from '@/lib/workouts/schemas';
import { profileRow } from '@/lib/workouts/services/__tests__/planning-fixtures';
import { mergeProfile } from '@/lib/workouts/services/profile-service';

import {
  CHANGES_PROMPT,
  changesCall,
  describeChanges,
  isEmptyDelta,
  nearestSessionMinutes,
  normalizeDelta,
  parseChangesOutput,
  profileDeltaSchema,
  profileSummary,
  profileUpdateFrom,
  readProfilePart,
} from '../profile-changes';

const home = () => profileRow({ active_equipment_profile: 'home' });
const answer = (o: Record<string, unknown>) =>
  JSON.stringify({ location: null, equipment_only: null, equipment_add: [], equipment_remove: [], days_per_week: null, session_minutes: null, goal: null, limitations_add: [], ...o });
const delta = (text: string) => {
  const parsed = parseChangesOutput(text);
  if (!parsed.ok) throw new Error('did not parse');
  return parsed.delta;
};

describe('parseChangesOutput', () => {
  it('an all-empty answer is an empty change, not a failure', () => {
    expect(parseChangesOutput(answer({}))).toEqual({ ok: true, delta: {} });
    expect(isEmptyDelta(delta(answer({})))).toBe(true);
  });

  it('reads every field, inside a code fence too', () => {
    const text = '```json\n' + answer({ location: 'gym', equipment_add: ['kettlebell'], days_per_week: 4, session_minutes: 60, goal: 'get_stronger', limitations_add: ['knee'] }) + '\n```';
    expect(delta(text)).toEqual({ location: 'gym', equipment_add: ['kettlebell'], days_per_week: 4, session_minutes: 60, goal: 'get_stronger', limitations_add: ['knee'] });
  });

  it('drops what the app does not know instead of guessing', () => {
    const d = delta(
      answer({
        location: 'office',
        equipment_add: ['kettlebell', 'trx', 'bodyweight', 'other', 'kettlebell', 7],
        equipment_remove: ['kettlebell', 'bench'],
        days_per_week: 9,
        session_minutes: 500,
        goal: 'lose_weight',
        limitations_add: ['elbow', 'knee'],
      })
    );
    // kettlebell is in both lists: adding wins, so it is not removed.
    expect(d).toEqual({ equipment_add: ['kettlebell'], equipment_remove: ['bench'], limitations_add: ['knee'] });
  });

  it('snaps a session length to one the profile accepts', () => {
    expect(delta(answer({ session_minutes: 40 })).session_minutes).toBe(45);
    expect(delta(answer({ session_minutes: 25 })).session_minutes).toBe(30);
    expect(nearestSessionMinutes(120)).toBe(90);
    expect(delta(answer({ days_per_week: 3.6 })).days_per_week).toBe(4);
  });

  it('anything that is not a JSON object is a failure (never "nothing changed")', () => {
    for (const text of ['', 'Sure! I updated your profile.', '[]', '{"location": "gym"', 'null']) {
      expect(parseChangesOutput(text)).toEqual({ ok: false });
    }
  });

  it('an empty complete list means bodyweight only', () => {
    expect(delta(answer({ equipment_only: [] }))).toEqual({ equipment_only: [] });
  });
});

describe('normalizeDelta', () => {
  it('drops what the profile already says', () => {
    const row = home();
    expect(normalizeDelta(row, { location: 'home', equipment_add: ['dumbbell'], days_per_week: 3, session_minutes: 45, goal: 'build_muscle' })).toEqual({});
  });

  it('adding and removing are relative to the place the change is about', () => {
    const row = home(); // home: dumbbell, bench, band
    expect(normalizeDelta(row, { equipment_add: ['dumbbell', 'kettlebell'], equipment_remove: ['bench', 'barbell'] })).toEqual({
      equipment_add: ['kettlebell'],
      equipment_remove: ['bench'],
    });
    // Moving to the gym: the gym list already has a barbell, so only the move is left.
    expect(normalizeDelta(row, { location: 'gym', equipment_add: ['barbell'] })).toEqual({ location: 'gym' });
  });

  it('a complete list replaces, in catalog order, and wins over add / remove', () => {
    const row = home();
    expect(normalizeDelta(row, { location: 'gym', equipment_only: ['machine', 'dumbbell'], equipment_add: ['barbell'] })).toEqual({
      location: 'gym',
      equipment_only: ['dumbbell', 'machine'],
    });
    expect(normalizeDelta(row, { equipment_only: ['band', 'bench', 'dumbbell'] })).toEqual({});
  });

  it('a limitation the profile has (stored or from the health questions) is not added again', () => {
    const row = profileRow({
      limitations: ['knee'],
      parq: { answers: { heart_condition: false, chest_pain: false, dizziness: false, doctor_limited: false, bone_joint: false, bp_medication: true, pregnant: false }, needs_clearance: true, answered_at: '2026-12-01T00:00:00Z' },
    });
    expect(normalizeDelta(row, { limitations_add: ['knee', 'hypertension_valsalva', 'shoulder'] })).toEqual({ limitations_add: ['shoulder'] });
  });

  it('is stable: normalising twice changes nothing', () => {
    const row = home();
    const once = normalizeDelta(row, { location: 'gym', equipment_remove: ['smith'], days_per_week: 5, limitations_add: ['wrist'] });
    expect(normalizeDelta(row, once)).toEqual(once);
    expect(profileDeltaSchema.safeParse(once).success).toBe(true);
  });
});

describe('profileUpdateFrom', () => {
  it('is a valid PUT /workouts/profile body and merges to the expected profile', () => {
    const row = home();
    const d = normalizeDelta(row, { location: 'gym', equipment_remove: ['smith', 'cable'], days_per_week: 4, session_minutes: 60, goal: 'get_stronger', limitations_add: ['knee'] });
    const update = profileUpdateFrom(row, d);
    expect(trainingProfileUpdateSchema.safeParse(update).success).toBe(true);
    const merged = mergeProfile(row.user_id, row, update, '2026-12-22T00:00:00Z');
    expect(merged).toMatchObject({ active_equipment_profile: 'gym', days_per_week: 4, session_minutes: 60, goal: 'get_stronger', limitations: ['knee'] });
    const gym = merged.equipment_profiles.find((p) => p.key === 'gym')!.equipment;
    expect(gym).not.toContain('smith');
    expect(gym).not.toContain('cable');
    expect(gym).toEqual(expect.arrayContaining(['barbell', 'dumbbell', 'bodyweight']));
    // The place they left is untouched.
    expect(merged.equipment_profiles.find((p) => p.key === 'home')!.equipment).toEqual(row.equipment_profiles.find((p) => p.key === 'home')!.equipment);
  });

  it('keeps the limitations the person already stored', () => {
    const row = profileRow({ limitations: ['shoulder'] });
    expect(profileUpdateFrom(row, { limitations_add: ['knee'] }).limitations).toEqual(['shoulder', 'knee']);
  });

  it('a fixed schedule gets one weekday per training day when the day count changes', () => {
    const row = profileRow({ schedule_mode: 'fixed', weekdays: [1, 3, 5] });
    const update = profileUpdateFrom(row, { days_per_week: 4 });
    expect(update).toEqual({ daysPerWeek: 4, weekdays: [1, 2, 4, 5] });
    const merged = mergeProfile(row.user_id, row, update, '2026-12-22T00:00:00Z');
    expect(merged.weekdays).toHaveLength(merged.days_per_week!);
    // A rotation schedule has no weekdays to keep in step.
    expect(profileUpdateFrom(profileRow(), { days_per_week: 4 })).toEqual({ daysPerWeek: 4 });
  });

  it('an empty change is an empty body', () => {
    expect(profileUpdateFrom(home(), {})).toEqual({});
  });
});

describe('describeChanges', () => {
  it('says each change the way a person would', () => {
    const row = home();
    const d = normalizeDelta(row, { location: 'gym', equipment_remove: ['smith'], days_per_week: 4, session_minutes: 60, goal: 'get_stronger', limitations_add: ['knee', 'lower_back'] });
    expect(describeChanges(row, d)).toEqual([
      { key: 'location', title: 'Where you train', detail: 'Home → Gym' },
      { key: 'equipment', title: 'Gym equipment', detail: 'Removed Smith machine' },
      { key: 'days_per_week', title: 'Days per week', detail: '3 → 4' },
      { key: 'session_minutes', title: 'Session length', detail: '45 → 60 minutes' },
      { key: 'goal', title: 'Goal', detail: 'Build muscle → Get stronger' },
      { key: 'limitations', title: 'Taking care with', detail: 'Lower back, Knee' },
    ]);
  });

  it('equipment: added and removed, a complete list, bodyweight only, and new weekdays', () => {
    const row = home();
    expect(describeChanges(row, { equipment_add: ['kettlebell', 'pull_up_bar'], equipment_remove: ['bench'] })[0]).toEqual({
      key: 'equipment',
      title: 'Home equipment',
      detail: 'Added Kettlebell, Pull-up bar. Removed Bench',
    });
    expect(describeChanges(row, { equipment_only: ['dumbbell', 'machine'] })[0].detail).toBe('Now Dumbbells, Machine');
    expect(describeChanges(row, { equipment_only: [] })[0].detail).toBe('Now bodyweight only');
    const fixed = profileRow({ schedule_mode: 'fixed', weekdays: [1, 3, 5] });
    expect(describeChanges(fixed, { days_per_week: 2 })).toEqual([
      { key: 'days_per_week', title: 'Days per week', detail: '3 → 2' },
      { key: 'weekdays', title: 'Training days', detail: 'Mon, Thu' },
    ]);
  });

  it('an empty change has nothing to say', () => {
    expect(describeChanges(home(), {})).toEqual([]);
  });
});

describe('the model call', () => {
  it('shows the profile, keeps the message as data, and uses the fast model without thinking', () => {
    const call = changesCall('  I joined a gym  ', home());
    expect(call.thinking).toBe(false);
    expect(call.messages).toEqual([{ role: 'user', content: 'MESSAGE: """I joined a gym"""' }]);
    const system = call.system.map((m) => m.content).join('\n');
    expect(system).toContain(CHANGES_PROMPT);
    expect(system).toContain('- trains at: home (equipment: dumbbell, bench, band)');
    expect(system).toContain('- also saved: gym (equipment: barbell,');
    expect(system).toContain('- days per week: 3');
    expect(system).toContain('- limitations: none');
  });

  it('without health consent on record the limitations line is left out', () => {
    const row = profileRow({ limitations: ['knee'] });
    expect(profileSummary(row)).toContain('- limitations: knee');
    expect(profileSummary(row, { health: false })).not.toContain('limitations');
    expect(profileSummary(row, { health: false })).not.toContain('knee');
  });

  it('the prompt never offers removing a limitation, bodyweight or "other"', () => {
    expect(CHANGES_PROMPT).toContain('Never remove a limitation');
    const keys = CHANGES_PROMPT.split('Equipment keys: ')[1].split('.')[0];
    expect(keys).not.toContain('bodyweight');
    expect(keys).not.toContain('other');
    expect(CHANGES_PROMPT).not.toContain('limitations_remove');
  });
});

describe('readProfilePart', () => {
  it('null without a profile part; the part when it parses; throws when it does not', () => {
    expect(readProfilePart({ plan: {} })).toBeNull();
    expect(readProfilePart(null)).toBeNull();
    const part = { delta: { location: 'gym' }, changes: [{ key: 'location', title: 'Where you train', detail: 'Home → Gym' }] };
    expect(readProfilePart({ plan: {}, profile: part })).toEqual(part);
    expect(() => readProfilePart({ plan: {}, profile: { delta: { location: 'moon' } } })).toThrow();
    expect(() => readProfilePart({ plan: {}, profile: { delta: { limitations_remove: ['knee'] } } })).toThrow();
    expect(() => readProfilePart({ plan: {}, profile: {} })).toThrow();
  });
});
