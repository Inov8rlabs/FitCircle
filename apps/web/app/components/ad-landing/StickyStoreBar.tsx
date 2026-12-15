'use client';

import Image from 'next/image';
import { useEffect, useState } from 'react';

import type { AdLandingPage } from '@/lib/ad-landing/campaigns';
import { cn } from '@/lib/utils';

import { LandingStoreLink } from './LandingStoreLink';

/** data-testid values of the page's in-flow App Store buttons (see AdLanding). */
const IN_FLOW_CTA_IDS = ['lp-store-app_store-hero', 'lp-store-app_store-footer'] as const;

/**
 * Phone-width "get the app" bar pinned to the bottom of an ad landing page. Safari's Smart App
 * Banner does not appear in in-app browsers (ChatGPT's iOS app opens ad links in one), so this is
 * the page's own always-reachable way to the App Store. It shows only while neither in-flow App
 * Store button is on screen, so there is never a second button next to the first. It sits above
 * the cookie banner while that is open (the banner publishes its height as --fc-consent-h).
 */
export function StickyStoreBar({ page, href, tagged }: { page: AdLandingPage; href: string; tagged: boolean }) {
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
      <LandingStoreLink
        page={page}
        tagged={tagged}
        store="app_store"
        placement="sticky"
        href={href}
        className="mx-auto flex max-w-md items-center gap-3 rounded-2xl border border-white/10 bg-surface-raised/95 p-2.5 pr-3 backdrop-blur-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-purple"
      >
        <Image src="/brand/fitcircle-icon-512.png" alt="" width={44} height={44} className="h-11 w-11 shrink-0 rounded-[11px]" />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-subhead font-semibold text-white">FitCircle</span>
          <span className="block truncate text-footnote text-fg-secondary">Free on the App Store</span>
        </span>
        <span className="shrink-0 rounded-full bg-gradient-brand px-5 py-2 text-subhead font-semibold text-white">
          Get
        </span>
      </LandingStoreLink>
    </div>
  );
}
