/**
 * Bulk personal-records backfill (docs/WORKOUTS_SPEC.md §7.3) from existing exercise_sets.
 * Same pure chain as the lazy baseline (buildChainRows → engine buildPrChain); idempotent through
 * UNIQUE (exercise_log_id, exercise_id, kind) — rows that exist are left alone.
 *
 * DRY RUN by default (counts only). Run by the owner AFTER migration 142 is applied — agents never
 * run it against prod.
 *
 *   bun scripts/workouts/backfill-prs.ts --env .env.local [--user=<uuid>] [--limit-users=N] [--apply]
 *
 * Needs SUPABASE_* (service role) in --env. Prints user ids and counts only (no set data).
 */
import { readFileSync } from 'node:fs';

const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const eq = args.find((a) => a.startsWith(`${name}=`));
  if (eq) return eq.slice(name.length + 1);
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const envFile = flag('--env');
if (envFile) {
  for (const line of readFileSync(envFile, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
  }
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const apply = args.includes('--apply');
const onlyUser = flag('--user');
const limitUsers = flag('--limit-users') ? Number(flag('--limit-users')) : null;
if ((onlyUser && !UUID.test(onlyUser)) || (limitUsers !== null && !(limitUsers > 0))) {
  console.error('Usage: bun scripts/workouts/backfill-prs.ts --env <.env.local> [--user=<uuid>] [--limit-users=N] [--apply]');
  process.exit(2);
}

const { createAdminSupabase } = await import('../../app/lib/supabase-admin');
const { buildChainRows, loadExerciseHistory } = await import('../../app/lib/workouts/services/prs-service');
const { chunks, loadExercises, resolveWorkoutTimezone } = await import('../../app/lib/workouts/services/sessions-common');
const { prKindsFor } = await import('../../app/lib/workouts/engine');

const sb = createAdminSupabase();

async function usersWithStructuredLogs(): Promise<string[]> {
  if (onlyUser) return [onlyUser];
  const out = new Set<string>();
  for (let from = 0; ; from += 1000) {
    const { data, error } = await sb
      .from('exercise_logs')
      .select('user_id')
      .eq('has_exercise_log', true)
      .eq('status', 'completed')
      .eq('is_deleted', false)
      .order('user_id', { ascending: true })
      .range(from, from + 999);
    if (error) throw new Error(`users: ${error.message}`);
    for (const r of (data ?? []) as { user_id: string }[]) out.add(r.user_id);
    if (!data || data.length < 1000) break;
    if (limitUsers !== null && out.size >= limitUsers) break;
  }
  const list = [...out];
  return limitUsers !== null ? list.slice(0, limitUsers) : list;
}

async function exerciseIdsOf(userId: string): Promise<string[]> {
  const { data: logs, error } = await sb
    .from('exercise_logs')
    .select('id')
    .eq('user_id', userId)
    .eq('has_exercise_log', true)
    .eq('status', 'completed')
    .eq('is_deleted', false)
    .limit(5000);
  if (error) throw new Error(`logs: ${error.message}`);
  const ids = new Set<string>();
  for (const part of chunks(((logs ?? []) as { id: string }[]).map((l) => l.id))) {
    const { data, error: weError } = await sb.from('workout_exercises').select('exercise_id').in('exercise_log_id', part);
    if (weError) throw new Error(`workout_exercises: ${weError.message}`);
    for (const r of (data ?? []) as { exercise_id: string }[]) ids.add(r.exercise_id);
  }
  return [...ids];
}

const users = await usersWithStructuredLogs();
console.log(`[backfill-prs] ${apply ? 'APPLY' : 'DRY RUN'} — ${users.length} user(s)`);
let totalRows = 0;
let totalWritten = 0;
for (const userId of users) {
  try {
    const timezone = await resolveWorkoutTimezone(sb, userId, null);
    const exerciseIds = await exerciseIdsOf(userId);
    const exercises = await loadExercises(sb, exerciseIds);
    const eligible = exerciseIds.filter((id) => prKindsFor((exercises.get(id)?.tracking_type ?? 'weight_reps') as never).length > 0);
    const history = await loadExerciseHistory(sb, userId, eligible);
    let rows = 0;
    let written = 0;
    for (const exerciseId of eligible) {
      const chain = buildChainRows(userId, exerciseId, (exercises.get(exerciseId)?.tracking_type ?? 'weight_reps') as never, history.get(exerciseId) ?? [], timezone);
      rows += chain.length;
      if (!apply || chain.length === 0) continue;
      for (const part of chunks(chain, 500)) {
        const { data, error } = await sb
          .from('personal_records')
          .upsert(part, { onConflict: 'exercise_log_id,exercise_id,kind', ignoreDuplicates: true })
          .select('id');
        if (error) throw new Error(`insert: ${error.message}`);
        written += (data ?? []).length;
      }
    }
    totalRows += rows;
    totalWritten += written;
    console.log(`[backfill-prs] ${userId}: ${eligible.length} exercise(s), ${rows} record event(s)${apply ? `, ${written} new row(s)` : ''}`);
  } catch (err) {
    console.error(`[backfill-prs] ${userId}: FAILED — ${(err as Error).message}`);
  }
}
console.log(`[backfill-prs] done — ${totalRows} record event(s)${apply ? `, ${totalWritten} new row(s) written` : ' (dry run: nothing written)'}`);
