'use client';

import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';

import { wave0Client } from '@/lib/api/wave0-client';
import { webClientTimezone } from '@/lib/api/web-client-headers';
import {
  isCompleted,
  readCheckoutStatus,
  WELCOME_SIGN_IN_LINE,
  welcomePaidHeadline,
  welcomePaidLine,
  type CheckoutStatus,
  type CommitmentDay,
} from '@/lib/funnel/status';

interface PaidState {
  status: CheckoutStatus & { state: 'trial_started' | 'active' };
  /** null = the person has no commitment; undefined = it could not be read. */
  commitment: CommitmentDay | null | undefined;
}

const PaidContext = createContext<PaidState | null>(null);

/**
 * The paid state of /welcome/app (docs/CONVERSION_SPRINT_SPEC.md §5.7).
 *
 * It is shown only when GET /api/billing/checkout/status?latest=1 reports `trial_started` or
 * `active`: a web checkout this person completed. Nothing else turns it on, so Pro from a rewarded
 * pass, a referral or a complimentary grant leaves the page exactly as it is, and so does a
 * signed-out visitor (401) or any failed read.
 *
 * The provider makes the one request (plus the commitment, for the day number); WelcomeTitle and
 * WelcomeSubtitle render their children, today's copy, until a paid state is known. The account's
 * email address is never rendered: the OpenAI pixel can run on this page.
 */
export function WelcomePaidProvider({ children }: { children: ReactNode }) {
  const [paid, setPaid] = useState<PaidState | null>(null);

  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const res = await fetch('/api/billing/checkout/status?latest=1', { cache: 'no-store', credentials: 'include' });
        if (!res.ok) return;
        const status = readCheckoutStatus(await res.json());
        if (!isCompleted(status)) return;
        let commitment: CommitmentDay | null | undefined;
        try {
          commitment = (await wave0Client.getCommitment()).commitment;
        } catch {
          commitment = undefined; // not known: the headline then names no day
        }
        if (alive) setPaid({ status, commitment });
      } catch {
        // Unreadable: the page stays exactly as it is.
      }
    };
    void load();
    return () => {
      alive = false;
    };
  }, []);

  return <PaidContext.Provider value={paid}>{children}</PaidContext.Provider>;
}

/** The headline: `children` (today's) unless a paid state is known. */
export function WelcomeTitle({ children }: { children: ReactNode }) {
  const paid = useContext(PaidContext);
  if (!paid) return <>{children}</>;
  return <span data-testid="welcome-paid-title">{welcomePaidHeadline(paid.commitment)}</span>;
}

/** The line under the headline: `children` (today's) unless a paid state is known. */
export function WelcomeSubtitle({ children }: { children: ReactNode }) {
  const paid = useContext(PaidContext);
  if (!paid) return <>{children}</>;
  return (
    <span data-testid="welcome-paid-subtitle">
      {/* The person's own trial date and amount: kept out of session replay. */}
      <span className="amp-block block" data-testid="welcome-paid-line">
        {welcomePaidLine(paid.status, webClientTimezone())}
      </span>
      <span className="mt-2 block">{WELCOME_SIGN_IN_LINE}</span>
    </span>
  );
}
