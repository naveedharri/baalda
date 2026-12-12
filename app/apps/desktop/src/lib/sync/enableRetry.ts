// When the first sync of a vault fails, may the app try again by itself?
//
// `syncManager.enable` runs the vault's first reconcile (a full listing of
// notes, folders and files). Before this, any failure there turned sync off
// until the app was restarted or the vault switched: a "server busy" answer
// (503 `server_busy` from the server's load gate), a 502 while the server
// restarts, a listing timeout. Those say "not now", never "not you", so the
// whole enable runs again later. A real refusal (signed out, no access, an app
// too old, a vault that changed) is never retried.

import { ApiError } from "../api";

/** Statuses that say "not now": the same request can succeed later. */
const TRANSIENT_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);

/** `fetch`'s own network failures, as WebKit, Chromium, Firefox and Node word them. */
const NETWORK_MESSAGE = /load failed|failed to fetch|fetch failed|networkerror|network connection was lost|could not connect/i;

export function isTransientEnableFailure(e: unknown, depth = 0): boolean {
  if (depth > 4 || e == null) return false;
  if (e instanceof ApiError) return TRANSIENT_STATUSES.has(e.status);
  const err = e as { name?: unknown; message?: unknown; cause?: unknown };
  // A listing past its own time limit is aborted by the client.
  if (err.name === "AbortError" || err.name === "TimeoutError") return true;
  if (e instanceof TypeError && typeof err.message === "string" && NETWORK_MESSAGE.test(err.message)) return true;
  return err.cause !== undefined ? isTransientEnableFailure(err.cause, depth + 1) : false;
}

export const ENABLE_RETRY_FIRST_MS = 5_000;
export const ENABLE_RETRY_MAX_MS = 60_000;
/** After this many tries a server that keeps failing is asked only every 5 min. */
export const ENABLE_RETRY_PATIENT_AFTER = 10;
export const ENABLE_RETRY_PATIENT_MS = 300_000;

/**
 * 5 s, 10 s, 20 s, 40 s, then every minute; after ten tries (about 8 min)
 * every 5 min, since each try is a full listing. Each wait is somewhere between
 * half and the whole of that (like the vault channel's reconnect), so a crowd
 * that failed together (every app, when the server restarts) comes back spread
 * over the wait instead of in one wave: at ±20% the first wave was 2 s wide.
 */
export function enableRetryDelayMs(attempt: number, random: () => number = Math.random): number {
  const a = Math.max(0, attempt);
  const base =
    a >= ENABLE_RETRY_PATIENT_AFTER
      ? ENABLE_RETRY_PATIENT_MS
      : Math.min(ENABLE_RETRY_MAX_MS, ENABLE_RETRY_FIRST_MS * 2 ** Math.min(10, a));
  return Math.round(base * (0.5 + 0.5 * random()));
}
