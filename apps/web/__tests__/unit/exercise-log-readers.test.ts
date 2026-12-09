/**
 * docs/WORKOUTS_SPEC.md §3.12.1: every reader of `exercise_logs` as "workouts the user did"
 * must exclude live (in_progress) and abandoned sessions. Legacy services do it through
 * `withWorkoutSessionColumns` + `completedOnly` (lib/workouts/session-columns.ts), which also
 * keeps them working before migration 142 adds the `status` column.
 *
 * This test greps app/lib for `.from('exercise_logs')` reads (select) and fails when a file
 * outside the allow-list neither uses the helper nor is listed below with a reason.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { completedOnly, resetWorkoutSessionColumnsProbe, withWorkoutSessionColumns } from '@/lib/workouts/session-columns';

const LIB = join(__dirname, '..', '..', 'app', 'lib');

/** Files allowed to read exercise_logs without the helper, and why. */
const ALLOW: Record<string, string> = {
  // The workouts services need migration 142 anyway and filter `status` explicitly.
  'workouts/': 'workouts services filter status explicitly (they require 142)',
  'workouts/session-columns.ts': 'the helper itself',
  'services/account-deletion-service.ts': 'deletes every row of the user (no filter by design)',
  'services/data-export-service.ts': 'exports every row; `status` flags live / abandoned sessions',
  'services/demo-account-service.ts': 'shifts dates of every demo row (all demo rows are completed)',
};

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (name === '__tests__' || name === 'node_modules') continue;
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.tsx?$/.test(name)) out.push(p);
  }
  return out;
}

/** True when the file has a `.from('exercise_logs')` chain that selects (reads). */
function readsExerciseLogs(src: string): boolean {
  const re = /\.from\(\s*['"]exercise_logs['"]\s*\)([\s\S]{0,400})/g;
  for (let m = re.exec(src); m; m = re.exec(src)) {
    const chain = m[1].split(/;\s*\n/)[0];
    if (/^\s*\.select\(/.test(chain) || /^\s*\n?\s*\.select\(/.test(chain)) return true;
  }
  return false;
}

describe('exercise_logs readers exclude live sessions (§3.12.1)', () => {
  const files = walk(LIB).map((abs) => ({ abs, rel: relative(LIB, abs).split('\\').join('/') }));
  const readers = files.filter((f) => readsExerciseLogs(readFileSync(f.abs, 'utf8')));

  it('finds the known legacy readers (the scan works)', () => {
    const rels = readers.map((r) => r.rel);
    for (const known of ['services/exercise-service.ts', 'services/fitzy-service.ts', 'services/streak-claiming-service.ts', 'services/boost-service.ts']) {
      expect(rels).toContain(known);
    }
  });

  it.each(
    [
      'services/exercise-service.ts',
      'services/member-progress-service.ts',
      'services/fitzy-focus-service.ts',
      'services/dont-miss-twice-service.ts',
      'services/fitzy-service.ts',
      'services/fitzy-push-service.ts',
      'services/streak-claiming-service.ts',
      'services/workout-logging-service.ts',
      'services/boost-service.ts',
    ].map((f) => [f])
  )('%s uses withWorkoutSessionColumns', (rel) => {
    const src = readFileSync(join(LIB, rel), 'utf8');
    expect(src).toContain('withWorkoutSessionColumns');
    expect(src).toContain('completedOnly(');
  });

  it('every other reader is on the allow-list', () => {
    const offenders = readers
      .filter((r) => !readFileSync(r.abs, 'utf8').includes('withWorkoutSessionColumns'))
      .filter((r) => !Object.keys(ALLOW).some((a) => (a.endsWith('/') ? r.rel.startsWith(a) : r.rel === a)))
      .map((r) => r.rel);
    expect(offenders).toEqual([]);
  });
});

describe('withWorkoutSessionColumns', () => {
  beforeEach(() => {
    resetWorkoutSessionColumnsProbe();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  it('filters on status when the column exists', async () => {
    const run = vi.fn(async (has: boolean) => ({ data: has ? ['completed only'] : ['all'], error: null }));
    expect((await withWorkoutSessionColumns(run)).data).toEqual(['completed only']);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('pre-142: retries without the filter and remembers the miss', async () => {
    const missing = { code: '42703', message: 'column exercise_logs.status does not exist' };
    const run = vi.fn(async (has: boolean) => (has ? { data: null, error: missing } : { data: ['all'], error: null }));
    expect((await withWorkoutSessionColumns(run)).data).toEqual(['all']);
    expect(run.mock.calls.map((c) => c[0])).toEqual([true, false]);
    run.mockClear();
    expect((await withWorkoutSessionColumns(run)).data).toEqual(['all']);
    expect(run.mock.calls.map((c) => c[0])).toEqual([false]);
  });

  it('other errors are returned as-is (no retry)', async () => {
    const run = vi.fn(async () => ({ data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } }));
    expect((await withWorkoutSessionColumns(run)).error?.code).toBe('57014');
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('completedOnly adds eq(status|log.status, completed) only when the column exists', () => {
    const q = { eq: vi.fn(() => q) };
    completedOnly(q, false);
    expect(q.eq).not.toHaveBeenCalled();
    completedOnly(q, true);
    completedOnly(q, true, 'log.status');
    expect(q.eq.mock.calls).toEqual([
      ['status', 'completed'],
      ['log.status', 'completed'],
    ]);
  });
});
