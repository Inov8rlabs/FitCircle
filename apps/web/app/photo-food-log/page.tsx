/**
 * /photo-food-log: ChatGPT ads theme B (photo food log / calorie tracking), App Store campaign
 * chatgpt_photofoodlog, used only for ChatGPT-tagged visits. (/food-log is the signed-in web food log.) Copy rules: AdLanding.tsx.
 */
import { Camera, Flame, PieChart, Sparkles, SquarePen } from 'lucide-react';
import type { Metadata } from 'next';

import { AdLanding, adLandingMetadata, type AdLandingContent, type AdLandingSearchParams } from '@/components/ad-landing/AdLanding';

const META = {
  title: 'Log a meal with a photo | FitCircle',
  description:
    'Snap a photo, say what you ate or type it. FitCircle’s AI estimates calories, protein, carbs and fat. Free to download on iPhone.',
};

type Props = { searchParams: Promise<AdLandingSearchParams> };

/** Static: the Smart App Banner is the site default (app-id only) for every visit; campaign links are client-side and consent-gated. */
export const metadata: Metadata = adLandingMetadata('food_log', META);

const CONTENT: AdLandingContent = {
  page: 'food_log',
  pageName: 'Photo food log landing',
  eyebrow: { icon: Camera, text: 'AI meal scan', tone: 'pink' },
  headline: (
    <>
      Snap your meal. <span className="bg-gradient-sunset bg-clip-text text-transparent">See the calories and macros.</span>
    </>
  ),
  lead: 'Take a photo, say what you ate or type it. FitCircle’s AI estimates calories, protein, carbs and fat, and you can adjust anything before you save.',
  chips: [
    { icon: Camera, label: 'Snap your plate', tone: 'pink' },
    { icon: Sparkles, label: 'AI estimates the macros', tone: 'purple' },
    { icon: Flame, label: 'Keep your streak', tone: 'orange' },
  ],
  shots: [
    { src: '/lp/meal-scan.webp', alt: 'FitCircle screenshot: Log a meal in seconds. A meal photo with calories, protein, carbs and fat.' },
    { src: '/lp/streaks.webp', alt: 'FitCircle screenshot: A streak that forgives a bad day. A 6-day streak with a shield banked.' },
    { src: '/lp/circles.webp', alt: 'FitCircle screenshot: Better with friends. A circle chat with messages and shared meals.' },
  ],
  firstStep: {
    icon: Camera,
    title: 'Snap your first meal',
    text: 'Point your camera at your plate. FitCircle estimates the calories and macros, and you fix anything in a tap.',
  },
  benefitsHeadline: 'Logging that fits into a busy day.',
  benefits: [
    {
      icon: Camera,
      title: 'Photo, voice or text',
      text: 'Log a meal in seconds, whichever way is easiest right now.',
      tone: 'pink',
    },
    {
      icon: SquarePen,
      title: 'Easy to fix',
      text: 'Change a portion in a tap, or tell the AI what it missed and it takes another look.',
      tone: 'indigo',
    },
    {
      icon: PieChart,
      title: 'Your day adds up',
      text: 'Calories and macros total up through the day, with water one tap away.',
      tone: 'green',
    },
  ],
  note: 'Free to download, with free AI meal scans to try it; FitCircle Pro adds more. New subscribers may get a free trial; its length is shown before you subscribe. AI estimates are approximate and not medical or dietary advice.',
  closingHeadline: 'Your next meal takes one photo.',
};

export default async function PhotoFoodLogLandingPage({ searchParams }: Props) {
  return <AdLanding content={CONTENT} search={await searchParams} />;
}
