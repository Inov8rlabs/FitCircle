'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

import { readWebOffer, UNAVAILABLE_WEB_OFFER, type WebOfferDto } from '@/lib/billing/offer-dto';

/**
 * What the web pricing page may show: GET /api/billing/offer, read once on mount.
 *
 * `offer` is null until the first answer arrives (the page renders no plan before that, so the
 * pre-selected plan never flickers). After that it is always an offer: a failed or malformed read
 * is the "pricing unavailable" offer (plans null), never a guess. The page shows only what is in
 * it: no `exitSave` key means no exit offer.
 *
 * `refetch` reads again (after a PRICE_CHANGED answer from checkout, or "Try again").
 */
export function useWebOffer(enabled = true): { offer: WebOfferDto | null; loading: boolean; refetch: () => Promise<WebOfferDto> } {
  const [offer, setOffer] = useState<WebOfferDto | null>(null);
  const [loading, setLoading] = useState(enabled);
  const alive = useRef(true);
  const latest = useRef(0);

  const load = useCallback(async (): Promise<WebOfferDto> => {
    const call = ++latest.current;
    let next: WebOfferDto = UNAVAILABLE_WEB_OFFER;
    try {
      const res = await fetch('/api/billing/offer', { cache: 'no-store' });
      next = res?.ok ? readWebOffer(await res.json()) : UNAVAILABLE_WEB_OFFER;
    } catch {
      next = UNAVAILABLE_WEB_OFFER; // offline or a body that is not JSON: unavailable, never a guess
    }
    // Only the newest read may set state (a slow first answer must not overwrite a refetch).
    if (alive.current && call === latest.current) {
      setOffer(next);
      setLoading(false);
    }
    return next;
  }, []);

  useEffect(() => {
    alive.current = true;
    if (enabled) void load();
    return () => {
      alive.current = false;
    };
  }, [enabled, load]);

  return { offer, loading, refetch: load };
}
