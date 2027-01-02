import type { DocCrypto } from "../crypto/doc-crypto.js";
import { blobsDeleted } from "../blobs/gc.js";
import { currentVersion, lockVersions, NEXT_VERSION_AT } from "../blobs/versions.js";
import { KeyRequiredError } from "../crypto/transport.js";
import { resolveText } from "./texts.js";
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { pool as defaultPool } from "../db/pool.js";
import { purgeNoteIndex } from "../index/indexer.js";
import type { DocWriter } from "../mcp/doc-writer.js";
import { sha256Hex, stampLastEdited } from "./capture.js";
import {
  captureCheckpoint,
  withVaultCheckpointLock,
  type CheckpointStructure,
} from "./checkpoints.js";
import { softDeleteSet } from "../trash/retention.js";
import { purgeDeletedSoon } from "../trash/service.js";
import { checkpointStructureSize, readCheckpointStructure } from "./structure-chunks.js";

/** The most notes + folders one vault revert restores (see the size check). */
export const REVERT_MAX_ENTRIES_DEFAULT = 600_000;
let REVERT_MAX_ENTRIES = REVERT_MAX_ENTRIES_DEFAULT;
/** Tests only: a lower limit (null restores the default). */
export function setRevertMaxEntriesForTests(n: number | null): void {
  REVERT_MAX_ENTRIES = n ?? REVERT_MAX_ENTRIES_DEFAULT;
}

/** Migration 107 refuses a note and a file sharing one id; a revert skips that
 *  item like one whose path is taken, rather than failing the whole revert. */
function sharedDocId(err: unknown): boolean {
  return /doc_id_conflict/.test((err as { message?: string } | null)?.message ?? "");
}

/**
 * Revert a whole vault to a checkpoint.
 *
 * Two rules shape everything here:
 *
 *  1. **Never move CRDT state backwards.** Restoring a note is not "replace the
 *     Y.Doc with the old one" (that resurrects deleted text and forks history);
 *     it is `docWriter.setContent(target)`, a FORWARD transaction that every
 *     connected editor merges like any other edit.
 *  2. **Convergent, not transactional-across-docs.** Structure lives in
 *     Postgres, content lives in the CRDT store, so the two cannot commit
 *     together. Instead every step is idempotent: re-running a revert converges
 *     on the same state, and the pre-revert checkpoint taken at the top is the
 *     undo for the whole operation.
 *
 * Files the checkpoint pinned come back with their bytes; files added since
 * stay. The app says so before the person confirms.
 */

/** The checkpoint disappeared (pruned/deleted) between the request and the lock. */
export class RevertError extends Error {}

/**
 * Restoring the checkpoint's folders onto today's tree would put a folder
 * inside itself (a deleted folder's place now taken by one of its own
 * sub-folders): nothing was changed.
 */
export class RevertFolderLoopError extends RevertError {}

/** The first folder id found on a parent loop, or null when the tree has none. */
export function findFolderLoop(rows: Array<{ id: string; parent_id: string | null }>): string | null {
  const parent = new Map(rows.map((r) => [r.id, r.parent_id]));
  const clear = new Set<string>();
  for (const start of parent.keys()) {
    const seen = new Set<string>();
    let at: string | null | undefined = start;
    while (at && !clear.has(at)) {
      if (seen.has(at)) return at;
      seen.add(at);
      at = parent.get(at);
    }
    for (const id of seen) clear.add(id);
  }
  return null;
}

/** The checkpoint's structure is past the revert size limit: nothing was changed. */
export class RevertTooLargeError extends RevertError {}

/**
 * The revert would soft-delete more notes than a revert plausibly should, so it
 * did nothing at all.
 *
 * Every note not named by the checkpoint is treated as "created after it" and
 * soft-deleted — which for a checkpoint whose `structure.notes` came back EMPTY
 * (a capture that failed, a truncated row, a vault whose structure was never
 * recorded) means the whole vault. Same shape, and the same reasoning, as the
 * desktop's disk-delete cap: a plausible mass deletion and a corrupt input look
 * identical from here, so the large one is refused and REPORTED rather than
 * guessed at. The pre-revert checkpoint is not an excuse — it only exists if the
 * revert got far enough to take it.
 */
export class RevertTooDestructiveError extends RevertError {
  constructor(
    readonly wouldDelete: number,
    readonly cap: number,
  ) {
    super(
      `Refusing to revert: it would delete ${wouldDelete} note(s), over the ${cap} this vault allows in one revert. ` +
        `Restore a different checkpoint, or delete the extra notes yourself first.`,
    );
  }
}

/** Notes one revert may soft-delete. Mirrors the desktop's `max(5, ceil(mapped * 0.2))`. */
export function revertDeleteCap(liveNotes: number): number {
  return Math.max(5, Math.ceil(liveNotes * 0.2));
}

export interface VaultRevertOutcome {
  docsChanged: number;
  docsRestored: number;
  docsDeleted: number;
  foldersCreated: number;
  /** Docs whose snapshot was empty while the live note has text — left alone. */
  docsKeptOverEmpty: number;
  /** Tree files whose `files` row came back under its original id. */
  filesRestored: number;
  /** Files and attachments whose bytes were pointed back at the pinned version. */
  fileBytesRestored: number;
  preRevertCheckpointId: string;
}

export interface VaultRevertDeps {
  docWriter: Pick<DocWriter, "peekContent" | "setContent">;
  /** W3: the request's vault key for a keyed vault (sealed texts + log). */
  crypto?: DocCrypto;
  onRegistryChanged?: (vaultId: string, originId: string | null) => void;
  /** Close a moved note's sockets: each asks for its access again. */
  disconnectDoc?: (vaultId: string, docId: string) => void;
  /** Close a deleted note's sockets and drop the in-memory copy. */
  evictDoc?: (vaultId: string, docId: string) => Promise<void> | void;
  pool?: pg.Pool;
}

/** Root-first, so a parent folder exists before its children are re-created. */
function byDepth(a: { path: string }, b: { path: string }): number {
  const depth = (p: string) => p.split("/").length;
  return depth(a.path) - depth(b.path) || a.path.localeCompare(b.path);
}

/** Where a note or folder waits while the others of a revert move past it. */
const LIFTED = ".restoring/";
const EMPTY_SHA = sha256Hex("");

/** `path`, or the first of "name (2)", "name (3)" … nothing in `table` holds. */
async function freePath(
  db: pg.PoolClient,
  vaultId: string,
  table: "notes" | "folders" | "files",
  path: string,
): Promise<string> {
  const column = table === "notes" ? "rel_path" : "path";
  const live = table === "notes" ? "AND deleted_at IS NULL" : "";
  const slash = path.lastIndexOf("/");
  const dot = table === "folders" ? -1 : path.lastIndexOf(".");
  const stem = dot > slash + 1 ? path.slice(0, dot) : path;
  const ext = path.slice(stem.length);
  for (let n = 1; ; n++) {
    const candidate = n === 1 ? path : `${stem} (${n})${ext}`;
    const { rows } = await db.query(
      `SELECT 1 FROM ${table} WHERE vault_id = $1 AND vault_path_key(${column}) = vault_path_key($2) ${live} LIMIT 1`,
      [vaultId, candidate],
    );
    if (rows.length === 0) return candidate;
  }
}

/**
 * Put the checkpoint's folders back, each under its ORIGINAL id where it can
 * be, so what the folder shares and withholds is what it did. A folder made
 * since at a deleted one's place stands in for it (old id → its id in
 * `folderIdMap`) only when neither has sharing of its own; otherwise it steps
 * aside under a free name with what it holds, because the two folders' readers
 * are not the same people.
 */
async function restoreFolders(
  db: pg.PoolClient,
  vaultId: string,
  folders: CheckpointStructure["folders"],
): Promise<{ folderIdMap: Map<string, string>; foldersCreated: number; touched: Set<string> }> {
  const folderIdMap = new Map<string, string>();
  /** Folders whose path or parent this revert changed. */
  const touched = new Set<string>();
  const inCheckpoint = new Set(folders.map((f) => f.id));
  let foldersCreated = 0;

  const { rows: now } = await db.query<{ id: string; path: string; parent_id: string | null }>(
    "SELECT id, path, parent_id FROM folders WHERE vault_id = $1 AND id = ANY($2::text[])",
    [vaultId, [...inCheckpoint]],
  );
  const before = new Map(now.map((f) => [f.id, f]));
  // Out of each other's way first: two folders may have traded names since.
  const lift = folders.filter((f) => before.has(f.id) && before.get(f.id)!.path !== f.path).map((f) => f.id);
  if (lift.length > 0) {
    await db.query(`UPDATE folders SET path = '${LIFTED}' || id WHERE vault_id = $1 AND id = ANY($2::text[])`, [
      vaultId,
      lift,
    ]);
  }

  for (const folder of [...folders].sort(byDepth)) {
    const parentId = folder.parent_id ? (folderIdMap.get(folder.parent_id) ?? folder.parent_id) : null;
    const exists = before.get(folder.id);
    let path = folder.path;

    const { rows: at } = await db.query<{ id: string; name: string; path: string }>(
      `SELECT id, name, path FROM folders
        WHERE vault_id = $1 AND vault_path_key(path) = vault_path_key($2) AND id <> $3 LIMIT 1`,
      [vaultId, folder.path, folder.id],
    );
    if (at[0]) {
      const { rows: shared } = await db.query(
        "SELECT 1 FROM shares WHERE resource_type = 'folder' AND resource_id = ANY($1::text[]) LIMIT 1",
        [[folder.id, at[0].id]],
      );
      if (!exists && shared.length === 0) {
        folderIdMap.set(folder.id, at[0].id);
        await db.query("UPDATE folders SET parent_id = $2, name = $3, sort = $4 WHERE id = $1", [
          at[0].id,
          parentId,
          folder.name,
          folder.sort,
        ]);
        continue;
      }
      if (inCheckpoint.has(at[0].id)) {
        // Two folders of the checkpoint on one path (capitals only).
        path = await freePath(db, vaultId, "folders", folder.path);
      } else {
        const aside = await freePath(db, vaultId, "folders", at[0].path);
        await db.query("UPDATE folders SET path = $2, name = $3 WHERE id = $1", [
          at[0].id,
          aside,
          aside.split("/").pop(),
        ]);
        touched.add(at[0].id);
      }
    }

    if (exists) {
      await db.query("UPDATE folders SET parent_id = $2, name = $3, path = $4, sort = $5 WHERE id = $1", [
        folder.id,
        parentId,
        path === folder.path ? folder.name : path.split("/").pop(),
        path,
        folder.sort,
      ]);
      if (exists.path !== path || exists.parent_id !== parentId) touched.add(folder.id);
      continue;
    }
    await db.query(
      `INSERT INTO folders (id, vault_id, parent_id, name, path, sort)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [folder.id, vaultId, parentId, path === folder.path ? folder.name : path.split("/").pop(), path, folder.sort],
    );
    await db.query("DELETE FROM folder_tombstones WHERE id = $1", [folder.id]);
    foldersCreated++;
  }

  const { rows: tree } = await db.query<{ id: string; parent_id: string | null }>(
    "SELECT id, parent_id FROM folders WHERE vault_id = $1",
    [vaultId],
  );
  if (findFolderLoop(tree)) {
    throw new RevertFolderLoopError(
      "This version can't be restored over today's folders: a folder would end up inside itself.",
    );
  }
  await settlePaths(db, vaultId, touched, inCheckpoint);
  return { folderIdMap, foldersCreated, touched };
}

/**
 * Folders made since the checkpoint, and files, under a folder that moved: give
 * them the path their place now has. (The checkpoint's own folders already have
 * theirs, and notes get theirs one by one.)
 */
async function settlePaths(
  db: pg.PoolClient,
  vaultId: string,
  touched: ReadonlySet<string>,
  inCheckpoint: ReadonlySet<string>,
): Promise<void> {
  let level = [...touched];
  const done = new Set(level);
  while (level.length > 0) {
    const { rows: files } = await db.query<{ id: string; path: string; parent: string }>(
      `SELECT x.id, x.path, f.path AS parent FROM files x JOIN folders f ON f.id = x.folder_id
        WHERE x.vault_id = $1 AND x.folder_id = ANY($2::text[]) ORDER BY x.path`,
      [vaultId, level],
    );
    for (const x of files) {
      const path = `${x.parent}/${x.path.split("/").pop()}`;
      if (path === x.path) continue;
      await db.query("UPDATE files SET path = $2 WHERE id = $1", [x.id, await freePath(db, vaultId, "files", path)]);
    }
    const { rows: children } = await db.query<{ id: string; name: string; path: string; parent: string }>(
      `SELECT c.id, c.name, c.path, f.path AS parent FROM folders c JOIN folders f ON f.id = c.parent_id
        WHERE c.vault_id = $1 AND c.parent_id = ANY($2::text[]) ORDER BY c.path`,
      [vaultId, level],
    );
    level = [];
    for (const c of children) {
      if (inCheckpoint.has(c.id) || done.has(c.id)) continue;
      const wanted = `${c.parent}/${c.name}`;
      if (wanted === c.path) continue;
      const path = await freePath(db, vaultId, "folders", wanted);
      await db.query("UPDATE folders SET path = $2, name = $3 WHERE id = $1", [c.id, path, path.split("/").pop()]);
      done.add(c.id);
      level.push(c.id);
    }
  }
}

export async function revertVaultToCheckpoint(
  opts: {
    vaultId: string;
    checkpointId: string;
    userId: string;
  } & VaultRevertDeps,
): Promise<{ acquired: false } | { acquired: true; result: VaultRevertOutcome }> {
  const pool = opts.pool ?? defaultPool;
  const { vaultId, checkpointId, userId, docWriter, crypto } = opts;

  // Content writes commit through the GLOBAL pool (`docWriter.setContent`), not
  // through this transaction, so running them inline mixed two things that
  // cannot roll back together: a later failure — notably the 23505 the note
  // re-insert can still raise — rolled the STRUCTURE back while leaving every
  // already-rewritten note body reverted, with no record of which. They are
  // collected here and run after COMMIT, where a failure costs exactly itself.
  //
  // Only WHICH text goes where is kept: the texts themselves are read back one
  // at a time as they are written, never a whole vault's worth at once.
  const pendingWrites: Array<{ docId: string; fromDocId: string; sha: string }> = [];
  /** Notes this revert deleted, and notes whose place (so access) it changed. */
  const deleted: string[] = [];
  const moved = new Set<string>();

  const outcome = await withVaultCheckpointLock(
    vaultId,
    async (db): Promise<Omit<VaultRevertOutcome, "docsChanged">> => {
      const { rows: cpRows } = await db.query<{ id: string }>(
        "SELECT id FROM vault_checkpoints WHERE id = $1 AND vault_id = $2",
        [checkpointId, vaultId],
      );
      if (!cpRows[0]) throw new RevertError("Unknown checkpoint");
      // A revert holds the whole structure in memory and moves it entry by
      // entry; past this it would exhaust the server's memory (2026-12 load
      // test: 3.4M entries) and take hours, so it is refused instead.
      const size = await checkpointStructureSize(db, checkpointId);
      if (size > REVERT_MAX_ENTRIES) {
        throw new RevertTooLargeError(
          `This vault is too large to restore in one go (${size} notes and folders; the limit is ${REVERT_MAX_ENTRIES}).`,
        );
      }
      // Either form: shared pieces (migration 113) or the older JSONB copy.
      const recorded = await readCheckpointStructure(db, checkpointId);
      const structure: CheckpointStructure = {
        notes: recorded?.notes ?? [],
        folders: recorded?.folders ?? [],
      };

      // Bodies are inline on checkpoints taken before migration 038 and
      // content-addressed in `note_texts` after it (#264). A row whose text
      // cannot be resolved is left out, i.e. treated like a structure-only
      // note: the revert leaves that note's current content alone.
      const { rows: docRows } = await db.query<{ doc_id: string; sha256: string; sealed: boolean }>(
        `SELECT d.doc_id, d.sha256, (d.content IS NULL AND t.content_enc IS NOT NULL) AS sealed
           FROM vault_checkpoint_docs d
           LEFT JOIN note_texts t ON t.doc_id = d.doc_id AND t.sha256 = d.sha256
          WHERE d.checkpoint_id = $1 AND COALESCE(d.content, t.content) IS NOT NULL`,
        [checkpointId],
      );
      // W3: a sealed text opens with the request's key. Asked for here, before
      // anything has moved.
      if (!crypto && docRows.some((r) => r.sealed)) throw new KeyRequiredError();
      const shaByDoc = new Map(docRows.map((r) => [r.doc_id, r.sha256]));

      // The undo for this whole operation, taken BEFORE anything moves. Excluded
      // from its own prune along with the checkpoint we are restoring.
      const preRevert = await captureCheckpoint({
        db,
        docWriter,
        crypto,
        vaultId,
        kind: "auto",
        label: "Before revert",
        createdBy: userId,
        excludeFromPrune: [checkpointId],
        gcTexts: false,
      });

      // ── notes created after the checkpoint ─────────────────────────────────
      // Soft-deleted first, exactly as a user delete would, so none of them
      // stands in the way of what comes back to its path.
      const structureNoteIds = structure.notes.map((n) => n.id);
      /** Purged note id → the live note an earlier restore brought it back as. */
      const revived = new Map<string, string>();
      const { rows: revivedRows } = await db.query<{ id: string; restored_from: string }>(
        `SELECT n.id, n.restored_from FROM notes n
          WHERE n.vault_id = $1 AND n.deleted_at IS NULL AND n.restored_from = ANY($2::text[])
          ORDER BY n.created_at, n.id`,
        [vaultId, structureNoteIds],
      );
      for (const r of revivedRows) revived.set(r.restored_from, r.id);
      const keepIds = [...structureNoteIds, ...revived.values()];
      // COUNT FIRST, refuse over the cap. An empty or truncated
      // `structure.notes` makes every live note in the vault a candidate, and
      // "delete everything" is indistinguishable here from a legitimate revert
      // of a vault that has since been filled — so the big one is refused.
      // Throwing rolls the whole transaction back, which is the point. A note
      // made since at the path of one that comes back is replaced, not lost,
      // and does not count.
      const { rows: counts } = await db.query<{ doomed: number }>(
        `SELECT count(*)::int AS doomed FROM notes n
          WHERE n.vault_id = $1 AND n.deleted_at IS NULL AND NOT (n.id = ANY($2::text[]))
            AND NOT (vault_path_key(n.rel_path) = ANY (SELECT vault_path_key(p) FROM unnest($3::text[]) p))`,
        [vaultId, keepIds, structure.notes.map((n) => n.rel_path)],
      );
      const doomed = counts[0]?.doomed ?? 0;
      const cap = revertDeleteCap(structure.notes.length + doomed);
      if (doomed > cap) {
        console.error(
          `[revert] refusing checkpoint ${checkpointId} for vault ${vaultId}: ${doomed} note(s) would be deleted (cap ${cap}, checkpoint names ${keepIds.length})`,
        );
        throw new RevertTooDestructiveError(doomed, cap);
      }
      const { rows: removed } = await db.query<{ id: string }>(
        `UPDATE notes SET ${softDeleteSet("$3")}
          WHERE vault_id = $1 AND deleted_at IS NULL AND NOT (id = ANY($2::text[]))
        RETURNING id`,
        [vaultId, keepIds, userId],
      );
      for (const r of removed) deleted.push(r.id);
      if (deleted.length > 0) await purgeNoteIndex(deleted, db);

      // ── folders ────────────────────────────────────────────────────────────
      const { folderIdMap, foldersCreated, touched } = await restoreFolders(db, vaultId, structure.folders);

      // ── notes ──────────────────────────────────────────────────────────────
      let docsRestored = 0;
      let docsKeptOverEmpty = 0;
      // Every note that goes back to another path steps out of the way first:
      // two that traded names would each find the other still there.
      await db.query(
        `UPDATE notes n SET rel_path = '${LIFTED}' || n.id
           FROM unnest($2::text[], $3::text[]) AS u(id, path)
          WHERE n.id = u.id AND n.vault_id = $1 AND n.deleted_at IS NULL AND n.rel_path <> u.path`,
        [vaultId, structure.notes.map((n) => revived.get(n.id) ?? n.id), structure.notes.map((n) => n.rel_path)],
      );
      for (const note of structure.notes) {
        const folderId = note.folder_id
          ? (folderIdMap.get(note.folder_id) ?? note.folder_id)
          : null;

        // The doc the checkpoint's text is written into: the note's own id,
        // except for a PURGED note, which comes back under a NEW id (below).
        let targetId = revived.get(note.id) ?? note.id;
        const { rows: existing } = await db.query<{
          rel_path: string;
          title: string | null;
          folder_id: string | null;
          deleted_at: Date | null;
          purged_at: Date | null;
        }>(
          "SELECT rel_path, title, folder_id, deleted_at, purged_at FROM notes WHERE id = $1 AND vault_id = $2",
          [targetId, vaultId],
        );
        const row = existing[0];
        if (!row) {
          // Hard-gone (or never existed on this server): re-create with the
          // original doc_id so its CRDT history and backlinks reattach.
          //
          // `ON CONFLICT (id)` covers the id, and NOT the two live-path unique
          // indexes (`notes_live_path_uq` m021, `notes_live_path_ci_uq` m023),
          // which raise a bare 23505 when a DIFFERENT doc already occupies this
          // note's old path. Skipping that one note is right: the path is taken
          // by something the user has since made, and the alternative — letting
          // the error out — used to abort a revert that had already rewritten
          // other notes' bodies.
          // Under a SAVEPOINT, because this runs inside ONE transaction
          // (`withVaultCheckpointLock`): a failed statement poisons it, and
          // every later query would fail with "current transaction is aborted"
          // — turning a single skippable note into a failed revert.
          await db.query("SAVEPOINT revert_note");
          try {
            await db.query(
              `INSERT INTO notes (id, vault_id, folder_id, title, rel_path, doc_id)
               VALUES ($1, $2, $3, $4, $5, $1)
               ON CONFLICT (id) DO NOTHING`,
              [note.id, vaultId, folderId, note.title, note.rel_path],
            );
            await db.query("RELEASE SAVEPOINT revert_note");
            docsRestored++;
          } catch (err) {
            await db.query("ROLLBACK TO SAVEPOINT revert_note");
            await db.query("RELEASE SAVEPOINT revert_note");
            if (sharedDocId(err)) {
              console.warn(`[revert] skipping ${note.id}: a file now uses this id`);
              continue;
            }
            if ((err as { code?: string })?.code !== "23505") throw err;
            console.warn(
              `[revert] skipping ${note.id}: another live note already occupies its path`,
            );
            continue;
          }
        } else if (row.purged_at) {
          // A purged note's CRDT is gone from the server, but a device that was
          // offline through the delete may still hold its old ops. Reviving the
          // SAME id would let those merge into the restored text and double it.
          // So it comes back as a new note (new id, same path, author and
          // per-note access); the old id stays a tombstone, which tells that
          // device to drop its copy. `restored_from` lets a second run of this
          // revert find it again. Never another live note's place or text: its
          // readers may be people this note was kept from.
          targetId = randomUUID();
          await db.query("SAVEPOINT revert_note");
          try {
            await db.query(
              `INSERT INTO notes (id, vault_id, folder_id, title, rel_path, doc_id, created_by, restored_from)
               SELECT $1, $2, $3, $4, $5, $1, created_by, id FROM notes WHERE id = $6`,
              [targetId, vaultId, folderId, note.title, note.rel_path, note.id],
            );
            await db.query(
              `INSERT INTO shares (id, org_id, resource_type, resource_id, principal_type,
                                   principal_id, permission, created_by, access_revision)
               SELECT gen_random_uuid()::text, org_id, resource_type, $1, principal_type,
                      principal_id, permission, created_by, access_revision
                 FROM shares WHERE resource_type = 'file' AND resource_id = $2`,
              [targetId, note.id],
            );
            await db.query("RELEASE SAVEPOINT revert_note");
          } catch (err) {
            await db.query("ROLLBACK TO SAVEPOINT revert_note");
            await db.query("RELEASE SAVEPOINT revert_note");
            if ((err as { code?: string })?.code !== "23505") throw err;
            console.warn(`[revert] skipping ${note.id}: another live note already occupies its path`);
            continue;
          }
          docsRestored++;
        } else {
          const changed =
            row.rel_path !== note.rel_path ||
            row.title !== note.title ||
            row.folder_id !== folderId;
          if (row.deleted_at) docsRestored++;
          if (changed || row.deleted_at) {
            // The first `deleted_at = NULL` in the codebase: a soft-deleted note
            // comes back rather than being re-created, keeping its doc_id, its
            // Yjs history and every share row pointing at it.
            const place = (path: string) =>
              db.query(
                `UPDATE notes
                    SET deleted_at = NULL, deleted_by = NULL, purge_after = NULL, purged_at = NULL,
                        rel_path = $2, title = $3, folder_id = $4,
                        updated_at = now()
                  WHERE id = $1`,
                [targetId, path, note.title, folderId],
              );
            await db.query("SAVEPOINT revert_note");
            try {
              await place(note.rel_path);
            } catch (err) {
              if ((err as { code?: string })?.code !== "23505") throw err;
              // Two notes of the checkpoint on one path (capitals only): the
              // second keeps its content under a name of its own.
              await db.query("ROLLBACK TO SAVEPOINT revert_note");
              await place(await freePath(db, vaultId, "notes", note.rel_path));
            }
            await db.query("RELEASE SAVEPOINT revert_note");
            moved.add(targetId);
          }
        }

        const sha = shaByDoc.get(note.id);
        if (!sha) continue; // structure-only (doc skipped at capture time)
        const current = (await docWriter.peekContent(vaultId, targetId, crypto)) ?? "";
        if (sha256Hex(current) === sha) continue;
        // The data-loss firewall (same philosophy as the bridge's everHadContent
        // guard): a revert may rewrite text, but it must never bulldoze a note
        // that HAS text with emptiness. An empty snapshot row against a
        // non-empty live doc is far more likely a capture that ran before the
        // note's content reached the server than a note someone truly blanked —
        // and the cost of being wrong here is the user's words, unrecoverably.
        if (sha === EMPTY_SHA && current.length > 0) {
          console.warn(
            `[revert] keeping ${note.id}: checkpoint says empty, live doc has content`,
          );
          docsKeptOverEmpty++;
          continue;
        }
        pendingWrites.push({ docId: targetId, fromDocId: note.id, sha });
      }

      // ── files and attachments the checkpoint pinned (migration 047) ────────
      const files = await restorePinnedBlobs(db, vaultId, checkpointId, folderIdMap);

      // Everything under a folder that moved has new surroundings, so perhaps
      // other readers: those notes' sockets ask again too.
      if (touched.size > 0) {
        const { rows: under } = await db.query<{ id: string }>(
          `WITH RECURSIVE sub AS (
             SELECT id FROM folders WHERE vault_id = $1 AND id = ANY($2::text[])
             UNION
             SELECT f.id FROM folders f JOIN sub ON f.parent_id = sub.id
           )
           SELECT n.id FROM notes n JOIN sub ON sub.id = n.folder_id WHERE n.deleted_at IS NULL`,
          [vaultId, [...touched]],
        );
        for (const r of under) moved.add(r.id);
      }

      return {
        docsRestored,
        docsDeleted: deleted.length,
        foldersCreated,
        filesRestored: files.restored,
        fileBytesRestored: files.bytesRestored,
        docsKeptOverEmpty,
        preRevertCheckpointId: preRevert.id,
      };
    },
    pool,
  );

  if (!outcome.acquired) return outcome;

  // AFTER COMMIT. Each write is independent and idempotent (`setContent` is a
  // forward CRDT transaction), so one that fails costs one note and is fixed by
  // re-running the revert — rather than taking the committed structure with it.
  // Sockets first: whoever had one of these open must not see, or add to, what
  // comes next without being asked for their access again.
  for (const id of deleted) {
    try {
      await (opts.evictDoc ?? opts.disconnectDoc)?.(vaultId, id);
    } catch (err) {
      console.error(`[revert] could not close ${id}:`, err);
    }
  }
  for (const id of moved) opts.disconnectDoc?.(vaultId, id);
  // The revert's own undo checkpoint already holds the deleted notes' text.
  if (deleted.length > 0) purgeDeletedSoon(deleted);

  let docsChanged = 0;
  for (const write of pendingWrites) {
    try {
      const { rows } = await pool.query<{ content: string; content_enc: Buffer | null }>(
        `SELECT COALESCE(d.content, t.content) AS content,
                CASE WHEN d.content IS NULL THEN t.content_enc END AS content_enc
           FROM vault_checkpoint_docs d
           LEFT JOIN note_texts t ON t.doc_id = d.doc_id AND t.sha256 = d.sha256
          WHERE d.checkpoint_id = $1 AND d.doc_id = $2 AND d.sha256 = $3`,
        [checkpointId, write.fromDocId, write.sha],
      );
      const content = rows[0]
        ? resolveText(rows[0], { vaultId, docId: write.fromDocId, sha: write.sha }, crypto)
        : null;
      if (content === null) throw new Error("its text is no longer stored");
      await docWriter.setContent(vaultId, write.docId, content, { userId, crypto });
      await stampLastEdited(write.docId, userId, pool);
      docsChanged++;
    } catch (err) {
      console.error(`[revert] could not restore the body of ${write.docId}:`, err);
    }
  }

  // After COMMIT, so a client that re-pulls on the broadcast sees the new tree.
  opts.onRegistryChanged?.(vaultId, null);
  return { acquired: true, result: { ...outcome.value, docsChanged } };
}

interface PinRow {
  rel_path: string;
  file_id: string | null;
  folder_id: string | null;
  sha256: string;
  size: string | null;
  mime: string | null;
  storage_provider: string;
  storage_key: string | null;
  /** Attachments: these bytes were the current version when it was made. */
  is_current: boolean;
}

/**
 * Bring back the binaries checkpoint `checkpointId` pinned, inside the revert's
 * transaction. Per pinned tree file:
 *   - live row whose ready blob has the pinned sha: nothing to do;
 *   - live row on different bytes: a ready blob row on the pinned bytes under
 *     the SAME files id, and the newer one retired (it is pinned by the
 *     revert's own undo checkpoint, so its bytes survive);
 *   - row gone: re-registered under the SAME id (a desktop that still holds it
 *     keeps its identity), its `file_tombstones` entry cleared — otherwise
 *     every desktop would move the restored file straight back to its trash —
 *     and its blob row recreated on the pinned bytes.
 * An `attachments/` pin becomes its path's current version again; one from a
 * restore point too old to know which version was current only needs a ready row
 * for its (vault, sha).
 *
 * Bytes come from the pin itself: on S3 the object the pin kept alive, on the
 * Postgres store any live row with the same content or the retired copy in
 * `checkpoint_blob_bytes`. A file whose bytes cannot be found, or whose path a
 * different file now occupies, is skipped and logged, never an error.
 */
async function restorePinnedBlobs(
  db: pg.PoolClient,
  vaultId: string,
  checkpointId: string,
  folderIdMap: Map<string, string>,
): Promise<{ restored: number; bytesRestored: number }> {
  const { rows: pins } = await db.query<PinRow>(
    `SELECT rel_path, file_id, folder_id, sha256, size, mime, storage_provider, storage_key, is_current
       FROM vault_checkpoint_blobs WHERE checkpoint_id = $1 ORDER BY rel_path`,
    [checkpointId],
  );
  if (pins.length === 0) return { restored: 0, bytesRestored: 0 };
  const { rows: vaultRows } = await db.query<{ organization_id: string }>(
    "SELECT organization_id FROM vaults WHERE id = $1",
    [vaultId],
  );
  const orgId = vaultRows[0]?.organization_id ?? null;

  let restored = 0;
  let bytesRestored = 0;
  for (const pin of pins) {
    if (pin.file_id) {
      const { rows: live } = await db.query<{ id: string }>(
        "SELECT id FROM files WHERE id = $1 AND vault_id = $2",
        [pin.file_id, vaultId],
      );
      if (!live[0]) {
        const folderId = pin.folder_id ? (folderIdMap.get(pin.folder_id) ?? pin.folder_id) : null;
        await db.query("SAVEPOINT revert_file");
        try {
          await db.query(
            `INSERT INTO files (id, vault_id, folder_id, path)
             VALUES ($1, $2, (SELECT id FROM folders WHERE id = $3 AND vault_id = $2), $4)
             ON CONFLICT (id) DO NOTHING`,
            [pin.file_id, vaultId, folderId, pin.rel_path],
          );
          await db.query("RELEASE SAVEPOINT revert_file");
        } catch (err) {
          await db.query("ROLLBACK TO SAVEPOINT revert_file");
          await db.query("RELEASE SAVEPOINT revert_file");
          if (sharedDocId(err)) {
            console.warn(`[revert] skipping file ${pin.file_id}: a note now uses this id`);
            continue;
          }
          if ((err as { code?: string })?.code !== "23505") throw err;
          console.warn(
            `[revert] skipping file ${pin.file_id}: another file already occupies its path`,
          );
          continue;
        }
        await db.query("DELETE FROM file_tombstones WHERE id = $1", [pin.file_id]);
        restored++;
      }
      const { rows: current } = await db.query<{ sha256: string }>(
        `SELECT sha256 FROM blobs
          WHERE vault_id = $1 AND doc_id = $2 AND status = 'ready'
          ORDER BY created_at DESC, id DESC LIMIT 1`,
        [vaultId, pin.file_id],
      );
      if (current[0]?.sha256 === pin.sha256) continue;
      if (await insertPinnedBlob(db, vaultId, orgId, pin, pin.file_id)) {
        // One ready row per file, as a committed upload leaves it.
        await db.query(
          `DELETE FROM blobs
            WHERE vault_id = $1 AND doc_id = $2 AND status = 'ready' AND sha256 <> $3`,
          [vaultId, pin.file_id, pin.sha256],
        );
        blobsDeleted();
        bytesRestored++;
      }
    } else if (pin.is_current) {
      await lockVersions(db, vaultId, pin.rel_path);
      if ((await currentVersion(vaultId, pin.rel_path, db))?.sha256 === pin.sha256) continue;
      const showPinned = async () =>
        ((
          await db.query(
            `UPDATE blobs SET current_at = ${NEXT_VERSION_AT("$1", "$3")}, updated_at = now()
              WHERE vault_id = $1 AND sha256 = $2 AND lower(rel_path) = lower($3)
                AND doc_id IS NULL AND status = 'ready'`,
            [vaultId, pin.sha256, pin.rel_path],
          )
        ).rowCount ?? 0) > 0;
      if ((await showPinned()) || ((await insertPinnedBlob(db, vaultId, orgId, pin, null)) && (await showPinned()))) {
        bytesRestored++;
      }
    } else {
      const { rows: live } = await db.query<{ ok: boolean }>(
        `SELECT EXISTS (
           SELECT 1 FROM blobs
            WHERE vault_id = $1 AND sha256 = $2 AND doc_id IS NULL AND status = 'ready'
         ) AS ok`,
        [vaultId, pin.sha256],
      );
      if (live[0]?.ok) continue;
      if (await insertPinnedBlob(db, vaultId, orgId, pin, null)) bytesRestored++;
    }
  }
  return { restored, bytesRestored };
}

/** A ready `blobs` row on a pin's bytes. False when the bytes are gone. */
async function insertPinnedBlob(
  db: pg.PoolClient,
  vaultId: string,
  orgId: string | null,
  pin: PinRow,
  docId: string | null,
): Promise<boolean> {
  const filename = pin.rel_path.split("/").pop() ?? pin.rel_path;
  const provider = (pin.storage_provider ?? "postgres").toLowerCase();
  let data: Buffer | null = null;
  if (provider === "postgres") {
    const { rows } = await db.query<{ data: Buffer }>(
      `SELECT data FROM (
         SELECT data, 0 AS pref FROM blobs
          WHERE vault_id = $1 AND sha256 = $2 AND status = 'ready' AND data IS NOT NULL
         UNION ALL
         SELECT data, 1 AS pref FROM checkpoint_blob_bytes WHERE vault_id = $1 AND sha256 = $2
       ) src ORDER BY pref LIMIT 1`,
      [vaultId, pin.sha256],
    );
    data = rows[0]?.data ?? null;
    if (!data) {
      console.warn(`[revert] bytes for file ${pin.file_id ?? "attachment"} (${pin.sha256}) are gone; leaving it`);
      return false;
    }
  } else if (!pin.storage_key) {
    return false;
  }
  // A pending row for the same (vault, sha, doc) is an upload of these very
  // bytes in progress: leave it to finish rather than race it.
  await db.query(
    `INSERT INTO blobs (id, vault_id, org_id, sha256, size, mime, rel_path, filename, data,
                        storage_provider, storage_key, status, doc_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'ready', $12)
     ON CONFLICT DO NOTHING`,
    [
      randomUUID(),
      vaultId,
      orgId,
      pin.sha256,
      pin.size == null ? null : Number(pin.size),
      pin.mime,
      pin.rel_path,
      filename,
      data,
      provider,
      provider === "postgres" ? null : pin.storage_key,
      docId,
    ],
  );
  const { rows: ready } = await db.query<{ ok: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM blobs
        WHERE vault_id = $1 AND sha256 = $2 AND status = 'ready'
          AND doc_id IS NOT DISTINCT FROM $3
     ) AS ok`,
    [vaultId, pin.sha256, docId],
  );
  return ready[0]?.ok === true;
}