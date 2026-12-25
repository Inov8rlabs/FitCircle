#!/usr/bin/env node
/**
 * Local FitCircle test environment: its own database, auth, storage and mail
 * catcher in Docker, plus the backend on port 3101. Nothing here can reach
 * production (see apps/web/app/lib/env/environment-guard.ts).
 *
 *   node scripts/testenv/testenv.mjs start     database + migrations + fake people
 *   node scripts/testenv/testenv.mjs server    backend at http://localhost:3101
 *   node scripts/testenv/smoke.mjs              sign in as everyone and check the answers
 *   node scripts/testenv/testenv.mjs reset     empty the database and seed again
 *   node scripts/testenv/testenv.mjs seed      only (re)create the fake people
 *   node scripts/testenv/testenv.mjs status | features on|off | android | stop
 */
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CROWD, activityFor, chatFor, circlePlans, foodCatalog } from './generate.mjs';
import { FEATURES, FLAGS, FREE_GATES } from './switches.mjs';
import { PERSONAS, TEST_EMAIL_DOMAIN } from './personas.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
/** Test another worktree's code and migrations with FITCIRCLE_BE=/path/to/worktree. */
const SOURCE = process.env.FITCIRCLE_BE || ROOT;
const WEB = join(SOURCE, 'apps', 'web');
const WORK = join(ROOT, '.testenv');
const ENV_FILE = join(WORK, 'server.env');
const PROJECT = 'fitcircle-testenv';
const PORT = Number(process.env.TESTENV_PORT || 3101);
const API = `http://localhost:${PORT}`;
const TZ = 'America/New_York';
/** Works only against this throwaway local database. */
const PASSWORD = process.env.TESTENV_PASSWORD || 'Fitcircle-local-1';
const BUCKETS = ['food-logs', 'beverage-logs', 'avatars', 'exercise-media'];

const log = (m) => console.log(`[testenv] ${m}`);
const die = (m) => { console.error(`[testenv] ${m}`); process.exit(1); };

function supabase(args, { capture = false } = {}) {
  const r = spawnSync('npx', ['-y', 'supabase@latest', ...args, '--workdir', WORK], {
    encoding: 'utf8', stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit', maxBuffer: 1 << 26,
  });
  if (r.status !== 0) die(`supabase ${args[0]} failed${capture ? `:\n${(r.stderr || '').split('\n').slice(-15).join('\n')}` : ''}`);
  return r.stdout ?? '';
}

/** Copy the schema into a private work folder with its own name and ports. */
function prepare() {
  const dst = join(WORK, 'supabase');
  mkdirSync(dst, { recursive: true });
  rmSync(join(dst, 'migrations'), { recursive: true, force: true });
  for (const item of ['migrations', 'templates', 'seed.sql']) {
    const src = join(SOURCE, 'supabase', item);
    if (existsSync(src)) cpSync(src, join(dst, item), { recursive: true });
  }
  const config = readFileSync(join(SOURCE, 'supabase', 'config.toml'), 'utf8')
    .replace(/^project_id *=.*$/m, `project_id = "${PROJECT}"`)
    .replace(/^\[inbucket\]/m, '[local_smtp]')
    .replace(/\b543(\d\d)\b/g, '574$1');
  writeFileSync(join(dst, 'config.toml'), config);
}

function writeServerEnv() {
  const out = Object.fromEntries(
    supabase(['status', '-o', 'env'], { capture: true }).split('\n')
      .map((l) => l.match(/^([A-Z_]+)="?(.*?)"?$/)).filter(Boolean).map((m) => [m[1], m[2]]),
  );
  if (!/^http:\/\/(127\.0\.0\.1|localhost):/.test(out.API_URL ?? '')) die('the local database did not report a local address');
  const old = existsSync(ENV_FILE) ? readEnv() : {};
  const secret = (k) => old[k] || randomBytes(32).toString('hex');
  const env = {
    APP_ENV: 'test',
    NEXT_PUBLIC_SUPABASE_URL: out.API_URL,
    NEXT_PUBLIC_SUPABASE_ANON_KEY: out.ANON_KEY,
    SUPABASE_SERVICE_ROLE_KEY: out.SERVICE_ROLE_KEY,
    SUPABASE_JWT_SECRET: out.JWT_SECRET,
    DATABASE_URL: out.DB_URL,
    NEXT_PUBLIC_APP_URL: API,
    NEXT_PUBLIC_API_URL: API,
    JWT_SECRET: secret('JWT_SECRET'),
    JWT_REFRESH_SECRET: secret('JWT_REFRESH_SECRET'),
    INTEGRITY_NONCE_SECRET: secret('INTEGRITY_NONCE_SECRET'),
    CRON_SECRET: secret('CRON_SECRET'),
    ADMIN_API_SECRET: secret('ADMIN_API_SECRET'),
    REVENUECAT_WEBHOOK_AUTH_TOKEN: secret('REVENUECAT_WEBHOOK_AUTH_TOKEN'),
    ALLOW_SANDBOX_WEBHOOKS: 'true',
  };
  writeFileSync(ENV_FILE, Object.entries(env).map(([k, v]) => `${k}=${v ?? ''}`).join('\n') + '\n', { mode: 0o600 });
  // Android QA build: ./gradlew :app:installDebug -PtestEnv=<this file>, after `adb reverse`.
  writeFileSync(join(WORK, 'android.properties'), [
    `apiBaseUrl=http://127.0.0.1:${PORT}`, `supabaseUrl=${out.API_URL}`, `supabaseAnonKey=${out.ANON_KEY}`,
  ].join('\n') + '\n', { mode: 0o600 });
  return env;
}

function readEnv() {
  if (!existsSync(ENV_FILE)) die('not started yet: run `start` first');
  return Object.fromEntries(readFileSync(ENV_FILE, 'utf8').split('\n').filter((l) => l.includes('='))
    .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
}

/**
 * The server's whole environment. Next.js would otherwise fill gaps from
 * apps/web/.env*, which on a developer's Mac can hold production keys, so every
 * name found there is blanked unless this environment sets it.
 */
function serverEnv() {
  const env = {};
  for (const k of ['PATH', 'HOME', 'USER', 'SHELL', 'TMPDIR', 'LANG', 'TERM']) if (process.env[k]) env[k] = process.env[k];
  for (const f of readdirSync(WEB).filter((n) => n.startsWith('.env'))) {
    for (const l of readFileSync(join(WEB, f), 'utf8').split('\n')) {
      const m = l.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/);
      if (m) env[m[1]] = '';
    }
  }
  delete env.NODE_ENV;
  return { ...env, ...readEnv(), NEXT_TELEMETRY_DISABLED: '1' };
}

async function api(env, method, path, body, headers = {}) {
  const base = env.NEXT_PUBLIC_SUPABASE_URL;
  if (!/^http:\/\/(127\.0\.0\.1|localhost):/.test(base)) die(`refusing to write fake people to ${base}`);
  const key = env.SUPABASE_SERVICE_ROLE_KEY;
  const r = await fetch(`${base}${path}`, {
    method,
    headers: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`${method} ${path} → ${r.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

const localDay = (offset) => new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date(Date.now() + offset * 86_400_000));

const MIN = { Prefer: 'return=minimal' };
async function insert(env, table, rows, query = '', headers = MIN) {
  for (let i = 0; i < rows.length; i += 500) await api(env, 'POST', `/rest/v1/${table}${query}`, rows.slice(i, i + 500), headers);
}

async function seedPerson(env, p, seed) {
  const email = `${p.key}@${TEST_EMAIL_DOMAIN}`;
  const { id } = await api(env, 'POST', '/auth/v1/admin/users', {
    email, password: PASSWORD, email_confirm: true, user_metadata: { display_name: p.name },
  });
  const onboarded = p.onboarded !== false;
  await insert(env, 'profiles', [{
    id, email, username: `test_${p.key.replace(/-/g, '_')}`, display_name: p.name, timezone: TZ, is_active: true,
    created_at: new Date(Date.now() - 86_400_000 * (p.history || 0)).toISOString(),
    onboarding_completed: onboarded, onboarding_completed_at: onboarded ? new Date(Date.now() - 86_400_000 * p.history).toISOString() : null,
    has_completed_assessment: onboarded, subscription_tier: 'free',
    ...(onboarded ? { height_cm: 170, weight_kg: 72, weight_unit_preference: 'kg', fitness_level: 'intermediate' } : {}),
    ...p.profile,
  }], '?on_conflict=id', { Prefer: 'resolution=merge-duplicates,return=minimal' });
  if (!p.history) return id;

  const streak = p.crowd ? seed % 9 : p.history;
  const a = activityFor(p, id, { localDay, seed, streak });
  await insert(env, 'food_log_entries', a.food);
  await insert(env, 'food_log_entries', a.water);
  await insert(env, 'daily_tracking', a.days);
  await insert(env, 'exercise_logs', a.workouts);
  await insert(env, 'streak_claims', a.claims);
  await insert(env, 'engagement_streaks', [a.streak], '?on_conflict=user_id', { Prefer: 'resolution=merge-duplicates,return=minimal' });
  return id;
}

async function seedCircles(env, ids) {
  for (const plan of circlePlans()) {
    const start = localDay(plan.from), end = localDay(plan.to);
    const [circle] = await api(env, 'POST', '/rest/v1/fitcircles', {
      creator_id: ids[plan.members[0]], name: plan.name, description: 'Generated test circle', type: plan.type,
      status: plan.to < 0 ? 'completed' : 'active', visibility: plan.visibility, start_date: `${start}T00:00:00-05:00`,
      registration_deadline: `${start}T00:00:00-05:00`, end_date: `${end}T23:59:59-05:00`, invite_code: plan.code,
      participant_count: plan.members.length, allow_late_join: true, timezone: TZ,
    }, { Prefer: 'return=representation' });
    await insert(env, 'fitcircle_members', plan.members.map((k, i) => ({
      fitcircle_id: circle.id, user_id: ids[k], status: plan.to < 0 ? 'completed' : 'active', role: i === 0 ? 'owner' : 'member', joined_at: `${start}T12:00:00-05:00`,
    })));
    await insert(env, 'circle_messages', chatFor(plan, circle.id, (k) => ids[k]));
  }
}

/** Removes the generated people (their activity goes with them), then creates everything again. */
async function clear(env) {
  const { users } = await api(env, 'GET', '/auth/v1/admin/users?per_page=1000');
  const ours = users.filter((u) => u.email?.endsWith(`@${TEST_EMAIL_DOMAIN}`));
  if (ours.length) await api(env, 'DELETE', `/rest/v1/fitcircles?creator_id=in.(${ours.map((u) => u.id).join(',')})`);
  for (const u of ours) await api(env, 'DELETE', `/auth/v1/admin/users/${u.id}`);
  await api(env, 'DELETE', '/rest/v1/foods?source_id=like.test-*');
}

async function seed() {
  const env = readEnv();
  const have = new Set((await api(env, 'GET', '/storage/v1/bucket')).map((b) => b.id));
  for (const id of BUCKETS.filter((b) => !have.has(b))) {
    await api(env, 'POST', '/storage/v1/bucket', { id, name: id, public: id === 'avatars' || id === 'exercise-media' });
  }
  for (const { name, ...values } of FLAGS) await api(env, 'PATCH', `/rest/v1/feature_flags?name=eq.${name}`, values);
  await api(env, 'PATCH', '/rest/v1/feature_gates?feature_key=not.is.null', { required_tier: 'premium' });
  await api(env, 'PATCH', `/rest/v1/feature_gates?feature_key=in.(${FREE_GATES.join(',')})`, { required_tier: 'free' });
  await clear(env);
  const people = [...PERSONAS, ...CROWD];
  const ids = Object.fromEntries(await Promise.all(people.map(async (p, i) => [p.key, await seedPerson(env, p, 101 + i)])));
  await seedCircles(env, ids);
  await insert(env, 'foods', foodCatalog());
  log(`ready: ${PERSONAS.map((p) => `${p.key}@${TEST_EMAIL_DOMAIN}`).join(', ')}, plus ${CROWD.length} generated people and ${circlePlans().length} circles`);
  log('everyone signs in with PASSWORD from scripts/testenv/testenv.mjs');
}

const commands = {
  async start() {
    prepare();
    supabase(['start', '-x', 'studio,imgproxy,edge-runtime,logflare,vector,supavisor,postgres-meta'], { capture: true });
    writeServerEnv();
    await seed();
    log('database ready. Next: node scripts/testenv/testenv.mjs server');
  },
  async reset() { prepare(); supabase(['db', 'reset', '--local'], { capture: true }); writeServerEnv(); await seed(); },
  seed,
  server() {
    log(`backend: ${API}`);
    const child = spawn('npx', ['next', 'dev', '-p', String(PORT)], { cwd: WEB, env: serverEnv(), stdio: 'inherit' });
    child.on('exit', (c) => process.exit(c ?? 1));
  },
  /** Unreleased features on or off; reset also turns them off. */
  async features() {
    const on = process.argv[3] !== 'off';
    const env = readEnv();
    await api(env, 'DELETE', `/rest/v1/remote_config_defaults?config_key=in.(${Object.keys(FEATURES).join(',')})`);
    if (on) await insert(env, 'remote_config_defaults', Object.entries(FEATURES).map(([config_key, value]) => ({ config_key, value })));
    log(`${on ? 'on' : 'off'}: ${Object.keys(FEATURES).join(', ')} (a running server notices within a minute)`);
  },
  /** Lets a connected Android emulator or phone reach this environment through 127.0.0.1. */
  android() {
    for (const port of [PORT, new URL(readEnv().NEXT_PUBLIC_SUPABASE_URL).port]) {
      const r = spawnSync('adb', ['reverse', `tcp:${port}`, `tcp:${port}`], { stdio: 'inherit' });
      if (r.status !== 0) die('adb reverse failed: is one emulator running and adb on the PATH?');
    }
    log(`build with: ./gradlew :app:installDebug -PtestEnv=${join(WORK, 'android.properties')}`);
  },
  status() { spawnSync('docker', ['ps', '--filter', `name=${PROJECT}`, '--format', '{{.Names}}\t{{.Status}}'], { stdio: 'inherit' }); },
  stop() { supabase(['stop'], { capture: true }); log('stopped; data is kept for the next start'); },
};

const name = process.argv[2];
if (!Object.hasOwn(commands, name ?? '')) die(`usage: testenv.mjs ${Object.keys(commands).join(' | ')}`);
await commands[name]();
