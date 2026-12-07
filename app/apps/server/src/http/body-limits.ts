import type { MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { config } from "../config.js";

/**
 * How big a request body may be, decided before any route reads it. Without
 * this, a body was read whole into memory however big it was, by any caller,
 * signed in or not.
 *
 * - `null`: the route enforces its own (larger) cap with `bodyLimit` — keep
 *   this list exactly in step with those routes.
 * - note-sized: routes that carry a whole note's text as JSON.
 * - small: everything reachable without an account (sign-in, reset, OAuth,
 *   pages); the largest legitimate field there is a 96K-character picture.
 * - default: every other API route.
 */
export const BODY_LIMIT_DEFAULT = 4 * 1024 * 1024;
export const BODY_LIMIT_PUBLIC = 256 * 1024;
export const bodyLimitNote = (): number => (config.maxNoteMb * 2 + 1) * 1024 * 1024;

const SEG = "[^/]+";
const OWN_LIMIT: Array<[string, RegExp]> = [
  ["POST", new RegExp(`^/api/vaults/${SEG}/blobs$`)],
  ["PUT", new RegExp(`^/api/blobs/${SEG}/data$`)],
  ["POST", new RegExp(`^/api/vaults/${SEG}/notes/batch$`)],
  ["POST", new RegExp(`^/api/vaults/${SEG}/docs/batch$`)],
  ["POST", /^\/api\/notes$/],
  ["POST", new RegExp(`^/api/orgs/${SEG}/skills$`)],
  ["PUT", new RegExp(`^/api/orgs/${SEG}/skills/${SEG}/draft$`)],
  ["PATCH", new RegExp(`^/api/orgs/${SEG}/skills/${SEG}/draft$`)],
  ["POST", /^\/api\/bug-reports$/],
];
const NOTE_SIZED: Array<[string, RegExp]> = [
  ["POST", /^\/api\/mcp$/],
  // A file's extracted text: up to 1M characters, which JSON escaping can
  // grow well past the default.
  ["PUT", new RegExp(`^/api/vaults/${SEG}/blobs/${SEG}/text$`)],
  ["POST", new RegExp(`^/api/notes/${SEG}/reset-crdt$`)],
];
const PUBLIC = /^\/api\/(auth|password-reset|desktop-auth)(\/|$)/;

export function bodyCapFor(method: string, path: string): number | null {
  const m = method.toUpperCase();
  if (OWN_LIMIT.some(([om, re]) => om === m && re.test(path))) return null;
  if (NOTE_SIZED.some(([nm, re]) => nm === m && re.test(path))) return bodyLimitNote();
  if (!path.startsWith("/api/") || PUBLIC.test(path)) return BODY_LIMIT_PUBLIC;
  return BODY_LIMIT_DEFAULT;
}

export function requestBodyLimit(): MiddlewareHandler {
  const byCap = new Map<number, MiddlewareHandler>();
  return async (c, next) => {
    const cap = bodyCapFor(c.req.method, c.req.path);
    if (cap === null) return next();
    let limiter = byCap.get(cap);
    if (!limiter) {
      limiter = bodyLimit({
        maxSize: cap,
        onError: (ctx) => ctx.json({ error: "request_too_large", message: "The request is too large." }, 413),
      });
      byCap.set(cap, limiter);
    }
    return limiter(c, next);
  };
}
