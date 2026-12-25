// Local audio and video on Linux play from a `blob:` URL, not an `asset:` one (#424).
//
// WebKitGTK hands <audio>/<video> to GStreamer, and GStreamer only opens the
// schemes WebKit allows it (http, https, blob). It refuses Tauri's `asset:`
// scheme outright: `isProtocolAllowed: Requested protocol: asset (allowed: no)`,
// then `FormatError`, even with every codec installed. Images go through a
// different loader, so they work there. macOS (WKWebView) and Windows
// (WebView2) stream `asset:` fine and keep doing so: range requests, no copy.
//
// On Linux the file is read through the vault-scoped `read_binary_file` command
// and wrapped in a Blob. That puts the whole file in memory, so it is capped
// (`BLOB_MEDIA_MAX_BYTES`, checked from the size before reading); a bigger file
// gets the "open it in another player" card instead of a player that errors.
//
// Blob URLs are shared and reference counted per file version (path + size +
// mtime), and revoked a little after the last user lets go: CodeMirror rebuilds
// an embed's widget whenever it scrolls back into view, and re-reading a 90 MB
// clip each time would be worse than holding it for half a minute.

import * as ipc from "../ipc";
import { mimeForPath } from "../formats";
import { platformClass } from "../platform";

/** The largest file Linux plays from memory. */
export const BLOB_MEDIA_MAX_BYTES = 100 * 1024 * 1024;

/** How long a blob URL outlives its last user before it is revoked. */
export const BLOB_MEDIA_LINGER_MS = 30_000;

/** True where local media must play from a `blob:` URL (Linux WebKitGTK). */
export function mediaNeedsBlob(): boolean {
  return platformClass() === "linux";
}

/** Thrown when a file is over {@link BLOB_MEDIA_MAX_BYTES}; it was never read. */
export class MediaTooLarge extends Error {
  constructor(readonly bytes: number) {
    super(`media too large to play from memory: ${bytes}`);
    this.name = "MediaTooLarge";
  }
}

/** All players together: past this, a further file waits its turn as a card. */
export const BLOB_MEDIA_TOTAL_BYTES = 4 * BLOB_MEDIA_MAX_BYTES;

interface Entry {
  url: Promise<string>;
  /** The same URL once the file is read. */
  ready: string | null;
  size: number;
  users: number;
  revokeTimer: ReturnType<typeof setTimeout> | null;
}

const entries = new Map<string, Entry>();

function forget(key: string, entry: Entry): void {
  if (entries.get(key) !== entry) return;
  if (entry.revokeTimer) clearTimeout(entry.revokeTimer);
  entries.delete(key);
  if (entry.ready) URL.revokeObjectURL(entry.ready);
  else entry.url.then((url) => URL.revokeObjectURL(url), () => {});
}

/** Room for `size` more bytes? Files no player shows any more go first. */
function makeRoom(size: number): boolean {
  let held = size;
  for (const e of entries.values()) held += e.size;
  for (const [key, e] of [...entries]) {
    if (held <= BLOB_MEDIA_TOTAL_BYTES) break;
    if (e.users > 0) continue;
    forget(key, e);
    held -= e.size;
  }
  return held <= BLOB_MEDIA_TOTAL_BYTES;
}

/** A held blob URL; call `release` exactly once when the player goes away. */
export interface MediaLease {
  url: string;
  release: () => void;
}

/**
 * Read `relPath` (vault-relative) into a blob URL, shared with every other
 * player showing the same version of the file. Rejects with
 * {@link MediaTooLarge} over the cap, or with the IPC error.
 */
export async function acquireMediaBlob(relPath: string): Promise<MediaLease> {
  const stat = await ipc.fileStat(relPath);
  if (stat.size > BLOB_MEDIA_MAX_BYTES) throw new MediaTooLarge(stat.size);
  const key = `${relPath}\u0000${stat.size}\u0000${stat.modified ?? ""}`;

  let entry = entries.get(key);
  if (!entry) {
    if (!makeRoom(stat.size)) throw new MediaTooLarge(stat.size);
    const url = ipc
      .readBinaryFile(relPath)
      .then((bytes) => URL.createObjectURL(new Blob([bytes], { type: mimeForPath(relPath) })));
    const made: Entry = { url, ready: null, size: stat.size, users: 0, revokeTimer: null };
    entry = made;
    url.then((u) => { made.ready = u; }, () => {});
    entries.set(key, entry);
    // A failed read must not stay cached: the next player tries again.
    url.catch(() => {
      if (entries.get(key) === entry) entries.delete(key);
    });
  }
  const held = entry;
  held.users += 1;
  if (held.revokeTimer) {
    clearTimeout(held.revokeTimer);
    held.revokeTimer = null;
  }

  let url: string;
  try {
    url = await held.url;
  } catch (e) {
    held.users -= 1;
    throw e;
  }

  let released = false;
  return {
    url,
    release: () => {
      if (released) return;
      released = true;
      held.users -= 1;
      if (held.users > 0) return;
      held.revokeTimer = setTimeout(() => {
        if (held.users === 0) forget(key, held);
      }, BLOB_MEDIA_LINGER_MS);
    },
  };
}

/** "126 MB": the size in the too-large message. */
export function mediaSizeLabel(bytes: number): string {
  return `${Math.round(bytes / (1024 * 1024))} MB`;
}

/** The sentence a too-large file shows where the player would be. */
export function tooLargeReason(bytes: number): string {
  if (bytes <= BLOB_MEDIA_MAX_BYTES) {
    return "There is too much audio and video open at once. Close some of it, or open this file in another player.";
  }
  return `This file is ${mediaSizeLabel(bytes)}. On Linux, Baalda plays audio and video up to ${mediaSizeLabel(
    BLOB_MEDIA_MAX_BYTES,
  )}. Open it in another player.`;
}

/** Test hook: forget every cached URL without revoking. */
export function _resetMediaBlobsForTest(): void {
  for (const e of entries.values()) if (e.revokeTimer) clearTimeout(e.revokeTimer);
  entries.clear();
}
