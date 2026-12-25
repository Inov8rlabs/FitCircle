// Next.js instrumentation hook. Initializes Sentry per runtime and wires the
// App Router's request-error hook so uncaught errors in route handlers / server
// components are reported. Handled errors (e.g. the nutrition parse fallbacks)
// are captured explicitly in the service layer.
import * as Sentry from '@sentry/nextjs';
import { assertEnvironmentIsSafe } from './app/lib/env/environment-guard';

export async function register() {
  // First: a test or staging server pointed at production must not serve anything.
  assertEnvironmentIsSafe();
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    await import('./sentry.server.config');
  }
  if (process.env.NEXT_RUNTIME === 'edge') {
    await import('./sentry.edge.config');
  }
}

export const onRequestError = Sentry.captureRequestError;
