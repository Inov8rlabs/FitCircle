/**
 * /workouts: ChatGPT ads theme C (guided workouts, iOS 1.2.0), App Store campaign
 * chatgpt_workouts. Built ahead of the release: until WORKOUTS_LANDING_LIVE is flipped it is
 * noindex, out of the sitemap and linked from nowhere. Copy rules: AdLanding.tsx.
 */
import { CalendarCheck, PlayCircle, TrendingUp, Dumbbell } from 'lucide-react';

import { AdLanding, adLandingMetadata, type AdLandingContent } from '@/components/ad-landing/AdLanding';

export const metadata = adLandingMetadata('workouts', {
  title: 'Guided workouts for your equipment and schedule | FitCircle',
  description:
    'Get a workout plan for the equipment you have and the days you can train, with 1,200+ exercises and 560+ video demos. On iPhone.',
});

const CONTENT: AdLandingContent = {
  page: 'workouts',
  pageName: 'Workouts landing',
  eyebrow: { icon: Dumbbell, text: 'New: guided workouts', tone: 'green' },
  headline: (
    <>
      Workouts built around <span className="bg-gradient-sunset bg-clip-text text-transparent">your gear and your week.</span>
    </>
  ),
  lead: 'Tell FitCircle what equipment you have and which days you can train. Get a plan, follow the video demos and log every set.',
  benefits: [
    {
      icon: CalendarCheck,
      title: 'A plan that fits',
      text: 'Built for the equipment you have and the days you can train, and easy to shorten or swap.',
    },
    {
      icon: PlayCircle,
      title: '1,200+ exercises, 560+ video demos',
      text: 'See how each move is done before your set, and browse the whole library.',
    },
    {
      icon: TrendingUp,
      title: 'Auto-progression',
      text: 'Each set sits next to last time’s numbers, and your next targets step up from what you logged.',
    },
  ],
  shots: [
    { src: '/lp/guided-workouts.webp', alt: 'FitCircle screenshot: Guided workouts, with form demos. A workout in progress with sets, reps and a rest timer.' },
    { src: '/lp/adaptive-plan.webp', alt: 'FitCircle screenshot: A plan that grows with you. This week’s workout plan.' },
  ],
  note: 'Free to download. Guided workouts are part of FitCircle Pro, which you can try free for 7 days. Browsing the exercise library is free.',
  closingHeadline: 'Your next workout is already planned.',
};

export default function WorkoutsLandingPage() {
  return <AdLanding content={CONTENT} />;
}
