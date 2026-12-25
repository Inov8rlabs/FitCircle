/**
 * Shared layout of the paid-ad landing pages (/new-year, /photo-food-log, /workouts). One selling
 * point per page, then two ways in: "Start free" (create the account on the web: the measurable
 * conversion, docs/CHATGPT_ADS_WEB_SIGNUP.md) and "get the app" (App Store / Google Play on a phone,
 * a QR code and "Text it to my phone" on a computer).
 *
 * Campaign links are attribution: the server renders only untagged store links, the site's default
 * Smart App Banner (app-id only) and an untagged QR code. On the client, a ChatGPT-tagged visit
 * (matching UTMs, isChatgptTaggedVisit) switches its store links to the App Store Connect campaign
 * link only while analytics consent is granted (LandingStoreLink). The "Start free" link carries the
 * page key only (LandingSignupLink).
 *
 * Every link that stays on fitcircle.ai is a plain <a> (a full page load), never next/link: the
 * OpenAI pixel may run on this page (marketing consent) and must not come along to a page with a
 * form (lib/ad-landing/signup-handoff.ts).
 *
 * Server-rendered per request (it reads the query string, the user agent and the web_funnel switch;
 * no auth, nothing stored). Copy rules for ad traffic (OpenAI ad policies + our own): general wellness
 * only, no medical or weight-loss claims, no body-image pressure, Fitzy is an "AI assistant" (never
 * a coach), and no invented ratings, reviews, user counts or testimonials.
 */
import { ArrowRight, Check, HeartPulse, QrCode as QrIcon, Smartphone, type LucideIcon } from 'lucide-react';
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import Image from 'next/image';

import { AppleGlyph, PlayGlyph } from '@/components/app-links/glyphs';
import { QrCode } from '@/components/app-links/QrCode';
import { TextMeLink } from '@/components/app-links/TextMeLink';
import { Reveal } from '@/components/landing/Reveal';
import { Logo } from '@/components/ui/logo';
import { CHATGPT_CAMPAIGNS, classifyLandingUtm, isChatgptTaggedVisit, storeHref, type AdLandingPage, type LandingSearch } from '@/lib/ad-landing/campaigns';
import { detectPlatform, type DevicePlatform } from '@/lib/app-links';
import { webFunnelOn } from '@/lib/funnel/server';
import { cn } from '@/lib/utils';

import styles from './ad-landing.module.css';
import { AdLandingTracker } from './AdLandingTracker';
import { LandingSignupLink } from './LandingSignupLink';
import { LandingStoreLink } from './LandingStoreLink';
import { StickyStoreBar } from './StickyStoreBar';

export interface LandingShot {
  src: string;
  alt: string;
}

type Tone = 'indigo' | 'pink' | 'green' | 'orange' | 'purple';

export interface AdLandingContent {
  page: AdLandingPage;
  /** Short name for the pixel's page_viewed event, e.g. "New Year landing". */
  pageName: string;
  eyebrow: { icon: LucideIcon; text: string; tone: Tone };
  headline: React.ReactNode;
  lead: string;
  /** Three short, non-numeric labels that float around the hero frames. */
  chips: readonly [HeroChip, HeroChip, HeroChip];
  /** App Store frames (public/lp, 600×1298): [front, back left, back right]. */
  shots: readonly [LandingShot, LandingShot, LandingShot];
  /** Step 3 of "How it works", after "create your account" and "get the app". */
  firstStep: { icon: LucideIcon; title: string; text: string };
  benefitsHeadline: string;
  benefits: readonly { icon: LucideIcon; title: string; text: string; tone: Tone }[];
  /** Small print under the hero CTAs (Pro / trial / AI-estimate disclosures). */
  note: string;
  closingHeadline: string;
}

export interface HeroChip {
  icon: LucideIcon;
  label: string;
  tone: Tone;
}

/** The page's resolved query string (Next's searchParams). */
export type AdLandingSearchParams = Exclude<LandingSearch, string | URLSearchParams>;

/** App Store screenshots in public/lp are 600 × 1298 (the 6.5" 1284 × 2778 set, resized). */
const SHOT_W = 600;
const SHOT_H = 1298;

const PILL: Record<Tone, string> = {
  indigo: 'text-brand-indigo bg-brand-indigo/10 border-brand-indigo/25',
  pink: 'text-brand-pink bg-brand-pink/10 border-brand-pink/25',
  green: 'text-brand-green bg-brand-green/10 border-brand-green/25',
  orange: 'text-brand-orange bg-brand-orange/10 border-brand-orange/25',
  purple: 'text-brand-purple bg-brand-purple/10 border-brand-purple/25',
};
const ICON_BG: Record<Tone, string> = {
  indigo: 'bg-gradient-indigo',
  pink: 'bg-gradient-brand',
  green: 'bg-gradient-green',
  orange: 'bg-gradient-orange',
  purple: 'bg-gradient-brand',
};

const FOCUS = 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-purple focus-visible:ring-offset-2 focus-visible:ring-offset-canvas';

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

// --------------------------------------------------------------- CTAs

function StartFree({ page, tagged, funnel, placement, className }: { page: AdLandingPage; tagged: boolean; funnel: boolean; placement: string; className?: string }) {
  return (
    <LandingSignupLink
      page={page}
      tagged={tagged}
      funnel={funnel}
      placement={placement}
      className={cn(
        styles.sheen,
        'group inline-flex h-14 w-full select-none items-center justify-center gap-2 rounded-lg bg-gradient-brand px-7 text-headline font-semibold text-white shadow-glow',
        'transition duration-200 ease-ios hover:brightness-110 active:scale-[0.97] sm:w-auto sm:min-w-[220px]',
        FOCUS,
        className
      )}
    >
      Start free
      <ArrowRight className="h-5 w-5 transition-transform duration-200 ease-ios group-hover:translate-x-0.5" aria-hidden />
    </LandingSignupLink>
  );
}

const SECONDARY =
  'inline-flex h-14 w-full select-none items-center justify-center gap-2.5 rounded-lg border border-white/15 bg-white/[0.04] px-6 text-headline font-semibold text-white transition duration-200 ease-ios hover:bg-white/[0.08] active:scale-[0.97] sm:w-auto';

/** The device's way to the app: App Store (iPhone), Google Play (Android) or the #get-app section (computer). */
function GetAppCta({
  page,
  tagged,
  placement,
  platform,
  appStore,
  play,
}: {
  page: AdLandingPage;
  tagged: boolean;
  placement: string;
  platform: DevicePlatform;
  appStore: string;
  play: string;
}) {
  if (platform === 'android') {
    return (
      <LandingStoreLink page={page} tagged={tagged} store="play_store" placement={placement} href={play} className={cn(SECONDARY, FOCUS)}>
        <PlayGlyph className="h-5 w-5" />
        Get it on Google Play
      </LandingStoreLink>
    );
  }
  if (platform === 'ios') {
    return (
      <LandingStoreLink page={page} tagged={tagged} store="app_store" placement={placement} href={appStore} className={cn(SECONDARY, FOCUS)}>
        <AppleGlyph className="h-5 w-5" />
        Get the iPhone app
      </LandingStoreLink>
    );
  }
  return (
    <a href="#get-app" className={cn(SECONDARY, FOCUS)} data-testid={`lp-get-app-${placement}`}>
      <QrIcon className="h-5 w-5" aria-hidden />
      Get it on your phone
    </a>
  );
}

// --------------------------------------------------------------- hero visual

/** Three App Store frames fanned around the FitCircle ring, with floating labels. Pure CSS motion. */
function Showcase({ shots, chips }: { shots: AdLandingContent['shots']; chips: AdLandingContent['chips'] }) {
  const [front, left, right] = shots;
  const frame = 'h-auto w-full rounded-[24px] border border-white/10 shadow-[0_30px_80px_-20px_rgba(0,0,0,0.85)] sm:rounded-[30px]';
  const chipPos = [
    'left-0 top-[14%] sm:-left-2',
    'right-0 top-[46%] sm:-right-3',
    'bottom-[9%] left-[6%] hidden xs:flex',
  ];
  return (
    <div className="relative mx-auto h-[min(118vw,540px)] w-full max-w-[540px] sm:h-[600px]" data-testid="lp-showcase">
      <div aria-hidden className={cn('pointer-events-none absolute left-1/2 top-1/2 aspect-square w-[92%] -translate-x-1/2 -translate-y-1/2 rounded-full', styles.ringSoft)} />
      <div aria-hidden className={cn('pointer-events-none absolute left-1/2 top-1/2 aspect-square w-[84%] -translate-x-1/2 -translate-y-1/2 rounded-full', styles.ring)} />

      <div className={cn('absolute left-[3%] top-[12%] w-[38%] opacity-80 sm:left-[2%]', styles.frame)} style={{ ['--tilt' as string]: '-8deg' }}>
        <div className={styles.float} style={{ ['--float-delay' as string]: '-2.5s' }}>
          <Image src={left.src} alt={left.alt} width={SHOT_W} height={SHOT_H} sizes="(max-width: 640px) 38vw, 205px" className={frame} />
        </div>
      </div>
      <div className={cn('absolute right-[3%] top-[12%] w-[38%] opacity-80 sm:right-[2%]', styles.frame)} style={{ ['--tilt' as string]: '8deg' }}>
        <div className={styles.float} style={{ ['--float-delay' as string]: '-5s' }}>
          <Image src={right.src} alt={right.alt} width={SHOT_W} height={SHOT_H} sizes="(max-width: 640px) 38vw, 205px" className={frame} />
        </div>
      </div>
      <div className="absolute left-1/2 top-[3%] z-10 w-[50%] -translate-x-1/2">
        <div className={styles.float}>
          <Image src={front.src} alt={front.alt} width={SHOT_W} height={SHOT_H} sizes="(max-width: 640px) 50vw, 270px" priority fetchPriority="high" className={frame} />
        </div>
      </div>

      {chips.map((c, i) => (
        <div
          key={c.label}
          aria-hidden
          className={cn(
            'absolute z-20 flex items-center gap-2 rounded-2xl border border-white/10 bg-surface-raised/85 py-2 pl-2 pr-3.5 shadow-ios-lg backdrop-blur-xl',
            styles.chip,
            chipPos[i]
          )}
          style={{ ['--chip-delay' as string]: `${350 + i * 220}ms` }}
        >
          <span className={cn('flex h-7 w-7 items-center justify-center rounded-full text-white', ICON_BG[c.tone])}>
            <c.icon className="h-3.5 w-3.5" />
          </span>
          <span className="whitespace-nowrap text-footnote font-semibold text-white">{c.label}</span>
        </div>
      ))}
    </div>
  );
}

// --------------------------------------------------------------- page

export async function AdLanding({ content, search = {} }: { content: AdLandingContent; search?: AdLandingSearchParams }) {
  const { page, eyebrow, benefits, firstStep } = content;
  const campaign = CHATGPT_CAMPAIGNS[page];
  const tagged = isChatgptTaggedVisit(campaign, classifyLandingUtm(search));
  const platform = detectPlatform((await headers()).get('user-agent'));
  // Kill switch of the web funnel: off (the default) keeps "Start free" on /register.
  const funnel = await webFunnelOn();
  // Server render: untagged links only (no campaign token before consent; LandingStoreLink switches).
  const appStore = storeHref(campaign, 'app_store', false);
  const play = storeHref(campaign, 'play_store', false);
  const year = new Date().getFullYear();
  const EyebrowIcon = eyebrow.icon;

  const steps = [
    { icon: Check, title: 'Create your free account', text: 'Takes about a minute, right here on the web. No card needed.' },
    { icon: Smartphone, title: 'Get the app', text: 'Install FitCircle on your iPhone or Android phone and sign in with the same email.' },
    firstStep,
  ];

  return (
    <div className="min-h-screen overflow-x-clip bg-canvas text-white" data-testid={`ad-landing-${page}`} data-chatgpt-tagged={tagged ? 'true' : 'false'} data-platform={platform}>
      <AdLandingTracker page={page} pageName={content.pageName} tagged={tagged} />

      <header className="relative z-30 mx-auto flex h-14 max-w-6xl items-center justify-between px-4 sm:h-16 sm:px-6">
        {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- a full page load on purpose (see the file header) */}
        <a href="/" aria-label="FitCircle home" className={cn('rounded-md', FOCUS)}>
          <Logo size="sm" />
        </a>
        <a href="/login" className={cn('rounded-full px-3 py-1.5 text-subhead font-semibold text-fg-secondary transition hover:text-white', FOCUS)} data-testid="lp-login">
          Log in
        </a>
      </header>

      <main>
        {/* ------------------------------------------------------------ hero */}
        <section className="relative px-4 pb-12 pt-2 sm:px-6 sm:pb-20 sm:pt-8" aria-labelledby="lp-title">
          <div aria-hidden className="pointer-events-none absolute inset-0 bg-hero-glow" />
          <div className="relative mx-auto grid max-w-6xl items-center gap-6 lg:grid-cols-[1.05fr_1fr] lg:gap-12">
            <div className="text-center lg:text-left">
              <p className={cn('mb-4 inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-footnote font-semibold', PILL[eyebrow.tone])}>
                <EyebrowIcon className="h-3.5 w-3.5" aria-hidden />
                {eyebrow.text}
              </p>
              <h1 id="lp-title" className="text-balance text-[40px] font-bold leading-[1.04] tracking-tight sm:text-[56px] lg:text-[64px]">
                {content.headline}
              </h1>
              <p className="mx-auto mt-4 max-w-xl text-pretty text-[17px] leading-[1.5] text-fg-secondary sm:text-[19px] lg:mx-0">{content.lead}</p>

              <div className="mx-auto mt-7 flex max-w-md flex-col gap-3 sm:max-w-none sm:flex-row sm:justify-center lg:justify-start">
                <StartFree page={page} tagged={tagged} funnel={funnel} placement="hero" />
                <GetAppCta page={page} tagged={tagged} placement="hero" platform={platform} appStore={appStore} play={play} />
              </div>

              <ul className="mx-auto mt-5 flex max-w-md flex-wrap justify-center gap-x-5 gap-y-2 text-footnote text-fg-tertiary sm:max-w-none lg:justify-start">
                <li className="inline-flex items-center gap-1.5">
                  <Check className="h-3.5 w-3.5 text-brand-green" aria-hidden /> Free account, no card needed
                </li>
                <li className="inline-flex items-center gap-1.5">
                  <Smartphone className="h-3.5 w-3.5 text-brand-indigo" aria-hidden /> iPhone &amp; Android
                </li>
                <li className="inline-flex items-center gap-1.5">
                  <HeartPulse className="h-3.5 w-3.5 text-brand-pink" aria-hidden /> Works with Apple Health &amp; Health Connect
                </li>
              </ul>
              <p className="mx-auto mt-4 max-w-md text-pretty text-caption text-fg-tertiary lg:mx-0">{content.note}</p>
            </div>

            <Showcase shots={content.shots} chips={content.chips} />
          </div>
        </section>

        {/* ---------------------------------------------------- how it works */}
        <section aria-labelledby="lp-how" className="border-y border-hairline bg-surface/40 px-4 py-14 sm:px-6 sm:py-20">
          <div className="mx-auto max-w-6xl">
            <Reveal className="text-center">
              <p className="text-footnote font-semibold uppercase tracking-[0.14em] text-brand-purple">How it works</p>
              <h2 id="lp-how" className="mt-2 text-balance text-[30px] font-bold leading-[1.1] tracking-tight sm:text-[40px]">
                Up and running in three steps.
              </h2>
            </Reveal>
            <div className="mt-10">
              <ol className="grid gap-4 md:grid-cols-3 md:gap-5">
              {steps.map((s, i) => (
                <Reveal as="li" key={s.title} delay={i * 110} className="relative rounded-2xl border border-glass bg-surface-raised/60 p-5 sm:p-6">
                  <div className="flex items-center gap-3 md:flex-col md:items-start">
                    <span className="relative flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-gradient-brand text-headline font-bold text-white shadow-glow">
                      {i + 1}
                    </span>
                    <h3 className="text-headline text-white">{s.title}</h3>
                  </div>
                  <p className="mt-2 text-callout text-fg-secondary md:mt-3">{s.text}</p>
                </Reveal>
              ))}
              </ol>
            </div>
          </div>
        </section>

        {/* -------------------------------------------------------- benefits */}
        <section aria-labelledby="lp-why" className="px-4 py-14 sm:px-6 sm:py-20">
          <div className="mx-auto max-w-6xl">
            <Reveal>
              <h2 id="lp-why" className="mx-auto max-w-2xl text-balance text-center text-[30px] font-bold leading-[1.1] tracking-tight sm:text-[40px]">
                {content.benefitsHeadline}
              </h2>
            </Reveal>
            <ul className="mt-10 grid gap-4 md:grid-cols-3 md:gap-5">
              {benefits.map((b, i) => (
                <Reveal as="li" key={b.title} delay={i * 110} className="group relative overflow-hidden rounded-2xl border border-glass bg-surface-raised/50 p-6">
                  <div aria-hidden className={cn('absolute -right-10 -top-10 h-32 w-32 rounded-full opacity-20 blur-2xl transition-opacity duration-500 group-hover:opacity-40', ICON_BG[b.tone])} />
                  <span className={cn('relative flex h-12 w-12 items-center justify-center rounded-2xl text-white shadow-ios-md', ICON_BG[b.tone])}>
                    <b.icon className="h-6 w-6" aria-hidden />
                  </span>
                  <h3 className="relative mt-5 text-title3 font-semibold text-white">{b.title}</h3>
                  <p className="relative mt-1.5 text-callout text-fg-secondary">{b.text}</p>
                </Reveal>
              ))}
            </ul>
          </div>
        </section>

        {/* --------------------------------------------------------- get app */}
        <section id="get-app" aria-labelledby="lp-get-app" className="scroll-mt-6 px-4 pb-6 sm:px-6">
          <Reveal className="relative mx-auto max-w-6xl overflow-hidden rounded-[28px] border border-glass bg-surface/70 p-6 sm:p-10">
            <div aria-hidden className="pointer-events-none absolute inset-0 bg-hero-glow opacity-80" />
            <div className="relative grid items-center gap-8 lg:grid-cols-[1.2fr_1fr]">
              <div className="text-center lg:text-left">
                <p className="text-footnote font-semibold uppercase tracking-[0.14em] text-brand-pink">Get the app</p>
                <h2 id="lp-get-app" className="mt-2 text-balance text-[28px] font-bold leading-[1.12] tracking-tight sm:text-[36px]">
                  FitCircle lives on your phone.
                </h2>
                <p className="mx-auto mt-3 max-w-lg text-pretty text-callout text-fg-secondary lg:mx-0">
                  Your account works in the app right away. Install it, sign in with the same email and pick up where you left off.
                </p>
                <div className="mt-6 flex flex-col items-stretch gap-3 sm:flex-row sm:justify-center lg:justify-start">
                  <LandingStoreLink
                    page={page}
                    tagged={tagged}
                    store="app_store"
                    placement="get_app"
                    href={appStore}
                    className={cn('inline-flex h-12 items-center justify-center gap-2 rounded-xl bg-white px-5 text-subhead font-semibold text-black transition hover:bg-white/90', FOCUS)}
                  >
                    <AppleGlyph className="h-5 w-5" />
                    Download on the App Store
                  </LandingStoreLink>
                  <LandingStoreLink
                    page={page}
                    tagged={tagged}
                    store="play_store"
                    placement="get_app"
                    href={play}
                    className={cn('inline-flex h-12 items-center justify-center gap-2 rounded-xl border border-white/15 bg-white/[0.04] px-5 text-subhead font-semibold text-white transition hover:bg-white/[0.08]', FOCUS)}
                  >
                    <PlayGlyph className="h-4 w-4" />
                    Get it on Google Play
                  </LandingStoreLink>
                </div>
              </div>

              {/* Computers: scan or text the (always untagged, server-rendered) App Store link to a phone. */}
              <div className="hidden flex-col items-center gap-4 rounded-2xl border border-white/10 bg-canvas/60 p-6 text-center lg:flex" data-testid="lp-desktop-handoff">
                <QrCode value={appStore} size={156} className="rounded-2xl" label="QR code: scan with your iPhone camera to get FitCircle on the App Store" />
                <div>
                  <p className="text-headline text-white">On a computer?</p>
                  <p className="mt-1 text-subhead text-fg-secondary">Scan with your iPhone camera.</p>
                </div>
                <TextMeLink url={appStore} className="w-full" />
              </div>
            </div>
          </Reveal>
        </section>

        {/* ------------------------------------------------------- final CTA */}
        <section className="relative px-4 py-16 text-center sm:px-6 sm:py-24" aria-labelledby="lp-closing">
          <Reveal>
            <div className="relative mx-auto h-[88px] w-[88px]">
              <div aria-hidden className={cn('absolute -inset-3 rounded-full', styles.ring)} />
              <Image src="/brand/fitcircle-icon-512.png" alt="" width={88} height={88} className="relative h-[88px] w-[88px] rounded-[22px] shadow-glow" />
            </div>
            <h2 id="lp-closing" className="mx-auto mt-8 max-w-2xl text-balance text-[32px] font-bold leading-[1.08] tracking-tight sm:text-[46px]">
              {content.closingHeadline}
            </h2>
            <div className="mx-auto mt-8 flex max-w-md flex-col gap-3 sm:max-w-none sm:flex-row sm:justify-center">
              <StartFree page={page} tagged={tagged} funnel={funnel} placement="final" />
              <GetAppCta page={page} tagged={tagged} placement="final" platform={platform} appStore={appStore} play={play} />
            </div>
            <p className="mt-4 text-footnote text-fg-tertiary">Free account. No card needed to sign up.</p>
          </Reveal>
        </section>
      </main>

      {/* Extra bottom padding on phones keeps the legal links clear of the sticky bar. */}
      <footer className="border-t border-hairline px-4 pb-28 pt-8 sm:px-6 lg:pb-8">
        <nav aria-label="Legal" className="mx-auto flex max-w-6xl flex-wrap justify-center gap-x-5 gap-y-2 text-footnote text-fg-secondary">
          {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- a full page load on purpose (see the file header) */}
          <a href="/" className="hover:text-white">FitCircle</a>
          <a href="/support" className="hover:text-white">Support</a>
          <a href="/terms" className="hover:text-white">Terms</a>
          <a href="/privacy" className="hover:text-white">Privacy</a>
          <a href="/privacy-choices" className="hover:text-white">Your Privacy Choices</a>
        </nav>
        <p className="mx-auto mt-5 max-w-3xl text-center text-caption text-fg-tertiary">
          © {year} Inov8r Labs. iPhone and App Store are trademarks of Apple Inc. Google Play is a trademark of Google LLC.
        </p>
      </footer>

      <StickyStoreBar page={page} tagged={tagged} funnel={funnel} platform={platform} appStore={appStore} play={play} />
    </div>
  );
}
