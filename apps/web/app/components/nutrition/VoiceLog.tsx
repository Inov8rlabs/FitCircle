'use client';

import { Loader2, Mic, Square } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import { useAiConsent } from '@/hooks/useAiConsent';
import { applyFoodScanAllowance } from '@/hooks/useEntitlements';
import { AnalyticsEvents, analytics, isUpgradeRequired, toErrorKind } from '@/lib/analytics';
import { nutritionClient, ApiError, isAiConsentRequired, type NutritionDraft } from '@/lib/api/nutrition-client';

import { FoodScanLimitPrompt, applyRefusalAllowance, foodScanRefusalOf } from './food-scan-limit';
import { useFoodScanGate } from './food-scan-meter';
import { NutritionConfirm } from './NutritionConfirm';

// Minimal Web Speech API typings (not in lib.dom for all targets).
interface SpeechRecognitionLike {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  onresult: ((e: any) => void) | null;
  onerror: ((e: any) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
}

function getRecognitionCtor(): (new () => SpeechRecognitionLike) | null {
  if (typeof window === 'undefined') return null;
  const w = window as any;
  return w.SpeechRecognition || w.webkitSpeechRecognition || null;
}

interface VoiceLogProps {
  onLogged?: () => void;
  /** Analytics placement (Meal Log Started.surface). */
  surface?: string;
}

/**
 * Voice → nutrition. Uses the Web Speech API for STT, posts the transcript to
 * /food/voice-parse, then shows the draft in NutritionConfirm. Feature-detected:
 * renders nothing when the browser has no SpeechRecognition.
 *
 * Free scans (docs/CONVERSION_SPRINT_SPEC.md §8.1, §8.4): a voice log counts as one. With none left
 * the microphone does not start and the limit prompt shows; each parse response updates the meters.
 */
export function VoiceLog({ onLogged, surface = 'food_log' }: VoiceLogProps) {
  // Server-side AI consent (docs/PRIVACY_COMPLIANCE_SPEC.md §4), asked before the first parse.
  const aiConsent = useAiConsent();
  const [supported, setSupported] = useState(false);
  const [listening, setListening] = useState(false);
  const [transcript, setTranscript] = useState('');
  const [parsing, setParsing] = useState(false);
  const [draft, setDraft] = useState<NutritionDraft | null>(null);
  const [showConfirm, setShowConfirm] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const recRef = useRef<SpeechRecognitionLike | null>(null);
  const scanGate = useFoodScanGate();
  // The scan limit: `serverMessage` is the server's refusal, or null when the log was stopped here.
  const [limit, setLimit] = useState<{ serverMessage: string | null } | null>(null);

  useEffect(() => {
    setSupported(getRecognitionCtor() != null);
    return () => recRef.current?.stop();
  }, []);

  const parse = async (text: string) => {
    const t = text.trim().slice(0, 1000);
    if (!t) return;
    if (!(await aiConsent.ensure())) {
      setError("AI features are off, so we can't estimate this meal. Log it with search or manual entry, or allow AI features to try again.");
      return;
    }
    setParsing(true);
    setError(null);
    setLimit(null);
    try {
      const result = await nutritionClient.voiceParse(t);
      analytics.track(AnalyticsEvents.mealVoiceParsed({ item_count: result.items.length }));
      // The count after this log, for every mounted meter (no second request).
      applyFoodScanAllowance(result.allowance);
      setDraft(result);
      setShowConfirm(true);
    } catch (err) {
      if (isAiConsentRequired(err)) aiConsent.invalidate();
      const upgrade = isUpgradeRequired(err);
      analytics.track(
        AnalyticsEvents.mealVoiceParseFailed({ error_kind: toErrorKind(err), upgrade_required: upgrade })
      );
      if (upgrade) {
        analytics.track(AnalyticsEvents.aiLimitReached({ feature: 'voice_log', source: surface }));
      }
      const refusal = foodScanRefusalOf(err);
      if (refusal) {
        // The free limit: the prompt replaces the plain error line; the server's count goes to the meters.
        applyRefusalAllowance(refusal);
        setLimit({ serverMessage: refusal.message });
      }
      // Option B: parse failed/rate-limited, but the server saved the transcript as a
      // food-log entry so it's not lost. Show the friendly note and refresh so it appears.
      if (err instanceof ApiError && err.details?.savedEntryId) {
        if (!refusal) setError(err.message);
        onLogged?.();
      } else if (!refusal) {
        setError(err instanceof Error ? err.message : 'Could not parse that. Try again or use search.');
      }
    } finally {
      setParsing(false);
    }
  };

  const start = () => {
    const Ctor = getRecognitionCtor();
    if (!Ctor) return;
    if (scanGate.blockedNow()) {
      // No free scan is left: nothing would be sent, so the microphone does not start.
      setError(null);
      setLimit({ serverMessage: null });
      scanGate.recheck();
      return;
    }
    analytics.track(AnalyticsEvents.mealLogStarted({ method: 'voice', surface }));
    const rec = new Ctor();
    rec.lang = navigator.language || 'en-US';
    rec.interimResults = true;
    rec.continuous = false;
    let finalText = '';
    rec.onresult = (e: any) => {
      let interim = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const chunk = e.results[i][0].transcript;
        if (e.results[i].isFinal) finalText += chunk;
        else interim += chunk;
      }
      setTranscript((finalText + interim).trim());
    };
    rec.onerror = (e: any) => {
      setError(e?.error === 'not-allowed' ? 'Microphone permission denied.' : 'Voice input error.');
      setListening(false);
    };
    rec.onend = () => {
      setListening(false);
      if (finalText.trim()) void parse(finalText);
    };
    recRef.current = rec;
    setTranscript('');
    setError(null);
    setLimit(null);
    setListening(true);
    rec.start();
  };

  const stop = () => recRef.current?.stop();

  const reset = () => {
    setShowConfirm(false);
    setDraft(null);
    setTranscript('');
  };

  if (!supported) return null;

  if (showConfirm) {
    return (
      <NutritionConfirm
        draft={draft}
        method="voice"
        scanBlocked={scanGate.blocked}
        onCommitted={() => {
          reset();
          onLogged?.();
        }}
        onCancel={reset}
      />
    );
  }

  return (
    <div>
      <button
        type="button"
        onClick={listening ? stop : start}
        disabled={parsing}
        aria-pressed={listening}
        className="inline-flex w-full items-center justify-center gap-2 rounded-lg border border-slate-700/60 bg-slate-800/60 px-4 py-3 text-sm font-medium text-gray-200 hover:bg-slate-700/60 disabled:opacity-50"
      >
        {parsing ? (
          <>
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> Parsing…
          </>
        ) : listening ? (
          <>
            <Square className="h-4 w-4 text-red-400" aria-hidden="true" /> Stop &amp; log
          </>
        ) : (
          <>
            <Mic className="h-4 w-4" aria-hidden="true" /> Log by voice
          </>
        )}
      </button>
      {(listening || transcript) && !parsing && (
        <p className="mt-2 text-sm text-gray-400" aria-live="polite">
          {transcript || 'Listening… describe what you ate.'}
        </p>
      )}
      {/* A stop made here lasts only while no scan is left; a refusal by the server stays until the next try. */}
      {limit !== null && (limit.serverMessage !== null || scanGate.blocked) && (
        <FoodScanLimitPrompt feature="voice_log" surface={surface} serverMessage={limit.serverMessage} className="mt-2" />
      )}
      {error && <p className="mt-2 text-sm text-amber-300">{error}</p>}
      {aiConsent.dialog}
    </div>
  );
}
