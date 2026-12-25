'use client';

import { UpgradePrompt } from '@/components/billing/UpgradePrompt';
import { applyFoodScanAllowance, useEntitlements } from '@/hooks/useEntitlements';
import { AnalyticsEvents, type AILimitReachedFeature } from '@/lib/analytics';
import { useTrackOnce } from '@/lib/analytics/react';
import type { FoodScanAllowance } from '@/lib/usage/allowance';

import { FOOD_SCAN_METER_COPY, useFoodScanGate } from './food-scan-meter';

/**
 * The food AI limit on the web (docs/CONVERSION_SPRINT_SPEC.md §8.1, §8.4): what PhotoLog, VoiceLog,
 * the typed-text estimate and the meal review show when a scan is refused, or is stopped here
 * because no free scan is left.
 */

/** `source` of the paywall and of the Pro Card events for this prompt. */
export const FOOD_SCAN_LIMIT_SOURCE = 'food_scan_limit';

/**
 * The server's refusal sentence without any sentence that promises a trial. The server words its
 * message for the app stores; whether a web checkout carries a trial is known only from the web
 * quote, so a trial sentence is never repeated here (spec §8.4). The rest is kept as written.
 */
export function withoutTrialPromise(message: string | null | undefined): string {
  if (typeof message !== 'string') return '';
  const sentences = message.match(/[^.!?]+[.!?]*\s*/g) ?? [];
  return sentences
    .filter((sentence) => !/trial/i.test(sentence))
    .join('')
    .trim();
}

export interface FoodScanRefusal {
  /** The server's message, as sent. */
  message: string;
  /** `allowances.foodScans` after the refusal, when the server sent it. */
  allowance: FoodScanAllowance | null;
  /** The server kept the photo or the text as a food-log entry. */
  saved: boolean;
}

/** Reads an error as the free-tier refusal of a food AI route (UPGRADE_REQUIRED / PREMIUM_REQUIRED); null for anything else. */
export function foodScanRefusalOf(error: unknown): FoodScanRefusal | null {
  if (typeof error !== 'object' || error === null) return null;
  const { code, message, details } = error as { code?: unknown; message?: unknown; details?: unknown };
  const upper = typeof code === 'string' ? code.toUpperCase() : '';
  if (upper !== 'UPGRADE_REQUIRED' && upper !== 'PREMIUM_REQUIRED') return null;
  const d = typeof details === 'object' && details !== null ? (details as Record<string, unknown>) : null;
  const allowance = d && typeof d.allowance === 'object' && d.allowance !== null ? (d.allowance as FoodScanAllowance) : null;
  return { message: typeof message === 'string' ? message : '', allowance, saved: Boolean(d?.savedEntryId) };
}

/**
 * Puts the count of a refusal into the shared store, so every meter shows what the server now
 * says. `applyFoodScanAllowance` ignores anything that is not an allowance.
 */
export function applyRefusalAllowance(refusal: FoodScanRefusal): void {
  applyFoodScanAllowance(refusal.allowance);
}

interface FoodScanLimitPromptProps {
  feature: AILimitReachedFeature;
  /** Where the scan was started (AI Limit Reached `source`). */
  surface: string;
  /** The server's refusal message; null when the scan was stopped here, before any request. */
  serverMessage: string | null;
  className?: string;
}

/**
 * The limit message. With the scan-meter switch on (and subscriptions live) it is the upgrade prompt
 * linking to /upgrade?source=food_scan_limit; otherwise it is the plain sentence the web showed
 * before. Either way the sentence makes no trial promise: the prompt's button takes its trial
 * wording from the web quote.
 */
export function FoodScanLimitPrompt({ feature, surface, serverMessage, className }: FoodScanLimitPromptProps) {
  const { entitlements } = useEntitlements();
  const gate = useFoodScanGate();
  const stoppedHere = serverMessage === null;
  // A refusal by the server is tracked where the request is made; this is the stop without one. A
  // scan is stopped here only on a meter at zero, so the event waits for that meter and its mode.
  const stoppedMode = stoppedHere ? (gate.meter?.mode ?? null) : null;
  useTrackOnce(
    stoppedMode !== null
      ? AnalyticsEvents.aiLimitReached({ feature, source: surface, allowance_mode: stoppedMode, blocked_before_upload: true })
      : null,
    stoppedMode !== null
  );

  const zeroLine = gate.meter && gate.meter.remaining === 0 ? gate.meter.text : null;
  const message = withoutTrialPromise(serverMessage) || zeroLine || FOOD_SCAN_METER_COPY.noneLeft;
  const asPrompt = gate.on && entitlements?.subscriptionsEnabled === true;

  return (
    <div role="alert" className={className} data-testid="food-scan-limit">
      {asPrompt ? (
        <UpgradePrompt message={message} compact source={FOOD_SCAN_LIMIT_SOURCE} paywallSource={FOOD_SCAN_LIMIT_SOURCE} />
      ) : (
        <p className="text-sm text-amber-300">{message}</p>
      )}
    </div>
  );
}
