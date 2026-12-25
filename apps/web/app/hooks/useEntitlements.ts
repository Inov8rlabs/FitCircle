'use client';

import { usePathname } from 'next/navigation';
import { useEffect, useState, useSyncExternalStore } from 'react';

import { analytics, proPlanOf } from '@/lib/analytics';
import { webClientHeaders } from '@/lib/api/web-client-headers';
import type { EntitlementsConversionConfig, EntitlementsResponse } from '@/lib/types/body-composition';
import type { FoodScanAllowance } from '@/lib/usage/allowance';
import { useAuthStore } from '@/stores/auth-store';

// ---------------------------------------------------------------------------
// Shared, page-scoped resource (used by this hook and by useComebackOffer)
// ---------------------------------------------------------------------------

/** What one load answered: a value (null = "there is none"), or nothing usable (the last value is kept). */
export type SharedLoad<T> = { ok: true; value: T | null } | { ok: false };

export interface SharedSnapshot<T> {
  /** The newest loaded value for `owner`. */
  value: T | null;
  /** Number of the request that produced `value`; 0 = nothing loaded for this owner yet. */
  valueSeq: number;
  /** Highest request number that has finished, successfully or not. */
  settledSeq: number;
  /** The page (pathname) the store last loaded for, and the number of that load (0 = none yet). */
  page: string;
  pageSeq: number;
  /** The signed-in user `value` belongs to; null while that is not known. */
  owner: string | null;
}

/** `page` after its last consumer left: no pathname equals it, so the next consumer starts a load. */
const LEFT_PAGE = '(left)';

/** Where one mounted consumer stands: the user it entered as, and the first request it may read from. */
export interface SharedFloor {
  owner: string | null;
  seq: number;
}

export interface SharedResource<T, A = undefined> {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => SharedSnapshot<T>;
  getServerSnapshot: () => SharedSnapshot<T>;
  /**
   * A consumer is on `page` as `userId`. Starts the page's one load when this is a new page, drops
   * everything when the signed-in user changed, and answers with the number of the page's load.
   */
  enter: (userId: string | null, page: string) => number;
  /** Counts one mounted, enabled consumer; the returned function ends it. After the last one the page is left. */
  retain: () => () => void;
  /** Always a new request (`arg` goes to the loader). Every mounted consumer gets the answer. Resolves with it, or null. */
  reload: (arg?: A) => Promise<T | null>;
  /** Changes the loaded value in place (no request). Does nothing while no value is loaded. */
  mutate: (change: (current: T) => T) => void;
  /** Forgets the loaded value (a kill switch turned the feature off). No request. */
  clear: () => void;
  /** True while a request of the current user is waiting for its answer. */
  isLoadingNow: () => boolean;
  /** Tests only: back to the state of a fresh page load. */
  resetForTests: () => void;
}

/**
 * One value shared by every mounted consumer, held in memory only.
 *
 *  - One request per page load. The first consumer that mounts on a page starts it; the others on
 *    that page wait for the same answer. A client-side navigation is a new page, also when the page
 *    in between had no consumer.
 *  - `reload()` from any consumer updates all of them. Answers are applied in request order: a
 *    slow older answer never replaces a newer one.
 *  - Scoped to the signed-in user. When the user id changes (sign-out, another account) the value
 *    is dropped at once and an answer still on its way for the previous user is ignored.
 *  - A consumer never reads a value that was loaded before its own page: `floorOf` / `visibleValue`
 *    below. A consumer that stays mounted across a navigation keeps the value it has until the new
 *    one arrives.
 */
export function createSharedResource<T, A = undefined>(config: {
  /** `arg` is what `reload(arg)` was given; the load of a page gets none. Must not throw for a refusal. */
  load: (arg?: A) => Promise<SharedLoad<T>>;
  /** Called once per applied answer that holds a value. */
  onValue?: (value: T) => void;
}): SharedResource<T, A> {
  const EMPTY: SharedSnapshot<T> = { value: null, valueSeq: 0, settledSeq: 0, page: '', pageSeq: 0, owner: null };
  let state = EMPTY;
  let seq = 0;
  /** Bumped when the signed-in user changes: answers of an older generation are ignored. */
  let generation = 0;
  let pending = 0;
  const listeners = new Set<() => void>();
  /** Mounted consumers that are enabled. */
  let consumers = 0;

  const set = (next: SharedSnapshot<T>) => {
    state = next;
    for (const listener of [...listeners]) listener();
  };

  const start = (page: string | null, arg?: A): Promise<T | null> => {
    const mine = ++seq;
    const mineGeneration = generation;
    pending += 1;
    if (page !== null) set({ ...state, page, pageSeq: mine });
    // The request leaves now (not a tick later), so the page's consumers share it from the start.
    let answer: Promise<SharedLoad<T>>;
    try {
      answer = config.load(arg);
    } catch {
      answer = Promise.resolve({ ok: false });
    }
    return answer
      .catch((): SharedLoad<T> => ({ ok: false }))
      .then((res) => {
        // Another account since this request left: its answer belongs to nobody here.
        if (mineGeneration !== generation) return null;
        pending -= 1;
        const settledSeq = Math.max(state.settledSeq, mine);
        if (res.ok && mine > state.valueSeq) {
          set({ ...state, value: res.value, valueSeq: mine, settledSeq });
          if (res.value !== null) config.onValue?.(res.value);
        } else {
          set({ ...state, settledSeq });
        }
        return res.ok ? res.value : null;
      });
  };

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => state,
    getServerSnapshot: () => EMPTY,
    enter(userId, page) {
      if (state.owner !== null && state.owner !== userId) {
        // Sign-out or another account. Nothing of the previous user may be shown or applied.
        // Requests still on their way are abandoned, so every earlier request counts as finished.
        generation += 1;
        pending = 0;
        set({ ...state, value: null, valueSeq: 0, settledSeq: seq, owner: userId });
        // Signed out (null): no request, it could only be refused. Another account: load for it.
        if (userId !== null) void start(page);
        return state.pageSeq;
      }
      const adopted = state.owner === null && userId !== null;
      if (adopted) set({ ...state, owner: userId });
      if (state.pageSeq === 0 || state.page !== page) {
        void start(page);
      } else if (adopted && state.valueSeq === 0 && pending === 0) {
        // Signed in on a page that was loaded while signed out: nothing is loaded for this user yet.
        void start(null);
      }
      return state.pageSeq;
    },
    retain() {
      consumers += 1;
      return () => {
        consumers -= 1;
        // Judged after the current commit: React strict mode, and a page that swaps one consumer for
        // another, end and start consumers in one go.
        // Nobody reads this page any more. The next consumer is on a new page, whatever its path.
        queueMicrotask(() => {
          if (consumers === 0 && state.pageSeq > 0) set({ ...state, page: LEFT_PAGE });
        });
      };
    },
    reload: (arg) => start(null, arg),
    mutate(change) {
      if (state.value === null) return;
      const next = change(state.value);
      if (next !== state.value) set({ ...state, value: next });
    },
    clear() {
      if (state.value !== null) set({ ...state, value: null });
    },
    isLoadingNow: () => pending > 0,
    resetForTests() {
      generation += 1;
      seq = 0;
      pending = 0;
      state = EMPTY;
    },
  };
}

/** True when `floor` was taken as `userId` (or before the user id was known). */
function floorHolds(floor: SharedFloor | null, userId: string | null): floor is SharedFloor {
  return floor !== null && (floor.owner === null || floor.owner === userId);
}

/**
 * Connects one component to a shared resource. `enabled: false` makes no request and reads nothing.
 * `value` is null until the load of this consumer's page (or a later one) has answered; `loading`
 * is true until that load has finished.
 */
export function useSharedResource<T, A>(resource: SharedResource<T, A>, enabled = true): { value: T | null; loading: boolean } {
  const userId = useAuthStore((s) => s.user?.id ?? null);
  const page = usePathname() ?? '';
  const snap = useSyncExternalStore(resource.subscribe, resource.getSnapshot, resource.getServerSnapshot);

  // A consumer that mounts on a page whose load already started reads from that load at once.
  const [floor, setFloor] = useState<SharedFloor | null>(() =>
    enabled && snap.pageSeq > 0 && snap.page === page && (snap.owner === null || snap.owner === userId)
      ? { owner: userId, seq: snap.pageSeq }
      : null
  );

  useEffect(() => {
    if (!enabled) {
      setFloor(null);
      return;
    }
    const pageSeq = resource.enter(userId, page);
    setFloor((prev) => {
      if (!floorHolds(prev, userId)) return { owner: userId, seq: pageSeq };
      return prev.owner === userId ? prev : { owner: userId, seq: prev.seq };
    });
  }, [resource, enabled, userId, page]);

  useEffect(() => (enabled ? resource.retain() : undefined), [resource, enabled]);

  if (!enabled) return { value: null, loading: false };
  if (!floorHolds(floor, userId)) return { value: null, loading: true };
  const ownerMatches = snap.owner === null || snap.owner === userId;
  return {
    value: ownerMatches && snap.valueSeq >= floor.seq ? snap.value : null,
    loading: snap.settledSeq < floor.seq,
  };
}

// ---------------------------------------------------------------------------
// Entitlements
// ---------------------------------------------------------------------------

async function loadEntitlements(): Promise<SharedLoad<EntitlementsResponse>> {
  try {
    // Same platform and time zone as the web's /api/mobile/* calls, so the scan meter drawn from
    // this answer and the enforcement on the parse routes agree (CONVERSION_SPRINT_SPEC §3.1, §3.3).
    const res = await fetch('/api/entitlements', { cache: 'no-store', headers: webClientHeaders() });
    // Not signed in (the session ended): there are no entitlements, for any consumer. Every other
    // failure says nothing about the person, so the last answer is kept.
    if (res.status === 401) return { ok: true, value: null };
    if (!res.ok) return { ok: false };
    const body = (await res.json()) as { data?: EntitlementsResponse | null } | null;
    const data = body?.data ?? null;
    return data ? { ok: true, value: data } : { ok: false };
  } catch {
    return { ok: false };
  }
}

const entitlementsResource = createSharedResource<EntitlementsResponse>({
  load: loadEntitlements,
  onValue: (data) => {
    const pro = data.tier === 'premium';
    analytics.setUserProperties({
      plan: pro ? 'pro' : 'free',
      pro_plan: proPlanOf(pro, data.subscription?.productId),
    });
  },
});

const FOOD_SCAN_MODES: ReadonlySet<string> = new Set(['unlimited', 'legacy', 'starter', 'daily', 'exhausted']);

/**
 * Puts the `allowance` of a successful food parse response into the shared store, so every mounted
 * scan meter shows the new count without another request (CONVERSION_SPRINT_SPEC §8.1). Only
 * `allowances.foodScans` changes. Ignored when the response had no allowance, or while no
 * entitlements are loaded: nothing is ever worked out on the client.
 */
export function applyFoodScanAllowance(allowance: FoodScanAllowance | null | undefined): void {
  if (!allowance || typeof allowance !== 'object' || !FOOD_SCAN_MODES.has(allowance.mode)) return;
  entitlementsResource.mutate((current) =>
    current.allowances ? { ...current, allowances: { ...current.allowances, foodScans: allowance } } : current
  );
}

/**
 * `clientConfig.conversion` exactly as the server sent it, or null. Null means every feature of
 * docs/CONVERSION_SPRINT_SPEC.md is off on this client: read each switch as `=== true` (or
 * `=== 'all'`), and never fill in a default.
 */
export function conversionConfigOf(entitlements: EntitlementsResponse | null | undefined): EntitlementsConversionConfig | null {
  const conversion: unknown = entitlements?.clientConfig?.conversion;
  return conversion && typeof conversion === 'object' ? (conversion as EntitlementsConversionConfig) : null;
}

export type KeepProWindow = NonNullable<NonNullable<EntitlementsResponse['proPass']>['keepPro']>;

/** `proPass.keepPro` exactly as the server sent it (both times readable), or null. Null = no Keep Pro banner. */
export function keepProOf(entitlements: EntitlementsResponse | null | undefined): KeepProWindow | null {
  const keepPro: unknown = entitlements?.proPass?.keepPro;
  if (!keepPro || typeof keepPro !== 'object') return null;
  const { showFrom, serverTime } = keepPro as Partial<Record<keyof KeepProWindow, unknown>>;
  const readable = (v: unknown) => typeof v === 'string' && Number.isFinite(Date.parse(v));
  return readable(showFrom) && readable(serverTime) ? (keepPro as KeepProWindow) : null;
}

/** Tests only: forget everything, as a fresh page load would. */
export function resetEntitlementsStoreForTests(): void {
  entitlementsResource.resetForTests();
}

/** Reads GET /api/entitlements again and gives the answer to every mounted consumer. */
function refreshEntitlements(): Promise<EntitlementsResponse | null> {
  return entitlementsResource.reload();
}

/**
 * Client cache of GET /api/entitlements (server truth; cosmetic only — every gated action is
 * enforced server-side).
 *
 * One shared store (CONVERSION_SPRINT_SPEC §8.4): every mounted consumer reads the same answer,
 * the page makes one request however many consumers it has, and `refresh()` from any of them
 * updates all of them (the post-checkout poll on /upgrade/success, the scan meter after a scan).
 * Each consumer still starts in `isLoading` with `entitlements: null` until the request of its own
 * page has answered, as it did when every consumer fetched for itself.
 *
 * `conversion` and `keepPro` are `clientConfig.conversion` and `proPass.keepPro` as the server sent
 * them. Null means the server left them out: every conversion-sprint feature is off, and the
 * client shows nothing in their place.
 */
export function useEntitlements() {
  const { value: entitlements, loading: isLoading } = useSharedResource(entitlementsResource);
  const isPro = entitlements?.tier === 'premium';
  return {
    entitlements,
    isPro,
    isLoading,
    refresh: refreshEntitlements,
    conversion: conversionConfigOf(entitlements),
    keepPro: keepProOf(entitlements),
  };
}
