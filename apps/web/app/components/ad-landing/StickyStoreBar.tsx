'use client';

import { ArrowRight } from 'lucide-react';
import { useEffect, useState } from 'react';

import { AppleGlyph, PlayGlyph } from '@/components/app-links/glyphs';
import type { AdLandingPage } from '@/lib/ad-landing/campaigns';
import type { DevicePlatform } from '@/lib/app-links';
import { cn } from '@/lib/utils';

import { LandingSignupLink } from './LandingSignupLink';
import { LandingStoreLink } from './LandingStoreLink';

/** data-testid values of the page's in-flow "Start free" buttons (see AdLanding). */
export const IN_FLOW_CTA_IDS = ['lp-signup-hero', 'lp-signup-final'] as const;

/**
 * Phone-width bar pinned to the bottom of an ad landing page: "Start free" and the phone's store.
 * Safari's Smart App Banner does not appear in in-app browsers (ChatGPT's iOS app opens ad links in
 * one), so this is the page's own always-reachable way in. It shows only while neither in-flow
 * "Start free" button is on screen, so there is never a second one next to the first. It sits above
 * the cookie banner while that is open (the banner publishes its height as --fc-consent-h).
 */
export function StickyStoreBar({
  page,
  tagged,
  platform,
  appStore,
  play,
  funnel = false,
}: {
  page: AdLandingPage;
  tagged: boolean;
  platform: DevicePlatform;
  appStore: string;
  play: string;
  /** The web funnel is on (resolved on the server); see LandingSignupLink. */
  funnel?: boolean;
}) {
  const [show, setShow] = useState(false);

  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined') return;
    const targets = IN_FLOW_CTA_IDS.map((id) => document.querySelector(`[data-testid="${id}"]`)).filter(
      (el): el is Element => el !== null
    );
    if (targets.length === 0) return;
    const visible = new Map<Element, boolean>(targets.map((t) => [t, true]));
    const observer = new IntersectionObserver((entries) => {
      for (const e of entries) visible.set(e.target, e.isIntersecting);
      setShow(![...visible.values()].some(Boolean));
    });
    targets.forEach((t) => observer.observe(t));
    return () => observer.disconnect();
  }, []);

  const android = platform === 'android';

  return (
    <div
      // inert while hidden: not focusable, not read out, not tappable.
      inert={!show}
      data-testid="lp-sticky-store-bar"
      data-visible={show ? 'true' : 'false'}
      style={{ bottom: 'calc(var(--fc-consent-h, 0px) + env(safe-area-inset-bottom, 0px))' }}
      className={cn(
        'fixed inset-x-0 z-40 px-3 pb-3 lg:hidden',
        'motion-safe:transition-[transform,opacity] motion-safe:duration-300 motion-safe:ease-ios',
        show ? 'translate-y-0 opacity-100' : 'pointer-events-none translate-y-4 opacity-0'
      )}
    >
      <div className="mx-auto flex max-w-md items-center gap-2 rounded-2xl border border-white/10 bg-surface-raised/95 p-2 shadow-ios-lg backdrop-blur-xl">
        <LandingSignupLink
          page={page}
          tagged={tagged}
          placement="sticky"
          funnel={funnel}
          className="flex h-12 flex-1 items-center justify-center gap-1.5 rounded-xl bg-gradient-brand px-4 text-headline font-semibold text-white shadow-glow focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
        >
          Start free
          <ArrowRight className="h-4 w-4" aria-hidden />
        </LandingSignupLink>
        <LandingStoreLink
          page={page}
          tagged={tagged}
          store={android ? 'play_store' : 'app_store'}
          placement="sticky"
          href={android ? play : appStore}
          className="flex h-12 shrink-0 items-center justify-center gap-2 rounded-xl border border-white/15 bg-white/[0.06] px-4 text-subhead font-semibold text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-purple"
        >
          {android ? <PlayGlyph className="h-4 w-4" /> : <AppleGlyph className="h-5 w-5" />}
          Get the app
        </LandingStoreLink>
      </div>
    </div>
  );
}
