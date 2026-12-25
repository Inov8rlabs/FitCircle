'use client';

import { Camera, Loader2, Plus, Sparkles, X } from 'lucide-react';
import { useRef, useState } from 'react';

import { useAiConsent } from '@/hooks/useAiConsent';
import { applyFoodScanAllowance } from '@/hooks/useEntitlements';
import { AnalyticsEvents, analytics } from '@/lib/analytics';
import { trackedPhotoParse } from '@/lib/analytics/meal';
import {
  nutritionClient,
  ApiError,
  isAiConsentRequired,
  PHOTO_PARSE_MAX_IMAGES,
  PHOTO_PARSE_MAX_NOTE_CHARS,
  type NutritionDraft,
} from '@/lib/api/nutrition-client';
import { compressImagesForUpload } from '@/lib/utils/image-compression';

import { FoodScanLimitPrompt, applyRefusalAllowance, foodScanRefusalOf } from './food-scan-limit';
import { FoodScanMeter, useFoodScanGate } from './food-scan-meter';
import { NutritionConfirm } from './NutritionConfirm';
import { PhotoThumb, fileKey } from './PhotoThumb';

interface PhotoLogProps {
  onLogged?: () => void;
  /** Analytics placement (Meal Log Started.surface). */
  surface?: string;
  /**
   * Draw the free-scan meter under the button (the default). False when the parent already draws
   * one for the whole panel (QuickLogPanel).
   */
  meter?: boolean;
}

/**
 * Photo → nutrition, confirm-then-analyze. Picking photos does NOT start the AI:
 * the user first sees a preview card with the chosen photos, can add/remove
 * photos and type an optional note for the AI, and only "Analyze" posts
 * everything to /food/photo-parse (one request, one vision call). The draft is
 * then reviewed in NutritionConfirm; the photos ride along and are attached to
 * the entry on commit.
 *
 * Free scans (docs/CONVERSION_SPRINT_SPEC.md §8.1, §8.4): the meter shows what is left, each parse
 * response updates it, and with none left nothing is uploaded: the limit prompt shows instead.
 */
export function PhotoLog({ onLogged, surface = 'food_log', meter = true }: PhotoLogProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [pending, setPending] = useState<File[]>([]);
  const [note, setNote] = useState('');
  const [parsing, setParsing] = useState(false);
  // Server-side AI consent (docs/PRIVACY_COMPLIANCE_SPEC.md §4), asked before the first upload.
  const aiConsent = useAiConsent();
  const [draft, setDraft] = useState<NutritionDraft | null>(null);
  const [showConfirm, setShowConfirm] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastFiles, setLastFiles] = useState<File[]>([]);
  const [lastNote, setLastNote] = useState('');
  const scanGate = useFoodScanGate();
  // The scan limit: `serverMessage` is the server's refusal, or null when the scan was stopped here.
  const [limit, setLimit] = useState<{ serverMessage: string | null } | null>(null);

  /** No free scan is left: nothing is sent. Shows the limit prompt and re-reads the allowance. */
  const stopIfOutOfScans = (): boolean => {
    if (!scanGate.blockedNow()) return false;
    setError(null);
    setLimit({ serverMessage: null });
    scanGate.recheck();
    return true;
  };

  const analyze = async (files: File[], hint: string) => {
    if (files.length === 0) return;
    if (stopIfOutOfScans()) return;
    if (!(await aiConsent.ensure())) {
      setError("AI features are off, so we can't estimate this meal. Log it with search or manual entry, or allow AI features to try again.");
      return;
    }
    setParsing(true);
    // Leave any open confirm card: reanalyze must remount NutritionConfirm with the
    // fresh draft (it seeds state from props on mount) and surface errors out here.
    setShowConfirm(false);
    setError(null);
    setLimit(null);
    try {
      // Downscale before upload — full-res camera files waste upload time and vision
      // tokens (≤1568px is plenty for a plate). The compressed files are also what we
      // attach to the entry on commit.
      const compressed = await compressImagesForUpload(files);
      setLastFiles(compressed);
      setLastNote(hint);
      const parsed = await trackedPhotoParse(() => nutritionClient.photoParse(compressed, hint), {
        imageCount: compressed.length,
        hasNote: hint.trim().length > 0,
        source: surface,
      });
      // The count after this scan, for every mounted meter (no second request).
      applyFoodScanAllowance(parsed.allowance);
      setDraft(parsed);
      setShowConfirm(true);
      setPending([]);
      setNote('');
    } catch (err) {
      if (isAiConsentRequired(err)) aiConsent.invalidate();
      const refusal = foodScanRefusalOf(err);
      if (refusal) {
        // The free limit (the event is tracked by trackedPhotoParse). The prompt replaces the
        // plain error line; the server's count goes to the meters.
        applyRefusalAllowance(refusal);
        setLimit({ serverMessage: refusal.message });
      }
      // Option B: the parse failed/was rate-limited, but the server saved the photos as a
      // food-log entry so they're not lost. Show the friendly note and refresh so it appears.
      if (err instanceof ApiError && err.details?.savedEntryId) {
        if (!refusal) setError(err.message);
        setPending([]);
        setNote('');
        onLogged?.();
      } else if (!refusal) {
        setError(err instanceof Error ? err.message : 'Could not read that photo. Try search or manual entry.');
      }
    } finally {
      setParsing(false);
    }
  };

  const onPick = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = ''; // allow re-picking the same file
    if (files.length === 0) return;
    if (pending.length === 0) {
      // Web file picker (gallery or, on phones, the camera sheet).
      analytics.track(AnalyticsEvents.mealLogStarted({ method: 'photo_library', surface }));
    }
    setError(null);
    setPending((prev) => [...prev, ...files].slice(0, PHOTO_PARSE_MAX_IMAGES));
  };

  const removePending = (idx: number) => setPending((prev) => prev.filter((_, i) => i !== idx));

  const cancelPreview = () => {
    setPending([]);
    setNote('');
    setError(null);
    setLimit(null);
  };

  // A stop made here lasts only while no scan is left; a refusal by the server stays until the next try.
  const limitPrompt =
    limit !== null && (limit.serverMessage !== null || scanGate.blocked) ? (
      <FoodScanLimitPrompt feature="photo_log" surface={surface} serverMessage={limit.serverMessage} className="mt-2" />
    ) : null;

  const reset = () => {
    setShowConfirm(false);
    setDraft(null);
  };

  if (showConfirm) {
    return (
      <div>
        <NutritionConfirm
          draft={draft}
          method="photo_library"
          initialImages={lastFiles}
          scanBlocked={scanGate.blocked}
          onCommitted={() => {
            reset();
            onLogged?.();
          }}
          onCancel={reset}
          onReanalyze={lastFiles.length ? () => void analyze(lastFiles, lastNote) : undefined}
        />
        {limitPrompt}
      </div>
    );
  }

  return (
    <div>
      <input
        ref={inputRef}
        type="file"
        accept="image/*"
        multiple
        className="hidden"
        onChange={onPick}
      />

      {pending.length === 0 ? (
        <button
          type="button"
          onClick={() => {
            // With no free scan left the picker does not open: there is nothing to upload to.
            if (!stopIfOutOfScans()) inputRef.current?.click();
          }}
          disabled={parsing}
          className="inline-flex w-full items-center justify-center gap-2 rounded-lg border border-slate-700/60 bg-slate-800/60 px-4 py-3 text-sm font-medium text-gray-200 hover:bg-slate-700/60 disabled:opacity-50"
        >
          {parsing ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Camera className="h-4 w-4" aria-hidden="true" />}
          {parsing ? 'Analyzing…' : 'Log from photo'}
        </button>
      ) : (
        <div className="rounded-lg border border-slate-700/50 bg-slate-800/40 p-3">
          <div className="mb-2 flex items-center justify-between">
            <h4 className="text-sm font-semibold text-white">Review photos</h4>
            <span className="text-[11px] text-gray-400">
              {pending.length}/{PHOTO_PARSE_MAX_IMAGES} photos
            </span>
          </div>

          <div className="grid grid-cols-3 gap-2">
            {pending.map((file, idx) => (
              <PhotoThumb key={fileKey(file)} file={file} onRemove={parsing ? undefined : () => removePending(idx)} />
            ))}
            {pending.length < PHOTO_PARSE_MAX_IMAGES && (
              <button
                type="button"
                onClick={() => inputRef.current?.click()}
                disabled={parsing}
                className="flex aspect-square items-center justify-center rounded-md border border-dashed border-slate-600 text-gray-400 hover:border-indigo-500/60 hover:text-indigo-300 disabled:opacity-50"
                aria-label="Add another photo"
              >
                <Plus className="h-5 w-5" />
              </button>
            )}
          </div>

          <textarea
            value={note}
            onChange={(e) => setNote(e.target.value)}
            maxLength={PHOTO_PARSE_MAX_NOTE_CHARS}
            rows={2}
            disabled={parsing}
            placeholder="Tell the AI about this meal (optional) — e.g. “paneer curry cooked in ghee, small portion of rice”"
            className="mt-3 w-full resize-none rounded-md border border-slate-600 bg-slate-900/60 px-2 py-1.5 text-sm text-white placeholder:text-gray-500 focus:outline-none focus:ring-2 focus:ring-indigo-500"
          />

          <div className="mt-3 flex gap-2">
            <button
              type="button"
              onClick={() => void analyze(pending, note)}
              disabled={parsing || pending.length === 0}
              className="inline-flex flex-1 items-center justify-center gap-2 rounded-lg bg-gradient-to-r from-indigo-600 to-purple-600 px-4 py-2 text-sm font-semibold text-white hover:from-indigo-700 hover:to-purple-700 disabled:opacity-50"
            >
              {parsing ? <Loader2 className="h-4 w-4 animate-spin" /> : <Sparkles className="h-4 w-4" />}
              {parsing ? 'Analyzing…' : 'Analyze'}
            </button>
            <button
              type="button"
              onClick={cancelPreview}
              disabled={parsing}
              className="inline-flex items-center justify-center gap-2 rounded-lg border border-slate-700/60 bg-slate-800/60 px-4 py-2 text-sm text-gray-300 hover:bg-slate-700/60 disabled:opacity-50"
            >
              <X className="h-4 w-4" />
              Cancel
            </button>
          </div>
        </div>
      )}

      {meter && <FoodScanMeter surface="web_photo_log" className="mt-2" />}
      {limitPrompt}
      {error && <p className="mt-2 text-sm text-amber-300">{error}</p>}
      {aiConsent.dialog}
    </div>
  );
}
