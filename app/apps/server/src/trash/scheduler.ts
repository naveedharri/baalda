// SPDX-License-Identifier: Apache-2.0
import { processAttachmentCleanup } from "../blobs/attachment-cleanup.js";
import { purgeExpiredTrash, scrubPurgedContent } from "./service.js";

/**
 * Deletes purge themselves (`purgeDeletedSoon`, 2 s after the delete), so this
 * is only the safety net for what that missed: a crash between the delete and
 * its purge, a transaction that committed after the timer. It runs once shortly
 * after start (a crash is exactly what it is for) and then daily. Cheap: one
 * indexed SELECT on `purge_after` when nothing is due.
 */
export const TRASH_PURGE_TICK_MS = 24 * 60 * 60 * 1000;
/** The first run after start. */
export const TRASH_PURGE_FIRST_MS = 60_000;

let timer: ReturnType<typeof setInterval> | null = null;
let first: ReturnType<typeof setTimeout> | null = null;

export async function trashPurgeTick(): Promise<void> {
  try {
    // Drain in batches of the purge's own LIMIT until nothing is due.
    for (let i = 0; i < 20; i++) {
      const purged = await purgeExpiredTrash();
      if (purged.length > 0) console.log(`[trash] purged ${purged.length} expired note(s)`);
      if (purged.length < 5000) break;
    }
    const scrubbed = await scrubPurgedContent();
    if (scrubbed > 0) console.log(`[trash] removed late writes from ${scrubbed} deleted note(s)`);
    // Attachments of purged notes whose vault's references were not yet
    // current at purge time (a keyed vault still re-indexing). A keyed vault is
    // also asked again by its upkeep while a member's key is held.
    await processAttachmentCleanup();
  } catch (err) {
    console.error("[trash] purge failed:", err);
  }
}

/** Started only from `index.ts` (never imported by tests' app factory). */
export function startTrashPurge(): void {
  if (timer) return;
  first = setTimeout(() => void trashPurgeTick(), TRASH_PURGE_FIRST_MS);
  if (typeof first.unref === "function") first.unref();
  timer = setInterval(() => void trashPurgeTick(), TRASH_PURGE_TICK_MS);
  if (typeof timer.unref === "function") timer.unref();
}

export function stopTrashPurge(): void {
  if (timer) clearInterval(timer);
  if (first) clearTimeout(first);
  timer = null;
  first = null;
}
