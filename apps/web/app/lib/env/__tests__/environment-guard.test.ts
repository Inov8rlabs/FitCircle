import { describe, expect, it } from 'vitest';
import {
  PRODUCTION_ONLY_KEYS,
  PRODUCTION_SUPABASE_REF,
  assertEnvironmentIsSafe,
  environmentProblems,
} from '../environment-guard';

const local = { APP_ENV: 'test', NEXT_PUBLIC_SUPABASE_URL: 'http://127.0.0.1:55321' };
const prodUrl = `https://${PRODUCTION_SUPABASE_REF}.supabase.co`;

describe('environment guard', () => {
  it('leaves production and undeclared environments alone', () => {
    expect(environmentProblems({ NEXT_PUBLIC_SUPABASE_URL: prodUrl })).toEqual([]);
    expect(environmentProblems({ APP_ENV: 'production', NEXT_PUBLIC_SUPABASE_URL: prodUrl })).toEqual([]);
  });

  it('accepts an isolated server', () => {
    expect(() => assertEnvironmentIsSafe(local)).not.toThrow();
    expect(environmentProblems({ ...local, STRIPE_SECRET_KEY: 'sk_test_x', FCM_PRIVATE_KEY: '' })).toEqual([]);
  });

  it.each(['NEXT_PUBLIC_SUPABASE_URL', 'SUPABASE_URL', 'DATABASE_URL'])('refuses production in %s', (name) => {
    expect(() => assertEnvironmentIsSafe({ ...local, [name]: prodUrl })).toThrow(name);
  });

  it.each([...PRODUCTION_ONLY_KEYS, 'RESEND_API_KEY'])('refuses %s without printing it', (name) => {
    const problems = environmentProblems({ ...local, [name]: 'the-secret-value' });
    expect(problems.join()).toContain(name);
    expect(problems.join()).not.toContain('the-secret-value');
  });

  it('refuses a live Stripe key, an unknown name, a missing database, and staging on production', () => {
    expect(environmentProblems({ ...local, STRIPE_SECRET_KEY: 'sk_live_x' })).toHaveLength(1);
    expect(environmentProblems({ ...local, APP_ENV: 'stagng' })).toHaveLength(1);
    expect(environmentProblems({ APP_ENV: 'test' })).toHaveLength(1);
    expect(environmentProblems({ ...local, APP_ENV: 'staging', VERCEL_ENV: 'production' })).toHaveLength(1);
  });
});
