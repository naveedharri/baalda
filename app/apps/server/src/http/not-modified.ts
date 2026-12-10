// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import type { MiddlewareHandler } from "hono";
import { inc } from "../metrics/sync-metrics.js";

/**
 * "Nothing changed" answers for the JSON reads desktops repeat (registry
 * listings, locks, tombstones, key polls, the skills manifest).
 *
 * Every 200 JSON answer to a GET under /api gets a weak ETag (a hash of the
 * exact body) and `Cache-Control: private, no-cache`. The webview's own HTTP
 * cache keeps the body and asks again with `If-None-Match`; when the body
 * would be byte-identical this answers 304 with no body, and the webview hands
 * the kept body to `fetch` as a plain 200, so no desktop code changes. The
 * listings were about 45% of all bytes the production server sent, mostly
 * unchanged repeats.
 *
 * Never stale: `no-cache` makes the webview ask every time, and the server
 * still builds the answer for THIS caller before comparing, so a different
 * person, a changed permission or a changed row gives a different hash.
 * Unlike Hono's `etag`, the 304 keeps every header the route and the CORS
 * layer set (a cross-origin revalidation without Access-Control-Allow-Origin
 * fails), dropping only the body's own.
 */

/**
 * Answers the webview must not keep. An ETag with `no-cache` is what lets the
 * webview store a body in its cache folder on disk, and before this layer
 * nothing under /api was stored there at all. That is fine for listings (the
 * same names are on disk as files), but not for a note's saved versions (text
 * that stays after the note is deleted or access is removed: "deleted means
 * deleted"), for search answers (they quote note text), or for key material,
 * link tokens, join codes and invitation ids. These get `no-store` and no
 * ETag, exactly as if this layer did not exist; they are small or rare, so
 * nothing worth saving is lost.
 */
const KEPT_OFF_DISK =
  /\/(versions|recovery|key-recovery|trash-content|search|public-link|keys|devices|tokens|consents|join-code|invitations|admin)(\/|$)/;

export function keptOffDisk(path: string): boolean {
  return KEPT_OFF_DISK.test(path);
}

/** Bodies above this are passed through untouched (hashing them is not worth it). */
export const NOT_MODIFIED_MAX_BYTES = 8 * 1024 * 1024;

/** Paths under /api that never get an ETag: byte downloads, paged streams, auth. */
function excluded(path: string): boolean {
  return (
    path.startsWith("/api/blobs/") ||
    path.startsWith("/api/auth/") ||
    path.includes("/bootstrap") ||
    path.startsWith("/api/mcp")
  );
}

function matches(ifNoneMatch: string, tag: string): boolean {
  const want = tag.replace(/^W\//, "");
  if (ifNoneMatch.trim() === "*") return true;
  return (ifNoneMatch.match(/(?:W\/)?"[^"]*"/g) ?? []).some((t) => t.replace(/^W\//, "") === want);
}

export function notModified(): MiddlewareHandler {
  return async (c, next) => {
    await next();
    if (c.req.method !== "GET" || c.res.status !== 200) return;
    if (excluded(c.req.path)) return;
    if (keptOffDisk(c.req.path)) {
      if (!c.res.headers.has("cache-control")) c.header("Cache-Control", "no-store");
      return;
    }
    const res = c.res;
    const type = res.headers.get("content-type") ?? "";
    if (!type.includes("application/json")) return;
    if (res.headers.has("etag") || res.headers.has("set-cookie") || res.headers.has("set-auth-token")) return;
    const declared = Number(res.headers.get("content-length") ?? "0");
    if (declared > NOT_MODIFIED_MAX_BYTES) return;
    const body = new Uint8Array(await res.arrayBuffer());
    const headers = new Headers(res.headers);
    if (body.byteLength > NOT_MODIFIED_MAX_BYTES) {
      c.res = new Response(body, { status: 200, headers });
      return;
    }
    const tag = 'W/"' + createHash("sha256").update(body).digest("base64url").slice(0, 32) + '"';
    headers.set("ETag", tag);
    if (!headers.has("cache-control")) headers.set("Cache-Control", "private, no-cache");
    const ifNoneMatch = c.req.header("if-none-match");
    if (ifNoneMatch && matches(ifNoneMatch, tag)) {
      headers.delete("content-length");
      headers.delete("content-type");
      headers.delete("content-encoding");
      c.res = new Response(null, { status: 304, headers });
      inc("http.not_modified");
      return;
    }
    c.res = new Response(body, { status: 200, headers });
  };
}
