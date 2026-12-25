'use client';

import { useCallback, useEffect } from 'react';

import {
  comebackOfferEnded,
  offersClient,
  type ClaimedOffer,
  type ComebackOffer,
  type ComebackOfferEventInput,
  type ComebackOfferSurface,
  type OfferResult,
  type OpenedOffer,
} from '@/lib/api/offers-client';

import { createSharedResource, useEntitlements, useSharedResource, type SharedLoad } from './useEntitlements';

/** A live offer and the server clock it was read on. Held in memory only. */
interface LiveOffer {
  offer: ComebackOffer;
  /** Server time (epoch ms) of the answer, and the device's monotonic clock when it arrived. */
  serverNowMs: number;
  readAt: number;
}

function liveOffer(offer: ComebackOffer, serverNow: string): LiveOffer {
  return { offer, serverNowMs: Date.parse(serverNow), readAt: performance.now() };
}

/**
 * "No offer" for every answer that is not a live offer: `offers: []`, a refusal, a body that is not
 * the contract, and no answer at all. A failed read never leaves an earlier offer on screen.
 */
async function loadOffer(arg?: { peek?: boolean }): Promise<SharedLoad<LiveOffer>> {
  const res = await offersClient.list({ peek: arg?.peek === true });
  if (!res.ok) return { ok: true, value: null };
  const serverNowMs = Date.parse(res.data.serverNow);
  const offer = res.data.offers.find((o) => !comebackOfferEnded(o, serverNowMs)) ?? null;
  return { ok: true, value: offer ? liveOffer(offer, res.data.serverNow) : null };
}

const offerResource = createSharedResource<LiveOffer, { peek?: boolean }>({ load: loadOffer });

// --- refresh when the person comes back to the tab ------------------------------

/** `focus` and "tab visible again" both fire on a return; one refresh serves both. */
export const COMEBACK_FOCUS_REFRESH_GAP_MS = 5000;

let focusWatchers = 0;
let lastFocusRefreshAt = Number.NEGATIVE_INFINITY;

function refreshOnReturn(): void {
  if (document.visibilityState === 'hidden') return;
  const now = performance.now();
  if (offerResource.isLoadingNow() || now - lastFocusRefreshAt < COMEBACK_FOCUS_REFRESH_GAP_MS) return;
  lastFocusRefreshAt = now;
  // Read only: the page's own load is the one that may create the offer row.
  void offerResource.reload({ peek: true });
}

/** One pair of listeners for the whole page, however many components use the hook. */
function watchReturn(): () => void {
  focusWatchers += 1;
  if (focusWatchers === 1) {
    window.addEventListener('focus', refreshOnReturn);
    document.addEventListener('visibilitychange', refreshOnReturn);
  }
  return () => {
    focusWatchers -= 1;
    if (focusWatchers === 0) {
      window.removeEventListener('focus', refreshOnReturn);
      document.removeEventListener('visibilitychange', refreshOnReturn);
    }
  };
}

/** Tests only: forget everything, as a fresh page load would. */
export function resetComebackOfferStoreForTests(): void {
  offerResource.resetForTests();
  lastFocusRefreshAt = Number.NEGATIVE_INFINITY;
}

/** The answer of an action taken while no offer is held: no request is made (`status` 0). */
const NO_OFFER = { ok: false, reason: 'not_found', status: 0, code: null } as const;

export interface UseComebackOffer {
  /** The person's live comeback offer, or null: none, not known yet, switched off, or the read failed. */
  offer: ComebackOffer | null;
  loading: boolean;
  /** Server time now (epoch ms): the server's clock at the last read plus the time since. Null without an offer. */
  serverNow: () => number | null;
  /** Reads the offer again for every mounted consumer. `peek` never creates the offer row. */
  refresh: (opts?: { peek?: boolean }) => Promise<ComebackOffer | null>;
  /** First view: starts the window. On success every consumer gets the stamped offer. */
  open: (surface: ComebackOfferSurface) => Promise<OfferResult<OpenedOffer>>;
  /** Right before the checkout redirect. */
  claim: () => Promise<OfferResult<ClaimedOffer>>;
  /** viewed / dismissed / unavailable. */
  report: (input: ComebackOfferEventInput) => Promise<OfferResult<null>>;
}

/**
 * The web's comeback offer (docs/CONVERSION_SPRINT_SPEC.md §4.8), for the dashboard banner and
 * /upgrade. One client (lib/api/offers-client.ts) and this one hook.
 *
 *  - Asks only when the server says so: `clientConfig.conversion.trialComeback === true` in the
 *    shared entitlements. Absent or false: no request, no offer, and a held offer is dropped.
 *  - One request per page load, shared by every component that uses the hook; read again when the
 *    person comes back to the tab.
 *  - Held in memory only, scoped to the signed-in user. Nothing is written to any storage.
 *  - Never throws: a refusal from the server is the `OfferResult` the action resolves with.
 *
 * The offer has no amount. Prices, the percent and trial wording come from `useWebOffer()` only,
 * and the offer is shown only while that payload has `exitSave`.
 */
export function useComebackOffer(): UseComebackOffer {
  const { conversion, isLoading: entitlementsLoading } = useEntitlements();
  const enabled = conversion?.trialComeback === true;
  const { value, loading } = useSharedResource(offerResource, enabled);

  useEffect(() => {
    if (enabled) return watchReturn();
    // The server answered and the switch is off for this person: nothing may stay on screen.
    if (!entitlementsLoading) offerResource.clear();
    return undefined;
  }, [enabled, entitlementsLoading]);

  const offer = value?.offer ?? null;
  const offerId = offer?.id ?? null;

  const serverNow = useCallback(
    () => (value ? value.serverNowMs + (performance.now() - value.readAt) : null),
    [value]
  );

  const refresh = useCallback(
    async (opts?: { peek?: boolean }): Promise<ComebackOffer | null> => {
      if (!enabled) return null;
      return (await offerResource.reload({ peek: opts?.peek === true }))?.offer ?? null;
    },
    [enabled]
  );

  const open = useCallback(
    async (surface: ComebackOfferSurface): Promise<OfferResult<OpenedOffer>> => {
      if (!offerId) return NO_OFFER;
      const res = await offersClient.open(offerId, surface);
      if (res.ok) {
        const opened = res.data;
        offerResource.mutate((current) => (current.offer.id === opened.offer.id ? liveOffer(opened.offer, opened.serverNow) : current));
      }
      return res;
    },
    [offerId]
  );

  const claim = useCallback(async (): Promise<OfferResult<ClaimedOffer>> => (offerId ? offersClient.claim(offerId) : NO_OFFER), [offerId]);

  const report = useCallback(
    async (input: ComebackOfferEventInput): Promise<OfferResult<null>> => (offerId ? offersClient.event(offerId, input) : NO_OFFER),
    [offerId]
  );

  return { offer, loading: enabled ? loading : entitlementsLoading, serverNow, refresh, open, claim, report };
}
