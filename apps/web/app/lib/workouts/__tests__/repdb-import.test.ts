/**
 * RepDB import helpers (scripts/exercise-library/repdb-mapping.mjs, docs/WORKOUTS_SPEC.md §17 2026-12-11).
 * Taxonomy mapping, content shaping, media shape, SQL guards and the hand-review tables.
 *
 * LICENCE: every fixture string below is made up for this test. No RepDB text is used here.
 */
import { describe, expect, it } from 'vitest';

import { ENUMS, MAX_CONTENT_CHARS } from '../../../../../../scripts/exercise-library/library.mjs';
import {
  MATCH,
  NEW_OVERRIDES,
  RELINK,
  SKIP_DUPLICATE,
  SKIP_OTHER,
  UNLINK,
} from '../../../../../../scripts/exercise-library/repdb-curation.mjs';
import {
  EQUIPMENT_MAP,
  KNOWN_GROUPS,
  MUSCLE_MAP,
  buildMedia,
  contentOk,
  deriveTaxonomy,
  finalizeLoad,
  fitItem,
  insertRowSql,
  mapEquipment,
  mapMuscles,
  mediaClearSql,
  mediaUpdateSql,
  nameKey,
  pickStill,
  shapeContent,
  slugify,
  styleName,
  validateImportedContent,
  validateRow,
  variationsFromRelations,
  webpAnimationInfo,
} from '../../../../../../scripts/exercise-library/repdb-mapping.mjs';

const TOKEN = '0123456789abcdef';

/** A made-up RepDB-shaped record. */
function rec(over: Record<string, unknown> = {}) {
  return {
    id: 'made-up-move',
    name: 'Made Up Move',
    category: 'strength',
    force_type: 'push',
    mechanic: 'compound',
    difficulty: 'beginner',
    equipment: 'dumbbell',
    primary_muscles: ['pectoralis_major'],
    secondary_muscles: ['triceps_brachii', 'anterior_deltoid'],
    is_unilateral: false,
    ...over,
  };
}

function rowFrom(r: ReturnType<typeof rec>, slug = 'made-up-move') {
  const { fields } = deriveTaxonomy(r);
  const row = {
    slug, name: 'Made Up Move', aliases: [], legacy: false, ...fields,
    load_increment_kg: null, load_increment_lb: null, base_weight_kg: null, default_rep_ranges: null,
    is_core: false, sort_rank: 5000, content_reviewed: false, content_source: 'repdb', media: null,
  };
  return finalizeLoad(row, r);
}

describe('taxonomy tables', () => {
  it('map only to §1.1 keys', () => {
    for (const v of Object.values(MUSCLE_MAP)) if (v !== null) expect(ENUMS.muscle_group).toContain(v);
    for (const keys of Object.values(EQUIPMENT_MAP)) for (const k of keys) expect(ENUMS.equipment).toContain(k);
  });

  it('muscles: dedupes, keeps order, reports keyless and unknown values', () => {
    const r = mapMuscles(['gluteus_maximus', 'gluteus_medius', 'hip_flexors', 'quadriceps', 'not_a_muscle']);
    expect(r.muscles).toEqual(['glutes', 'quads']);
    expect(r.dropped).toEqual(['hip_flexors']);
    expect(r.unknown).toEqual(['not_a_muscle']);
  });

  it('equipment: null is bodyweight, extras merge in §1.1 order, bodyweight drops when anything else is needed', () => {
    expect(mapEquipment(null).equipment).toEqual(['bodyweight']);
    expect(mapEquipment('dumbbell', ['decline_bench']).equipment).toEqual(['dumbbell', 'bench']);
    expect(mapEquipment(null, ['flat_bench']).equipment).toEqual(['bench']);
    expect(mapEquipment('ez_bar').equipment).toEqual(['barbell']);
    expect(mapEquipment('leg_press').equipment).toEqual(['machine']);
    expect(mapEquipment('rings').equipment).toEqual(['other']);
    expect(mapEquipment('treadmill').equipment).toEqual(['cardio_machine']);
    const u = mapEquipment('hover_board');
    expect(u.equipment).toEqual(['other']);
    expect(u.unknown).toEqual(['hover_board']);
  });
});

describe('deriveTaxonomy', () => {
  it('a dumbbell press: horizontal push, weight_reps, chest', () => {
    const { fields, flags } = deriveTaxonomy(rec({ name: 'Made Up Floor Press' }));
    expect(fields).toMatchObject({
      movement_pattern: 'horizontal_push', tracking_type: 'weight_reps', primary_muscle_groups: ['chest'],
      secondary_muscle_groups: ['triceps', 'front_delts'], equipment_needed: ['dumbbell'], level: 'beginner',
      mechanic: 'compound', laterality: 'bilateral', substitution_group: 'horizontal_press_chest',
    });
    expect(flags).toEqual([]);
  });

  it('stretches are mobility / duration with no mechanic or group', () => {
    const { fields } = deriveTaxonomy(rec({ category: 'stretching', name: 'Made Up Reach', equipment: null, force_type: 'static' }));
    expect(fields).toMatchObject({ movement_pattern: 'mobility', tracking_type: 'duration', mechanic: null, substitution_group: null });
  });

  it('static holds are duration; a squat hold joins isometric_legs', () => {
    const { fields } = deriveTaxonomy(rec({ name: 'Made Up Squat Hold', equipment: null, force_type: 'static',
      primary_muscles: ['quadriceps', 'gluteus_maximus'], secondary_muscles: [] }));
    expect(fields).toMatchObject({ movement_pattern: 'squat', tracking_type: 'duration', substitution_group: 'isometric_legs' });
  });

  it('bodyweight / band / other equipment is reps_only; machines and free weights are weight_reps', () => {
    expect(deriveTaxonomy(rec({ name: 'Made Up Push-Up', equipment: null })).fields.tracking_type).toBe('reps_only');
    expect(deriveTaxonomy(rec({ name: 'Made Up Push-Up', equipment: 'rings' })).fields.tracking_type).toBe('reps_only');
    expect(deriveTaxonomy(rec({ name: 'Made Up Press', equipment: 'chest_press_machine' })).fields.tracking_type).toBe('weight_reps');
  });

  it('cardio machines track distance + duration', () => {
    const { fields } = deriveTaxonomy(rec({ category: 'cardio', name: 'Made Up Jog', equipment: 'treadmill', primary_muscles: ['quadriceps'] }));
    expect(fields).toMatchObject({ movement_pattern: 'conditioning', tracking_type: 'distance_duration', substitution_group: 'cardio' });
  });

  it('Olympic lifts: hinge (or vertical push for jerks) in olympic_lift with the library floor', () => {
    const pull = rowFrom(rec({ category: 'olympic', name: 'Made Up Hang Clean', equipment: 'barbell', force_type: 'pull',
      primary_muscles: ['gluteus_maximus', 'trapezius'] }), 'made-up-hang-clean');
    expect(pull.movement_pattern).toBe('hinge');
    expect(pull.substitution_group).toBe('olympic_lift');
    expect(pull.contraindications).toEqual(['lower_back', 'wrist', 'pregnancy', 'hypertension_valsalva']);
    const jerk = rowFrom(rec({ category: 'olympic', name: 'Made Up Split Jerk', equipment: 'barbell' }), 'made-up-split-jerk');
    expect(jerk.movement_pattern).toBe('vertical_push');
    expect(jerk.contraindications).toContain('shoulder');
  });

  it('one-arm loads on two feet stay in the bilateral squat group', () => {
    const { fields } = deriveTaxonomy(rec({ name: 'One Arm Made Up Front Squat', equipment: 'kettlebell', is_unilateral: true,
      primary_muscles: ['quadriceps'] }));
    expect(fields.laterality).toBe('unilateral');
    expect(fields.substitution_group).toBe('squat_bilateral');
  });

  it('falls back to a secondary muscle when every primary has no key, and flags it', () => {
    const { fields, flags } = deriveTaxonomy(rec({ category: 'stretching', name: 'Made Up Opener', equipment: null,
      primary_muscles: ['hip_flexors'], secondary_muscles: ['adductors'] }));
    expect(fields.primary_muscle_groups).toEqual(['adductors']);
    expect(flags.some((f) => f.startsWith('primary_fallback:hip_flexors'))).toBe(true);
  });

  it('contraindications stay empty unless obvious', () => {
    expect(deriveTaxonomy(rec({ name: 'Made Up Curl', mechanic: 'isolation', primary_muscles: ['biceps_brachii'] })).fields.contraindications).toEqual([]);
    expect(deriveTaxonomy(rec({ name: 'Made Up Behind The Neck Press', equipment: 'barbell', primary_muscles: ['anterior_deltoid'] }))
      .fields.contraindications).toEqual(['shoulder', 'neck']);
  });

  it('every derived group is a library group', () => {
    const names = ['Made Up Squat', 'Made Up Lunge', 'Made Up Row', 'Made Up Pulldown', 'Made Up Carry', 'Made Up Wrist Curl',
      'Made Up Shrug', 'Made Up Lateral Raise', 'Made Up Hip Thrust', 'Made Up Swing', 'Made Up Russian Twist', 'Made Up Side Bend'];
    for (const name of names) {
      const g = deriveTaxonomy(rec({ name, primary_muscles: ['quadriceps'] })).fields.substitution_group;
      if (g !== null) expect(KNOWN_GROUPS.has(g)).toBe(true);
    }
  });
});

describe('finalizeLoad', () => {
  it('barbell: 2.5 / 5 increments, 20 kg bar; EZ 10; trap 25; landmine none', () => {
    const bar = rowFrom(rec({ name: 'Made Up Bench Press', equipment: 'barbell', additional_required_equipment: ['flat_bench'] }));
    expect([bar.load_increment_kg, bar.load_increment_lb, bar.base_weight_kg]).toEqual([2.5, 5, 20]);
    expect(rowFrom(rec({ name: 'Made Up Bench Press', equipment: 'ez_bar' })).base_weight_kg).toBe(10);
    expect(rowFrom(rec({ name: 'Made Up Deadlift', equipment: 'trap_bar', primary_muscles: ['gluteus_maximus'] })).base_weight_kg).toBe(25);
    expect(rowFrom(rec({ name: 'Made Up Press', equipment: 'barbell', additional_required_equipment: ['landmine'] })).base_weight_kg).toBeNull();
  });

  it('dumbbell 2 / 5, kettlebell 4 / 5; reps_only and duration rows carry no increments', () => {
    const db = rowFrom(rec({ name: 'Made Up Floor Press' }));
    expect([db.load_increment_kg, db.load_increment_lb]).toEqual([2, 5]);
    const kb = rowFrom(rec({ name: 'Made Up Floor Press', equipment: 'kettlebell' }));
    expect([kb.load_increment_kg, kb.load_increment_lb]).toEqual([4, 5]);
    const bw = rowFrom(rec({ name: 'Made Up Push-Up', equipment: null }));
    expect([bw.load_increment_kg, bw.base_weight_kg]).toEqual([null, null]);
    expect(bw.default_rep_ranges).toEqual({ strength: [3, 6], hypertrophy: [6, 15], endurance: [15, 30] });
  });

  it('rep ranges: duration → null, isolation weight_reps → 6–10 / 10–15 / 15–25', () => {
    expect(rowFrom(rec({ category: 'stretching', name: 'Made Up Reach', equipment: null, force_type: 'static' })).default_rep_ranges).toBeNull();
    expect(rowFrom(rec({ name: 'Made Up Curl', mechanic: 'isolation', primary_muscles: ['biceps_brachii'] })).default_rep_ranges)
      .toEqual({ strength: [6, 10], hypertrophy: [10, 15], endurance: [15, 25] });
  });

  it('derived rows pass the DB / library row checks', () => {
    const row = { ...rowFrom(rec({ name: 'Made Up Floor Press' })), content: null };
    expect(validateRow(row)).toEqual([]);
    expect(validateRow({ ...row, substitution_group: 'invented_group' })[0]).toMatch(/not a library group/);
    expect(validateRow({ ...row, is_core: true })[0]).toMatch(/never core/);
  });
});

describe('names and slugs', () => {
  it('styles names like the library', () => {
    expect(styleName('Made Up Pull Ups')).toBe('Made Up Pull-Up');
    expect(styleName('db made up tricep kickback')).toBe('Db Made Up Triceps Kickback');
    expect(styleName('DB Made Up Press')).toBe('Dumbbell Made Up Press');
    expect(styleName('Ez Bar Made Up Curl')).toBe('EZ-Bar Made Up Curl');
    expect(styleName('Made Up Raise With The Band')).toBe('Made Up Raise with the Band');
    expect(styleName('Made Up Dips')).toBe('Made Up Dip');
  });

  it('slugs follow the base.json rule', () => {
    expect(slugify("Made Up Farmer's Walk")).toBe('made-up-farmers-walk');
    expect(slugify('Made Up 90/90 (Hold)')).toBe('made-up-90-90-hold');
  });

  it('name keys ignore plural, hyphen and tricep/triceps differences', () => {
    expect(nameKey('Made Up Pull-Ups')).toBe(nameKey('made up pull up'));
    expect(nameKey('Made Up Tricep Press')).toBe(nameKey('Made Up Triceps Press'));
  });
});

describe('content shaping (§9.1)', () => {
  const steps = [
    'Stand tall next to the made-up frame.',
    'Grip the made-up handle with both hands.',
    'Move the handle in a slow arc toward your hip.',
    'Return the handle along the same path.',
    'Repeat for the planned reps.',
  ];
  const tips = ['Keep the made-up handle close to your body.', 'Exhale as you move the handle down.', 'Move slowly and stay tall.', 'Let the elbows stay soft.'];

  it('keeps 3–6 instructions, 3 cues and 1 breathing line; never fills mistakes or safety', () => {
    const { content, gaps } = shapeContent(steps, tips);
    expect(content.instructions).toEqual(steps);
    expect(content.breathing).toEqual(['Exhale as you move the handle down.']);
    expect(content.cues).toEqual(['Keep the made-up handle close to your body.', 'Move slowly and stay tall.', 'Let the elbows stay soft.']);
    expect(content.mistakes).toEqual([]);
    expect(content.safety).toEqual([]);
    expect(content.setup).toEqual([]);
    expect(gaps).toEqual(['mistakes', 'safety']);
  });

  it('leaves cues empty (a gap) when fewer than 3 can be made honestly', () => {
    const { content, gaps } = shapeContent(steps, ['Keep the made-up handle close.', 'Stay tall.']);
    expect(content.cues).toEqual([]);
    expect(gaps).toContain('cues');
  });

  it('splits a multi-sentence tip into cues when that reaches 3', () => {
    const { content } = shapeContent(steps, ['Keep the made-up handle close to you. Push through the whole foot.', 'Move slowly through the arc.']);
    expect(content.cues).toEqual(['Keep the made-up handle close to you.', 'Push through the whole foot.', 'Move slowly through the arc.']);
  });

  it('never uses a breath-hold line as breathing', () => {
    const { content, gaps } = shapeContent(steps, ['Breathe in and hold your breath at the bottom.', 'Stay tall.', 'Go slow.', 'Keep it smooth.']);
    expect(content.breathing).toEqual([]);
    expect(gaps).toContain('breathing');
  });

  it('splits long steps at sentence then clause boundaries, never truncates', () => {
    const long = `${'Hold the made-up handle with a relaxed grip and keep the wrist straight'}, and ${'slide the handle along the imaginary rail until the elbow is almost straight but not locked out at the end'}.`;
    expect(long.length).toBeGreaterThan(MAX_CONTENT_CHARS);
    const parts = fitItem(long);
    expect(parts).not.toBeNull();
    for (const p of parts ?? []) expect(p.length).toBeLessThanOrEqual(MAX_CONTENT_CHARS);
    expect((parts ?? []).join(' ').replace(/\s+/g, ' ')).toContain('imaginary rail');
  });

  it('merges short steps when there are more than 6, and drops only a trailing "repeat" step', () => {
    const many = ['Step one.', 'Step two.', 'Step three.', 'Step four.', 'Step five.', 'Step six.', 'Step seven.', 'Repeat for the planned reps.'];
    const { content, gaps } = shapeContent(many, tips);
    expect(content.instructions.length).toBeLessThanOrEqual(6);
    expect(content.instructions.join(' ')).toContain('Step seven.');
    expect(content.instructions.join(' ')).not.toContain('Repeat for');
    expect(gaps).not.toContain('instructions');
  });

  it('rejects emoji, numbers with load units and markup', () => {
    expect(contentOk('Use a light made-up 5 kg weight.')).toBe(false);
    expect(contentOk('Smile \u{1F600} while you move.')).toBe(false);
    expect(contentOk('Move <slowly>.')).toBe(false);
    expect(contentOk('Hold for 20 to 30 seconds.')).toBe(true);
    const { gaps } = shapeContent(['Pick up a 10 lb made-up bell.', 'Lift it.', 'Lower it.'], tips);
    expect(gaps).toContain('instructions');
  });

  it('imported content validation allows empty arrays (gaps) but not wrong counts', () => {
    const { content } = shapeContent(steps, tips);
    expect(validateImportedContent('made-up-move', content, new Set())).toEqual([]);
    expect(validateImportedContent('made-up-move', { ...content, cues: ['One.', 'Two.'] }, new Set())[0]).toMatch(/cues has 2 items/);
    const withVar = { ...content, variations: { easier: ['made-up-easier'], harder: [] } };
    expect(validateImportedContent('made-up-move', withVar, new Set())[0]).toMatch(/no written content/);
  });
});

describe('variations from relations', () => {
  it('progression_of → harder, regression_of → easier, only targets with content', () => {
    const slugOf = (id: string) => ({ a: 'made-up-a', b: 'made-up-b', c: 'made-up-c' } as Record<string, string>)[id] ?? null;
    const has = (s: string) => s !== 'made-up-c';
    const v = variationsFromRelations([
      { to: 'a', type: 'progression_of' }, { to: 'b', type: 'regression_of' }, { to: 'c', type: 'progression_of' },
      { to: 'zzz', type: 'regression_of' }, { to: 'a', type: 'alternative' },
    ], slugOf, 'made-up-self', has);
    expect(v).toEqual({ easier: ['made-up-b'], harder: ['made-up-a'] });
  });
});

describe('media (§1.4)', () => {
  it('still pick: peak, else main, else start', () => {
    expect(pickStill(['start', 'peak'])).toBe('peak');
    expect(pickStill(['main'])).toBe('main');
    expect(pickStill(['start'])).toBe('start');
    expect(pickStill([])).toBeNull();
  });

  it('token paths only, 600 px, webp loop with duration', () => {
    const m = buildMedia({ token: TOKEN, still: 'peak', animated: true, durationMs: 2400 });
    expect(m).toEqual({
      provider: 'repdb', version: 1, license: 'repdb_standard', background: 'transparent',
      still: { path: `exercise-media/repdb/v1/${TOKEN}/still.webp`, w: 600, h: 600 },
      animation: { path: `exercise-media/repdb/v1/${TOKEN}/loop.webp`, format: 'webp', w: 600, h: 600, duration_ms: 2400 },
      attribution: null,
    });
    expect(buildMedia({ token: TOKEN, still: 'main', animated: false, durationMs: null })).not.toHaveProperty('animation');
    expect(() => buildMedia({ token: 'not-a-token', still: 'peak', animated: false, durationMs: null })).toThrow();
  });

  it('reads the loop duration from ANMF frames', () => {
    const chunk = (id: string, payload: Buffer) => {
      const h = Buffer.alloc(8);
      h.write(id, 0, 'ascii');
      h.writeUInt32LE(payload.length, 4);
      return Buffer.concat([h, payload, payload.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0)]);
    };
    const frame = (ms: number) => { const p = Buffer.alloc(16); p.writeUIntLE(ms, 12, 3); return chunk('ANMF', p); };
    const body = Buffer.concat([Buffer.from('WEBP'), chunk('VP8X', Buffer.alloc(10)), chunk('ANIM', Buffer.alloc(6)), frame(50), frame(70), frame(0)]);
    const head = Buffer.alloc(8);
    head.write('RIFF', 0, 'ascii');
    head.writeUInt32LE(body.length, 4);
    expect(webpAnimationInfo(Buffer.concat([head, body]))).toEqual({ frames: 3, durationMs: 120, zeroFrames: 1 });
    expect(webpAnimationInfo(Buffer.from('not a webp file'))).toBeNull();
  });
});

describe('SQL', () => {
  it('insert row escapes quotes, fills the legacy coarse columns and never marks core', () => {
    const { content } = shapeContent(['Grip the made-up handle.', "Don't rush the made-up arc.", 'Return slowly.'], []);
    const row = { ...rowFrom(rec({ name: 'Made Up Floor Press' })), name: "Made Up Farmer's Press", content,
      media: buildMedia({ token: TOKEN, still: 'peak', animated: false, durationMs: null }) };
    const sql = insertRowSql(row);
    expect(sql).toContain("'Made Up Farmer''s Press'");
    expect(sql).toContain("Don''t rush");
    expect(sql).toContain("'chest'"); // legacy primary_muscle
    expect(sql).toContain("'repdb'");
    expect(sql).toMatch(/, false, 5000,/);
  });

  it('media update is guarded by slug, name and global rows', () => {
    const sql = mediaUpdateSql([{ slug: 'made-up-move', name: 'Made Up Move', media: { provider: 'repdb' } }]);
    expect(sql).toContain('e.slug = v.slug AND e.name = v.name AND e.is_custom = false');
    expect(sql).toContain('IS DISTINCT FROM');
  });

  it('media clear only matches rows still pointing at the retired token folder, and changes nothing else', () => {
    const sql = mediaClearSql([{ slug: 'made-up-move', token: TOKEN }]);
    expect(sql).toContain(`('made-up-move', 'exercise-media/repdb/v1/${TOKEN}/')`);
    expect(sql).toContain('SET media = NULL\nFROM');
    expect(sql).toContain('e.slug = v.slug AND e.is_custom = false');
    expect(sql).toContain("(e.media #>> '{still,path}') LIKE (v.old_prefix || '%')");
    expect(sql).toContain("(e.media #>> '{animation,path}') LIKE (v.old_prefix || '%')");
    expect(() => mediaClearSql([{ slug: 'made-up-move', token: 'not-a-token' }])).toThrow();
    expect(mediaClearSql([])).toMatch(/^--/);
  });
});

describe('hand-review tables', () => {
  it('each RepDB id is decided at most once and MATCH targets are distinct', () => {
    const relinkTargets = Object.values(RELINK).map((r) => r.to);
    const ids = [...Object.keys(MATCH), ...Object.keys(SKIP_DUPLICATE), ...Object.keys(SKIP_OTHER), ...relinkTargets];
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of Object.keys(NEW_OVERRIDES)) expect(ids).not.toContain(id);
    const targets = Object.values(MATCH).map(([slug]) => slug);
    expect(new Set(targets).size).toBe(targets.length);
  });

  it('relinks and unlinks: distinct slugs, a real change, and every freed RepDB id is decided', () => {
    const relinked = Object.keys(RELINK);
    const unlinked = Object.keys(UNLINK);
    for (const slug of unlinked) expect(relinked).not.toContain(slug);
    for (const r of Object.values(RELINK)) expect(r.from).not.toBe(r.to);
    const freed = [...Object.values(RELINK).map((r) => r.from), ...Object.values(UNLINK).map((u) => u.from)];
    for (const id of freed) {
      const decided = [NEW_OVERRIDES[id as keyof typeof NEW_OVERRIDES], MATCH[id as keyof typeof MATCH],
        SKIP_DUPLICATE[id as keyof typeof SKIP_DUPLICATE], SKIP_OTHER[id as keyof typeof SKIP_OTHER]].filter(Boolean);
      expect(decided).toHaveLength(1);
    }
    const matchTargets = Object.values(MATCH).map(([slug]) => slug);
    for (const slug of [...relinked, ...unlinked]) expect(matchTargets).not.toContain(slug);
    const newSlugs = Object.values(NEW_OVERRIDES).map((o) => (o as { slug?: string }).slug).filter(Boolean);
    for (const slug of [...relinked, ...unlinked]) expect(newSlugs).not.toContain(slug);
  });

  it('overrides only use library values', () => {
    for (const o of Object.values(NEW_OVERRIDES) as Array<Record<string, unknown>>) {
      if (o.slug) expect(o.slug).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
      if (o.movement_pattern) expect(ENUMS.movement_pattern).toContain(o.movement_pattern);
      if (o.tracking_type) expect(ENUMS.tracking_type).toContain(o.tracking_type);
      if (o.substitution_group) expect(KNOWN_GROUPS.has(o.substitution_group as string)).toBe(true);
      for (const m of (o.primary_muscle_groups as string[] | undefined) ?? []) expect(ENUMS.muscle_group).toContain(m);
      for (const e of (o.equipment_needed as string[] | undefined) ?? []) expect(ENUMS.equipment).toContain(e);
    }
  });
});
