/**
 * ChatGPT ads click id. ChatGPT ads append `oppref` to the landing URL; we keep it in a
 * first-party cookie for 7 days so a conversion later in the visit (or a return visit) can still
 * be attributed to the click.
 *
 * It identifies an ad click, so it is a marketing cookie: it is written only with marketing
 * consent (fc_consent.marketing), and removed when that consent is withdrawn. Before consent the
 * id lives only in memory on the page. It is never sent to our own analytics (only `has_oppref`).
 *
 * Browser helpers take the document as a parameter so tests can pass a fake one.
 */

export const OPPREF_PARAM = 'oppref';
export const OPPREF_COOKIE = 'fc_oppref';
export const OPPREF_MAX_AGE_SECONDS = 7 * 24 * 60 * 60;

/** Opaque, URL-safe token. Anything else (or anything huge) is ignored rather than stored. */
const OPPREF_RE = /^[A-Za-z0-9._~-]{1,512}$/;

type CookieDoc = Pick<Document, 'cookie'>;

export function isValidOppref(value: string | null | undefined): value is string {
  return typeof value === 'string' && OPPREF_RE.test(value);
}

/** The click id in a query string (`?oppref=…`), or null when missing / malformed. */
export function readOpprefFromSearch(search: string | URLSearchParams): string | null {
  const params = typeof search === 'string' ? new URLSearchParams(search) : search;
  const value = params.get(OPPREF_PARAM)?.trim() ?? null;
  return isValidOppref(value) ? value : null;
}

/** The stored click id (cookie string defaults to document.cookie). */
export function readStoredOppref(cookieString?: string): string | null {
  const source = cookieString ?? (typeof document !== 'undefined' ? document.cookie : '');
  const entry = source
    .split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${OPPREF_COOKIE}=`));
  if (!entry) return null;
  let value: string;
  try {
    value = decodeURIComponent(entry.slice(OPPREF_COOKIE.length + 1));
  } catch {
    return null;
  }
  return isValidOppref(value) ? value : null;
}

function cookieAttributes(maxAge: number, secure: boolean): string {
  return `;max-age=${maxAge};path=/;samesite=lax${secure ? ';secure' : ''}`;
}

function isHttps(): boolean {
  return typeof window !== 'undefined' && window.location.protocol === 'https:';
}

/** Writes the 7-day cookie. Callers must have checked marketing consent. */
export function storeOppref(value: string, doc: CookieDoc = document, secure: boolean = isHttps()): boolean {
  if (!isValidOppref(value)) return false;
  doc.cookie = `${OPPREF_COOKIE}=${encodeURIComponent(value)}${cookieAttributes(OPPREF_MAX_AGE_SECONDS, secure)}`;
  return true;
}

/** Deletes the cookie (marketing consent withdrawn). */
export function clearStoredOppref(doc: CookieDoc = document, secure: boolean = isHttps()): void {
  doc.cookie = `${OPPREF_COOKIE}=${cookieAttributes(0, secure)}`;
}

export interface OpprefCapture {
  /** The click id for this visit: from the URL, else from the cookie (consented visitors only). */
  oppref: string | null;
  /** The landing URL itself carried an oppref. */
  fromUrl: boolean;
  /** It was written to the cookie on this call. */
  stored: boolean;
}

/**
 * Reads `oppref` from the landing URL and, with marketing consent, keeps it for 7 days (a new
 * click replaces an older one). Without consent nothing is written or read from storage.
 */
export function captureOppref({
  search,
  marketingConsent,
  doc = typeof document !== 'undefined' ? document : undefined,
  secure,
}: {
  search: string | URLSearchParams;
  marketingConsent: boolean;
  doc?: CookieDoc;
  secure?: boolean;
}): OpprefCapture {
  const fromUrl = readOpprefFromSearch(search);
  if (!marketingConsent || !doc) return { oppref: fromUrl, fromUrl: fromUrl !== null, stored: false };
  if (fromUrl) {
    const stored = storeOppref(fromUrl, doc, secure ?? isHttps());
    return { oppref: fromUrl, fromUrl: true, stored };
  }
  return { oppref: readStoredOppref(doc.cookie), fromUrl: false, stored: false };
}

/**
 * Called wherever the consent choice is saved (cookie banner, privacy settings): withdrawing
 * marketing consent deletes a stored click id on any page, not just the landing pages.
 */
export function applyMarketingConsent(granted: boolean, doc: CookieDoc | undefined = typeof document !== 'undefined' ? document : undefined): void {
  if (granted || !doc) return;
  if (readStoredOppref(doc.cookie) !== null) clearStoredOppref(doc);
}
