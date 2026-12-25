/**
 * Shared fixtures for the web funnel tests (/start and its steps, the /welcome/app paid state).
 * Builders, doubles and small helpers only: each test file declares its own `vi.mock` calls.
 * Nothing here reaches the network, and no amount is typed here as money: expected prices are
 * formatted from the fixture's minor units with the pricing helper, as the pages do.
 */
import { Children, cloneElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { vi } from 'vitest';

import { EMPTY_FUNNEL_DRAFT, FUNNEL_STORAGE_KEY, type FunnelAnswers, type FunnelDraft } from '@/lib/funnel/answers';

export {
  callsTo,
  entitlementsOf,
  envelope,
  fakeServer,
  fetchOver,
  json,
  settle,
  webOfferBody,
  type FakeServer,
} from '@/components/nutrition/__tests__/conversion-test-kit';

/** A placeholder id, not a real account. */
export const TEST_USER_ID = 'user-a';

// ------------------------------------------------------------------------------------ remote config

export interface RemoteConfigState {
  /** Values by key. A key that is absent resolves to its code default. */
  values: Record<string, unknown>;
  /** Every read, in order. */
  calls: Array<{ key: string; ctx: unknown }>;
}

/**
 * A stand-in for `@/lib/remote-config` whose service answers from `state.values` and otherwise
 * with the key's code default, so the real ConversionFlags rules run on top of it. Use it inside
 * a `vi.mock('@/lib/remote-config', ...)` factory.
 */
export function remoteConfigDouble<M extends { codeDefault: (key: never) => unknown }>(actual: M, state: RemoteConfigState): M {
  const read = (key: string, ctx: unknown) => {
    state.calls.push({ key, ctx });
    return Promise.resolve(key in state.values ? state.values[key] : actual.codeDefault(key as never));
  };
  return {
    ...actual,
    RemoteConfigService: { ensureFresh: () => Promise.resolve(true), enumValue: read, value: read, listValue: read },
  };
}

/** The switches that turn the funnel on (master and pillar). */
export const FUNNEL_ON = { conversion_sprint_enabled: 'on', web_funnel: 'on' } as const;

/** What `redirect()` from next/navigation throws in these tests. */
export class RedirectSignal extends Error {
  constructor(public readonly url: string) {
    super(`redirect to ${url}`);
  }
}

/** A `redirect` double: throws, as the real one does, so nothing after it runs. */
export function redirectDouble(url: string): never {
  throw new RedirectSignal(url);
}

/** Where a server page redirected to, or null when it rendered. */
export async function redirectOf(run: () => Promise<unknown>): Promise<string | null> {
  try {
    await run();
    return null;
  } catch (error) {
    if (error instanceof RedirectSignal) return error.url;
    throw error;
  }
}

// ------------------------------------------------------------------------------------ answers

export const ANSWERS: FunnelAnswers = {
  goal: 'build_muscle',
  obstacle: 'logging',
  equipment: 'full_gym',
  daysPerWeek: 4,
  activity: 'moderate',
};

/** Puts quiz answers into this tab's storage, as the quiz does. */
export function storeDraft(draft: Partial<FunnelDraft> = ANSWERS): void {
  window.sessionStorage.setItem(FUNNEL_STORAGE_KEY, JSON.stringify({ v: 1, ...EMPTY_FUNNEL_DRAFT, ...draft }));
}

// ------------------------------------------------------------------------------------ server answers

/** GET or POST /api/consents body. `health`: true granted, false declined, null no record. */
export function consentsBody(health: boolean | null) {
  const record = (granted: boolean) => ({
    granted,
    policyVersion: '2026-11',
    grantedAt: '2027-01-04T10:00:00.000Z',
    recordedAt: '2027-01-04T10:00:00.000Z',
    source: 'web',
    appVersion: null,
  });
  return {
    success: true,
    data: {
      consents: { health_data: health === null ? null : record(health), ai_processing: null, marketing_email: null },
      effective: { marketingEmail: true },
    },
  };
}

/** A saved commitment as GET/POST /api/mobile/onboarding/commitment returns it. */
export function commitmentView(over: Record<string, unknown> = {}) {
  return {
    id: 'c-1',
    goal: 'build_muscle',
    templateKey: 'starter_full_gym_4',
    equipment: 'full_gym',
    daysPerWeek: 4,
    durationDays: 21,
    startDate: '2027-01-04',
    endDate: '2027-01-24',
    status: 'active',
    dayNumber: 1,
    daysRemaining: 20,
    ...over,
  };
}

// ------------------------------------------------------------------------------------ consent cookie, pixel

export function cookieConsent(choice: { analytics: boolean; marketing: boolean } | null): void {
  document.cookie = choice
    ? `fc_consent=${encodeURIComponent(JSON.stringify({ essential: true, ...choice }))};path=/`
    : 'fc_consent=;max-age=0;path=/';
}

type PixelWindow = Window & { oaiq?: { q?: ArrayLike<unknown>[] } };

/** Every OpenAI pixel script tag in the document. */
export const pixelScripts = (src: string) => document.querySelectorAll(`script[src="${src}"]`);

/** The calls queued for the pixel, oldest first. */
export const pixelCalls = () => ((window as PixelWindow).oaiq?.q ?? []).map((args) => Array.from(args));

/** Removes the pixel from the page, as a fresh page load would. */
export function resetPixel(src: string): void {
  delete (window as PixelWindow).oaiq;
  pixelScripts(src).forEach((s) => s.remove());
}

// ------------------------------------------------------------------------------------ address

const realLocation = window.location;

/** Replaces `window.location` so a full page load can be observed. Undo with `restoreLocation`. */
export function stubLocation(pathname: string, search = '') {
  const assign = vi.fn();
  const replace = vi.fn();
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: { pathname, search, hash: '', origin: realLocation.origin, href: `${realLocation.origin}${pathname}${search}`, assign, replace },
  });
  return { assign, replace };
}

export function restoreLocation(): void {
  Object.defineProperty(window, 'location', { configurable: true, value: realLocation });
}

// ------------------------------------------------------------------------------------ rendering

/** Every `<a>` in the document that leads somewhere, with its href. */
export const links = () => Array.from(document.querySelectorAll('a[href]')).map((a) => a.getAttribute('href') ?? '');

/** No control a person can type into or choose from. */
export const formFields = () => document.querySelectorAll('input, select, textarea, [contenteditable="true"]');

/**
 * Resolves the async server components in an element tree (a page that awaits its params, a shared
 * body that is an async function) so the result can be given to `render`. Client components and
 * host elements are left as they are; element-valued props (title, subtitle) are walked too.
 */
export async function resolveServerTree(node: ReactNode): Promise<ReactNode> {
  if (Array.isArray(node)) return Promise.all((node as ReactNode[]).map(resolveServerTree));
  if (!isValidElement(node)) return node;
  const element = node as ReactElement<Record<string, unknown>>;
  const type: unknown = element.type;
  if (typeof type === 'function' && type.constructor.name === 'AsyncFunction') {
    return resolveServerTree(await (type as (props: unknown) => Promise<ReactNode>)(element.props));
  }
  const props: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(element.props)) {
    if (name !== 'children' && isValidElement(value)) props[name] = await resolveServerTree(value);
  }
  const children = element.props.children as ReactNode;
  if (children === undefined || children === null) return Object.keys(props).length ? cloneElement(element, props) : element;
  const resolved = await Promise.all(Children.toArray(children).map(resolveServerTree));
  return cloneElement(element, props, ...resolved);
}
