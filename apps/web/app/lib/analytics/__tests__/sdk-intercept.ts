/**
 * Shared harness for the ad landing privacy SDK tests (landing-privacy.sdk-*.test.ts). The real
 * Amplitude Browser SDK runs with our provider's configuration; every outbound request is
 * intercepted at `fetch` (stubbed, nothing leaves the test process, the API key is fake).
 *
 * One SDK lifetime per test file: vitest loads the SDK package once per file (outside the module
 * reset), so a second init in the same file would reuse the first page load's instance, which a
 * real page load never does.
 */
import { expect, vi } from 'vitest';

interface Sent {
  url: string;
  body: string;
}
export let sent: Sent[] = [];

export const GLOBALS = { platform_app: 'web' as const, environment: 'development' as const, app_build: 'test' };
export const ORIGIN = window.location.origin;

/** Values that must never leave the browser or stay in SDK storage on a landing-derived load. */
export const SECRETS = [
  // raw values from the landing URL and referrer
  'gAAAAAbSECRET',
  'chatgpt.com',
  'jane.doe',
  'example.com',
  'GCLID123',
  'ad_9f8e7d',
  '?utm',
  // the SDK's URL-derived keys (our own *_class category properties are allowed)
  '"utm_source"',
  '"utm_medium"',
  '"utm_campaign"',
  '"utm_content"',
  '"utm_term"',
  'initial_utm',
  '"referrer"',
  'initial_referrer',
  '"referring_domain"',
  '"gclid"',
  'oppref',
];

/** In-memory Web Storage (Node 25's own global localStorage shadows jsdom's in this runner). */
export class MemoryStorage implements Storage {
  private m = new Map<string, string>();
  get length() {
    return this.m.size;
  }
  clear() {
    this.m.clear();
  }
  getItem(k: string) {
    return this.m.has(k) ? this.m.get(k)! : null;
  }
  key(i: number) {
    return [...this.m.keys()][i] ?? null;
  }
  removeItem(k: string) {
    this.m.delete(k);
  }
  setItem(k: string, v: string) {
    this.m.set(k, String(v));
  }
  dump() {
    return Object.fromEntries(this.m);
  }
}
export let local = new MemoryStorage();
export let session = new MemoryStorage();

export function setReferrer(value: string) {
  Object.defineProperty(document, 'referrer', { value, configurable: true });
}
function clearCookies() {
  for (const c of document.cookie.split(';')) {
    const name = c.split('=')[0]?.trim();
    if (name) document.cookie = `${name}=;max-age=0;path=/`;
  }
}
export function storageDump(): string {
  return JSON.stringify({ cookie: decodeURIComponent(document.cookie), local: local.dump(), session: session.dump() });
}
export const events = () =>
  sent.flatMap((s) => {
    try {
      return (JSON.parse(s.body).events ?? []) as Array<Record<string, any>>;
    } catch {
      return [];
    }
  });

/** Every SDK instance a test starts; opted out afterwards so none keeps sending into the next test. */
export const live: Array<{ setOptOut(o: boolean): void }> = [];

export async function startProvider(replaySampleRate = 0) {
  const { AmplitudeProvider } = await import('../providers/amplitude');
  const provider = new AmplitudeProvider({ apiKey: 'intercepted-test-key', appBuild: 'test', globals: GLOBALS, replaySampleRate });
  provider.start();
  live.push(provider);
  return provider;
}
export async function flushAndCollect(provider: { flush(): void }, expectEvent: string) {
  await vi.waitFor(
    () => {
      provider.flush();
      expect(events().some((e) => e.event_type === expectEvent)).toBe(true);
    },
    { timeout: 8000, interval: 100 }
  );
  await new Promise((r) => setTimeout(r, 300)); // let any trailing batch go out
  provider.flush();
  await new Promise((r) => setTimeout(r, 300));
  if (process.env.DEBUG_SDK) console.log('SENT', JSON.stringify(events(), null, 1));
}

/** Call in beforeEach: intercepts fetch, fresh cookies/storage, no referrer. */
export function installIntercept() {
  sent = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: { body?: string }) => {
      sent.push({ url: String(url), body: String(init?.body ?? '') });
      return new Response(JSON.stringify({ code: 200, events_ingested: 1, payload_size_bytes: 1, server_upload_time: Date.now() }), {
        status: 200,
      });
    })
  );
  clearCookies();
  local = new MemoryStorage();
  session = new MemoryStorage();
  vi.stubGlobal('localStorage', local);
  vi.stubGlobal('sessionStorage', session);
  setReferrer('');
}
/** Call in afterEach. */
export async function removeIntercept() {
  for (const p of live.splice(0)) p.setOptOut(true);
  await new Promise((r) => setTimeout(r, 50));
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
}

export const LANDING_URL =
  '/new-year?utm_source=chatgpt&utm_medium=cpc&utm_campaign=chatgpt_newyear&utm_content=ad_9f8e7d&oppref=gAAAAAbSECRET&gclid=GCLID123&email=jane.doe%40example.com';
