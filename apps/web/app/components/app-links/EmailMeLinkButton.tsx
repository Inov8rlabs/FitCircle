'use client';

import { Check, Loader2, Mail } from 'lucide-react';
import { useState } from 'react';

import { cn } from '@/lib/utils';
import { useAuthStore } from '@/stores/auth-store';

type State = 'idle' | 'sending' | 'sent' | 'limited' | 'error';

/**
 * "Email me the link" (signed-in, on a computer): asks the server to email the account its own app
 * download links (POST /api/app-links/email). The address is the account's, chosen server-side;
 * the address itself is never shown here (the OpenAI pixel may run on this page after an ad
 * landing sign-up). Hidden while nobody is signed in.
 */
export function EmailMeLinkButton({ className }: { className?: string }) {
  const email = useAuthStore((s) => s.user?.email ?? null);
  const [state, setState] = useState<State>('idle');

  const send = async () => {
    if (state === 'sending' || state === 'sent') return;
    setState('sending');
    try {
      const res = await fetch('/api/app-links/email', { method: 'POST', credentials: 'include' });
      setState(res.ok ? 'sent' : res.status === 429 ? 'limited' : 'error');
    } catch {
      setState('error');
    }
  };

  // Signed out (or the session is still loading): nothing to send to.
  if (!email) return null;

  const label =
    state === 'sending'
      ? 'Sending…'
      : state === 'sent'
        ? 'Sent. Check your inbox'
        : state === 'limited'
          ? 'Already sent. Check your inbox'
          : 'Email me the link';

  return (
    <div className={cn('flex flex-col items-stretch gap-1.5', className)}>
      <button
        type="button"
        onClick={send}
        disabled={state === 'sending' || state === 'sent'}
        data-testid="email-me-link"
        data-state={state}
        aria-live="polite"
        className={cn(
          'inline-flex min-h-touch items-center justify-center gap-2 rounded-xl border px-4 text-subhead font-semibold transition duration-200 ease-ios',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-purple',
          state === 'sent' || state === 'limited'
            ? 'border-brand-green/30 bg-brand-green/10 text-brand-green'
            : 'border-white/10 bg-white/[0.04] text-white hover:bg-white/[0.08] disabled:opacity-70'
        )}
      >
        {state === 'sending' ? (
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
        ) : state === 'sent' || state === 'limited' ? (
          <Check className="h-4 w-4" aria-hidden />
        ) : (
          <Mail className="h-4 w-4" aria-hidden />
        )}
        {label}
      </button>
      {state === 'error' ? (
        <p className="text-center text-caption text-brand-pink" role="status">
          That didn&apos;t send. Try again, or scan the code instead.
        </p>
      ) : (
        <p className="text-center text-caption text-fg-tertiary" data-testid="email-me-address">
          Sent to the email on your account
        </p>
      )}
    </div>
  );
}
