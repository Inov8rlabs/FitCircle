'use client';

import { usePathname, useRouter } from 'next/navigation';

import { FoodScanMeter } from './food-scan-meter';
import { FoodSearch } from './FoodSearch';
import { PhotoLog } from './PhotoLog';
import { VoiceLog } from './VoiceLog';

/**
 * Quick-log entry surface — the photo / voice / search shortcuts that feed into
 * the confirm-then-commit flow. Mounted above the manual food-log form so the
 * fast paths (AI photo/voice, food DB search) are reachable wherever users go
 * to add a food entry.
 *
 * One free-scan meter for the whole panel (docs/CONVERSION_SPRINT_SPEC.md §8.1): photo, voice and
 * the typed-text estimate below all draw on the same allowance.
 */
export function QuickLogPanel() {
  const router = useRouter();
  const refresh = () => router.refresh();
  // The panel is the header of /food-log/new and of the add-entry sheet.
  const onNewEntryPage = usePathname() === '/food-log/new';

  return (
    <div className="mb-6 rounded-xl border border-slate-800/60 bg-slate-900/60 p-4 backdrop-blur-xl">
      <h2 className="mb-3 text-base font-semibold text-white">Quick log</h2>
      <FoodScanMeter surface={onNewEntryPage ? 'web_food_log_new' : 'web_quick_log'} className="-mt-1 mb-3" />
      <div className="space-y-3">
        <PhotoLog onLogged={refresh} meter={false} />
        <VoiceLog onLogged={refresh} />
        <FoodSearch />
      </div>
      <p className="mt-3 text-xs text-gray-400">Or fill in the details manually below.</p>
    </div>
  );
}
