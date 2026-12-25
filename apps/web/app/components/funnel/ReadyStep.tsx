'use client';

import { ArrowRight, CircleCheck } from 'lucide-react';

import { READY_BODY, READY_CTA, READY_TITLE } from '@/lib/funnel/copy';
import { FUNNEL_FINISH_PATH } from '@/lib/funnel/links';

import { FUNNEL_PRIMARY, FunnelShell } from './FunnelShell';
import { useFunnelStepViewed } from './hooks';

/**
 * /start/ready: the first page after a funnel sign-up (docs/CONVERSION_SPRINT_SPEC.md §5.4).
 *
 * It exists so the registration conversion can be reported right after sign-up
 * (LandingRegistrationPixel, mounted by the page), and so it has NO form field: the OpenAI pixel
 * may run here, and it must never see a field (lib/ad-landing/signup-handoff.ts). For the same
 * reason the one way on is a plain <a> (a full page load), never next/link or the router: the
 * pixel does not come along to /start/finish, which has height, weight and sex fields.
 *
 * Nothing has been saved at this point, so the page does not say so.
 */
export function ReadyStep() {
  useFunnelStepViewed('ready');
  return (
    <FunnelShell testId="funnel-ready">
      <div className="flex flex-col items-center text-center">
        <span className="flex h-16 w-16 items-center justify-center rounded-full bg-brand-green/20 text-brand-green">
          <CircleCheck className="h-9 w-9" aria-hidden />
        </span>
        <h1 className="mt-5 text-title1 text-white" data-testid="ready-title">
          {READY_TITLE}
        </h1>
        <p className="mt-2 text-body text-fg-secondary">{READY_BODY}</p>
        {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- a full page load on purpose (see above) */}
        <a href={FUNNEL_FINISH_PATH} className={`${FUNNEL_PRIMARY} mt-8`} data-testid="ready-continue">
          {READY_CTA}
          <ArrowRight className="h-5 w-5" aria-hidden />
        </a>
      </div>
    </FunnelShell>
  );
}
