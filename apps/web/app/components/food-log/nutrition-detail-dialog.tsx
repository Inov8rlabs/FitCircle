'use client';

import { format } from 'date-fns';
import { Camera, Loader2 } from 'lucide-react';
import Image from 'next/image';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';

import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { applyFoodScanAllowance } from '@/hooks/useEntitlements';
import { AnalyticsEvents, analytics } from '@/lib/analytics';
import { trackedPhotoParse } from '@/lib/analytics/meal';
import { nutritionClient, PHOTO_PARSE_MAX_IMAGES, type NutritionDraft, type NutritionDraftItem } from '@/lib/api/nutrition-client';
import { canShareEntry, isEntryShared } from '@/lib/food-sharing';
import { cn } from '@/lib/utils';
import { compressImagesForUpload } from '@/lib/utils/image-compression';

import { EstimateWithAi } from '../nutrition/AiTextEstimate';
import { FoodScanLimitPrompt, applyRefusalAllowance, foodScanRefusalOf } from '../nutrition/food-scan-limit';
import { useFoodScanGate } from '../nutrition/food-scan-meter';
import { NutritionConfirm } from '../nutrition/NutritionConfirm';

import { MealSharingControl } from './meal-sharing-control';

type MealType = 'breakfast' | 'lunch' | 'dinner' | 'snack' | 'other';

/** Rebuild an editable draft item from a persisted (snake_case) saved item. */
function toDraftItem(it: Record<string, any>): NutritionDraftItem {
  const quantity = typeof it.quantity === 'number' ? it.quantity : 1;
  const grams = typeof it.grams === 'number' ? it.grams : undefined;
  return {
    name: it.name ?? '',
    quantity,
    quantityRange: null,
    servingUnit: it.serving_unit ?? 'serving',
    grams,
    gramsPerUnit: grams != null && quantity > 0 ? grams / quantity : undefined,
    calories: it.calories ?? 0,
    proteinG: it.protein_g ?? 0,
    carbsG: it.carbs_g ?? 0,
    fatG: it.fat_g ?? 0,
    fiberG: it.fiber_g ?? undefined,
    sugarG: it.sugar_g ?? undefined,
    sodiumMg: it.sodium_mg ?? undefined,
    confidence: 1,
    matchedFoodId: it.matched_food_id ?? null,
  };
}

const GENERIC_TITLES = new Set(['meal', 'snack', 'logged meal', 'voice note', 'photo meal', 'food']);

/**
 * What the user wrote about a saved meal, for "Estimate with AI": the description (an
 * unparsed voice/photo fallback stores the note there), else a non-generic title, plus the
 * user's notes — minus the server's own "Saved from a … we couldn't auto-analyze" notice.
 */
function describeEntry(entry: any): string {
  const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
  const description = str(entry?.description);
  const title = str(entry?.title);
  const notes = str(entry?.notes);
  const head = description || (GENERIC_TITLES.has(title.toLowerCase()) ? '' : title);
  const tail = /^saved from a /i.test(notes) || notes === head ? '' : notes;
  return [head, tail].filter(Boolean).join('. ').slice(0, 1000);
}

const round = (v: unknown) => (typeof v === 'number' ? Math.round(v) : 0);
const numFmt = (v: unknown) => {
  const n = typeof v === 'number' ? v : Number(v);
  if (!isFinite(n)) return '—';
  return n === Math.round(n) ? String(n) : n.toFixed(1);
};

interface SavedItem {
  name?: string;
  quantity?: number | null;
  serving_unit?: string | null;
  calories?: number | null;
  matched_food_id?: string | null;
}

/**
 * Read-only detail of a logged meal: macro + secondary-nutrient summary, a
 * health score, and the per-ingredient breakdown — rendered from the entry's
 * persisted `nutrition_data`. Use the row content as the trigger.
 */
export function NutritionDetailDialog({ entry, children }: { entry: any; children: React.ReactNode }) {
  const router = useRouter();
  const nd = entry?.nutrition_data ?? {};
  const items: SavedItem[] = Array.isArray(nd.items) ? nd.items : [];
  const hasSecondary = (nd.fiber_g || 0) > 0 || (nd.sugar_g || 0) > 0 || (nd.sodium_mg || 0) > 0;
  const score: number | null = typeof nd.health_score === 'number' ? nd.health_score : null;
  const img: string | undefined = entry?.images?.[0]?.url || entry?.images?.[0]?.thumbnail_url;

  const [open, setOpen] = useState(false);
  // When set, we're reviewing new photo(s) appended to this meal.
  const [seedDraft, setSeedDraft] = useState<NutritionDraft | null>(null);
  // 'photo' = appending a photo's foods; 'text' = an AI estimate of a meal saved without nutrition.
  const [seedSource, setSeedSource] = useState<'photo' | 'text'>('photo');
  const entryText = describeEntry(entry);
  const canEstimate = Boolean(canAddPhotoFor(entry)) && items.length === 0 && round(nd.calories) === 0 && !!entryText;
  const [addFiles, setAddFiles] = useState<File[]>([]);
  const [adding, setAdding] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);
  const addRef = useRef<HTMLInputElement>(null);
  const scanGate = useFoodScanGate();
  // The scan limit (docs/CONVERSION_SPRINT_SPEC.md §8.1, §8.4), as in PhotoLog: `serverMessage` is
  // the server's refusal, or null when the scan was stopped here.
  const [limit, setLimit] = useState<{ serverMessage: string | null } | null>(null);

  // Only meals/snacks carry AI nutrition; don't offer it on water/supplement.
  const canAddPhoto = canAddPhotoFor(entry);

  // "Share with my circles" for this saved meal (food entries only).
  const canShare = canShareEntry(entry);
  const storedShared = isEntryShared(entry);
  const [shared, setShared] = useState(storedShared);
  const [sharingBusy, setSharingBusy] = useState(false);
  const [sharingError, setSharingError] = useState<string | null>(null);
  useEffect(() => setShared(storedShared), [storedShared]);

  const changeSharing = async (next: boolean) => {
    if (!entry?.id || sharingBusy) return;
    const prev = shared;
    setShared(next);
    setSharingBusy(true);
    setSharingError(null);
    try {
      await nutritionClient.setEntrySharing(entry.id, next);
      analytics.track(AnalyticsEvents.mealPrivacyChanged({ surface: 'entry_detail', to: next ? 'shared' : 'private' }));
      router.refresh();
    } catch (err) {
      setShared(prev);
      setSharingError(err instanceof Error ? err.message : 'Could not update sharing. Try again.');
    } finally {
      setSharingBusy(false);
    }
  };

  const resetAdd = () => {
    setSeedDraft(null);
    setSeedSource('photo');
    setAddFiles([]);
    setAddError(null);
    setLimit(null);
  };

  /** No free scan is left: no picker, no upload. Shows the limit prompt and re-reads the allowance. */
  const stopIfOutOfScans = (): boolean => {
    if (!scanGate.blockedNow()) return false;
    setAddError(null);
    setLimit({ serverMessage: null });
    scanGate.recheck();
    return true;
  };

  const onAddPhotos = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const picked = Array.from(e.target.files ?? []);
    e.target.value = '';
    if (picked.length === 0 || stopIfOutOfScans()) return;
    // The parse endpoint takes at most PHOTO_PARSE_MAX_IMAGES per request; analyze the
    // first batch and tell the user about anything dropped rather than failing the lot.
    const files = await compressImagesForUpload(picked.slice(0, PHOTO_PARSE_MAX_IMAGES));
    const dropped = picked.length - files.length;
    setAdding(true);
    setAddError(null);
    setLimit(null);
    try {
      // One request, one vision call — the server analyzes all photos together.
      const merged = await trackedPhotoParse(() => nutritionClient.photoParse(files), {
        imageCount: files.length,
        source: 'meal_detail_add_photo',
      });
      // The count after this scan, for every mounted meter (a photo without food counts too).
      applyFoodScanAllowance(merged.allowance);
      const newItems = merged.items.filter((i) => i.name.trim());
      if (dropped > 0) {
        setAddError(`Only ${PHOTO_PARSE_MAX_IMAGES} photos can be analyzed at once — ${dropped} ${dropped === 1 ? 'photo was' : 'photos were'} skipped.`);
      }
      if (newItems.length === 0) {
        setAddError('We could not find any food in that photo.');
        return;
      }
      // Existing meal items (or a synthesized summary line when the entry has
      // aggregate macros but no per-item breakdown), then the new photo's items.
      let existing: NutritionDraftItem[] = items.map((it) => toDraftItem(it as Record<string, any>));
      if (existing.length === 0 && round(nd.calories) > 0) {
        existing = [
          toDraftItem({
            name: entry?.title || 'Logged meal',
            quantity: 1,
            serving_unit: 'serving',
            calories: nd.calories,
            protein_g: nd.protein_g,
            carbs_g: nd.carbs_g,
            fat_g: nd.fat_g,
            fiber_g: nd.fiber_g,
            sugar_g: nd.sugar_g,
            sodium_mg: nd.sodium_mg,
          }),
        ];
      }
      setSeedDraft({
        items: [...existing, ...newItems],
        overallConfidence: 1,
        notes: null,
        inputMethod: 'photo',
        nutritionSource: 'llm_vision',
        model: '',
        cached: false,
        totals: { calories: 0, proteinG: 0, carbsG: 0, fatG: 0 },
        healthScore: score ?? merged.healthScore ?? null,
        allowance: merged.allowance,
      });
      setSeedSource('photo');
      setAddFiles(files);
    } catch (err) {
      const refusal = foodScanRefusalOf(err);
      if (refusal) {
        // The event is tracked by trackedPhotoParse. The prompt never repeats a trial promise.
        applyRefusalAllowance(refusal);
        setLimit({ serverMessage: refusal.message });
        return;
      }
      setAddError(err instanceof Error ? err.message : 'Could not analyze that photo.');
    } finally {
      setAdding(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        setOpen(o);
        if (!o) resetAdd();
      }}
    >
      <DialogTrigger asChild>{children}</DialogTrigger>
      <DialogContent className="max-h-[85vh] max-w-md overflow-y-auto">
        {seedDraft ? (
          <>
            <DialogHeader>
              <DialogTitle className="pr-6">
                {seedSource === 'text' ? 'Review the estimate' : `Add to ${entry?.title || 'this meal'}`}
              </DialogTitle>
            </DialogHeader>
            <NutritionConfirm
              draft={seedDraft}
              method={seedSource === 'text' ? 'manual' : 'photo_library'}
              initialImages={addFiles}
              scanBlocked={scanGate.blocked}
              editEntry={{ id: entry.id, mealType: entry?.meal_type as MealType | undefined, shared }}
              onCommitted={() => {
                resetAdd();
                setOpen(false);
                router.refresh();
              }}
              onCancel={resetAdd}
            />
          </>
        ) : (
          <>
        <DialogHeader>
          <DialogTitle className="pr-6">{entry?.title || 'Meal'}</DialogTitle>
          {entry?.logged_at && (
            <p className="text-xs text-muted-foreground">{format(new Date(entry.logged_at), 'PPp')}</p>
          )}
        </DialogHeader>

        {img && (
          <div className="relative h-40 w-full overflow-hidden rounded-lg">
            <Image src={img} alt={entry?.title || 'Meal'} fill className="object-cover" sizes="480px" />
          </div>
        )}

        {/* Macro summary */}
        <div className="grid grid-cols-4 gap-2 rounded-lg border bg-card p-3 text-center">
          <Stat label="Calories" value={round(nd.calories)} accent="text-orange-400" big />
          <Stat label="Protein" value={`${round(nd.protein_g)}g`} accent="text-indigo-400" />
          <Stat label="Carbs" value={`${round(nd.carbs_g)}g`} accent="text-emerald-400" />
          <Stat label="Fat" value={`${round(nd.fat_g)}g`} accent="text-cyan-400" />
        </div>

        {hasSecondary && (
          <div className="grid grid-cols-3 gap-2 rounded-lg border bg-card p-3 text-center">
            <Stat label="Fiber" value={`${round(nd.fiber_g)}g`} />
            <Stat label="Sugar" value={`${round(nd.sugar_g)}g`} />
            <Stat label="Sodium" value={`${round(nd.sodium_mg)}mg`} />
          </div>
        )}

        {score != null && (
          <div className="rounded-lg border bg-card p-3">
            <div className="mb-1 flex items-center justify-between text-sm">
              <span className="font-medium">Health Score</span>
              <span
                className={cn(
                  'font-bold',
                  score >= 7 ? 'text-emerald-400' : score >= 4 ? 'text-amber-400' : 'text-orange-400'
                )}
              >
                {Math.round(score)}/10
              </span>
            </div>
            <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
              <div
                className={cn(
                  'h-full rounded-full',
                  score >= 7 ? 'bg-emerald-400' : score >= 4 ? 'bg-amber-400' : 'bg-orange-400'
                )}
                style={{ width: `${Math.max(0, Math.min(100, score * 10))}%` }}
              />
            </div>
          </div>
        )}

        {items.length > 0 && (
          <div>
            <h4 className="mb-2 text-sm font-semibold">Ingredients</h4>
            <div className="space-y-1.5">
              {items.map((it, i) => (
                <div key={i} className="flex items-center justify-between rounded-md border bg-card px-3 py-2">
                  <div className="min-w-0">
                    <div className="truncate text-sm font-medium">{it.name || 'Item'}</div>
                    <div className="text-[11px] text-muted-foreground">
                      {round(it.calories)} cal{it.matched_food_id ? ' · from database' : ''}
                    </div>
                  </div>
                  <span className="text-xs text-muted-foreground">
                    {numFmt(it.quantity)} {it.serving_unit || 'g'}
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}

        {canShare && (
          <div className="space-y-1">
            <MealSharingControl
              shared={shared}
              onChange={(v) => void changeSharing(v)}
              busy={sharingBusy}
              testId="detail-sharing"
              description={
                shared
                  ? 'Members of your circles can see this meal in chat.'
                  : 'Only you can see this meal. Turning sharing on posts it to your circles.'
              }
            />
            {sharingError && (
              <p role="alert" className="text-xs text-red-400">
                {sharingError}
              </p>
            )}
          </div>
        )}

        {items.length === 0 && round(nd.calories) === 0 && (
          <p className="text-sm text-muted-foreground">No nutrition details saved for this entry.</p>
        )}

        {canEstimate && (
          <div className="space-y-1">
            <p className="text-xs text-muted-foreground">
              Estimate calories and macros from &ldquo;{entryText.length > 80 ? `${entryText.slice(0, 77)}…` : entryText}&rdquo;.
            </p>
            <EstimateWithAi
              text={entryText}
              existingEntryId={entry.id}
              surface="meal_detail"
              onEstimate={(draft) => {
                setSeedSource('text');
                setAddFiles([]);
                setSeedDraft(draft);
              }}
            />
          </div>
        )}

        {canAddPhoto && (
          <>
            <input ref={addRef} type="file" accept="image/*" multiple className="hidden" onChange={onAddPhotos} />
            <button
              type="button"
              onClick={() => {
                if (!stopIfOutOfScans()) addRef.current?.click();
              }}
              disabled={adding}
              className="inline-flex w-full items-center justify-center gap-2 rounded-lg bg-gradient-to-r from-indigo-600 to-indigo-700 px-4 py-2.5 text-sm font-semibold text-white hover:from-indigo-700 hover:to-indigo-800 disabled:opacity-50"
            >
              {adding ? <Loader2 className="h-4 w-4 animate-spin" /> : <Camera className="h-4 w-4" />}
              {adding ? 'Analyzing…' : 'Add to this meal'}
            </button>
            <p className="-mt-1 text-center text-[11px] text-muted-foreground">
              Snap a later course or dessert — we&apos;ll add its calories to this meal.
            </p>
            {limit !== null && (limit.serverMessage !== null || scanGate.blocked) && (
              <FoodScanLimitPrompt feature="photo_log" surface="meal_detail_add_photo" serverMessage={limit.serverMessage} />
            )}
            {addError && <p className="text-center text-xs text-red-400">{addError}</p>}
          </>
        )}
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

function Stat({ label, value, accent, big }: { label: string; value: string | number; accent?: string; big?: boolean }) {
  return (
    <div>
      <div className={cn('font-bold tabular-nums', big ? 'text-2xl' : 'text-base', accent ?? 'text-foreground')}>
        {value}
      </div>
      <div className="text-[11px] text-muted-foreground">{label}</div>
    </div>
  );
}

function canAddPhotoFor(entry: any): boolean {
  return Boolean(entry?.id) && entry?.entry_type !== 'water' && entry?.entry_type !== 'supplement';
}
