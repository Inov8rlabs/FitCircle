/**
 * /new-year: ChatGPT ads theme A (friends / New Year accountability), App Store campaign
 * chatgpt_newyear, used only for ChatGPT-tagged visits. See components/ad-landing/AdLanding.tsx for the copy rules.
 */
import { BellRing, Flame, ShieldCheck, Trophy, Users } from 'lucide-react';
import type { Metadata } from 'next';

import { AdLanding, adLandingMetadata, type AdLandingContent, type AdLandingSearchParams } from '@/components/ad-landing/AdLanding';

const META = {
  title: 'Start the new year with your circle | FitCircle',
  description:
    'Check in every day with a few friends, keep a shared streak and cheer each other on. FitCircle is free to download on iPhone.',
};

type Props = { searchParams: Promise<AdLandingSearchParams> };

/** Static: the Smart App Banner is the site default (app-id only) for every visit; campaign links are client-side and consent-gated. */
export const metadata: Metadata = adLandingMetadata('new_year', META);

const CONTENT: AdLandingContent = {
  page: 'new_year',
  pageName: 'New Year landing',
  eyebrow: { icon: Users, text: 'New year, together', tone: 'indigo' },
  headline: (
    <>
      Start the new year <span className="bg-gradient-sunset bg-clip-text text-transparent">with your circle.</span>
    </>
  ),
  lead: 'Pick a few friends, check in every day and keep each other going. Log a meal or a workout and your day counts.',
  chips: [
    { icon: Users, label: 'Check in together', tone: 'indigo' },
    { icon: ShieldCheck, label: 'Streak shields', tone: 'purple' },
    { icon: BellRing, label: 'Nudge a friend', tone: 'pink' },
  ],
  shots: [
    { src: '/lp/circles.webp', alt: 'FitCircle screenshot: Better with friends. A circle chat with messages and shared meals.' },
    { src: '/lp/streaks.webp', alt: 'FitCircle screenshot: A streak that forgives a bad day. A 6-day streak with a shield banked.' },
    { src: '/lp/meal-scan.webp', alt: 'FitCircle screenshot: Log a meal in seconds. A meal photo with calories, protein, carbs and fat.' },
  ],
  firstStep: {
    icon: Users,
    title: 'Start your circle',
    text: 'Invite a few friends with a link and check in together every day.',
  },
  benefitsHeadline: 'Built for doing it together.',
  benefits: [
    {
      icon: Users,
      title: 'A circle of your own',
      text: 'Invite friends with a link, see who has checked in today and cheer each other on in the circle chat.',
      tone: 'indigo',
    },
    {
      icon: Flame,
      title: 'Streaks that forgive',
      text: 'Missed a day? A streak shield covers it, so one off day doesn’t undo a good run.',
      tone: 'orange',
    },
    {
      icon: Trophy,
      title: 'Challenges to start the year',
      text: 'Take on a challenge together and send a friendly nudge to anyone who hasn’t checked in yet.',
      tone: 'pink',
    },
  ],
  note: 'Free to download. Some features need FitCircle Pro. New subscribers may get a free trial; its length is shown before you subscribe.',
  closingHeadline: 'Bring a friend into the new year.',
};

export default async function NewYearLandingPage({ searchParams }: Props) {
  return <AdLanding content={CONTENT} search={await searchParams} />;
}
