#!/usr/bin/env node
/** Signs in as every fake person and checks what the server tells the apps. Usage: node scripts/testenv/smoke.mjs */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PERSONAS, TEST_EMAIL_DOMAIN } from './personas.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const BASE = process.env.TESTENV_API || 'http://localhost:3101';
if (!/^http:\/\/(localhost|127\.0\.0\.1):/.test(BASE)) throw new Error('local test environment only');
const password = process.env.TESTENV_PASSWORD || readFileSync(join(here, 'testenv.mjs'), 'utf8').match(/TESTENV_PASSWORD \|\| '(.*?)'/)[1];

const failures = [];
const check = (who, what, ok, got) => { if (!ok) failures.push(`${who}: ${what} (got ${JSON.stringify(got)?.slice(0, 200)})`); };

async function call(method, path, { token, body, headers = {} } = {}) {
  const r = await fetch(BASE + path, {
    method, redirect: 'manual', signal: AbortSignal.timeout(60_000), body: body && JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', 'X-Client-Timezone': 'America/New_York', 'X-App-Platform': 'ios', 'X-App-Version': '1.2.2', 'X-Client-Features': 'conversion@1,paywall_exit_save@1,journal@1', ...(token && { Authorization: `Bearer ${token}` }), ...headers },
  });
  const text = await r.text();
  let json; try { json = JSON.parse(text); } catch { json = null; }
  return { status: r.status, json, text };
}
const deep = (o, k) => { if (!o || typeof o !== 'object') return; if (typeof o[k] === 'string') return o[k]; for (const v of Object.values(o)) { const f = deep(v, k); if (f) return f; } };

const PATHS = ['/api/mobile/profile', '/api/mobile/circles', '/api/mobile/chats', '/api/mobile/streaks/engagement', '/api/mobile/vitals/summary', '/api/mobile/food-log', '/api/mobile/paywall/config', '/api/mobile/rewards', '/api/mobile/home-feed?cards=header@1,hydration@1'];

async function person(p) {
  const login = await call('POST', '/api/mobile/auth/login', { body: { email: `${p.key}@${TEST_EMAIL_DOMAIN}`, password } });
  const token = deep(login.json, 'access_token') ?? deep(login.json, 'accessToken');
  check(p.key, 'signs in', login.status === 200 && token, login.status);
  if (!token) return;
  const e = await call('GET', '/api/mobile/entitlements', { token });
  const tier = deep(e.json, 'tier');
  check(p.key, `has the ${p.profile.subscription_tier ?? 'free'} plan`, tier === (p.profile.subscription_tier ?? 'free'), tier);
  for (const path of PATHS) {
    const r = await call('GET', path, { token, headers: path.includes('home-feed') ? { 'X-Feed-Schema': '1' } : {} });
    check(p.key, `GET ${path.split('?')[0]}`, r.status === 200, [r.status, r.json?.error]);
  }
}
await Promise.all(PERSONAS.map(person));
const anon = await call('GET', '/api/mobile/rewards');
check('signed out', 'is refused', anon.status === 401, anon.status);
for (const path of ['/', '/login', '/register', '/new-year', '/photo-food-log', '/upgrade']) {
  const r = await call('GET', path);
  check('web', path, r.status < 400, r.status);
}
if (failures.length) { console.error(`${failures.length} failed\n- ${failures.join('\n- ')}`); process.exit(1); }
console.log(`all checks passed for ${PERSONAS.length} people and 6 web pages`);
