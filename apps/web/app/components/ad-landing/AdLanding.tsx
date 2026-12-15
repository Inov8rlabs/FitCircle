/**
 * Shared layout of the paid-ad landing pages (/new-year, /photo-food-log, /workouts): one
 * headline, three benefits, real App Store screenshots and one job: get iPhone visitors to the
 * App Store. Campaign links are attribution: the server renders only untagged store links, the
 * site's default Smart App Banner (app-id only) and an untagged QR code. On the client, a
 * ChatGPT-tagged visit (matching UTMs, isChatgptTaggedVisit) switches its store links to the App Store
 * Connect campaign link only while analytics consent is granted (LandingStoreLink).
 *
 * Server-rendered per request (it reads the query string; no data fetching, no auth, nothing
 * stored); the only client code is the tracker and the store links. Copy rules for ad traffic (OpenAI ad policies + our own): general wellness
 * only, no medical or weight-loss claims, no body-image pressure, Fitzy is an "AI assistant"
 * (never a coach), and no invented ratings, reviews, user counts or testimonials.
 */
import type { LucideIcon } from 'lucide-react';
import type { Metadata } from 'next';
import Image from 'next/image';
import Link from 'next/link';

import { AppleGlyph, PlayGlyph } from '@/components/app-links/glyphs';
import { QrCode } from '@/components/app-links/QrCode';
import { Logo } from '@/components/ui/logo';
import { CHATGPT_CAMPAIGNS, classifyLandingUtm, isChatgptTaggedVisit, storeHref, type AdLandingPage, type LandingSearch } from '@/lib/ad-landing/campaigns';
import { cn } from '@/lib/utils';

import { AdLandingTracker } from './AdLandingTracker';
import { LandingStoreLink } from './LandingStoreLink';
import { StickyStoreBar } from './StickyStoreBar';

export interface LandingShot {
  src: string;
  alt: string;
}

export interface AdLandingContent {
  page: AdLandingPage;
  /** Short name for the pixel's page_viewed event, e.g. "New Year landing". */
  pageName: string;
  eyebrow: { icon: LucideIcon; text: string; tone: 'indigo' | 'pink' | 'green' };
  headline: React.ReactNode;
  lead: string;
  benefits: readonly { icon: LucideIcon; title: string; text: string }[];
  /** One or two whole App Store screenshots (public/lp, 600×1298). */
  shots: readonly [LandingShot] | readonly [LandingShot, LandingShot];
  /** Small print under the hero CTA (Pro / trial / AI-estimate disclosures). */
  note: string;
  closingHeadline: string;
}

/** The page's resolved query string (Next's searchParams). */
export type AdLandingSearchParams = Exclude<LandingSearch, string | URLSearchParams>;

/** App Store screenshots in public/lp are 600 × 1298 (the 6.5" 1284 × 2778 set, resized). */
const SHOT_W = 600;
const SHOT_H = 1298;

const TONES = {
  indigo: 'text-brand-indigo bg-brand-indigo/10 border-brand-indigo/25',
  pink: 'text-brand-pink bg-brand-pink/10 border-brand-pink/25',
  green: 'text-brand-green bg-brand-green/10 border-brand-green/25',
} as const;

export function adLandingMetadata(page: AdLandingPage, { title, description }: { title: string; description: string }): Metadata {
  const campaign = CHATGPT_CAMPAIGNS[page];
  const metadata: Metadata = {
    title: { absolute: title },
    description,
    alternates: { canonical: campaign.path },
    openGraph: {
      type: 'website',
      url: `https://www.fitcircle.ai${campaign.path}`,
      siteName: 'FitCircle',
      title,
      description,
      images: [{ url: '/landing/og.jpg', width: 1200, height: 630, alt: 'FitCircle on iPhone' }],
    },
    twitter: { card: 'summary_large_image', title, description, images: ['/landing/og.jpg'] },
    robots: campaign.live ? { index: true, follow: true } : { index: false, follow: false, googleBot: { index: false, follow: false } },
  };
  // The Smart App Banner stays the site's default (app-id only, root layout) for every visit: Safari
  // reads it once at load, the server render must carry no campaign token, so it is never tagged.
  return metadata;
}

function AppStoreButton({
  page,
  placement,
  href,
  tagged,
  className,
}: {
  page: AdLandingPage;
  placement: string;
  href: string;
  tagged: boolean;
  className?: string;
}) {
  return (
    <LandingStoreLink
      page={page}
      tagged={tagged}
      store="app_store"
      placement={placement}
      href={href}
      className={cn(
        'inline-flex h-14 w-full select-none items-center justify-center gap-2.5 rounded-lg bg-gradient-brand px-6 text-headline font-semibold text-white shadow-glow',
        'transition duration-200 ease-ios hover:brightness-110 active:scale-[0.97] sm:w-auto sm:min-w-[300px]',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-purple focus-visible:ring-offset-2 focus-visible:ring-offset-canvas',
        className
      )}
    >
      <AppleGlyph className="h-5 w-5" />
      <span>Download on the App Store</span>
    </LandingStoreLink>
  );
}

function PlayLink({ page, placement, href, tagged }: { page: AdLandingPage; placement: string; href: string; tagged: boolean }) {
  return (
    <LandingStoreLink
      page={page}
      tagged={tagged}
      store="play_store"
      placement={placement}
      href={href}
      className="inline-flex items-center gap-1.5 rounded-full px-2 py-1 text-footnote text-fg-tertiary underline-offset-4 transition hover:text-white hover:underline"
    >
      <PlayGlyph className="h-3.5 w-3.5" />
      Also on Google Play
    </LandingStoreLink>
  );
}

export async function AdLanding({ content, search = {} }: { content: AdLandingContent; search?: AdLandingSearchParams }) {
  const { page, eyebrow, benefits, shots } = content;
  const campaign = CHATGPT_CAMPAIGNS[page];
  const tagged = isChatgptTaggedVisit(campaign, classifyLandingUtm(search));
  // Server render: untagged links only (no campaign token before consent; LandingStoreLink switches).
  const appStore = storeHref(campaign, 'app_store', false);
  const play = storeHref(campaign, 'play_store', false);
  const year = new Date().getFullYear();
  const EyebrowIcon = eyebrow.icon;

  return (
    <div className="min-h-screen overflow-x-clip bg-canvas text-white" data-testid={`ad-landing-${page}`} data-chatgpt-tagged={tagged ? 'true' : 'false'}>
      <AdLandingTracker page={page} pageName={content.pageName} tagged={tagged} />

      <header className="mx-auto flex h-14 max-w-6xl items-center px-4 sm:h-16 sm:px-6">
        <Link href="/" aria-label="FitCircle home">
          <Logo size="sm" />
        </Link>
      </header>

      <main>
        {/* ------------------------------------------------------------ hero */}
        <section className="relative px-4 pb-14 pt-4 sm:px-6 sm:pb-20 sm:pt-10" aria-labelledby="lp-title">
          <div aria-hidden className="pointer-events-none absolute inset-0 bg-hero-glow" />
          <div className="relative mx-auto grid max-w-6xl items-center gap-10 lg:grid-cols-[1.1fr_1fr] lg:gap-14">
            <div className="text-center lg:text-left">
              <p className={cn('mb-4 inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-footnote font-semibold', TONES[eyebrow.tone])}>
                <EyebrowIcon className="h-3.5 w-3.5" aria-hidden />
                {eyebrow.text}
              </p>
              <h1 id="lp-title" className="text-balance text-[38px] font-bold leading-[1.06] tracking-tight sm:text-[54px] lg:text-[60px]">
                {content.headline}
              </h1>
              <p className="mx-auto mt-4 max-w-xl text-pretty text-[17px] leading-[1.5] text-fg-secondary sm:text-[19px] lg:mx-0">{content.lead}</p>

              <div className="mx-auto mt-7 flex max-w-md flex-col items-center gap-2 sm:max-w-none lg:items-start">
                <AppStoreButton page={page} placement="hero" href={appStore} tagged={tagged} />
                <PlayLink page={page} placement="hero" href={play} tagged={tagged} />
              </div>
              <p className="mx-auto mt-4 max-w-md text-pretty text-footnote text-fg-tertiary lg:mx-0">{content.note}</p>
            </div>

            <div className="mx-auto grid w-full max-w-[520px] grid-cols-2 gap-3 sm:gap-5">
              {shots.map((shot, i) => (
                <Image
                  key={shot.src}
                  src={shot.src}
                  alt={shot.alt}
                  width={SHOT_W}
                  height={SHOT_H}
                  sizes="(max-width: 560px) 46vw, 260px"
                  priority={i === 0}
                  className={cn(
                    'h-auto w-full rounded-[22px] border border-white/10 shadow-[0_30px_80px_-20px_rgba(0,0,0,0.8)] sm:rounded-[28px]',
                    shots.length === 1 && 'col-span-2 mx-auto max-w-[300px]',
                    shots.length === 2 && i === 1 && 'translate-y-8'
                  )}
                />
              ))}
            </div>
          </div>
        </section>

        {/* -------------------------------------------------------- benefits */}
        <section aria-label="Why FitCircle" className="border-y border-hairline bg-surface/40 px-4 py-12 sm:px-6 sm:py-16">
          <ul className="mx-auto grid max-w-6xl gap-4 md:grid-cols-3 md:gap-5">
            {benefits.map((b) => (
              <li key={b.title} className="flex gap-4 rounded-2xl border border-glass bg-surface-raised/50 p-5 sm:p-6 md:flex-col">
                <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-white/[0.07]">
                  <b.icon className="h-5 w-5 text-white" aria-hidden />
                </span>
                <div>
                  <h2 className="text-headline text-white">{b.title}</h2>
                  <p className="mt-1 text-callout text-fg-secondary">{b.text}</p>
                </div>
              </li>
            ))}
          </ul>
        </section>

        {/* ------------------------------------------------------- final CTA */}
        <section className="px-4 py-14 text-center sm:px-6 sm:py-20" aria-labelledby="lp-closing">
          <Image src="/brand/fitcircle-icon-512.png" alt="" width={72} height={72} className="mx-auto h-[72px] w-[72px] rounded-[18px] shadow-glow" />
          <h2 id="lp-closing" className="mx-auto mt-6 max-w-2xl text-balance text-[30px] font-bold leading-[1.1] tracking-tight sm:text-[40px]">
            {content.closingHeadline}
          </h2>
          <div className="mx-auto mt-7 flex max-w-md flex-col items-center gap-2">
            <AppStoreButton page={page} placement="footer" href={appStore} tagged={tagged} />
            <PlayLink page={page} placement="footer" href={play} tagged={tagged} />
          </div>
          {/* Desktop visitors: scan to open the App Store on an iPhone (always the untagged link: server-rendered). */}
          <div className="mt-10 hidden items-center justify-center gap-4 lg:flex">
            <QrCode value={appStore} size={96} label="QR code: scan with your iPhone camera to get FitCircle on the App Store" />
            <p className="max-w-[200px] text-left text-subhead text-fg-secondary">On a computer? Scan with your iPhone camera.</p>
          </div>
        </section>
      </main>

      {/* Extra bottom padding on phones keeps the legal links clear of the sticky App Store bar. */}
      <footer className="border-t border-hairline px-4 pb-28 pt-8 sm:px-6 lg:pb-8">
        <nav aria-label="Legal" className="mx-auto flex max-w-6xl flex-wrap justify-center gap-x-5 gap-y-2 text-footnote text-fg-secondary">
          <Link href="/" className="hover:text-white">FitCircle</Link>
          <Link href="/support" className="hover:text-white">Support</Link>
          <Link href="/terms" className="hover:text-white">Terms</Link>
          <Link href="/privacy" className="hover:text-white">Privacy</Link>
          <Link href="/privacy-choices" className="hover:text-white">Your Privacy Choices</Link>
        </nav>
        <p className="mx-auto mt-5 max-w-3xl text-center text-caption text-fg-tertiary">
          © {year} Inov8r Labs. iPhone and App Store are trademarks of Apple Inc. Google Play is a trademark of Google LLC.
        </p>
      </footer>

      <StickyStoreBar page={page} href={appStore} tagged={tagged} />
    </div>
  );
}
