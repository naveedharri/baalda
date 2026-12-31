import { randomUUID } from "node:crypto";
import { blobsDeleted } from "../blobs/gc.js";
import type pg from "pg";
import { scheduleIndex } from "../index/indexer.js";
import { softDeleteSet } from "../trash/retention.js";

/**
 * Structural operations on a vault's folder/note tree, shared by the
 * session-authenticated HTTP registry routes and the MCP tools.
 *
 * These two entry points used to implement the same moves separately, which is
 * how they drifted: only one of them guarded re-parenting, only one of them
 * disconnected live editors, and each had its own copy of the path matching.
 * Anything that must be true of a move regardless of *who* asked for it lives
 * here — data integrity (no cycles, no cross-vault parents, no path collisions)
 * and the path-prefix rewrites.
 *
 * Authorization deliberately stays OUT. The callers gate differently and both
 * are right: HTTP resolves the session user against `canEditFolder`/`canEditDoc`,
 * MCP additionally checks the token's vault scope. Pushing either into these
 * helpers would force one caller's rules onto the other.
 */

type Queryable = Pick<pg.Pool, "query">;

/** basename of a `/`-separated vault-relative path. */
export function basename(path: string): string {
  const i = path.lastIndexOf("/");
  return i === -1 ? path : path.slice(i + 1);
}

/** dirname of a `/`-separated vault-relative path; `""` for a root-level path. */
export function dirname(path: string): string {
  const i = path.lastIndexOf("/");
  return i === -1 ? "" : path.slice(0, i);
}

/**
 * Do two vault-relative paths name the same item? Compared **case-insensitively**
 * and **Unicode-normalized** (see {@link pathKey}),
 * because most of our clients cannot tell them apart.
 *
 * macOS (APFS default) and Windows are case-INSENSITIVE, so `Projects/Community`
 * and `Projects/community` are one directory on disk. Postgres `TEXT` compares
 * case-sensitively, so the server used to store both as distinct rows with
 * distinct `doc_id`s — and then every desktop mapped ONE file to TWO docs. Each
 * doc egested to disk, the watcher fired, the other doc ingested a file that
 * disagreed with its CRDT state and wrote back, forever: the 2026-09-04 BenAI OS
 * runaway, 189 MB of updates an hour, where 328 notes (0.5% of the vault) were
 * 26% of all CRDT bytes. Migration 021's `notes_live_path_uq` does not catch it
 * — the collision is case-only, so both rows satisfy an exact-path unique index.
 *
 * A vault that syncs between a Mac and a Linux box therefore cannot safely hold
 * case-variant siblings: the Mac physically cannot represent both. We treat them
 * as one item everywhere (the same call Git makes with `core.ignorecase`), which
 * costs a case-sensitive Linux vault the ability to keep `a.md` and `A.md` apart
 * and buys every other vault immunity from the fork.
 *
 * Unicode-normalized too (#259): macOS hands out names DECOMPOSED (NFD, `e` +
 * U+0301) where Windows and Linux keep them COMPOSED (NFC, U+00E9). APFS opens
 * both spellings as one file; byte-compared they are two paths, so a Windows
 * client and a Mac client could register the same `Café.md` twice.
 *
 * `toLowerCase()`, not `localeCompare`: it must agree with the SQL key
 * `vault_path_key()` (migration 043: `normalize(lower(p), NFC)`) behind the
 * unique indexes for the backstop to hold. Same key as the desktop's
 * `lib/pathIdentity.ts pathKey`. A KEY only — paths are stored exactly as sent.
 */
export function pathKey(path: string): string {
  return path.normalize("NFC").toLowerCase();
}

export function samePath(a: string, b: string): boolean {
  return a === b || pathKey(a) === pathKey(b);
}

/**
 * A vault-relative path the tree can hold: non-empty, no leading/trailing `/`,
 * no empty, `.` or `..` segments. Same shape the desktop's `resolve_in_vault`
 * enforces on disk, so a path the server accepts is one every client can write.
 */
export function assertValidRelPath(path: string, what = "path"): void {
  const bad =
    path.length === 0 ||
    path.startsWith("/") ||
    path.endsWith("/") ||
    path.split("/").some((seg) => seg === "" || seg === "." || seg === "..");
  if (bad) throw new TreeOpError(`Invalid ${what} "${path}"`);
}

/**
 * Load the folder at `path` in `vaultId`, or null.
 *
 * Matched case-insensitively (see {@link samePath}), so a client that walked a
 * case-insensitive disk and reports `Projects/community` resolves to the
 * existing `Projects/Community` row instead of being told to create a twin.
 * The returned row carries the CANONICAL stored path — callers hand that back to
 * the client so it converges on one spelling.
 *
 * Ordered so the result is stable when a pre-migration-023 vault still holds
 * case-variant twins: oldest wins, matching migration 023's keeper rule.
 */
export async function findFolderByPath(
  db: Queryable,
  vaultId: string,
  path: string,
): Promise<FolderRow | null> {
  const { rows } = await db.query<FolderRow>(
    `SELECT id, vault_id, path, parent_id FROM folders
      WHERE vault_id = $1 AND vault_path_key(path) = vault_path_key($2)
      ORDER BY created_at ASC, id ASC LIMIT 1`,
    [vaultId, path],
  );
  return rows[0] ?? null;
}

/**
 * The folder a note (or file) at `relPath` belongs to — derived from the path,
 * and checked against the caller's `folderId` when one is given.
 *
 * A note's location is stored twice: `rel_path` (what every client renders and
 * writes to disk) and `folder_id` (what every ACL walk and the root-freeze latch
 * read). Nothing used to tie them together, and the two surfaces that create
 * notes took both as independent inputs. The 2026-08-27 phantom-root-folder
 * incident is what that allows: an assistant passed `folderId` of
 * `Team/BenAI/…/Daily` with a `relPath` that dropped the `Team/` prefix. The
 * freeze saw a parent and let it through; every desktop then rendered a
 * root-level `BenAI/` folder that no folder row backed, materialized an empty
 * placeholder for it, and re-created it after every local delete (disk
 * deletions never propagate). Separately, 100+ notes had been registered with
 * `folderId: null` and a nested path — "at the root" for permissions, so
 * folder shares never reached them.
 *
 * Rules:
 *  - `folderId` given → that folder must exist in this vault AND its path must
 *    equal `dirname(relPath)`. A mismatch is refused, not silently repaired —
 *    the caller (usually an LLM) needs to learn which of its two inputs is wrong.
 *  - `folderId` absent/null → resolve by `dirname(relPath)`: `""` is the root
 *    (null); otherwise the folder at that path must already exist.
 *
 * The parent is matched case-insensitively ({@link samePath}), and the returned
 * `relPath` is rewritten onto the parent's OWN spelling. Both matter: a client
 * reporting `Projects/community/x.md` when the folder row says
 * `Projects/Community` must resolve to that folder rather than be told to create
 * a twin, and the stored path must then agree with it exactly, or migration
 * 022's `dirname(rel_path) === folder.path` invariant would hold only up to case
 * and the next move would refuse itself.
 */
export interface ResolvedLocation {
  /** Resolved parent folder id; `null` = vault root. */
  folderId: string | null;
  /** The path to store: the parent's spelling + the caller's basename. */
  relPath: string;
}

/** Join a parent path (possibly `""` for the root) and a basename. */
export function joinPath(dir: string, name: string): string {
  return dir === "" ? name : `${dir}/${name}`;
}

/**
 * How a resolver finds the folder at a path. Defaults to {@link findFolderByPath}
 * — a query per call. The registration BATCH routes pass a memoised version so
 * 200 notes under the same 20 folders ask Postgres once instead of 200 times;
 * the lookup is the only thing that changes, never the rules applied to what it
 * returns.
 */
export type FolderByPath = (
  db: Queryable,
  vaultId: string,
  path: string,
) => Promise<FolderRow | null>;

export async function resolveParentFolder(
  db: Queryable,
  vaultId: string,
  relPath: string,
  folderId: string | null | undefined,
  byPathLookup: FolderByPath = findFolderByPath,
): Promise<ResolvedLocation> {
  assertValidRelPath(relPath);
  const dir = dirname(relPath);
  if (folderId != null) {
    const folder = await findFolder(db, folderId);
    if (!folder) throw new TreeOpError("Unknown folder");
    if (folder.vault_id !== vaultId) throw new TreeOpError("Folder is in a different vault");
    if (!samePath(folder.path, dir)) {
      throw new TreeOpError(
        `"${relPath}" is not inside folder "${folder.path}". Use relPath "${folder.path}/${basename(relPath)}" or the folder whose path is "${dir}"`,
      );
    }
    return { folderId: folder.id, relPath: joinPath(folder.path, basename(relPath)) };
  }
  if (dir === "") return { folderId: null, relPath };
  const byPath = await byPathLookup(db, vaultId, dir);
  if (!byPath) throw new TreeOpError(`No folder at "${dir}". Create it first`);
  return { folderId: byPath.id, relPath: joinPath(byPath.path, basename(relPath)) };
}

/**
 * Folder twin of {@link resolveParentFolder}: the parent of a folder at `path`,
 * checked against `parentId` when given. `folders.path`/`parent_id` carry the
 * same duplicated-location hazard as notes.
 */
export async function resolveFolderParent(
  db: Queryable,
  vaultId: string,
  path: string,
  parentId: string | null | undefined,
  byPathLookup: FolderByPath = findFolderByPath,
): Promise<ResolvedLocation> {
  assertValidRelPath(path, "folder path");
  const dir = dirname(path);
  if (parentId != null) {
    const parent = await findFolder(db, parentId);
    if (!parent) throw new TreeOpError("Unknown parent folder");
    if (parent.vault_id !== vaultId) throw new TreeOpError("Parent folder is in a different vault");
    if (!samePath(parent.path, dir)) {
      throw new TreeOpError(`Folder path "${path}" is not inside its parent "${parent.path}"`);
    }
    return { folderId: parent.id, relPath: joinPath(parent.path, basename(path)) };
  }
  if (dir === "") return { folderId: null, relPath: path };
  const byPath = await byPathLookup(db, vaultId, dir);
  if (!byPath) throw new TreeOpError(`No folder at "${dir}". Create it first`);
  return { folderId: byPath.id, relPath: joinPath(byPath.path, basename(path)) };
}

/**
 * SQL: `column` is a path inside the folder at `path` (a parameter such as `$2`).
 * In byte order everything inside `P` sits between `P/` and `P0`, "0" being the
 * character after "/", so the `(vault_id, … COLLATE "C")` indexes hold exactly those
 * rows side by side. A `LIKE 'P/%'` cannot use them: it read the whole vault to find
 * one folder. Being a comparison, no character in a folder's name is special.
 */
export function insidePath(column: string, path: string): string {
  return `(${column} COLLATE "C" >= ${path}::text || '/' AND ${column} COLLATE "C" < ${path}::text || '0')`;
}

/** Longer than any path the tree holds; a folder asked for by a longer one matches nothing. */
const FOLDER_PATH_MAX = 4096;

/**
 * A folder path as a person or an app types it, without extra slashes; null for the
 * whole vault (nothing given, or only slashes).
 */
export function folderPathOf(raw: string | null | undefined): string | null {
  const path = (raw ?? "")
    .split("/")
    .filter((s) => s !== "")
    .join("/");
  return path === "" ? null : path;
}

/**
 * Ids of every live note and every file inside the folder at `path`, subfolders
 * included, whoever may read them: the caller narrows them to its reader. By path,
 * as every app shows them, and a file by where it is now (its `files` row). The
 * stored spelling is looked up first, so capitals and accents need not match. A
 * path with nothing in it, or that can't exist, gives an empty list.
 */
export async function itemIdsInFolder(db: Queryable, vaultId: string, path: string): Promise<string[]> {
  if (path.length > FOLDER_PATH_MAX || path.includes("\0")) return [];
  const stored = (await findFolderByPath(db, vaultId, path))?.path ?? path;
  const { rows } = await db.query<{ id: string }>(
    `SELECT id FROM notes WHERE vault_id = $1 AND deleted_at IS NULL AND ${insidePath("rel_path", "$2")}
     UNION ALL
     SELECT id FROM files WHERE vault_id = $1 AND ${insidePath("path", "$2")}`,
    [vaultId, stored],
  );
  return rows.map((r) => r.id);
}

/**
 * SQL: the ids of everything a folder delete covers in `table`, for a statement that
 * defines `subtree` (the folder and every folder below it). By folder id OR by path:
 * the two can disagree on old rows, and either alone would leave some behind. Three
 * separate lookups, since one condition with ORs reads the whole vault.
 */
export function folderItemIds(table: "notes" | "files", vault: string, path: string): string {
  const column = table === "notes" ? "rel_path" : "path";
  const from = `SELECT id FROM ${table} WHERE vault_id = ${vault}${table === "notes" ? " AND deleted_at IS NULL" : ""}`;
  return `${from} AND folder_id IN (SELECT id FROM subtree)
          UNION ${from} AND ${column} COLLATE "C" = ${path}::text
          UNION ${from} AND ${insidePath(column, path)}`;
}

/** A move/rename was refused for an integrity reason (not permissions). */
export class TreeOpError extends Error {}

/**
 * Rewrite the path prefix of every descendant of a moved folder — folders,
 * notes, registered FILES, and the blob rows that carry those files' bytes.
 *
 * All four, or the move corrupts the subtree. `files.folder_id` follows the
 * folder automatically (it points at the row that moved) while `files.path`
 * would keep spelling the old location — the exact `rel_path`/`folder_id`
 * disagreement `resolveParentFolder` refuses with 400 `path_folder_mismatch`,
 * so every later write to that file fails. And `GET /vaults/:id/blobs` serves
 * `blobs.rel_path`, so a stale one makes the desktop's attachment diff download
 * the binary back into a RESURRECTED copy of the old folder.
 *
 * `oldPath`/`newPath` are the folder's own paths; children share the prefix.
 */
export async function rewriteDescendantPaths(
  db: Queryable,
  vaultId: string,
  oldPath: string,
  newPath: string,
): Promise<void> {
  // Postgres substring is 1-indexed; keep everything AFTER the old prefix. The
  // $4::int cast is load-bearing: a bare text param would select substring's
  // REGEX overload (substring(text FROM text)) and silently return NULL.
  // Counted in characters, as Postgres does: `.length` counts an emoji twice,
  // which cut one letter off everything inside a folder named with one.
  const from = [...oldPath].length + 1;
  await db.query(
    `UPDATE folders
        SET path = $2 || substring(path FROM $4::int)
      WHERE vault_id = $1 AND ${insidePath("path", "$3")}`,
    [vaultId, newPath, oldPath, from],
  );
  await db.query(
    `UPDATE notes
        SET rel_path = $2 || substring(rel_path FROM $4::int), updated_at = now()
      WHERE vault_id = $1 AND ${insidePath("rel_path", "$3")}
        -- Said out loud so each half finds its own index: live notes by path,
        -- deleted ones by being deleted.
        AND (deleted_at IS NULL OR deleted_at IS NOT NULL)`,
    [vaultId, newPath, oldPath, from],
  );
  await db.query(
    `UPDATE files
        SET path = $2 || substring(path FROM $4::int)
      WHERE vault_id = $1 AND ${insidePath("path", "$3")}`,
    [vaultId, newPath, oldPath, from],
  );
  // Only the blobs that ARE those files. An `attachments/…` drop lives outside
  // the tree by definition (`blobs/refs.ts` will not even index a path that
  // starts anywhere else), so a folder move must never touch one.
  await db.query(
    `UPDATE blobs
        SET rel_path = $2 || substring(rel_path FROM $4::int), updated_at = now()
      WHERE vault_id = $1 AND doc_id IS NOT NULL
        AND ${insidePath("rel_path", "$3")}`,
    [vaultId, newPath, oldPath, from],
  );
  // Shared folder pins follow the same move as the tree, including descendant
  // pins. This runs under the structural operation's existing authorization
  // and transaction, so a member moving their folder need not edit appearance.
  await db.query(
    `UPDATE vault_appearance a
       SET settings = jsonb_set(a.settings, '{pinnedItems}', (
         SELECT COALESCE(jsonb_agg(CASE
           WHEN pin->>'kind' = 'folder' AND
             (lower(pin->>'path') = lower($2) OR left(lower(pin->>'path'), length($2) + 1) = lower($2) || '/')
           THEN jsonb_set(pin, '{path}', to_jsonb($3::text || substring(pin->>'path' FROM (length($2) + 1))))
           ELSE pin END ORDER BY ordinal), '[]'::jsonb)
         FROM jsonb_array_elements(a.settings->'pinnedItems') WITH ORDINALITY AS items(pin, ordinal)
       )), updated_at = now()
     WHERE a.organization_id = (SELECT organization_id FROM vaults WHERE id = $1)
       AND jsonb_typeof(a.settings->'pinnedItems') = 'array'`,
    [vaultId, oldPath, newPath],
  );

}

export interface FolderRow {
  id: string;
  vault_id: string;
  path: string;
  parent_id: string | null;
}

/** Load a folder's identity columns, or null if it doesn't exist. */
export async function findFolder(db: Queryable, folderId: string): Promise<FolderRow | null> {
  const { rows } = await db.query<FolderRow>(
    "SELECT id, vault_id, path, parent_id FROM folders WHERE id = $1",
    [folderId],
  );
  return rows[0] ?? null;
}

/**
 * Would making `candidateParentId` the parent of `folderId` create a cycle?
 *
 * Every ACL query in the codebase walks `parent_id` with
 * `WITH RECURSIVE … UNION ALL`, which does not dedupe — so a cycle makes those
 * walks run forever. One unguarded re-parent (a folder moved under its own
 * descendant) would therefore wedge every permission check touching that
 * subtree, indefinitely, for everyone.
 *
 * `UNION` (not `UNION ALL`) below on purpose: this guard has to terminate even
 * when run against a tree that is ALREADY corrupt.
 */
async function wouldCycle(
  db: Queryable,
  folderId: string,
  candidateParentId: string,
): Promise<boolean> {
  if (candidateParentId === folderId) return true;
  const { rows } = await db.query<{ id: string }>(
    `WITH RECURSIVE descendants AS (
        SELECT id FROM folders WHERE parent_id = $1
        UNION
        SELECT f.id FROM folders f JOIN descendants d ON f.parent_id = d.id
     )
     SELECT id FROM descendants WHERE id = $2 LIMIT 1`,
    [folderId, candidateParentId],
  );
  return rows.length > 0;
}

export interface MoveFolderInput {
  /** `undefined` leaves it unchanged; a string sets it. */
  path?: string;
  name?: string;
  /** `undefined` leaves it unchanged; `null` moves it to the vault root. */
  parentId?: string | null;
}

/**
 * Where a folder ends up after `input`, with `path` and `parentId` agreeing:
 *  - `path` given → it is authoritative; a `parentId`, when also given, must be
 *    the folder at `dirname(path)`, else the parent is resolved from the path.
 *  - only `parentId` given → the folder keeps its name and follows the parent
 *    (`null` = the vault root).
 *  - neither → unchanged.
 */
export async function planFolderMove(
  db: Queryable,
  folder: FolderRow,
  input: MoveFolderInput,
): Promise<{ path: string; parentId: string | null }> {
  const planned = await planFolderTarget(db, folder, input);
  // Every branch lands here: a name with a `/`, an empty one or `..` made a
  // path the desktops refuse, or one placed under a folder it isn't in.
  assertValidRelPath(planned.path, "folder path");
  return planned;
}

async function planFolderTarget(
  db: Queryable,
  folder: FolderRow,
  input: MoveFolderInput,
): Promise<{ path: string; parentId: string | null }> {
  if (input.name !== undefined && (typeof input.name !== "string" || input.name.includes("/"))) {
    throw new TreeOpError(`Invalid folder name "${String(input.name)}"`);
  }
  if (input.path !== undefined) {
    // `relPath` from the resolver, not `input.path`: it carries the parent's own
    // spelling, so the subtree keeps one consistent prefix.
    const resolved = await resolveFolderParent(db, folder.vault_id, input.path, input.parentId);
    return { path: resolved.relPath, parentId: resolved.folderId };
  }
  if (input.parentId !== undefined) {
    const name = input.name ?? basename(folder.path);
    if (input.parentId === null) return { path: name, parentId: null };
    const parent = await findFolder(db, input.parentId);
    if (!parent) throw new TreeOpError("Unknown destination folder");
    // A cross-vault parent would put a folder in one vault under a tree in
    // another, so the subtree's paths and its ACL would resolve in different
    // collections.
    if (parent.vault_id !== folder.vault_id) {
      throw new TreeOpError("Destination folder is in a different vault");
    }
    return { path: `${parent.path}/${name}`, parentId: parent.id };
  }
  if (input.name !== undefined && input.name !== basename(folder.path)) {
    // A rename in place: same parent, new last segment.
    const dir = dirname(folder.path);
    return { path: dir ? `${dir}/${input.name}` : input.name, parentId: folder.parent_id };
  }
  return { path: folder.path, parentId: folder.parent_id };
}

/**
 * Rename and/or move a folder, rewriting every descendant path in place. Ids are
 * never touched, so open CRDT docs and backlinks survive the move (the spec
 * invariant: key by doc_id, never by path).
 */
export async function moveFolder(
  db: Queryable & Partial<Pick<pg.Pool, "connect">>,
  folderId: string,
  input: MoveFolderInput,
): Promise<{ id: string; vaultId: string; name: string; path: string }> {
  if (typeof db.connect === "function") {
    const client = await db.connect();
    try {
      await client.query("BEGIN");
      const result = await moveFolderInTransaction(client, folderId, input);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally { client.release(); }
  }
  return moveFolderInTransaction(db, folderId, input);
}

/**
 * One folder move at a time in a vault, until the transaction ends. The check
 * that a folder does not go inside itself reads other folders' rows: two moves
 * at once could each pass it and leave the two folders inside each other.
 */
async function lockFolderTree(db: Queryable, folderIds: readonly string[]): Promise<void> {
  await db.query(
    `SELECT pg_advisory_xact_lock(hashtextextended('folder-tree:' || v.vault_id, 0))
       FROM (SELECT DISTINCT vault_id FROM folders WHERE id = ANY($1::text[]) ORDER BY vault_id) v`,
    [folderIds],
  );
}

async function moveFolderInTransaction(
  db: Queryable,
  folderId: string,
  input: MoveFolderInput,
): Promise<{ id: string; vaultId: string; name: string; path: string }> {
  await lockFolderTree(db, [folderId]);
  const { rows } = await db.query<FolderRow>("SELECT id, vault_id, parent_id, name, path FROM folders WHERE id = $1 FOR UPDATE", [folderId]);
  const folder = rows[0] ?? null;
  if (!folder) throw new TreeOpError("Unknown folder");

  const oldPath = folder.path;
  const plan = await planFolderMove(db, folder, input);
  const newPath = plan.path;
  // The name is always the path's last segment, so the two never disagree.
  const newName = basename(newPath);
  // Always written: `path` and `parent_id` are resolved together (see
  // `planFolderMove`), so re-parenting by path alone lands on the right parent.
  const newParentId: string | null = plan.parentId;

  if (newParentId != null && newParentId !== folder.parent_id) {
    if (await wouldCycle(db, folderId, newParentId)) {
      throw new TreeOpError("Cannot move a folder inside itself");
    }
  }

  // `samePath`, not `!==`: a pure case change of the folder's own name (`docs` →
  // `Docs`) is a legal rename, but landing on a DIFFERENT folder that already
  // holds this path up to case would fork the subtree across two rows that are
  // one directory on disk. Surfaced as a refusal so the caller sees why, rather
  // than as a bare 23505 from `folders_vault_path_ci_uq` (migration 023).
  if (!samePath(newPath, oldPath)) {
    const clash = await db.query(
      "SELECT 1 FROM folders WHERE vault_id = $1 AND vault_path_key(path) = vault_path_key($2) AND id <> $3 LIMIT 1",
      [folder.vault_id, newPath, folderId],
    );
    if ((clash.rowCount ?? 0) > 0) {
      throw new TreeOpError("A folder already exists at that path");
    }
  }

  await db.query(
    "UPDATE folders SET path = $1, name = $2, parent_id = $4 WHERE id = $3",
    [newPath, newName, folderId, newParentId],
  );
  if (newPath !== oldPath) {
    await rewriteDescendantPaths(db, folder.vault_id, oldPath, newPath);
  }
  return { id: folderId, vaultId: folder.vault_id, name: newName, path: newPath };
}

/**
 * `POST /api/folders/swap`: two folders trade places in one transaction
 * (`mv A t && mv B A && mv t B` on a desktop). Each folder keeps its id, so its
 * sharing follows its own notes; as two moves the first one could not land,
 * since its target is still taken.
 */
export const FOLDER_SWAP_FEATURE = "folder-swap";

export async function swapFolders(
  db: Queryable & Partial<Pick<pg.Pool, "connect">>,
  aId: string,
  bId: string,
): Promise<Array<{ id: string; vaultId: string; name: string; path: string }>> {
  if (typeof db.connect === "function") {
    const client = await db.connect();
    try {
      await client.query("BEGIN");
      const result = await swapFoldersInTransaction(client, aId, bId);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally { client.release(); }
  }
  return swapFoldersInTransaction(db, aId, bId);
}

async function swapFoldersInTransaction(
  db: Queryable,
  aId: string,
  bId: string,
): Promise<Array<{ id: string; vaultId: string; name: string; path: string }>> {
  if (aId === bId) throw new TreeOpError("Two different folders are needed");
  return cycleFoldersInTransaction(db, [aId, bId]);
}

/** Folders that traded places in a ring: `ids[i]` takes `ids[i + 1]`'s place
 *  (name and parent), the last takes the first's. A swap is a ring of two. */
export const FOLDER_CYCLE_FEATURE = "folder-cycle";
export const FOLDER_CYCLE_MAX = 20;

export async function cycleFolders(
  db: Queryable & Partial<Pick<pg.Pool, "connect">>,
  ids: string[],
): Promise<Array<{ id: string; vaultId: string; name: string; path: string }>> {
  if (typeof db.connect === "function") {
    const client = await db.connect();
    try {
      await client.query("BEGIN");
      const result = await cycleFoldersInTransaction(client, ids);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally { client.release(); }
  }
  return cycleFoldersInTransaction(db, ids);
}

async function cycleFoldersInTransaction(
  db: Queryable,
  ids: string[],
): Promise<Array<{ id: string; vaultId: string; name: string; path: string }>> {
  if (ids.length < 2 || ids.length > FOLDER_CYCLE_MAX || new Set(ids).size !== ids.length) {
    throw new TreeOpError("Two to " + FOLDER_CYCLE_MAX + " different folders are needed");
  }
  await lockFolderTree(db, ids);
  // Every row, in id order so two rings over the same folders cannot deadlock.
  const { rows } = await db.query<FolderRow>(
    "SELECT id, vault_id, parent_id, name, path FROM folders WHERE id = ANY($1::text[]) ORDER BY id FOR UPDATE",
    [ids],
  );
  const ring = ids.map((id) => rows.find((r) => r.id === id));
  if (ring.some((r) => !r)) throw new TreeOpError("Unknown folder");
  const folders = ring as FolderRow[];
  const vaultId = folders[0]!.vault_id;
  if (folders.some((f) => f.vault_id !== vaultId)) throw new TreeOpError("Destination folder is in a different vault");
  const inside = (p: string, q: string) => p.toLowerCase().startsWith(q.toLowerCase() + "/");
  for (const f of folders) {
    for (const g of folders) {
      if (f.id !== g.id && (samePath(f.path, g.path) || inside(f.path, g.path))) {
        throw new TreeOpError("A folder cannot swap with one inside it");
      }
    }
  }
  // Every folder out of the way first, then each into its new place.
  const tmps = folders.map((f) => `${f.path}.swap-${randomUUID().slice(0, 8)}`);
  for (let i = 0; i < folders.length; i++) {
    await db.query("UPDATE folders SET path = $1 WHERE id = $2", [tmps[i], folders[i]!.id]);
    await rewriteDescendantPaths(db, vaultId, folders[i]!.path, tmps[i]!);
  }
  const out: Array<{ id: string; vaultId: string; name: string; path: string }> = [];
  for (let i = 0; i < folders.length; i++) {
    const f = folders[i]!;
    const place = folders[(i + 1) % folders.length]!;
    await db.query("UPDATE folders SET path = $1, name = $2, parent_id = $3 WHERE id = $4", [
      place.path,
      basename(place.path),
      place.parent_id,
      f.id,
    ]);
    await rewriteDescendantPaths(db, vaultId, tmps[i]!, place.path);
    out.push({ id: f.id, vaultId, name: basename(place.path), path: place.path });
  }
  return out;
}

export interface NoteRow {
  id: string;
  vault_id: string;
  rel_path: string;
  title: string | null;
  folder_id: string | null;
}

/** Load a live (non-deleted) note's identity columns, or null. */
export async function findNote(db: Queryable, docId: string): Promise<NoteRow | null> {
  const { rows } = await db.query<NoteRow>(
    `SELECT id, vault_id, rel_path, title, folder_id
       FROM notes WHERE id = $1 AND deleted_at IS NULL`,
    [docId],
  );
  return rows[0] ?? null;
}

export interface MoveNoteInput {
  /** `undefined` leaves it unchanged. */
  relPath?: string;
  title?: string | null;
  /** `undefined` leaves it unchanged; `null` moves it to the vault root. */
  folderId?: string | null;
}

/**
 * Where a note ends up after `input`, with `rel_path` and `folder_id` agreeing
 * (see {@link resolveParentFolder} for why that is not optional):
 *  - `relPath` given → authoritative; `folderId`, when also given, must be the
 *    folder at `dirname(relPath)`, else the parent is resolved from the path.
 *  - only `folderId` given → the note keeps its filename and follows the folder
 *    (`null` = the vault root).
 *  - neither → unchanged.
 * Callers gate the root-freeze latch and destination permissions on the
 * RESOLVED parent, which is why this is exported separately from the write.
 */
export async function planNoteMove(
  db: Queryable,
  note: NoteRow,
  input: MoveNoteInput,
): Promise<{ relPath: string; folderId: string | null }> {
  if (input.relPath !== undefined) {
    const resolved = await resolveParentFolder(db, note.vault_id, input.relPath, input.folderId);
    return { relPath: resolved.relPath, folderId: resolved.folderId };
  }
  if (input.folderId !== undefined) {
    const name = basename(note.rel_path);
    if (input.folderId === null) return { relPath: name, folderId: null };
    const parent = await findFolder(db, input.folderId);
    if (!parent) throw new TreeOpError("Unknown destination folder");
    if (parent.vault_id !== note.vault_id) {
      throw new TreeOpError("Destination folder is in a different vault");
    }
    return { relPath: `${parent.path}/${name}`, folderId: parent.id };
  }
  return { relPath: note.rel_path, folderId: note.folder_id };
}

/**
 * A title that was only the file's name follows the file. Every note made in
 * the app starts as "Untitled" and is named by renaming it, so it kept that
 * title here for good: AI tools listed it as "Untitled" and searching for its
 * name found nothing. A title of its own (a heading, `title:`) stays.
 */
export function titleAfterMove(note: { title: string | null; rel_path: string }, relPath: string): string | null {
  const stem = (path: string) => basename(path).replace(/\.[^.]+$/, "");
  if (note.title === null) return null;
  return note.title === stem(note.rel_path) || note.title === basename(note.rel_path) ? stem(relPath) : note.title;
}

/** Rename, retitle, and/or move a single note. Its doc_id never changes. */
export async function moveNote(
  db: Queryable,
  docId: string,
  input: MoveNoteInput,
): Promise<{ id: string; vaultId: string; relPath: string; title: string | null; folderId: string | null }> {
  const note = await findNote(db, docId);
  if (!note) throw new TreeOpError("Unknown note");

  const { relPath, folderId } = await planNoteMove(db, note, input);
  const title = input.title === undefined ? titleAfterMove(note, relPath) : input.title;

  // Compared up to case (see the folder twin above): renaming `notes.md` →
  // `Notes.md` is legal, but moving onto a path another live note already holds
  // case-insensitively is the fork that the 2026-09-04 runaway was made of.
  if (!samePath(relPath, note.rel_path)) {
    // Surface the collision as a refusal rather than letting the partial unique
    // indexes (`notes_live_path_uq` m021, `notes_live_path_ci_uq` m023) throw a
    // bare 23505.
    const clash = await db.query(
      "SELECT 1 FROM notes WHERE vault_id = $1 AND vault_path_key(rel_path) = vault_path_key($2) AND deleted_at IS NULL AND id <> $3 LIMIT 1",
      [note.vault_id, relPath, docId],
    );
    if ((clash.rowCount ?? 0) > 0) throw new TreeOpError("A note already exists at that path");
  }

  await db.query(
    "UPDATE notes SET rel_path = $1, title = $2, folder_id = $3, updated_at = now() WHERE id = $4",
    [relPath, itemName(title), folderId, docId],
  );
  // Search holds the title beside the text.
  if (title !== note.title) scheduleIndex(docId);
  return { id: docId, vaultId: note.vault_id, relPath, title, folderId };
}

/**
 * Does this folder directly contain any live note, subfolder or registered file?
 *
 * FILES count. This is what MCP's `delete_folder` consults before refusing a
 * non-`recursive` delete, and a folder holding nothing but PDFs used to answer
 * "empty" — so the AI deleted a folder full of binaries without being asked to
 * recurse.
 */
/**
 * `DELETE /api/folders/:id?ifEmpty=1` refuses (409 `folder_not_empty`) unless
 * the folder holds nothing live. A desktop uses it to propagate a folder
 * deleted on disk without cascading over anything it cannot see.
 */
export const FOLDER_DELETE_IF_EMPTY_FEATURE = "folder-delete-if-empty";

export async function folderIsEmpty(db: Queryable, folderId: string): Promise<boolean> {
  const { rows } = await db.query<{ n: string }>(
    `SELECT (
        (SELECT count(*) FROM notes WHERE folder_id = $1 AND deleted_at IS NULL)
      + (SELECT count(*) FROM folders WHERE parent_id = $1)
      + (SELECT count(*) FROM files WHERE folder_id = $1)
     )::text AS n`,
    [folderId],
  );
  return rows[0]?.n === "0";
}

/** The longest title or folder name kept with an item (a path holds far less). */
export const MAX_ITEM_NAME = 1024;
export function itemName<T extends string | null | undefined>(name: T): T {
  return (typeof name === "string" && name.length > MAX_ITEM_NAME ? name.slice(0, MAX_ITEM_NAME).replace(/[\uD800-\uDBFF]$/, "") : name) as T;
}

/**
 * Delete a folder subtree: soft-delete its notes (they keep their doc_id, so a
 * teammate with one open loses tree visibility rather than their content), then
 * remove the folder rows (`ON DELETE CASCADE` clears descendant folders).
 *
 * Returns the soft-deleted note ids so the caller can purge their derived index
 * rows and kick any live editors. Those side effects stay at the call site
 * because they differ per caller (only MCP disconnected sockets before this).
 *
 * The cascade matches on **both** `folder_id` and the path prefix. They can
 * disagree: `moveNote` lets `relPath` and `folderId` be set independently, so a
 * note can sit under this folder by one measure and not the other. Matching only
 * one would leave a note behind whose folder no longer exists.
 */
export async function deleteFolderCascade(
  db: Queryable,
  folderId: string,
  /** Acting user, recorded as each cascaded note's `deleted_by` (NULL = unknown). */
  deletedBy: string | null = null,
): Promise<{
  vaultId: string;
  path: string;
  deletedNoteIds: string[];
  deletedFileIds: string[];
}> {
  const folder = await findFolder(db, folderId);
  if (!folder) throw new TreeOpError("Unknown folder");

  // The ids find the rows; the same rule is then asked of each row itself, so a
  // note moved out of the folder while this waited for its row is not deleted.
  // RETURNING id gives us exactly the cascade's victims.
  const { rows: cascaded } = await db.query<{ id: string }>(
    `WITH RECURSIVE subtree AS (
        SELECT id FROM folders WHERE id = $1
        UNION
        SELECT f.id FROM folders f JOIN subtree s ON f.parent_id = s.id
     )
     UPDATE notes SET ${softDeleteSet("$4")}
      WHERE vault_id = $3 AND deleted_at IS NULL
        AND id IN (${folderItemIds("notes", "$3", "$2")})
        AND (folder_id IN (SELECT id FROM subtree) OR rel_path = $2 OR ${insidePath("rel_path", "$2")})
      RETURNING id`,
    [folderId, folder.path, folder.vault_id, deletedBy],
  );
  // Tombstone EVERY folder in the subtree before the cascade removes the rows.
  // Notes soft-delete and therefore announce their own deletion; folders were
  // erased without a trace, so any device still holding one locally
  // re-registered it on its next pull — the "deleted folder keeps coming back"
  // bug. Keyed by folder id (what clients persist), so an id match proves the
  // local folder is THIS deleted one and not a same-named successor.
  await db.query(
    `WITH RECURSIVE subtree AS (
        SELECT id, vault_id, path FROM folders WHERE id = $1
        UNION
        SELECT f.id, f.vault_id, f.path FROM folders f JOIN subtree s ON f.parent_id = s.id
     )
     INSERT INTO folder_tombstones (id, vault_id, path)
     SELECT id, vault_id, path FROM subtree
     ON CONFLICT (id) DO NOTHING`,
    [folderId],
  );
  // FILES, which the cascade used to ignore entirely. `files.folder_id` is
  // `ON DELETE SET NULL` and `files.path` was left spelling the deleted folder,
  // so the row and its bytes survived a folder delete — a vault-wide member
  // re-downloaded them and RECREATED the folder, while a share-only member (for
  // whom the file merely left the readable set, with no tombstone to explain it)
  // had it treated as a REVOCATION and removed outright, with no trash copy.
  //
  // Same double match as the notes above: `folder_id` and the path prefix can
  // disagree, and either one alone leaves rows behind.
  const { rows: files } = await db.query<{ id: string }>(
    `WITH RECURSIVE subtree AS (
        SELECT id FROM folders WHERE id = $1
        UNION
        SELECT f.id FROM folders f JOIN subtree s ON f.parent_id = s.id
     )
     ${folderItemIds("files", "$3", "$2")}`,
    [folderId, folder.path, folder.vault_id],
  );
  const deletedFileIds = files.map((f) => f.id);
  if (deletedFileIds.length > 0) {
    // Tombstone BEFORE the row goes, so `/access-check` can answer `none` for
    // the id instead of leaving it unanswered — which is what makes the desktop
    // treat this as a deletion rather than stalling its whole revocation group.
    await db.query(
      `INSERT INTO file_tombstones (id, vault_id, path)
       SELECT id, vault_id, path FROM files WHERE id = ANY($1::text[])
       ON CONFLICT (id) DO NOTHING`,
      [deletedFileIds],
    );
    // The bytes go with the file. Deleting the `blobs` rows is what queues their
    // objects (migration 027's AFTER DELETE trigger), and the queue drain
    // re-checks for a live row on the key first, so a sibling file sharing the
    // content keeps its bytes.
    // Vault-scoped as well as id-scoped: `blobs.doc_id` carries no FK, so the
    // vault is the only thing stopping an id collision from reaching another
    // team's bytes.
    await db.query(
      "DELETE FROM blobs WHERE doc_id = ANY($1::text[]) AND vault_id = $2",
      [deletedFileIds, folder.vault_id],
    );
    await db.query(
      "DELETE FROM files WHERE id = ANY($1::text[]) AND vault_id = $2",
      [deletedFileIds, folder.vault_id],
    );
    blobsDeleted();
  }
  await db.query("DELETE FROM folders WHERE id = $1", [folderId]);
  return {
    vaultId: folder.vault_id,
    path: folder.path,
    deletedNoteIds: cascaded.map((n) => n.id),
    deletedFileIds,
  };
}

/**
 * Record that a registered file is gone, so `/access-check` can answer `none`
 * for its id rather than leaving it UNANSWERED.
 *
 * An unanswered id is the worst of the three outcomes for the desktop: its rule
 * is "a disagreement, an unanswered id or a throw LEAVES the whole group", so a
 * single deleted binary stalls revocation cleanup for every other doc on that
 * device, permanently. Call this in the same transaction as the row delete.
 */
export async function tombstoneFile(
  db: Queryable,
  fileId: string,
): Promise<void> {
  await db.query(
    `INSERT INTO file_tombstones (id, vault_id, path)
     SELECT id, vault_id, path FROM files WHERE id = $1
     ON CONFLICT (id) DO NOTHING`,
    [fileId],
  );
}
