/**
 * Keeps test and staging servers away from production.
 *
 * APP_ENV=test (local) or APP_ENV=staging (hosted) declares a non-production
 * server. Such a server refuses to start when it is pointed at the production
 * database, or holds a credential that could reach a real person or real money.
 * With APP_ENV unset (production today) nothing is checked.
 */
export const PRODUCTION_SUPABASE_REF = 'iltcscgbmjbizvyepieo';

/** Credentials with no test mode: present means a real push, conversion or purchase lookup. */
export const PRODUCTION_ONLY_KEYS = [
  'FCM_PRIVATE_KEY',
  'GA4_MP_API_SECRET',
  'OPENAI_ADS_API_KEY',
  'GOOGLE_ADS_SA_KEY',
  'APPLE_ADS_PRIVATE_KEY',
  'ASC_PRIVATE_KEY',
  'ASC_ANALYTICS_PRIVATE_KEY',
  'GOOGLE_PLAY_SA_KEY',
  'AMPLITUDE_SERVER_API_KEY',
  'AMPLITUDE_SECRET_KEY',
] as const;

type Env = Record<string, string | undefined>;

export function isIsolatedEnvironment(env: Env = process.env): boolean {
  return env.APP_ENV === 'test' || env.APP_ENV === 'staging';
}

/** Every reason this server must not start. Never includes a value, only names. */
export function environmentProblems(env: Env = process.env): string[] {
  const appEnv = env.APP_ENV?.trim();
  if (!appEnv || appEnv === 'production') return [];
  if (!isIsolatedEnvironment(env)) return ['APP_ENV must be production, staging or test'];

  const problems: string[] = [];
  if (env.VERCEL_ENV === 'production') {
    problems.push(`APP_ENV=${appEnv} is set on the production deployment`);
  }
  if (!env.NEXT_PUBLIC_SUPABASE_URL) problems.push('NEXT_PUBLIC_SUPABASE_URL is not set');
  for (const name of ['NEXT_PUBLIC_SUPABASE_URL', 'SUPABASE_URL', 'DATABASE_URL']) {
    if (env[name]?.includes(PRODUCTION_SUPABASE_REF)) problems.push(`${name} points at the production database`);
  }
  for (const name of PRODUCTION_ONLY_KEYS) {
    if (env[name]?.trim()) problems.push(`${name} must not be set outside production`);
  }
  const stripe = env.STRIPE_SECRET_KEY?.trim();
  if (stripe && !/^(sk|rk)_test_/.test(stripe)) problems.push('STRIPE_SECRET_KEY is not a test-mode key');
  if (env.RESEND_API_KEY?.trim()) problems.push('RESEND_API_KEY must not be set outside production');
  return problems;
}

export function assertEnvironmentIsSafe(env: Env = process.env): void {
  const problems = environmentProblems(env);
  if (problems.length > 0) {
    throw new Error(`[environment-guard] Refusing to start:\n- ${problems.join('\n- ')}`);
  }
}
