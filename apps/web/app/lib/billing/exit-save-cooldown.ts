/**
 * Exit-save offer cooldown for the web: at most one showing per person per browser every
 * `cooldownDays` days. Client-safe (no server imports).
 *
 * The time of the last showing lives in localStorage under
 * `fc_exit_save_shown_at_<user id, lower-case>` as epoch milliseconds (a decimal string). It never
 * leaves the browser, and the server keeps no record: the offer can return after the cooldown, on
 * another browser or after storage is cleared, which is why no wording may call it one-time.
 *
 * Fail closed: no user id, storage that cannot be read or written, a value that is not a time, or a
 * time in the future (the clock moved back) all mean "do not show".
 */

const KEY_PREFIX = 'fc_exit_save_shown_at_';
const DAY_MS = 86_400_000;

export function exitSaveCooldownKey(userId: string): string {
  return `${KEY_PREFIX}${userId.toLowerCase()}`;
}

/** Pure: does the stored value (null = never shown) allow a showing now? */
export function exitSaveCooldownAllows(stored: string | null, nowMs: number, cooldownDays: number): boolean {
  if (!Number.isInteger(cooldownDays) || cooldownDays < 1 || !Number.isFinite(nowMs)) return false;
  if (stored === null) return true;
  if (!/^\d{1,15}$/.test(stored)) return false;
  const shownAt = Number(stored);
  if (nowMs < shownAt) return false;
  return nowMs - shownAt >= cooldownDays * DAY_MS;
}

/**
 * Reads the last showing, checks the cooldown and, when it allows, records `nowMs` as the new
 * showing, all before anything is drawn. Returns true only when the time was written: a showing
 * that cannot be recorded cannot be capped, so it does not happen.
 */
export function claimExitSaveShowing(userId: string | null | undefined, cooldownDays: number, nowMs: number = Date.now()): boolean {
  if (!userId) return false;
  try {
    const key = exitSaveCooldownKey(userId);
    if (!exitSaveCooldownAllows(window.localStorage.getItem(key), nowMs, cooldownDays)) return false;
    window.localStorage.setItem(key, String(Math.floor(nowMs)));
    return true;
  } catch {
    return false; // private mode or blocked storage
  }
}
