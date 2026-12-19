'use client';

import { MessageSquareText } from 'lucide-react';
import { useEffect, useState } from 'react';

import { isMacDesktop, textMeLinkHref } from '@/lib/ad-landing/signup-handoff';
import { cn } from '@/lib/utils';

/**
 * "Text it to my phone" for people on a Mac: opens Messages with the download link filled in, so it
 * lands on their iPhone. Nothing is sent by us and no number is collected. Rendered only after mount
 * and only on a Mac (Windows and Linux have no reliable `sms:` handler), so the server markup has none.
 */
export function TextMeLink({ url, className }: { url: string; className?: string }) {
  const [mac, setMac] = useState(false);
  useEffect(() => {
    setMac(isMacDesktop(navigator.userAgent, navigator.maxTouchPoints));
  }, []);
  if (!mac) return null;
  return (
    <a
      href={textMeLinkHref(url)}
      data-testid="text-me-link"
      className={cn(
        'inline-flex min-h-touch items-center justify-center gap-2 rounded-xl border border-white/10 bg-white/[0.04] px-4 text-subhead font-semibold text-white',
        'transition duration-200 ease-ios hover:bg-white/[0.08] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-purple',
        className
      )}
    >
      <MessageSquareText className="h-4 w-4" aria-hidden />
      Text it to my phone
    </a>
  );
}
