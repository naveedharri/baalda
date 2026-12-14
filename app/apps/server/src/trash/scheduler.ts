// SPDX-License-Identifier: Apache-2.0
import { processAttachmentCleanup } from "../blobs/attachment-cleanup.js";
import { schedulePeriodicJob } from "../jobs/job-runs.js";
import { purgeAllDue, scrubPurgedContent } from "./service.js";

/**
 * Deletes purge themselves (`purgeDeletedSoon`, 2 s after the delete), so this
 * is only the safety net for what that missed: a crash between the delete and
 * its purge, a transaction that committed after the timer.
 *
 * - After start, once: the notes still waiting (`purge_after` set, not
 *   purged; a crash is exactly what this is for). One read of a small index.
 * - Daily, by the LAST run (`job_runs`), not by start: the same, plus the
 *   late-write check of the last day's purges and the attachment clean-up of
 *   every vault. Before, all of it ran a minute after every start, beside
 *   every other start-up job, while every app reconnected.
 */
export const TRASH_PURGE_TICK_MS = 24 * 60 * 60 * 1000;
/** The look after start: after the first minute's reconnects. */
export const TRASH_PURGE_FIRST_MS = 2 * 60_000;
/** The daily run is never sooner than this after start. */
const TRASH_DAILY_FIRST_MS = 15 * 60_000;
const TRASH_DAILY_RETRY_MS = 60 * 60_000;

let first: ReturnType<typeof setTimeout> | null = null;
let stopDaily: (() => void) | null = null;

/** Purge what is due (exported for tests). */
export async function purgeDueNotes(): Promise<number> {
  const purged = await purgeAllDue();
  if (purged > 0) console.log(`[trash] purged ${purged} deleted note(s)`);
  return purged;
}

/** The daily run (exported for tests). Throws so a failure is retried. */
export async function trashPurgeTick(): Promise<void> {
  await purgeDueNotes();
  const scrubbed = await scrubPurgedContent();
  if (scrubbed > 0) console.log(`[trash] removed late writes from ${scrubbed} deleted note(s)`);
  // Attachments of purged notes whose vault's references were not yet
  // current at purge time (a keyed vault still re-indexing). A keyed vault is
  // also asked again by its upkeep while a member's key is held.
  await processAttachmentCleanup();
}

/** Started only from `index.ts` (never imported by tests' app factory). */
export function startTrashPurge(): void {
  if (first || stopDaily) return;
  first = setTimeout(() => {
    first = null;
    void purgeDueNotes().catch((err) => console.error("[trash] purge failed:", err));
  }, TRASH_PURGE_FIRST_MS);
  if (typeof first.unref === "function") first.unref();
  stopDaily = schedulePeriodicJob({
    name: "trash-sweep",
    everyMs: TRASH_PURGE_TICK_MS,
    firstMinMs: TRASH_DAILY_FIRST_MS,
    retryMs: TRASH_DAILY_RETRY_MS,
    run: trashPurgeTick,
  });
}

export function stopTrashPurge(): void {
  if (first) clearTimeout(first);
  first = null;
  stopDaily?.();
  stopDaily = null;
}
