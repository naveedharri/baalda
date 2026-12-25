// SPDX-License-Identifier: Apache-2.0
import { pool as defaultPool } from "../db/pool.js";
import {
  effectivePermission,
  type Permission,
  type ResolverCache,
} from "../permissions/resolver.js";

type Queryable = Pick<typeof defaultPool, "query">;

/**
 * Is this note in Trash and still inside its retention window? Such a doc keeps
 * accepting CRDT pushes (a teammate who edited it offline gets their work onto
 * the server) and can be restored. Past `purge_after` it is treated as gone.
 */
export async function isInTrashWindow(docId: string, db: Queryable = defaultPool): Promise<boolean> {
  const { rows } = await db.query(
    `SELECT 1 FROM notes
      WHERE id = $1 AND deleted_at IS NOT NULL
        AND purge_after IS NOT NULL AND purge_after > now()`,
    [docId],
  );
  return rows.length > 0;
}

/**
 * The permission a caller holds on a doc for SYNC purposes: the live resolver
 * first, then — only if that says `none` and the doc is a note in its trash
 * window — the same resolver evaluated on the tombstoned row. The note stays
 * deleted; this only lets pushes land in its CRDT.
 *
 * Caveat: a note whose folder was hard-deleted by a folder delete lost the
 * folder rows its share walked, so a folder-scoped share no longer reaches it.
 * Owner/admin, authorship, per-note shares and vault-wide grants still do.
 */
export async function syncPermission(
  userId: string,
  docId: string,
  db: Queryable = defaultPool,
  cache?: ResolverCache,
): Promise<Permission> {
  const live = await effectivePermission(userId, docId, db, cache);
  if (live !== "none") return live;
  if (!(await isInTrashWindow(docId, db))) return "none";
  return effectivePermission(userId, docId, db, cache, { includeDeleted: true });
}

/** Permission on a soft-deleted note regardless of the window (Trash reads). */
export async function trashedNotePermission(
  userId: string,
  docId: string,
  db: Queryable = defaultPool,
  cache?: ResolverCache,
): Promise<Permission> {
  // A note whose folder was deleted is the deleter's alone.
  const { rows } = await db.query<{ gone: boolean }>(
    `SELECT (folder_id IS NULL AND position('/' IN rel_path) > 0 AND deleted_by IS DISTINCT FROM $2) AS gone
       FROM notes WHERE id = $1 AND deleted_at IS NOT NULL`,
    [docId, userId],
  );
  if (rows[0]?.gone) return "none";
  return effectivePermission(userId, docId, db, cache, { includeDeleted: true });
}

/**
 * Which of `docIds` are soft-deleted notes in this vault. Feeds the vault
 * channel's `ready.tombstones`; the ids are the client's own (its hello), so
 * naming them leaks nothing. One indexed query over a bounded list.
 */
/** Ids asked about with no count query at all. */
export const PROBE_FREE_IDS = 10_000;

/**
 * A client names the ids it holds, and nothing stops it naming made-up ones: a
 * million of them were one ANY() lookup per connect. No honest client holds
 * more ids than the vault ever had (notes, files and file tombstones), so a
 * longer list is cut there before it reaches the query.
 */
async function withinVaultSize(vaultId: string, docIds: string[], db: Queryable): Promise<string[]> {
  if (docIds.length <= PROBE_FREE_IDS) return docIds;
  const { rows } = await db.query<{ n: string }>(
    `SELECT (SELECT count(*) FROM notes WHERE vault_id = $1)
           + (SELECT count(*) FROM files WHERE vault_id = $1)
           + (SELECT count(*) FROM file_tombstones WHERE vault_id = $1) AS n`,
    [vaultId],
  );
  const most = Number(rows[0]?.n ?? 0) + PROBE_FREE_IDS;
  if (docIds.length <= most) return docIds;
  console.warn(`[vault-channel] ${docIds.length} held ids named for a vault of ${most - PROBE_FREE_IDS}; probing ${most}`);
  return docIds.slice(0, most);
}

export async function deletedNotesAmong(
  vaultId: string,
  docIds: string[],
  db: Queryable = defaultPool,
): Promise<Set<string>> {
  if (docIds.length === 0) return new Set();
  docIds = await withinVaultSize(vaultId, docIds, db);
  // Notes, and the tree files (`files` ids, which ride `hello.files`) the
  // server deleted: a deleted file is a DELETE too, never an access change.
  // Named as revoked, the desktop asked the access-check about an id with no
  // row, got no answer, and kept the file with a "resolver still grants
  // access" failure that never cleared (#411).
  const { rows } = await db.query<{ id: string }>(
    `SELECT id FROM notes WHERE vault_id = $1 AND deleted_at IS NOT NULL AND id = ANY($2::text[])
     UNION
     SELECT ft.id FROM file_tombstones ft
      WHERE ft.vault_id = $1 AND ft.id = ANY($2::text[])
        AND NOT EXISTS (SELECT 1 FROM files f WHERE f.id = ft.id)`,
    [vaultId, docIds],
  );
  return new Set(rows.map((r) => r.id));
}
