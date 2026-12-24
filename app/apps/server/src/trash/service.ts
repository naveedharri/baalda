// SPDX-License-Identifier: Apache-2.0
//
// Deleted notes: purge, plus the legacy Trash list/restore routes.
//
// A deleted note is deleted (decided 2026-11-19): its content is purged right
// after the delete (`purgeDeletedSoon`, the hourly sweep as a backstop) and
// only a content-free tombstone row stays, so an offline device still hears
// "deleted". The Trash listing and restore stay answerable for older desktops
// and simply find nothing once the purge has run. Checkpoints keep the text
// they captured before a delete (`note_texts`, untouched by the purge).
import { processAttachmentCleanup } from "../blobs/attachment-cleanup.js";
import { randomUUID } from "node:crypto";
import { pool as defaultPool } from "../db/pool.js";
import { orgRole, vaultOrg } from "../permissions/lookup.js";
import { noteLimitMessage, withNoteQuota } from "../billing/note-quota.js";
import { ACCOUNT_READ_ONLY_MESSAGE, canCreateIn, refusedForBilling } from "../permissions/http-gates.js";
import { deletedReadableDocsForActivity } from "../permissions/readable-cache.js";
import { basename, dirname, findFolderByPath, joinPath } from "../registry/tree-ops.js";
import { extractDocText, purgeNoteIndex } from "../index/indexer.js";
import type { DocCrypto } from "../crypto/doc-crypto.js";
import { trashedNotePermission } from "./access.js";
import { trashChanged } from "./activity.js";

type Queryable = Pick<typeof defaultPool, "query">;

/** Most items one Trash listing returns; `truncated` says there were more. */
export const TRASH_LIST_MAX = 2000;

export interface TrashItem {
  docId: string;
  relPath: string;
  deletedAt: string;
  deletedBy: { id: string; name: string } | null;
  purgeAfter: string | null;
  sizeBytes: number;
  hasUnsyncedContributions: boolean;
}

export class TrashError extends Error {
  constructor(
    readonly status: 400 | 402 | 403 | 404 | 409 | 410,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/**
 * Deleted notes in this vault the caller could read, newest delete first.
 * Readability is `listDeletedReadableDocsInVault` — the same deleted-aware
 * readable set the registry's tombstone answer uses — so Trash never shows a
 * note the caller could not have opened. Notes past `purge_after` (awaiting the
 * purge job) are left out.
 */
/** A note whose folder was deleted lost that folder's sharing rows with it. */
function folderGone(note: { folder_id: string | null; rel_path: string }): boolean {
  return note.folder_id === null && note.rel_path.includes("/");
}

/**
 * Who may read or restore a deleted note: the same access as the live note,
 * with no owner/admin shortcut (an owner or admin set to No access somewhere
 * stays out of it here too). A note whose folder was deleted is the deleter's alone: the
 * folder's No access rows went with the folder, so nothing else could tell
 * who was kept out of it.
 */
async function assertTrashAccess(
  userId: string,
  docId: string,
  note: { folder_id: string | null; rel_path: string; deleted_by: string | null },
  need: "view" | "edit",
): Promise<void> {
  const refuse = () =>
    need === "edit"
      ? new TrashError(403, "no_edit_permission", "You cannot restore this note")
      : new TrashError(403, "no_access", "No access to this note");
  if (folderGone(note) && note.deleted_by !== userId) throw refuse();
  const perm = await trashedNotePermission(userId, docId);
  if (perm === "none" || (need === "edit" && perm !== "edit")) throw refuse();
}

export async function listTrash(
  userId: string,
  vaultId: string,
  db: Queryable = defaultPool,
): Promise<{ items: TrashItem[]; truncated: boolean }> {
  const org = await vaultOrg(vaultId);
  if (!org) throw new TrashError(404, "unknown_vault", "Unknown vault");
  if (!(await orgRole(org, userId))) {
    throw new TrashError(403, "not_member", "Not a member of this vault");
  }
  // What is in this vault's Trash at all, through the partial tombstone index —
  // cheap, and on most vaults most of the time the answer is "nothing", which
  // needs no readable set (#261). Same window as the listing below.
  const { rows: candidates } = await db.query<{ id: string }>(
    `SELECT id FROM notes
      WHERE vault_id = $1 AND deleted_at IS NOT NULL AND purged_at IS NULL
        AND (purge_after IS NULL OR purge_after > now())
        -- A note whose folder was deleted is listed only for whoever deleted it
        -- (see \`assertTrashAccess\`).
        AND NOT (folder_id IS NULL AND position('/' in rel_path) > 0 AND deleted_by IS DISTINCT FROM $2)`,
    [vaultId, userId],
  );
  if (candidates.length === 0) return { items: [], truncated: false };
  // The deleted-readable set is the display-only cached one: this listing
  // drives nothing on a client's disk (see `permissions/readable-cache.ts`).
  const deletedReadable = await deletedReadableDocsForActivity(userId, vaultId, db);
  const readable = candidates.map((r) => r.id).filter((id) => deletedReadable.has(id));
  if (readable.length === 0) return { items: [], truncated: false };

  const { rows } = await db.query<{
    id: string;
    rel_path: string;
    deleted_at: Date;
    purge_after: Date | null;
    deleted_by: string | null;
    deleted_by_name: string | null;
    size_bytes: string | number | null;
    unsynced: boolean;
  }>(
    `SELECT n.id, n.rel_path, n.deleted_at, n.purge_after, n.deleted_by,
            u.name AS deleted_by_name,
            COALESCE((SELECT octet_length(s.snapshot) FROM doc_snapshots s WHERE s.doc_id = n.id), 0)
              + COALESCE((SELECT sum(octet_length(du.update)) FROM doc_updates du WHERE du.doc_id = n.id), 0)
              AS size_bytes,
            EXISTS (SELECT 1 FROM doc_updates du
                     WHERE du.doc_id = n.id AND du.created_at > n.deleted_at) AS unsynced
       FROM notes n
       LEFT JOIN "user" u ON u.id = n.deleted_by
      WHERE n.vault_id = $1 AND n.deleted_at IS NOT NULL
        AND n.purged_at IS NULL
        AND (n.purge_after IS NULL OR n.purge_after > now())
        AND n.id = ANY($2::text[])
      ORDER BY n.deleted_at DESC, n.id ASC
      LIMIT $3`,
    [vaultId, readable, TRASH_LIST_MAX + 1],
  );
  const truncated = rows.length > TRASH_LIST_MAX;
  const items = rows.slice(0, TRASH_LIST_MAX).map((r) => ({
    docId: r.id,
    relPath: r.rel_path,
    deletedAt: r.deleted_at.toISOString(),
    deletedBy:
      r.deleted_by && r.deleted_by_name !== null ? { id: r.deleted_by, name: r.deleted_by_name } : null,
    purgeAfter: r.purge_after ? r.purge_after.toISOString() : null,
    sizeBytes: Number(r.size_bytes ?? 0),
    hasUnsyncedContributions: r.unsynced,
  }));
  return { items, truncated };
}

/**
 * The current text of a note in Trash, from its stored CRDT (the indexer's
 * `extractDocText`, so it matches what search and reads derive). Readable by
 * anyone with read on the tombstoned doc. Like restore, it is
 * available until the purge has actually run (`purged_at`), not merely until
 * `purge_after`: the content is intact until then.
 */
export async function trashContent(
  userId: string,
  docId: string,
  /**
   * W3: this request's key for the note's vault, asked only once the read is
   * authorised (`http/routes/trash.ts` throws `requireVaultKey`'s refusal from
   * it). Undefined for an unkeyed vault, as before.
   */
  cryptoFor?: (vaultId: string) => Promise<DocCrypto | undefined>,
): Promise<{ docId: string; relPath: string; text: string; deletedAt: string }> {
  const { rows } = await defaultPool.query<{
    vault_id: string;
    rel_path: string;
    deleted_at: Date | null;
    purged_at: Date | null;
    purge_after: Date | null;
    folder_id: string | null;
    deleted_by: string | null;
  }>("SELECT vault_id, rel_path, deleted_at, purged_at, purge_after, folder_id, deleted_by FROM notes WHERE id = $1", [docId]);
  const note = rows[0];
  if (!note || !note.deleted_at) throw new TrashError(404, "not_in_trash", "Unknown or not deleted note");
  if (note.purged_at) throw new TrashError(410, "purged", "This note was permanently removed from Trash");
  await assertTrashAccess(userId, docId, note, "view");
  const crypto = cryptoFor ? await cryptoFor(note.vault_id) : undefined;
  return {
    docId,
    relPath: note.rel_path,
    text: await extractDocText(docId, defaultPool, crypto),
    deletedAt: note.deleted_at.toISOString(),
  };
}

/** `<stem> (restored YYYY-MM-DD[ n]).<ext>` — the path a restore lands on when
 *  its old one is taken. Exported for tests. */
export function restoredPath(relPath: string, date: Date, counter: number): string {
  const dir = dirname(relPath);
  const name = basename(relPath);
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  const day = date.toISOString().slice(0, 10);
  const suffix = counter <= 1 ? ` (restored ${day})` : ` (restored ${day} ${counter})`;
  return joinPath(dir, `${stem}${suffix}${ext}`);
}

async function pathTaken(db: Queryable, vaultId: string, relPath: string): Promise<boolean> {
  const { rows } = await db.query(
    `SELECT 1 FROM notes WHERE vault_id = $1 AND deleted_at IS NULL AND vault_path_key(rel_path) = vault_path_key($2)
     UNION ALL
     SELECT 1 FROM files WHERE vault_id = $1 AND vault_path_key(path) = vault_path_key($2)
     LIMIT 1`,
    [vaultId, relPath],
  );
  return rows.length > 0;
}

/**
 * Make sure every folder on `dir` exists, recreating hard-deleted ones. A
 * recreated folder reuses the id its `folder_tombstones` row carried (the id
 * clients persisted) and that tombstone is removed, so clients see the folder
 * come back rather than a stranger at the same path.
 */
async function ensureFolderChain(
  db: Queryable,
  vaultId: string,
  dir: string,
  userId: string,
): Promise<string | null> {
  if (dir === "") return null;
  let parentId: string | null = null;
  let path = "";
  for (const segment of dir.split("/")) {
    path = path === "" ? segment : `${path}/${segment}`;
    const existing = await findFolderByPath(db, vaultId, path);
    if (existing) {
      parentId = existing.id;
      path = existing.path;
      continue;
    }
    const { rows: tomb } = await db.query<{ id: string }>(
      `SELECT ft.id FROM folder_tombstones ft
        WHERE ft.vault_id = $1 AND vault_path_key(ft.path) = vault_path_key($2)
          AND NOT EXISTS (SELECT 1 FROM folders f WHERE f.id = ft.id)
        ORDER BY ft.deleted_at DESC LIMIT 1`,
      [vaultId, path],
    );
    const id = tomb[0]?.id ?? randomUUID();
    await db.query(
      `INSERT INTO folders (id, vault_id, parent_id, name, path, sort, created_by, color)
       VALUES ($1, $2, $3, $4, $5, 0, $6, NULL)`,
      [id, vaultId, parentId, segment, path, userId],
    );
    if (tomb[0]) await db.query("DELETE FROM folder_tombstones WHERE id = $1", [id]);
    parentId = id;
  }
  return parentId;
}

/**
 * The nearest folder on `dir` that still exists; null = the root. `whole` says
 * it is `dir` itself, so nothing has to be made.
 */
async function nearestFolder(
  db: Queryable,
  vaultId: string,
  dir: string,
): Promise<{ id: string | null; whole: boolean }> {
  for (let d = dir; d !== ""; d = dirname(d)) {
    const found = await findFolderByPath(db, vaultId, d);
    if (found) return { id: found.id, whole: d === dir };
  }
  return { id: null, whole: dir === "" };
}

/**
 * Undelete a note. Caller needs `edit` on the tombstoned doc.
 * The row keeps its doc_id and CRDT, so the restored note carries every edit
 * pushed into it while it sat in Trash.
 */
export async function restoreNote(
  userId: string,
  docId: string,
  now: Date = new Date(),
): Promise<{ docId: string; vaultId: string; relPath: string; renamed: boolean }> {
  const { rows } = await defaultPool.query<{
    vault_id: string;
    rel_path: string;
    deleted_at: Date | null;
    purged_at: Date | null;
    purge_after: Date | null;
    folder_id: string | null;
    deleted_by: string | null;
  }>("SELECT vault_id, rel_path, deleted_at, purged_at, purge_after, folder_id, deleted_by FROM notes WHERE id = $1", [docId]);
  const note = rows[0];
  if (!note || !note.deleted_at) throw new TrashError(404, "not_in_trash", "Unknown or not deleted note");
  if (note.purged_at) throw new TrashError(410, "purged", "This note was permanently removed from Trash");
  const org = await vaultOrg(note.vault_id);
  const role = org ? await orgRole(org, userId) : null;
  // A lapsed Team account is read-only for everyone, owners and admins
  // included: a restore re-adds a live note, so it is a content write.
  if (role && (await refusedForBilling(org))) {
    throw new TrashError(402, "account_read_only", ACCOUNT_READ_ONLY_MESSAGE);
  }
  await assertTrashAccess(userId, docId, note, "edit");

  const client = await defaultPool.connect();
  try {
    // A restored note counts like a new one.
    return await withNoteQuota(note.vault_id, client, async (_db, remaining, cap) => {
      if (remaining !== null && remaining <= 0) {
        throw new TrashError(402, "note_limit_reached", noteLimitMessage(cap));
      }
      return restoreLocked(client, userId, docId, note, now);
    });
  } finally {
    client.release();
  }
}

async function restoreLocked(
  client: Queryable,
  userId: string,
  docId: string,
  note: { vault_id: string; rel_path: string },
  now: Date,
): Promise<{ docId: string; vaultId: string; relPath: string; renamed: boolean }> {
  try {
    await client.query("BEGIN");
    // Serialise concurrent restores of one note, and re-check under the lock.
    const { rows: locked } = await client.query<{ deleted_at: Date | null; purged_at: Date | null }>(
      "SELECT deleted_at, purged_at FROM notes WHERE id = $1 FOR UPDATE",
      [docId],
    );
    if (!locked[0]?.deleted_at) throw new TrashError(404, "not_in_trash", "Note is not deleted");
    if (locked[0].purged_at) throw new TrashError(410, "purged", "This note was permanently removed from Trash");
    // Paths are unique per vault case-insensitively among LIVE rows; serialise
    // restores into one vault so two cannot pick the same suffix.
    await client.query("SELECT pg_advisory_xact_lock(hashtext('trash-restore:' || $1))", [note.vault_id]);

    let relPath = note.rel_path;
    let renamed = false;
    for (let n = 1; await pathTaken(client, note.vault_id, relPath); n++) {
      if (n > 1000) throw new TrashError(409, "path_taken", "No free path to restore to");
      relPath = restoredPath(note.rel_path, now, n);
      renamed = true;
    }
    // Bringing deleted folders back is making folders there.
    const near = await nearestFolder(client, note.vault_id, dirname(relPath));
    if (!near.whole && !(await canCreateIn(userId, note.vault_id, near.id, client as typeof defaultPool))) {
      throw new TrashError(403, "no_edit_permission", "You cannot restore this note");
    }
    const folderId = await ensureFolderChain(client, note.vault_id, dirname(relPath), userId);
    await client.query(
      `UPDATE notes
          SET deleted_at = NULL, deleted_by = NULL, purge_after = NULL,
              rel_path = $2, folder_id = $3, updated_at = now()
        WHERE id = $1`,
      [docId, relPath, folderId],
    );
    await client.query("COMMIT");
    return { docId, vaultId: note.vault_id, relPath, renamed };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    if ((err as { code?: string }).code === "23505") {
      throw new TrashError(409, "path_taken", "The restore path was taken concurrently; retry");
    }
    throw err;
  }
}

/**
 * Permanently remove the content of notes whose Trash window has passed: their
 * CRDT (`doc_updates`, `doc_snapshots`, `doc_state_vectors`), versions, derived
 * index/link/blob-ref rows and per-note share rows. The `notes` row is KEPT as a
 * permanent minimal tombstone with `purged_at` set: a client offline past the
 * window must still hear "deleted" (registry tombstones, `ready.tombstones`),
 * not see an absent id it would treat as a revocation. The live-path unique
 * indexes are partial on `deleted_at IS NULL`, so a kept row never blocks a
 * path. Idempotent; returns the ids purged by this call.
 */
export async function purgeExpiredTrash(
  /** Cut-off; default the DATABASE clock, so app/DB clock skew never delays a purge. */
  now?: Date,
  db: Queryable = defaultPool,
  /** Only these notes (a delete that just committed); default: every one due. */
  onlyIds?: readonly string[],
  /** At most this many per call: each purge drops their content in a few statements. */
  limit: number = PURGE_BATCH,
): Promise<string[]> {
  if (onlyIds && onlyIds.length === 0) return [];
  const rows = await inTransaction(db, (q) => purgeDue(q, now, onlyIds, limit));
  // Open Activity feeds in these vaults drop the purged rows (#260).
  for (const vaultId of new Set(rows.map((r) => r.vault_id))) trashChanged(vaultId);
  return rows.map((r) => r.id);
}

/** Run `fn` in one transaction of its own; a bare `{ query }` runs as it is. */
async function inTransaction<T>(db: Queryable, fn: (q: Queryable) => Promise<T>): Promise<T> {
  if (typeof (db as Partial<typeof defaultPool>).connect !== "function" || "release" in db) return fn(db);
  const client = await (db as typeof defaultPool).connect();
  try {
    await client.query("BEGIN");
    const out = await fn(client);
    await client.query("COMMIT");
    return out;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Mark the due notes purged and remove their content. Together or not at all: a
 * note marked with its content still there is never looked at again.
 */
async function purgeDue(
  db: Queryable,
  now: Date | undefined,
  onlyIds: readonly string[] | undefined,
  limit: number,
): Promise<Array<{ id: string; vault_id: string }>> {
  // A deleted note is deleted (decided 2026-11-19): a delete now sets
  // `purge_after = now()`, so it is due at once. Notes deleted under the old
  // 30-day rule keep the date they were given.
  const { rows } = await db.query<{ id: string; vault_id: string }>(
    `WITH due AS (
       SELECT id FROM notes
        WHERE deleted_at IS NOT NULL AND purged_at IS NULL
          AND purge_after IS NOT NULL AND purge_after <= COALESCE($2::timestamptz, now())
          AND ($1::text[] IS NULL OR id = ANY($1::text[]))
        ORDER BY purge_after ASC
        LIMIT $3
     )
     UPDATE notes n SET purged_at = now()
       FROM due
      WHERE n.id = due.id AND n.deleted_at IS NOT NULL AND n.purged_at IS NULL
        AND n.purge_after IS NOT NULL AND n.purge_after <= COALESCE($2::timestamptz, now())
     RETURNING n.id, n.vault_id`,
    [onlyIds ? [...onlyIds] : null, now ?? null, limit],
  );
  const ids = rows.map((r) => r.id);
  if (ids.length === 0) return [];
  // (`dropContent` → `purgeNoteIndex` queues the drops these notes embedded;
  // the delete routes usually did already. See blobs/attachment-cleanup.ts.)
  await dropContent(ids, db);
  await db.query("DELETE FROM note_versions WHERE doc_id = ANY($1::text[])", [ids]);
  // Per-note share rows are KEPT: they are access settings, not content, and a
  // checkpoint restore carries them over to the note it brings back
  // (`versions/revert.ts`), so a per-note "No access" is not lost.
  return rows;
}

/** The CRDT and derived rows of these notes. */
async function dropContent(ids: string[], db: Queryable): Promise<void> {
  await purgeNoteIndex(ids, db);
  await db.query("DELETE FROM doc_updates WHERE doc_id = ANY($1::text[])", [ids]);
  await db.query("DELETE FROM doc_snapshots WHERE doc_id = ANY($1::text[])", [ids]);
  await db.query("DELETE FROM doc_state_vectors WHERE doc_id = ANY($1::text[])", [ids]);
}

/**
 * Remove content that reached a note AFTER its purge: an editor whose socket
 * was still closing, or a store that was already in flight when the delete
 * committed. Every new write path refuses a deleted note, so this only mops up
 * that race. Given ids: just those; otherwise notes purged in the last 2 hours
 * (the hourly sweep). Returns how many notes were scrubbed.
 */
export async function scrubPurgedContent(
  onlyIds?: readonly string[],
  db: Queryable = defaultPool,
): Promise<number> {
  const { rows } = await db.query<{ id: string }>(
    `SELECT n.id FROM notes n
      WHERE n.purged_at IS NOT NULL AND n.deleted_at IS NOT NULL
        AND ($1::text[] IS NULL OR n.id = ANY($1::text[]))
        -- The daily safety net looks back a day and a bit.
        AND ($1::text[] IS NOT NULL OR n.purged_at > now() - interval '26 hours')
        AND (EXISTS (SELECT 1 FROM doc_updates u WHERE u.doc_id = n.id)
          OR EXISTS (SELECT 1 FROM doc_snapshots s WHERE s.doc_id = n.id)
          OR EXISTS (SELECT 1 FROM note_versions v WHERE v.doc_id = n.id))`,
    [onlyIds ? [...onlyIds] : null],
  );
  const ids = rows.map((r) => r.id);
  if (ids.length > 0) {
    await dropContent(ids, db);
    await db.query("DELETE FROM note_versions WHERE doc_id = ANY($1::text[])", [ids]);
  }
  return ids.length;
}

/** Notes purged per statement chain: a large delete is purged in steps. */
export const PURGE_BATCH = 1000;

/**
 * Purge every due note (or every due one of `onlyIds`), `PURGE_BATCH` at a
 * time; returns how many. Before, one call took 5000 and a bigger delete
 * waited a day for the rest.
 */
export async function purgeAllDue(onlyIds?: readonly string[], db: Queryable = defaultPool): Promise<number> {
  let total = 0;
  for (;;) {
    const purged = await purgeExpiredTrash(undefined, db, onlyIds, PURGE_BATCH);
    total += purged.length;
    if (purged.length < PURGE_BATCH) return total;
  }
}

/** When the just-deleted notes are checked once more for late writes. */
export const SCRUB_AFTER_DELETE_MS = 60_000;

/** Delay before a just-deleted note is purged: long enough for the delete's own
 *  socket evictions to run, so no live editor writes into a purged doc. */
export const PURGE_AFTER_DELETE_MS = 2_000;

/**
 * Purge notes a delete just removed. Off the response path; the daily sweep
 * (`scheduler.ts`) catches anything this misses (a crash, a transaction that
 * committed after the timer; it also runs once after every start). Deleted
 * means deleted: no Trash, no restore.
 */
export function purgeDeletedSoon(ids: readonly string[]): void {
  if (ids.length === 0) return;
  const batch = [...ids];
  // Only the vaults these notes were in: with no vault named, every delete
  // anywhere on the server re-judged every vault with attachments waiting
  // (a keyed vault nobody has open waits for its key, so it was judged again
  // on each one). Other vaults are reached by their own deletes, their upkeep
  // and the daily sweep.
  const vaultsOf = async (): Promise<string[]> => {
    const { rows } = await defaultPool.query<{ vault_id: string }>(
      "SELECT DISTINCT vault_id FROM notes WHERE id = ANY($1::text[])",
      [batch],
    );
    return rows.map((r) => r.vault_id);
  };
  const cleanUp = async (): Promise<void> => {
    const vaults = await vaultsOf();
    if (vaults.length > 0) await processAttachmentCleanup(vaults);
  };
  const t = setTimeout(() => {
    void purgeAllDue(batch)
      .then((purged) => (purged > 0 ? cleanUp() : undefined))
      .catch((err) => console.error("[trash] purging just-deleted notes failed:", err));
  }, PURGE_AFTER_DELETE_MS);
  if (typeof t.unref === "function") t.unref();
  const late = setTimeout(() => {
    void scrubPurgedContent(batch)
      // A second chance for attachments the first pass deferred (a teammate's
      // note edited but not yet re-indexed); the daily sweep is the backstop.
      .then(() => cleanUp())
      .catch((err) => console.error("[trash] scrubbing late writes failed:", err));
  }, SCRUB_AFTER_DELETE_MS);
  if (typeof late.unref === "function") late.unref();
}
