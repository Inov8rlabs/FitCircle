import type { ReactNode } from 'react';

import { Logo } from '@/components/ui/logo';
import { cn } from '@/lib/utils';

/**
 * Page frame of the web funnel (/start and its steps): the brand mark, an optional progress
 * label, and one centred column.
 *
 * The home link is a plain <a> (a full page load), never next/link: two of the funnel's pages
 * (/start/ready, /start/done) may run the OpenAI pixel, which must not come along to a page with
 * a form (lib/ad-landing/signup-handoff.ts).
 */
export function FunnelShell({ children, aside, testId }: { children: ReactNode; aside?: ReactNode; testId?: string }) {
  return (
    <main className="relative min-h-dvh overflow-hidden bg-canvas text-white" data-testid={testId}>
      <div aria-hidden className="pointer-events-none absolute inset-0 bg-hero-glow" />
      <div className="relative mx-auto flex min-h-dvh w-full max-w-xl flex-col px-4 pb-10 pt-6 sm:px-6">
        <header className="flex items-center justify-between gap-4">
          {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- a full page load on purpose (see above) */}
          <a href="/" aria-label="FitCircle home">
            <Logo size="sm" />
          </a>
          {aside}
        </header>
        <div className="flex flex-1 flex-col justify-center py-8">{children}</div>
      </div>
    </main>
  );
}

const FOCUS = 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/60';
const BUTTON_BASE = cn(
  'inline-flex min-h-14 w-full select-none items-center justify-center gap-2 rounded-xl px-6 py-3 text-center text-headline font-semibold text-white',
  'transition duration-200 ease-ios active:scale-[0.98] disabled:pointer-events-none disabled:opacity-50',
  FOCUS
);

/** The one primary action of a step (brand gradient). Use on <a> and <button> alike. */
export const FUNNEL_PRIMARY = cn(BUTTON_BASE, 'bg-gradient-brand shadow-glow hover:brightness-110');

/**
 * A secondary action of the same size as the primary one. Two actions of equal weight on one step
 * (the free path beside the paid one, "Skip for now" beside "Save") both use this class.
 */
export const FUNNEL_SECONDARY = cn(BUTTON_BASE, 'border border-hairline bg-surface-raised hover:bg-white/10');

/** A card of the funnel: raised surface with a hairline. */
export const FUNNEL_CARD = 'rounded-xl border border-hairline bg-surface/80 p-5 shadow-ios-sm backdrop-blur-xl';

export function FunnelTitle({ children, sub, testId }: { children: ReactNode; sub?: ReactNode; testId?: string }) {
  return (
    <div className="mb-6">
      <h1 className="text-title1 text-white" data-testid={testId}>
        {children}
      </h1>
      {sub && <p className="mt-2 text-body text-fg-secondary">{sub}</p>}
    </div>
  );
}

/** An inline message under a control. `error` is announced at once; a note is announced politely. */
export function FunnelMessage({ children, tone = 'error', testId }: { children: ReactNode; tone?: 'error' | 'note'; testId?: string }) {
  return (
    <p
      role={tone === 'error' ? 'alert' : 'status'}
      className={cn('mt-3 text-subhead', tone === 'error' ? 'text-brand-orange' : 'text-fg-secondary')}
      data-testid={testId}
    >
      {children}
    </p>
  );
}
