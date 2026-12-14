/**
 * scripts/demo-account/rebuild.sql seeds the App Review demo account's Workouts data from hand-written
 * tables. This keeps those tables honest against the code that reads them:
 * - the plan is exactly what template home_dumbbell_3x builds for a home profile (nothing substituted);
 * - every set belongs to an exercise of its session's plan day;
 * - the PR table is what the finish step records (engine/prs.ts buildPrChain over the sessions in order).
 * When a set changes, the failure message prints the PR rows to paste between the @prs markers.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { buildPrChain, defaultProgressionRule, type PerformedSet, type TrackingType } from '@/lib/workouts/engine';
import { TEMPLATES_BY_KEY } from '@/lib/workouts/services/templates-data';

const ROOT = join(__dirname, '..', '..', '..', '..', '..');
const SQL = readFileSync(join(ROOT, 'scripts', 'demo-account', 'rebuild.sql'), 'utf8');

type Base = {
  slug: string;
  tracking_type: TrackingType;
  equipment_needed: string[];
  load_increment_kg: number | null;
  load_increment_lb: number | null;
};
const BASE = new Map(
  (JSON.parse(readFileSync(join(ROOT, 'supabase', 'seed', 'exercise-library', 'base.json'), 'utf8')) as Base[]).map((e) => [e.slug, e])
);

/** Tuples between `-- @name-begin` and `-- @name-end`, as JS values (null, numbers, 'strings', booleans). */
function block(name: string): Array<Array<string | number | boolean | null>> {
  const m = SQL.match(new RegExp(`-- @${name}-begin[^\\n]*\\n([\\s\\S]*?)-- @${name}-end`));
  if (!m) throw new Error(`block ${name} not found`);
  const body = m[1].replace(/--[^\n]*/g, '');
  return [...body.matchAll(/\(([^()]*)\)/g)].map((t) =>
    t[1].split(',').map((raw) => {
      const v = raw.trim();
      if (v === 'null') return null;
      if (v === 'true' || v === 'false') return v === 'true';
      if (/^'.*'$/.test(v)) return v.slice(1, -1);
      return Number(v);
    })
  );
}

const plan = block('plan').map(([day, pos, slug, sets, repMin, repMax, secs, rir, rest, rule, main]) => ({
  day: day as number,
  pos: pos as number,
  slug: slug as string,
  sets: sets as number,
  rep_min: repMin as number | null,
  rep_max: repMax as number | null,
  target_seconds: secs as number | null,
  rir: rir as number,
  rest: rest as number,
  rule: rule as string,
  main: main as boolean,
}));
const sessions = block('sessions').map(([n, dayOff, planDay, start, mins]) => ({
  n: n as number,
  dayOff: dayOff as number,
  planDay: planDay as number,
  start: start as string,
  mins: mins as number,
}));
const sets = block('sets').map(([session, pos, setNo, reps, kg, secs]) => ({
  session: session as number,
  pos: pos as number,
  set_no: setNo as number,
  reps: reps as number | null,
  kg: kg as number | null,
  secs: secs as number | null,
}));
const prs = block('prs').map(([session, slug, kind, value, kg, reps, previous, setNo]) => ({
  session: session as number,
  slug: slug as string,
  kind: kind as string,
  value: value as number,
  weight_kg: kg as number | null,
  reps: reps as number | null,
  previous_value: previous as number | null,
  set_no: setNo as number | null,
}));

const sqlNum = (v: number | null) => (v === null ? 'null' : String(Number(v.toFixed(2))));

function expectedPrs() {
  const ordered = [...sessions].sort((a, b) => b.dayOff - a.dayOff || a.start.localeCompare(b.start));
  const rows: typeof prs = [];
  for (const slug of [...new Set(plan.map((p) => p.slug))]) {
    const tracking = BASE.get(slug)!.tracking_type;
    const logs = ordered
      .map((s) => {
        const pe = plan.find((p) => p.day === s.planDay && p.slug === slug);
        const performed: PerformedSet[] = pe
          ? sets
              .filter((x) => x.session === s.n && x.pos === pe.pos)
              .map((x) => ({
                id: `${s.n}:${x.set_no}`,
                set_number: x.set_no,
                set_type: 'normal',
                reps: x.reps,
                weight_kg: x.kg,
                duration_seconds: x.secs,
                is_completed: true,
                completed_at: null,
              }))
          : [];
        return { log_id: String(s.n), sets: performed };
      })
      .filter((l) => l.sets.length > 0);
    for (const { log_id, records } of buildPrChain(tracking, logs)) {
      for (const r of records) {
        rows.push({
          session: Number(log_id),
          slug,
          kind: r.kind,
          value: r.value,
          weight_kg: r.weight_kg,
          reps: r.reps,
          previous_value: r.previous_value,
          set_no: r.set_id ? Number(r.set_id.split(':')[1]) : null,
        });
      }
    }
  }
  return rows.sort((a, b) => a.session - b.session || a.slug.localeCompare(b.slug) || a.kind.localeCompare(b.kind));
}

describe('demo account rebuild.sql workouts', () => {
  it('plans Home Dumbbell 3x exactly as the template builds it', () => {
    const def = TEMPLATES_BY_KEY.get('home_dumbbell_3x')!;
    const fromTemplate = def.days.flatMap((d, day) =>
      d.exercises.map((t, pos) => {
        const base = BASE.get(t.slug)!;
        return {
          day,
          pos,
          slug: t.slug,
          sets: t.sets,
          rep_min: t.rep_min,
          rep_max: t.rep_max,
          target_seconds: t.target_seconds,
          rir: t.target_rir,
          rest: t.rest_seconds,
          rule: t.rule ?? defaultProgressionRule(base as never, { templateKey: def.key }),
          main: t.main,
        };
      })
    );
    expect(plan).toEqual(fromTemplate);
    expect(SQL).toContain(`'${def.name}', 'template', '${def.key}', ${def.version}`);
  });

  it('logs sets only for exercises of the session plan day, numbered 1..n, shaped by tracking type', () => {
    for (const x of sets) {
      const s = sessions.find((y) => y.n === x.session)!;
      const pe = plan.find((p) => p.day === s.planDay && p.pos === x.pos);
      expect(pe, `set ${x.session}/${x.pos}/${x.set_no}`).toBeDefined();
      const tracking = BASE.get(pe!.slug)!.tracking_type;
      if (tracking === 'weight_reps') expect(x.kg !== null && x.reps !== null && x.secs === null).toBe(true);
      if (tracking === 'reps_only') expect(x.kg === null && x.reps !== null && x.secs === null).toBe(true);
      if (tracking === 'duration') expect(x.kg === null && x.reps === null && x.secs !== null).toBe(true);
    }
    for (const s of sessions) {
      for (const pe of plan.filter((p) => p.day === s.planDay)) {
        const nums = sets.filter((x) => x.session === s.n && x.pos === pe.pos).map((x) => x.set_no);
        expect(nums, `${s.n} ${pe.slug}`).toEqual(nums.map((_, i) => i + 1));
      }
    }
  });

  it('runs the sessions in rotation order with none today', () => {
    const ordered = [...sessions].sort((a, b) => b.dayOff - a.dayOff);
    ordered.forEach((s, i) => expect(s.planDay).toBe(i % 3));
    expect(Math.min(...sessions.map((s) => s.dayOff))).toBeGreaterThan(0);
    expect(Math.max(...sessions.map((s) => s.dayOff))).toBeLessThanOrEqual(11); // inside the 12-day history
  });

  it('records the PRs the finish step would (paste the printed rows on failure)', () => {
    const expected = expectedPrs();
    const actual = [...prs].sort((a, b) => a.session - b.session || a.slug.localeCompare(b.slug) || a.kind.localeCompare(b.kind));
    const printed = expected
      .map(
        (r) =>
          `    (${r.session}, '${r.slug}', '${r.kind}', ${sqlNum(r.value)}, ${sqlNum(r.weight_kg)}, ${r.reps ?? 'null'}, ${sqlNum(r.previous_value)}, ${r.set_no ?? 'null'})`
      )
      .join(',\n');
    expect(actual, `expected @prs rows:\n${printed}\n`).toEqual(expected);
  });
});
