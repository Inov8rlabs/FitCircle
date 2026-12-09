import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/supabase-admin', () => ({ createAdminSupabase: () => ({}) }));

import { libraryQuerySchema, substitutesQuerySchema, trainingProfileUpdateSchema } from '../../schemas';
import {
  buildCatalog,
  decodeCursor,
  encodeCursor,
  listLibrary,
  normalizeExerciseRow,
  resolveMedia,
  searchScore,
  substitutesFor,
  toExerciseDetail,
  toExerciseRef,
} from '../library-service';
import { writeDaysToBuild } from '../plans-build';
import { fieldsFromLoggedSets } from '../plans-service';
import {
  buildContext,
  experienceFromFitnessLevel,
  mergeProfile,
  normalizeEquipmentProfiles,
  prefillFrom,
  resolveTimeZone,
  toDto,
} from '../profile-service';

import { USER, bySlug, ctxFor, customExerciseRow, profileRow, seedCatalog } from './planning-fixtures';

const catalog = seedCatalog();
const q = (raw: Record<string, string>) => libraryQuerySchema.parse(raw);

afterEach(() => {
  delete process.env.EXERCISE_MEDIA_BASE_URL;
});

describe('library list (§3.3)', () => {
  it('defaults to core exercises ordered by sort_rank; customs first', () => {
    const custom = normalizeExerciseRow(customExerciseRow('Zercher Thing'));
    const res = listLibrary(catalog, [custom], q({ limit: '20' }), ctxFor());
    expect(res.items[0].id).toBe(custom.id);
    expect(res.items[0]).toMatchObject({ is_custom: true, movement_pattern: null, primary_muscle_groups: [] });
    expect(res.items.slice(1).every((i) => i.is_core)).toBe(true);
    expect(res.next_cursor).not.toBeNull();
  });

  it('pre-143 catalog (no core rows) does not come back empty by default', () => {
    const noCore = buildCatalog(catalog.rows.slice(0, 30).map((r) => ({ ...r, is_core: false })));
    expect(listLibrary(noCore, [], q({}), ctxFor()).items.length).toBe(30);
    expect(listLibrary(noCore, [], q({ core: '1' }), ctxFor()).items.length).toBe(0);
  });

  it('search: trigram + substring, exact name first, core=0 by default', () => {
    const res = listLibrary(catalog, [], q({ q: 'bench press', limit: '10' }), ctxFor());
    expect(res.items.length).toBeGreaterThan(0);
    expect(res.items.slice(0, 5).map((i) => i.slug)).toContain('barbell-bench-press');
    expect(searchScore({ name: 'Barbell Bench Press', aliases: [] }, 'xyzzy')).toBe(0);
    expect(searchScore({ name: 'Plank', aliases: [] }, 'plank')).toBeGreaterThan(searchScore({ name: 'Side Plank', aliases: [] }, 'plank'));
    // Typos still match through trigrams.
    expect(searchScore({ name: 'Romanian Deadlift', aliases: [] }, 'romanian deadlfit')).toBeGreaterThan(0);
  });

  it('aliases match', () => {
    const res = listLibrary(catalog, [], q({ q: 'Assisted pull-up machine' }), ctxFor());
    expect(res.items[0].slug).toBe('assisted-pull-up');
  });

  it('filters: muscle (primary), pattern, equipment ⊆ given, level, trackingType', () => {
    const chest = listLibrary(catalog, [], q({ muscle: 'chest', core: '0', limit: '100' }), ctxFor());
    expect(chest.items.every((i) => i.primary_muscle_groups.includes('chest'))).toBe(true);
    const db = listLibrary(catalog, [], q({ equipment: 'dumbbell', core: '0', limit: '100' }), ctxFor());
    expect(db.items.length).toBeGreaterThan(0);
    expect(db.items.every((i) => i.equipment_needed.every((e) => e === 'dumbbell' || e === 'bodyweight'))).toBe(true);
    const hinge = listLibrary(catalog, [], q({ pattern: 'hinge', level: 'beginner', trackingType: 'weight_reps' }), ctxFor());
    expect(hinge.items.every((i) => i.movement_pattern === 'hinge' && i.level === 'beginner' && i.tracking_type === 'weight_reps')).toBe(true);
  });

  it('available=1 → equipment ⊆ active profile and not contraindicated; flags on every item', () => {
    const ctx = ctxFor({ equipment: ['band', 'bodyweight'], limitations: ['wrist'] });
    const all = listLibrary(catalog, [], q({ limit: '100' }), ctx);
    expect(all.items.some((i) => !i.available)).toBe(true);
    const push = all.items.find((i) => i.slug === 'push-up');
    if (push) expect(push).toMatchObject({ available: true, contraindicated: true });
    const avail = listLibrary(catalog, [], q({ available: '1', limit: '100' }), ctx);
    expect(avail.items.every((i) => i.available && !i.contraindicated)).toBe(true);
  });

  it('cursor pages without overlap', () => {
    const p1 = listLibrary(catalog, [], q({ limit: '5' }), ctxFor());
    const p2 = listLibrary(catalog, [], q({ limit: '5', cursor: p1.next_cursor! }), ctxFor());
    expect(new Set([...p1.items, ...p2.items].map((i) => i.id)).size).toBe(10);
    expect(decodeCursor(encodeCursor(50))).toBe(50);
    expect(decodeCursor('garbage')).toBe(0);
  });

  it('rejects unknown enum values', () => {
    expect(libraryQuerySchema.safeParse({ muscle: 'pecs' }).success).toBe(false);
  });
});

describe('media (§1.4)', () => {
  const stored = {
    provider: 'repdb' as const,
    background: 'transparent',
    still: { path: 'exercise-media/repdb/v1/x/still.webp', w: 600, h: 600 },
    animation: { path: 'exercise-media/repdb/v1/x/loop.webp', format: 'webp', w: 600, h: 600, duration_ms: 2400 },
    overlay: { front: { path: 'exercise-media/repdb/v1/x/muscles-front.webp' } },
    attribution: null,
  };

  it('null when the CDN env is unset (fail closed) or nothing is stored', () => {
    expect(resolveMedia(stored)).toBeNull();
    process.env.EXERCISE_MEDIA_BASE_URL = 'https://cdn.example.com/';
    expect(resolveMedia(null)).toBeNull();
  });

  it('builds absolute URLs from relative paths', () => {
    process.env.EXERCISE_MEDIA_BASE_URL = 'https://cdn.example.com/';
    expect(resolveMedia(stored)).toEqual({
      provider: 'repdb',
      background: 'transparent',
      still_url: 'https://cdn.example.com/exercise-media/repdb/v1/x/still.webp',
      still_width: 600,
      still_height: 600,
      animation_url: 'https://cdn.example.com/exercise-media/repdb/v1/x/loop.webp',
      animation_format: 'webp',
      animation_width: 600,
      animation_height: 600,
      animation_duration_ms: 2400,
      overlay_front_url: 'https://cdn.example.com/exercise-media/repdb/v1/x/muscles-front.webp',
      overlay_back_url: null,
      attribution: null,
    });
    const ref = toExerciseRef({ ...bySlug('plank'), media: stored });
    expect(ref).toMatchObject({ has_media: true, thumbnail_url: 'https://cdn.example.com/exercise-media/repdb/v1/x/still.webp' });
  });

  it('never follows absolute or traversal paths', () => {
    process.env.EXERCISE_MEDIA_BASE_URL = 'https://cdn.example.com';
    expect(resolveMedia({ still: { path: 'https://evil.example/x.webp' } })).toBeNull();
    expect(resolveMedia({ still: { path: '../secret.webp' } })).toBeNull();
  });
});

describe('detail + substitutes', () => {
  it('detail resolves variations to ExerciseRefs and has no media by default', () => {
    const row = { ...bySlug('push-up'), variations: { easier: ['knee-push-up', 'not-a-slug'], harder: [] } };
    const detail = toExerciseDetail(row, catalog);
    expect(detail.media).toBeNull();
    expect(detail.variations?.easier.map((v) => v.slug)).toEqual(['knee-push-up']);
    expect(detail.variations?.harder).toEqual([]);
    expect(toExerciseDetail({ ...row, variations: { easier: [], harder: [] } }, catalog).variations).toBeNull();
  });

  it('substitutes: same group first, never the exercise itself; contraindicated excluded by default', () => {
    const squat = bySlug('barbell-back-squat');
    const res = substitutesFor(squat, catalog, substitutesQuerySchema.parse({}), ctxFor());
    expect(res.items.length).toBeGreaterThan(0);
    expect(res.items.length).toBeLessThanOrEqual(8);
    expect(res.items.every((i) => i.id !== squat.id)).toBe(true);
    expect(res.items[0].rank_reason).toBe('same_group');
    const knee = substitutesFor(squat, catalog, substitutesQuerySchema.parse({ limit: '50' }), ctxFor({ limitations: ['knee'] }));
    expect(knee.items.every((i) => !i.contraindicated)).toBe(true);
    expect(knee.items.every((i) => !catalog.byId.get(i.id)!.contraindications.includes('knee'))).toBe(true);
  });

  it('pain reason never returns an exercise sharing all of its contraindications', () => {
    const bench = bySlug('barbell-bench-press'); // shoulder
    const res = substitutesFor(bench, catalog, substitutesQuerySchema.parse({ reason: 'pain', includeContraindicated: '1', limit: '50' }), ctxFor());
    for (const i of res.items) expect(catalog.byId.get(i.id)!.contraindications).not.toContain('shoulder');
  });
});

describe('training profile (§2, §3.1)', () => {
  const NOW = '2026-12-07T18:00:00.000Z';

  it('equipment profiles: always the 3 keys, bodyweight added, merge by key', () => {
    const merged = mergeProfile(
      USER,
      null,
      trainingProfileUpdateSchema.parse({ equipmentProfiles: [{ key: 'home', equipment: ['dumbbell', 'band'] }] }),
      NOW
    );
    expect(merged.equipment_profiles.map((p) => p.key)).toEqual(['gym', 'home', 'travel']);
    expect(merged.equipment_profiles[1].equipment).toEqual(['dumbbell', 'band', 'bodyweight']);
    expect(merged.equipment_profiles[2].equipment).toEqual(['band', 'bodyweight']);
    expect(normalizeEquipmentProfiles([{ key: 'nope', equipment: [] }]).length).toBe(3);
  });

  it('PAR-Q: needs_clearance when any yes; pregnant / bp meds add limitations', () => {
    const merged = mergeProfile(
      USER,
      profileRow({ limitations: ['knee'] }),
      trainingProfileUpdateSchema.parse({
        parq: {
          heartCondition: false,
          chestPain: false,
          dizziness: false,
          doctorLimited: false,
          boneJoint: false,
          bpMedication: true,
          pregnant: true,
        },
        clearanceAcknowledged: true,
      }),
      NOW
    );
    expect(merged.parq).toMatchObject({ needs_clearance: true, answered_at: NOW });
    expect(merged.parq!.answers.bp_medication).toBe(true);
    expect(merged.limitations).toEqual(['knee', 'pregnancy', 'hypertension_valsalva']);
    expect(merged.clearance_acknowledged_at).toBe(NOW);
  });

  it('context: needs_clearance → beginner rules; active equipment profile; tz fallbacks', () => {
    const ctx = buildContext(
      USER,
      profileRow({
        experience: 'advanced',
        active_equipment_profile: 'travel',
        parq: { answers: {} as never, needs_clearance: true, answered_at: NOW },
        timezone: null,
      }),
      { weight_unit_preference: 'lb', timezone: 'Europe/Berlin' },
      null
    );
    expect(ctx).toMatchObject({ experience: 'beginner', unit: 'lb', timezone: 'Europe/Berlin', needsClearance: true });
    expect(ctx.equipment).toEqual(['band', 'bodyweight']);
    expect(resolveTimeZone('Not/AZone', null, undefined)).toBe('America/New_York');
  });

  const parqAll = (over: Record<string, boolean>) => ({
    heartCondition: false,
    chestPain: false,
    dizziness: false,
    doctorLimited: false,
    boneJoint: false,
    bpMedication: false,
    pregnant: false,
    ...over,
  });

  it('PAR-Q-derived limitations survive a later limitations-only PUT (stored + context)', () => {
    const first = mergeProfile(USER, profileRow({ limitations: [] }), trainingProfileUpdateSchema.parse({ parq: parqAll({ pregnant: true }) }), NOW);
    expect(first.limitations).toEqual(['pregnancy']);
    const edited = mergeProfile(USER, first, trainingProfileUpdateSchema.parse({ limitations: ['knee'] }), NOW);
    expect(edited.limitations).toEqual(['knee', 'pregnancy']);
    // Even a row stored without them (older write) gets them in the planning context.
    const ctx = buildContext(USER, { ...edited, limitations: ['knee'] }, { weight_unit_preference: 'kg', timezone: 'UTC' }, null);
    expect(ctx.limitations).toEqual(['knee', 'pregnancy']);
  });

  it.each([['heartCondition'], ['chestPain'], ['dizziness'], ['bpMedication']])('PAR-Q %s → hypertension_valsalva (no heavy breath-holding lifts)', (key) => {
    const merged = mergeProfile(USER, profileRow({ limitations: [] }), trainingProfileUpdateSchema.parse({ parq: parqAll({ [key]: true }) }), NOW);
    expect(merged.limitations).toEqual(['hypertension_valsalva']);
    const ctx = buildContext(USER, merged, { weight_unit_preference: 'kg', timezone: 'UTC' }, null);
    expect(ctx.needsClearance).toBe(true);
    expect(ctx.limitations).toContain('hypertension_valsalva');
  });

  it('DTO: HH:MM time, owner sees PAR-Q answers', () => {
    const dto = toDto(profileRow({ preferred_time: '18:30:00' }), 'kg');
    expect(dto.preferred_time).toBe('18:30');
    expect(dto.unit).toBe('kg');
  });

  it('prefill from onboarding fitness level; unit; header timezone', () => {
    expect(prefillFrom({ fitness_level: 'athlete', weight_unit_preference: 'lb', timezone: 'UTC' }, 'America/Chicago')).toEqual({
      goal: null,
      experience: 'advanced',
      days_per_week: null,
      unit: 'lb',
      timezone: 'America/Chicago',
    });
    expect(experienceFromFitnessLevel('weird')).toBeNull();
  });
});

describe('PlanWrite defaults (§3.5, §6.1, §6.12)', () => {
  const rows = new Map([
    [bySlug('barbell-back-squat').id, bySlug('barbell-back-squat')],
    [bySlug('plank').id, bySlug('plank')],
    [bySlug('dumbbell-curl').id, bySlug('dumbbell-curl')],
    [bySlug('triceps-pushdown').id, bySlug('triceps-pushdown')],
    [bySlug('push-up').id, bySlug('push-up')],
  ]);
  const ex = (slug: string, extra: Record<string, unknown> = {}) => ({
    exerciseId: bySlug(slug).id,
    targetSets: 3,
    targetRir: 2,
    isMain: false,
    repMin: 8,
    repMax: 12,
    ...extra,
  });

  it('rule + rest defaults by exercise; beginner linear on mains; superset inner rest 15 s', () => {
    const [day] = writeDaysToBuild(
      [
        {
          name: 'Day',
          exercises: [
            ex('barbell-back-squat', { isMain: true, repMin: 5, repMax: 5 }),
            ex('plank', { repMin: null, repMax: null, targetSeconds: 30 }),
            ex('dumbbell-curl', { supersetGroup: 1 }),
            ex('triceps-pushdown', { supersetGroup: 1 }),
            ex('push-up'),
          ],
        },
      ] as never,
      rows,
      'beginner'
    );
    expect(day.exercises.map((e) => [e.progression_rule, e.rest_seconds])).toEqual([
      ['linear', 180],
      ['duration', 45],
      ['double', 15],
      ['double', 75],
      ['reps', 120],
    ]);
  });

  it('unknown exercise ids → 400 with the field path', () => {
    expect(() =>
      writeDaysToBuild([{ name: 'D', exercises: [ex('plank', { exerciseId: '99999999-9999-4999-8999-999999999999' })] }] as never, rows, null)
    ).toThrow(/not available/);
  });

  it('from history: rep range = [min, max] of logged reps; equal → [r, r + 2]; timed → shortest hold', () => {
    expect(fieldsFromLoggedSets({ tracking_type: 'weight_reps' }, [{ reps: 10 }, { reps: 8 }, { reps: 9 }])).toEqual({
      repMin: 8,
      repMax: 10,
      targetSeconds: null,
    });
    expect(fieldsFromLoggedSets({ tracking_type: 'weight_reps' }, [{ reps: 5 }, { reps: 5 }])).toEqual({ repMin: 5, repMax: 7, targetSeconds: null });
    expect(fieldsFromLoggedSets({ tracking_type: 'duration' }, [{ duration_seconds: 40 }, { duration_seconds: 35 }])).toEqual({
      repMin: null,
      repMax: null,
      targetSeconds: 35,
    });
    expect(fieldsFromLoggedSets({ tracking_type: 'weight_reps' }, [{ reps: 0 }])).toBeNull();
  });
});
