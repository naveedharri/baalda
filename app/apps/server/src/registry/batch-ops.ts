import { withNoteQuota, noteLimitMessage } from "../billing/note-quota.js";
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { pool as defaultPool } from "../db/pool.js";
import { pgText } from "../db/text.js";
import { canCreateIn, canEditDoc, canRenameItem, RENAME_NOT_CREATOR_MESSAGE } from "../permissions/http-gates.js";
import { createResolverCache, type ResolverCache } from "../permissions/resolver.js";
import {
  listReadableDocsInVault,
  listVisibleFolders,
  readsWholeVault,
} from "../permissions/vault-docs.js";
import {
  TreeOpError,
  dirname,
  resolveFolderParent,
  resolveParentFolder,
  pathKey as treePathKey,
  samePath,
  itemName,
  type FolderByPath,
} from "./tree-ops.js";
import { isTransientPath } from "./transient.js";

/**
 * Log one `path_folder_mismatch` by WHICH parent check refused it, never the
 * path: a device that keeps naming a deleted parent folder shows up as
 * `unknown_parent` on every launch, which the code alone does not tell apart
 * from a path that is simply malformed.
 */
function logMismatch(kind: "folder" | "note" | "file", vaultId: string, path: string, message: string): void {
  const reason = /^Unknown (parent )?folder/.test(message)
    ? "unknown_parent"
    : /different vault/.test(message)
      ? "other_vault_parent"
      : message.startsWith("No folder at")
        ? "missing_parent"
        : message.startsWith("Invalid")
          ? "invalid_path"
          : "parent_path_differs";
  const depth = path.split("/").length;
  console.warn(`[registry] ${kind} path_folder_mismatch reason=${reason} vault=${vaultId} depth=${depth}`);
}

/**
 * Registration of ONE structural row — the shared body of `POST /api/folders`,
 * `POST /api/notes`, `POST /api/files` and their `/batch` twins.
 *
 * This file exists because those two surfaces must not drift. The single-item
 * routes carry a decade of incident scar tissue in a very particular ORDER —
 * adopt-by-path first (case-insensitively, echoing the row's canonical
 * spelling), then resolve the parent from the path, then the write gate, then
 * the frozen-root latch, then an `ON CONFLICT DO NOTHING RETURNING` insert whose
 * empty result is discriminated into "already yours" vs "belongs to another
 * vault", then a 23505 fallback that adopts the winner of a same-path race.
 * Re-deriving that sequence for a batch endpoint would not be a refactor, it
 * would be a second implementation of the 2026-08-25 and 2026-09-04 runaways.
 *
 * So the rule is: the routes decide *HTTP* (status codes, bodies, broadcasts)
 * and nothing else; everything that decides what lands in Postgres is here.
 *
 * Authorization DOES live here, unlike `tree-ops.ts`. The gates are part of the
 * sequence — `canCreateIn` runs after the adopt path and before the latch, and
 * moving it out would let a batch route get the order subtly wrong — and both
 * callers gate identically, which is exactly the condition `tree-ops` fails.
 */

type Queryable = Pick<pg.Pool, "query">;

/**
 * Is this vault's ROOT closed to new folders/notes?
 *
 * "Freeze root" is a structural latch, not a permission: once a team has agreed
 * the top-level shape, nothing new lands beside it — by anyone, owners and
 * admins included. Making it role-scoped would defeat the point, because the
 * accidental root folder is nearly always created by someone who *does* have
 * permission. An owner/admin lifts the latch first, then creates.
 *
 * Only the root is affected. Everything nested keeps its normal ACL.
 *
 * Lives here rather than in `http/routes/registry.ts` (which re-exports it for
 * its existing importers) so `batch-ops` does not import a route module.
 */
export async function isRootFrozen(vaultId: string, db: Queryable = defaultPool): Promise<boolean> {
  const { rows } = await db.query<{ root_frozen: boolean }>(
    "SELECT root_frozen FROM vaults WHERE id = $1",
    [vaultId],
  );
  return rows[0]?.root_frozen === true;
}

/** Colors are a short id from the client's palette (`lib/appearance`), or null
 *  to clear. Anything else is ignored rather than stored. */
export function normalizeColor(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  if (typeof value !== "string" || value.length > 32) return undefined;
  return value;
}

/** Why a registration was refused. Mirrors `BulkErrorCode`'s registration half. */
export type RegisterCode =
  | "path_folder_mismatch"
  | "transient_file"
  | "no_write_access"
  | "note_limit_reached"
  | "root_frozen"
  | "not_readable"
  | "doc_id_conflict"
  | "note_deleted"
  | "rename_not_creator"
  | "account_read_only";

export interface FolderRow {
  id: string;
  parentId: string | null;
  name: string;
  path: string;
  color: string | null;
}

export interface NoteRow {
  id: string;
  folderId: string | null;
  title: string | null;
  relPath: string;
}

export interface FileRow {
  id: string;
  folderId: string | null;
  path: string;
}

/**
 * The result of registering one row.
 *
 * `created` vs `adopted` is the ONLY thing separating a 201 from a 200 on the
 * single-item routes, and it is also what tells a batch caller whether a
 * `registry` broadcast is owed — so it is reported rather than inferred from
 * whether the echoed path matches what was asked for.
 */
export type RegisterResult<Row> =
  /** `wrote` = this call changed the vault's STRUCTURE, so a `registry`
   *  broadcast is owed. True for every create, and for the one adopt that is
   *  really a move (a `files` row whose id turned up at another path). False for
   *  the ordinary adopts, which is why a repeat reconcile is silent. */
  | { status: "created"; row: Row; wrote: true }
  | { status: "adopted"; row: Row; wrote: boolean }
  | { status: "conflict"; code: "doc_id_conflict" | "note_deleted"; message: string; id: string }
  | { status: "error"; code: Exclude<RegisterCode, "doc_id_conflict" | "note_deleted">; message: string; limit?: number };

/** A registration that cannot collide on id across vaults. Folders have no
 *  doc_id namespace at all, and a `files` id that turns up elsewhere in THIS
 *  vault is a move, not a conflict — so neither route can answer `conflict`, and
 *  saying so in the type keeps the callers from writing a dead branch. */
export type StructResult<Row> = Exclude<RegisterResult<Row>, { status: "conflict" }>;

/** A file registration can also find its id taken by a note, or by another
 *  vault's file (one id is one thing everywhere: the permission check finds a
 *  doc by id alone). */
export type FileResult = StructResult<FileRow> | { status: "error"; code: "doc_id_conflict"; message: string };

const DOC_ID_TAKEN = {
  status: "error",
  code: "doc_id_conflict",
  message: "doc_id already belongs to another note or file",
} as const;

/** An id no item can have: `|` parts the pieces an item's text is sealed under. */
const unusableId = (id: string) => id.includes("|") || id.length > 200;
const ID_UNUSABLE = { ...DOC_ID_TAKEN, message: "doc_id can't be used" } as const;

/** The trigger of migration 107 (`refuse_shared_doc_id`) refusing an id the other table holds. */
export function isDocIdConflict(err: unknown): boolean {
  return /doc_id_conflict/.test((err as { message?: string } | null)?.message ?? "");
}

/**
 * Per-REQUEST memo for the two lookups every item in a batch repeats.
 *
 * Both answers are properties of the vault (or of one folder), not of the item,
 * and a 200-note batch would otherwise ask Postgres the same question 200 times.
 * Scoped to one request deliberately: a longer-lived cache would keep serving a
 * lifted frozen-root latch, or a just-granted share, for as long as it lived.
 *
 * A single-item route builds one of these too, so the two paths run the exact
 * same code with a cache of size one.
 */
export interface RegisterCtx {
  db: Queryable;
  vaultId: string;
  userId: string;
  rootFrozen(): Promise<boolean>;
  canCreateIn(folderId: string | null): Promise<boolean>;
  /**
   * The request's permission memo, shared with `canCreateIn`.
   *
   * `canCreateIn` is already memoised per FOLDER, which is what makes 200 notes
   * in one folder pay for it once. A 5,000-note vault spans ~300 folders and
   * paid ~7 queries for each — and 4 of those 7 (the member role, the vault
   * baseline, a folder's ancestor chain) are facts the whole request shares.
   * Memoising the resolver's inputs is the *only* thing this changes; the
   * per-folder verdict is still `canCreateIn`'s, computed the same way.
   */
  resolverCache: ResolverCache;
  /** Per-request path→row caches. See {@link RegisterCache}. */
  cache: RegisterCache;
  /**
   * May the caller adopt this EXISTING folder / note / file by its path?
   *
   * Folders: exactly when the folder listing (`listVisibleFolders`) shows it.
   * The two must agree: a folder the listing hides but a registration adopts is
   * the 2026-09-23 loop — the client maps it, the next pull prunes it, and it
   * re-registers ~3,900 folders every 10 s.
   *
   * Notes and files: refused only when an item-level Private hides the doc AND
   * the caller cannot read it — the case where the adopt named private items.
   * Deliberately narrower than "readable": a never-shared vault leaves an owner
   * unable to read a file (files carry no author), and re-registering their own
   * files must keep working there.
   *
   * Rows this request created are always adoptable. Every set is computed at
   * most once per request, and only when an adopt asks.
   */
  canSeeFolder(folderId: string): Promise<boolean>;
  canAdoptDoc(docId: string): Promise<boolean>;
  /** Record a row this request inserted (see above). */
  noteCreated(id: string): void;
}

/** Refusal for an adopt the caller cannot see. No id, no canonical path: the
 *  adopt used to answer with both, naming private folders to anyone who sent
 *  the right path. */
const NOT_READABLE = {
  status: "error" as const,
  code: "not_readable" as const,
  message: "Something already exists at this path that you do not have access to.",
};

/**
 * Per-request path→row lookup caches, written through by every insert.
 *
 * A registration batch asks the same three questions per item — "is there
 * already a note/file/folder at this path?" — and a 200-note batch asked
 * Postgres 200 times, serially, on ONE checked-out connection. The batch routes
 * PREFILL these with a single `vault_path_key(path) = ANY($1)` read per kind; every
 * lookup below then consults the map first and falls back to the single-row
 * query on a miss, so a single-item route behaves exactly as it always did with
 * a cache of size one.
 *
 * Two rules keep this honest:
 *  · an entry is WRITTEN THROUGH on every insert/adopt/move, so `a/b/c` finds
 *    the `a/b` its own batch created three items earlier — the same in-request
 *    ordering the folder route's depth sort already relied on;
 *  · the 23505 race fallbacks read PAST the cache (`fresh`), because the whole
 *    point there is that another connection won and the cache cannot know it.
 */
export interface RegisterCache {
  folders: Map<string, FolderRow | null>;
  notes: Map<string, NoteRow | null>;
  files: Map<string, FileRow | null>;
}

export function createRegisterCache(): RegisterCache {
  return { folders: new Map(), notes: new Map(), files: new Map() };
}

/** Cache key: paths are matched case-insensitively and NFC-normalized
 *  everywhere (the `vault_path_key(path)` unique indexes, m043), so the key
 *  has to be too. The same function as `tree-ops`' so the two cannot drift. */
const pathKey = treePathKey;

export function registerCtx(
  vaultId: string,
  userId: string,
  db: Queryable = defaultPool,
  opts: { resolverCache?: ResolverCache; cache?: RegisterCache } = {},
): RegisterCtx {
  let frozen: Promise<boolean> | null = null;
  const creates = new Map<string, Promise<boolean>>();
  const resolverCache = opts.resolverCache ?? createResolverCache();
  const cache = opts.cache ?? createRegisterCache();
  let visibleFolders: Promise<Set<string>> | null = null;
  let readableDocs: Promise<Set<string>> | null = null;
  let wholeVault: Promise<boolean> | null = null;
  const createdHere = new Set<string>();
  return {
    db,
    vaultId,
    userId,
    resolverCache,
    cache,
    rootFrozen() {
      frozen ??= isRootFrozen(vaultId, db);
      return frozen;
    },
    canCreateIn(folderId) {
      const key = folderId ?? "";
      let hit = creates.get(key);
      if (!hit) {
        hit = canCreateIn(userId, vaultId, folderId, db, resolverCache);
        creates.set(key, hit);
      }
      return hit;
    },
    async canSeeFolder(folderId) {
      if (createdHere.has(folderId)) return true;
      visibleFolders ??= listVisibleFolders(userId, vaultId, db).then(
        (rows) => new Set(rows.map((f) => f.id)),
      );
      return (await visibleFolders).has(folderId);
    },
    async canAdoptDoc(docId) {
      if (createdHere.has(docId)) return true;
      // Whoever reads EVERY doc may adopt any of them without the per-doc walk:
      // the overwhelmingly common case, and this runs on every re-registration
      // pass. Anyone else is judged on the readable set itself. The shortcut
      // used to treat a doc as readable unless a per-user or team No access row
      // hid it, which missed everything hidden without one: a group's No
      // access, and every doc nobody shared in an "Only what's shared" vault.
      // Their adopt answered with the hidden note's id and title (2026-11-28).
      wholeVault ??= readsWholeVault(db, userId, vaultId);
      if (await wholeVault) return true;
      readableDocs ??= listReadableDocsInVault(userId, vaultId, db);
      return (await readableDocs).has(docId);
    },
    noteCreated(id) {
      createdHere.add(id);
    },
  };
}

// ── folders ────────────────────────────────────────────────────────────────

const FOLDER_COLS = "id, parent_id, name, path, color";

function toFolder(r: {
  id: string;
  parent_id: string | null;
  name: string;
  path: string;
  color: string | null;
}): FolderRow {
  return { id: r.id, parentId: r.parent_id, name: r.name, path: r.path, color: r.color };
}

async function folderByPath(
  ctx: RegisterCtx,
  path: string,
  /** Read past the cache. Only the 23505 race fallback wants this: the whole
   *  point there is that another connection won and the cache cannot know it. */
  fresh = false,
): Promise<FolderRow | null> {
  const key = pathKey(path);
  if (!fresh) {
    const hit = ctx.cache.folders.get(key);
    if (hit !== undefined) return hit;
  }
  // Ordered by age so a pre-index duplicate pair resolves to the SAME winner on
  // every device, not to whichever row the planner returned first.
  const { rows } = await ctx.db.query<{
    id: string;
    parent_id: string | null;
    name: string;
    path: string;
    color: string | null;
  }>(
    `SELECT ${FOLDER_COLS} FROM folders
      WHERE vault_id = $1 AND vault_path_key(path) = vault_path_key($2)
      ORDER BY created_at ASC, id ASC LIMIT 1`,
    [ctx.vaultId, path],
  );
  const row = rows[0] ? toFolder(rows[0]) : null;
  ctx.cache.folders.set(key, row);
  return row;
}

/**
 * Prefill the folder cache for every path in `paths` (and, for a note/file
 * batch, every parent DIRECTORY it names) with ONE `vault_path_key(path) = ANY($1)`
 * read.
 *
 * A miss is cached as `null` too — that is the whole saving, since "no folder at
 * this path" is the answer for every parent a folder batch is about to create.
 * It stays correct because every create writes through (see `registerFolder`).
 */
export async function prefetchFolders(ctx: RegisterCtx, paths: string[]): Promise<void> {
  const wanted = [...new Set(paths.filter((p) => p !== "").map(pathKey))].filter(
    (k) => !ctx.cache.folders.has(k),
  );
  if (wanted.length === 0) return;
  const { rows } = await ctx.db.query<{
    id: string;
    parent_id: string | null;
    name: string;
    path: string;
    color: string | null;
  }>(
    `SELECT DISTINCT ON (vault_path_key(path)) ${FOLDER_COLS} FROM folders
      WHERE vault_id = $1 AND vault_path_key(path) = ANY(ARRAY(SELECT vault_path_key(k) FROM unnest($2::text[]) k))
      ORDER BY vault_path_key(path), created_at ASC, id ASC`,
    [ctx.vaultId, wanted],
  );
  for (const k of wanted) ctx.cache.folders.set(k, null);
  for (const r of rows) ctx.cache.folders.set(pathKey(r.path), toFolder(r));
}

/** {@link FolderByPath} backed by the request cache, for `resolveParentFolder`
 *  / `resolveFolderParent`. Shape-adapts to `tree-ops`' FolderRow; `vault_id` is
 *  the ctx's by construction (every cached row was read `WHERE vault_id = $1`). */
function cachedFolderLookup(ctx: RegisterCtx): FolderByPath {
  return async (_db, _vaultId, path) => {
    const row = await folderByPath(ctx, path);
    return row
      ? { id: row.id, vault_id: ctx.vaultId, path: row.path, parent_id: row.parentId }
      : null;
  };
}

export interface FolderInput {
  path: string;
  name: string;
  parentId?: string | null;
  color?: unknown;
  sort?: number;
}

/** A folder that passed every check and only has to be written. */
interface FolderInsertPlan {
  id: string;
  parentId: string | null;
  name: string;
  storedPath: string;
  sort: number;
  color: string | null;
}

/**
 * Everything that decides about one new folder, in the order the incidents in
 * this file are about: adopt → parent from the path → write gate → frozen root.
 * Answers the item, or what is left to write.
 */
async function planFolder(
  ctx: RegisterCtx,
  input: FolderInput,
): Promise<{ result: StructResult<FolderRow> } | { plan: FolderInsertPlan }> {
  // A given path maps to one folder per vault — adopt an existing row rather
  // than duplicating it (reconcile and on-demand create can race). Matched
  // case-insensitively and echoed CANONICAL: a Mac and a Windows box see one
  // directory where Postgres would store two rows, and the desktop that then
  // maps its file to the twin's doc_id is the 2026-09-04 ping-pong.
  const existing = await folderByPath(ctx, input.path);
  if (existing) {
    if (!(await ctx.canSeeFolder(existing.id))) return { result: NOT_READABLE };
    return { result: { status: "adopted", row: existing, wrote: false } };
  }

  // `path` is authoritative; `parentId` must be the folder at its dirname (or is
  // resolved from it when absent). `storedPath` is `path` rewritten onto the
  // parent's own spelling, so a subtree never mixes cases across levels.
  let resolvedParent: string | null;
  let storedPath: string;
  try {
    const loc = await resolveFolderParent(
      ctx.db,
      ctx.vaultId,
      input.path,
      input.parentId ?? null,
      cachedFolderLookup(ctx),
    );
    resolvedParent = loc.folderId;
    storedPath = loc.relPath;
  } catch (err) {
    if (err instanceof TreeOpError) {
      logMismatch("folder", ctx.vaultId, input.path, err.message);
      return { result: { status: "error", code: "path_folder_mismatch", message: err.message } };
    }
    throw err;
  }

  // Write permission on the RESOLVED parent, not bare membership: a lock, a
  // `view` grant or the vault-wide Read-only posture has to stop new folders
  // landing. After the adopt path, so re-registering keeps working.
  if (!(await ctx.canCreateIn(resolvedParent))) {
    return {
      result: {
        status: "error",
        code: "no_write_access",
        message: "You do not have permission to create a folder here.",
      },
    };
  }

  // Frozen root: only NEW root folders are refused, judged on the RESOLVED
  // parent so a nested path with no parentId is not mistaken for a root create.
  if (resolvedParent === null && (await ctx.rootFrozen())) {
    return {
      result: {
        status: "error",
        code: "root_frozen",
        message: "This vault's root is frozen. Create this inside a folder instead.",
      },
    };
  }

  return {
    plan: {
      id: randomUUID(),
      parentId: resolvedParent,
      name: input.name,
      storedPath,
      sort: input.sort ?? 0,
      color: normalizeColor(input.color) ?? null,
    },
  };
}

/** Write planned folders in ONE statement (all of them or none), and remember
 *  each one for the items that follow. */
async function insertFolders(ctx: RegisterCtx, plans: FolderInsertPlan[]): Promise<FolderRow[]> {
  const { rows: inserted } = await ctx.db.query<{ id: string; created_by: string | null; created_at: Date }>(
    `INSERT INTO folders (id, vault_id, parent_id, name, path, sort, created_by, color)
     SELECT r.id, $2, r.parent_id, r.name, r.path, r.sort, $7, r.color
       FROM unnest($1::text[], $3::text[], $4::text[], $5::text[], $6::int[], $8::text[])
            AS r(id, parent_id, name, path, sort, color)
     RETURNING id, created_by, created_at`,
    [
      plans.map((p) => p.id),
      ctx.vaultId,
      plans.map((p) => p.parentId),
      plans.map((p) => itemName(p.name)),
      plans.map((p) => p.storedPath),
      plans.map((p) => p.sort),
      ctx.userId,
      plans.map((p) => p.color),
    ],
  );
  const stored = new Map(inserted.map((r) => [r.id, r]));
  return plans.map((p) => {
    // The stored row, as `canEditFolder` would SELECT it, for a child of this
    // folder later in the same batch (a no-op unless the batch preloaded).
    const saved = stored.get(p.id);
    if (saved) {
      ctx.resolverCache.seedFolder({
        id: p.id,
        parentId: p.parentId,
        vaultId: ctx.vaultId,
        createdBy: saved.created_by,
        createdAt: saved.created_at,
      });
    }
    const row = { id: p.id, parentId: p.parentId, name: p.name, path: p.storedPath, color: p.color };
    ctx.noteCreated(p.id);
    // Write through: the next item in this very batch resolves `a/b/c` against
    // the `a/b` we just inserted, which is what the depth order assumes.
    ctx.cache.folders.set(pathKey(p.storedPath), row);
    return row;
  });
}

export async function registerFolder(
  ctx: RegisterCtx,
  input: FolderInput,
): Promise<StructResult<FolderRow>> {
  const planned = await planFolder(ctx, input);
  if ("result" in planned) return planned.result;
  try {
    const [row] = await insertFolders(ctx, [planned.plan]);
    return { status: "created", wrote: true, row };
  } catch (err) {
    // Lost the race against another device registering the same path
    // (`folders_vault_path_uq` m022 / `folders_vault_path_ci_uq` m023). Adopt
    // the winner — before those indexes this race produced 2–5 rows per path
    // and split a folder's notes across them.
    if ((err as { code?: string }).code === "23505") {
      const winner = await folderByPath(ctx, planned.plan.storedPath, true);
      if (winner) {
        if (!(await ctx.canSeeFolder(winner.id))) return NOT_READABLE;
        return { status: "adopted", row: winner, wrote: false };
      }
    }
    throw err;
  }
}

/** One folder's answer in a batch: its own result, or what went wrong with it. */
export type FolderOutcome = StructResult<FolderRow> | { status: "threw"; error: unknown };

/**
 * Many folders of ONE depth, whose parents are all stored already: the same
 * answers {@link registerFolder} gives one by one, with one statement for the
 * new rows. Written one at a time, a large tree held every note behind it
 * waiting for as many round trips to the database as it has folders.
 *
 * An item naming a path planned earlier in the list is asked again after the
 * write, so it adopts that folder. A statement that fails (another device won
 * one of the paths, one bad name) stored nothing: every row then goes by itself,
 * where only the one that fails is refused.
 */
export async function registerFolderLevel(ctx: RegisterCtx, inputs: FolderInput[]): Promise<FolderOutcome[]> {
  const out = new Array<FolderOutcome>(inputs.length);
  const alone = async (index: number): Promise<void> => {
    try {
      out[index] = await registerFolder(ctx, inputs[index]);
    } catch (error) {
      out[index] = { status: "threw", error };
    }
  };
  const plans: Array<{ index: number; plan: FolderInsertPlan }> = [];
  const planned = new Set<string>();
  const repeats: number[] = [];
  for (let index = 0; index < inputs.length; index++) {
    const key = pathKey(inputs[index].path);
    if (planned.has(key)) {
      repeats.push(index);
      continue;
    }
    try {
      const answer = await planFolder(ctx, inputs[index]);
      if ("result" in answer) {
        out[index] = answer.result;
        continue;
      }
      planned.add(key).add(pathKey(answer.plan.storedPath));
      plans.push({ index, plan: answer.plan });
    } catch (error) {
      out[index] = { status: "threw", error };
    }
  }
  if (plans.length > 0) {
    try {
      const rows = await insertFolders(ctx, plans.map((p) => p.plan));
      plans.forEach((p, i) => (out[p.index] = { status: "created", wrote: true, row: rows[i] }));
    } catch {
      for (const p of plans) await alone(p.index);
    }
  }
  for (const index of repeats) await alone(index);
  return out;
}

// ── notes ──────────────────────────────────────────────────────────────────

function toNote(r: {
  id: string;
  folder_id: string | null;
  title: string | null;
  rel_path: string;
}): NoteRow {
  return { id: r.id, folderId: r.folder_id, title: r.title, relPath: r.rel_path };
}

async function liveNoteByPath(
  ctx: RegisterCtx,
  relPath: string,
  fresh = false,
): Promise<NoteRow | null> {
  const key = pathKey(relPath);
  if (!fresh) {
    const hit = ctx.cache.notes.get(key);
    if (hit !== undefined) return hit;
  }
  const { rows } = await ctx.db.query<{
    id: string;
    folder_id: string | null;
    title: string | null;
    rel_path: string;
  }>(
    `SELECT id, folder_id, title, rel_path FROM notes
      WHERE vault_id = $1 AND vault_path_key(rel_path) = vault_path_key($2) AND deleted_at IS NULL
      ORDER BY created_at ASC, id ASC LIMIT 1`,
    [ctx.vaultId, relPath],
  );
  const row = rows[0] ? toNote(rows[0]) : null;
  ctx.cache.notes.set(key, row);
  return row;
}

/** One `vault_path_key(rel_path) = ANY($1)` read for a whole note batch's adopt probes,
 *  plus one for the parent folders their paths name. See {@link RegisterCache}. */
export async function prefetchNotes(ctx: RegisterCtx, relPaths: string[]): Promise<void> {
  const wanted = [...new Set(relPaths.filter((p) => p !== "").map(pathKey))].filter(
    (k) => !ctx.cache.notes.has(k),
  );
  if (wanted.length > 0) {
    const { rows } = await ctx.db.query<{
      id: string;
      folder_id: string | null;
      title: string | null;
      rel_path: string;
    }>(
      `SELECT DISTINCT ON (vault_path_key(rel_path)) id, folder_id, title, rel_path FROM notes
        WHERE vault_id = $1 AND vault_path_key(rel_path) = ANY(ARRAY(SELECT vault_path_key(k) FROM unnest($2::text[]) k)) AND deleted_at IS NULL
        ORDER BY vault_path_key(rel_path), created_at ASC, id ASC`,
      [ctx.vaultId, wanted],
    );
    for (const k of wanted) ctx.cache.notes.set(k, null);
    for (const r of rows) ctx.cache.notes.set(pathKey(r.rel_path), toNote(r));
  }
  await prefetchFolders(ctx, relPaths.map(dirname));
}

/**
 * Load what the create gate reads for every parent folder of `paths` at once
 * (`ResolverCache.preloadFolders`). Asked folder by folder, a batch spread over
 * many folders held its vault's registration turn for one round of reads per
 * folder. The verdict stays `canCreateIn`'s own. Call it after the folder cache
 * is filled; a parent it doesn't hold is resolved live, as before.
 */
export async function preloadParents(ctx: RegisterCtx, paths: string[]): Promise<void> {
  const ids = new Set<string>();
  for (const p of paths) {
    const parent = ctx.cache.folders.get(pathKey(dirname(p)));
    if (parent) ids.add(parent.id);
  }
  if (ids.size > 0) await ctx.resolverCache.preloadFolders(ctx.db, ctx.vaultId, [...ids]);
}

export interface NoteInput {
  relPath: string;
  docId?: string;
  folderId?: string | null;
  title?: string | null;
  color?: unknown;
}

/** One note's planned INSERT, once adopt / resolve / gate / latch have all
 *  passed. Held back so a whole batch's rows go in one statement. */
interface NoteInsertPlan {
  index: number;
  id: string;
  folderId: string | null;
  title: string | null;
  storedRelPath: string;
  color: string | null;
}

/**
 * Register a batch of notes — and, with one item, the single-item route.
 *
 * `registerNote` IS this function with a list of one, which is what makes the
 * batch and the single route incapable of drifting (`bulk-registry-batch.test.ts`
 * "a batch and N single calls produce identical rows and identical codes").
 *
 * The SEQUENCE is unchanged and per item, in the order every incident report in
 * this file is about: **adopt-by-path (case-insensitive, canonical echo) →
 * resolve the parent from the path → the write gate → the frozen-root latch →
 * insert**. What moved is only WHERE the questions are asked:
 *
 *  · the adopt probe and the parent lookup are answered from the request cache,
 *    prefilled by ONE `vault_path_key(path) = ANY($1)` read each (`prefetchNotes`);
 *  · the inserts are ONE `INSERT … SELECT FROM unnest(…) ON CONFLICT (id) DO
 *    NOTHING RETURNING id` (measured 2.1× faster than a multi-row VALUES at
 *    1,000 rows, and unlike COPY it keeps `ON CONFLICT`, which is what makes a
 *    retried batch safe);
 *  · the `DO NOTHING` discrimination — "already yours" vs "belongs to another
 *    vault" — is one `= ANY` read instead of one probe per row.
 *
 * Three properties are load-bearing and deliberately preserved:
 *  · **No transaction.** A 23505 on `notes_live_path_ci_uq` aborts the whole
 *    multi-row statement, so the fallback re-runs the planned rows ONE AT A TIME
 *    with each row's own 23505 → adopt-the-winner branch. A transaction here
 *    would take the other 199 items down with the one that raced.
 *  · **Intra-batch identity.** A planned row is written into the path cache
 *    immediately, and its id into `known`, so a second item naming the same path
 *    adopts it and the frozen-root latch sees it — exactly what the sequential
 *    version saw, because its insert had already committed.
 *  · **`rel_path`/`folder_id` agree**: the stored path is the parent's own
 *    spelling, from `resolveParentFolder`, unchanged.
 */
export async function registerNotes(
  ctx: RegisterCtx,
  inputs: NoteInput[],
): Promise<Array<RegisterResult<NoteRow>>> {
  return withNoteQuota(ctx.vaultId, ctx.db, (db, remaining, cap) => {
    // Permission reads must use the pinned session too; otherwise requests
    // waiting on this lock could exhaust the pool while its holder needs a slot.
    const locked = registerCtx(ctx.vaultId, ctx.userId, db, {
      resolverCache: ctx.resolverCache,
      cache: { ...ctx.cache, notes: new Map() },
    });
    return registerNotesWithinQuota(locked, inputs, remaining, cap);
  });
}
async function registerNotesWithinQuota(ctx: RegisterCtx, inputs: NoteInput[], remaining: number | null, cap?: number): Promise<Array<RegisterResult<NoteRow>>> {
  const results = new Array<RegisterResult<NoteRow> | undefined>(inputs.length);
  /** Rows planned here, not inserted yet, and the items that adopted one. */
  const plannedAt = new Map<NoteRow, number>();
  const followsPlan: Array<[number, number]> = [];
  const plans: NoteInsertPlan[] = [];
  // Ids this batch has already claimed. Seeds the frozen-root latch's existence
  // check, because the sequential version's earlier insert had already landed.
  const known = new Set<string>();

  await prefetchNotes(ctx, inputs.map((i) => i.relPath));
  // Only the folders something new goes into: an adopted note asks no create gate.
  await preloadParents(
    ctx,
    inputs.map((i) => i.relPath).filter((p) => p !== "" && !ctx.cache.notes.get(pathKey(p))),
  );

  // The frozen-root latch asks "does a row with this id already exist?" for
  // root-bound items only. One `= ANY` read for the batch instead of one probe
  // per item; nothing else about the latch changes.
  let existingIds: Set<string> | null = null;
  const probeIds = async (ids: string[]): Promise<Set<string>> => {
    if (ids.length === 0) return new Set();
    const { rows } = await ctx.db.query<{ id: string }>(
      "SELECT id FROM notes WHERE id = ANY($1::text[])",
      [ids],
    );
    return new Set(rows.map((r) => r.id));
  };

  const alreadyRegistered = remaining === null ? new Set<string>() : await probeIds(inputs.flatMap(i => i.docId ? [i.docId] : []));
  for (let index = 0; index < inputs.length; index++) {
    const input = inputs[index];
    // Client may supply a stable doc_id (generated locally); else we mint one.
    const id = typeof input.docId === "string" && input.docId ? input.docId : randomUUID();
    if (unusableId(id)) {
      results[index] = { status: "conflict", code: "doc_id_conflict", message: ID_UNUSABLE.message, id };
      continue;
    }

    // A live note already at this path IS this note — return it so the caller
    // adopts its doc_id. Registering the same path under a DIFFERENT id used to
    // create a second live row, forking the note's identity: two devices then map
    // one file to two docs, and every external write bounces between them,
    // duplicating the content each cycle (2026-08-25 runaway daily notes).
    // Case-insensitive, because a case-variant of a live path is the SAME FILE on
    // macOS and Windows (2026-09-04 BenAI OS runaway) — `notes_live_path_uq` (m021)
    // could not see that: a case-only difference satisfies an exact-path index.
    const byPath = await liveNoteByPath(ctx, input.relPath);
    if (byPath) {
      results[index] = (await ctx.canAdoptDoc(byPath.id))
        ? { status: "adopted", row: byPath, wrote: false }
        : NOT_READABLE;
      const planned = plannedAt.get(byPath);
      if (planned !== undefined) followsPlan.push([index, planned]);
      continue;
    }

    // `relPath` is authoritative; `folderId` must be the folder at its dirname (or
    // is resolved from it). A desktop whose folder map missed a parent otherwise
    // writes a row every client renders in one place and every ACL walk reads in
    // another (2026-08-27 phantom-root-folder).
    let resolvedFolder: string | null;
    let storedRelPath: string;
    try {
      const loc = await resolveParentFolder(
        ctx.db,
        ctx.vaultId,
        input.relPath,
        input.folderId ?? null,
        cachedFolderLookup(ctx),
      );
      resolvedFolder = loc.folderId;
      storedRelPath = loc.relPath;
    } catch (err) {
      if (err instanceof TreeOpError) {
        logMismatch("note", ctx.vaultId, input.relPath, err.message);
        results[index] = { status: "error", code: "path_folder_mismatch", message: err.message };
        continue;
      }
      throw err;
    }

    // Write permission on the RESOLVED folder, not bare membership — the same gate
    // MCP's `create_note` applies. Without it a user who is read-only on every
    // note in a folder could still fill it with new ones.
    if (!(await ctx.canCreateIn(resolvedFolder))) {
      results[index] = {
        status: "error",
        code: "no_write_access",
        message: "You do not have permission to create a note here.",
      };
      continue;
    }

    // Frozen root: refuse only notes that do not exist yet. Re-registering a root
    // note that predates the latch (a second device, a repeat reconcile) has to
    // keep working, or freezing the root would break sync for the very notes the
    // team froze it to protect.
    if (resolvedFolder === null && (await ctx.rootFrozen())) {
      existingIds ??= await probeIds(
        inputs
          .map((i) => (typeof i.docId === "string" && i.docId ? i.docId : null))
          .filter((d): d is string => !!d),
      );
      if (!existingIds.has(id) && !known.has(id)) {
        results[index] = {
          status: "error",
          code: "root_frozen",
          message: "This vault's root is frozen. Create this inside a folder instead.",
        };
        continue;
      }
    }

    if (remaining !== null && !alreadyRegistered.has(id) && !known.has(id)) {
      if (remaining <= 0) {
        results[index] = { status: "error", code: "note_limit_reached", message: noteLimitMessage(cap), limit: cap };
        continue;
      }
      remaining--;
    }
    plans.push({
      index,
      id,
      folderId: resolvedFolder,
      title: typeof input.title === "string" ? itemName(pgText(input.title)) : null,
      storedRelPath,
      color: normalizeColor(input.color) ?? null,
    });
    known.add(id);
    // Write through, so a second item in the SAME batch naming this path (or a
    // case-variant of it) adopts this row instead of racing it to a 23505.
    const row: NoteRow = {
      id,
      folderId: resolvedFolder,
      title: typeof input.title === "string" ? itemName(pgText(input.title)) : null,
      relPath: storedRelPath,
    };
    ctx.cache.notes.set(pathKey(storedRelPath), row);
    plannedAt.set(row, index);
  }

  if (plans.length > 0) await applyNoteInserts(ctx, plans, results);
  // An item that adopted a row planned in this same call gets that row's real
  // answer: refused, or another note that was there first.
  for (const [index, planned] of followsPlan) {
    const first = results[planned];
    if (!first) continue;
    results[index] = "row" in first ? { status: "adopted", row: first.row, wrote: false } : first;
  }

  return results.map((r, i) => {
    if (r) return r;
    // Unreachable: every index is filled by the loop above or by the insert
    // apply. Kept as a total function rather than a `!`.
    const p = inputs[i];
    return { status: "error", code: "path_folder_mismatch", message: `unresolved: ${p.relPath}` };
  });
}

/**
 * Insert the planned rows and discriminate what `ON CONFLICT (id) DO NOTHING`
 * declined to write. One statement for the batch; a 23505 on the PATH index
 * aborts it, so that case replays the plans one at a time with each row's own
 * adopt-the-winner fallback — the sequential behaviour, verbatim.
 */
async function applyNoteInserts(
  ctx: RegisterCtx,
  plans: NoteInsertPlan[],
  results: Array<RegisterResult<NoteRow> | undefined>,
): Promise<void> {
  // An id repeated inside one batch: only the first row is offered to Postgres,
  // and the rest fall through the "not inserted" branch below exactly as they
  // did when each was its own statement against an already-committed row.
  const seen = new Set<string>();
  let firsts = plans.filter((p) => (seen.has(p.id) ? false : (seen.add(p.id), true)));

  // One id is one thing: an id a `files` row holds (in any vault) is refused.
  // The permission check finds a doc by id alone, so a note made with the id of
  // a file it could not read used to make its creator the judge of that file.
  if (firsts.length > 0) {
    const { rows: fileIds } = await ctx.db.query<{ id: string }>(
      "SELECT id FROM files WHERE id = ANY($1::text[])",
      [firsts.map((p) => p.id)],
    );
    if (fileIds.length > 0) {
      const taken = new Set(fileIds.map((r) => r.id));
      for (const p of plans) {
        if (taken.has(p.id) && results[p.index] === undefined) {
          results[p.index] = {
            status: "conflict",
            code: "doc_id_conflict",
            message: "doc_id already belongs to a file",
            id: p.id,
          };
        }
      }
      firsts = firsts.filter((p) => !taken.has(p.id));
    }
  }

  const inserted = new Set<string>();
  try {
    // RETURNING tells us whether the row is actually ours. `DO NOTHING` alone is
    // silent about *why* nothing happened, and answering "created" regardless told
    // the client "doc `id` now belongs to `vaultId`" even when that id was already
    // a note in a DIFFERENT vault — after which /api/sync-token 403s forever.
    const { rows } = await ctx.db.query<{ id: string }>(
      `INSERT INTO notes (id, vault_id, folder_id, title, rel_path, doc_id, created_by, color)
       SELECT p.id, $2, p.folder_id, p.title, p.rel_path, p.id, $3, p.color
         FROM unnest($1::text[], $4::text[], $5::text[], $6::text[], $7::text[])
              AS p(id, folder_id, title, rel_path, color)
       ON CONFLICT (id) DO NOTHING
       RETURNING id`,
      [
        firsts.map((p) => p.id),
        ctx.vaultId,
        ctx.userId,
        firsts.map((p) => p.folderId),
        firsts.map((p) => p.title),
        firsts.map((p) => p.storedRelPath),
        firsts.map((p) => p.color),
      ],
    );
    for (const r of rows) {
      inserted.add(r.id);
      ctx.noteCreated(r.id);
    }
  } catch (err) {
    // Lost the race against a concurrent register of the same path
    // (`notes_live_path_uq` m021, or `notes_live_path_ci_uq` m023 for a
    // case-variant), which aborts the WHOLE multi-row statement. Replay one at a
    // time so the winner is adopted per row, canonical and all.
    if ((err as { code?: string }).code !== "23505" && !isDocIdConflict(err)) throw err;
    for (const p of firsts) {
      try {
        const one = await ctx.db.query(
          `INSERT INTO notes (id, vault_id, folder_id, title, rel_path, doc_id, created_by, color)
           VALUES ($1, $2, $3, $4, $5, $1, $6, $7)
           ON CONFLICT (id) DO NOTHING
           RETURNING id`,
          [p.id, ctx.vaultId, p.folderId, p.title, p.storedRelPath, ctx.userId, p.color],
        );
        if ((one.rowCount ?? 0) > 0) {
          inserted.add(p.id);
          ctx.noteCreated(p.id);
        }
      } catch (rowErr) {
        if (isDocIdConflict(rowErr)) {
          results[p.index] = {
            status: "conflict",
            code: "doc_id_conflict",
            message: "doc_id already belongs to a file",
            id: p.id,
          };
          continue;
        }
        if ((rowErr as { code?: string }).code !== "23505") throw rowErr;
        const winner = await liveNoteByPath(ctx, p.storedRelPath, true);
        if (winner) {
          results[p.index] = (await ctx.canAdoptDoc(winner.id))
            ? { status: "adopted", row: winner, wrote: false }
            : NOT_READABLE;
          ctx.cache.notes.set(pathKey(winner.relPath), winner);
          continue;
        }
        throw rowErr;
      }
    }
  }

  // Keyed by PLAN, not by id. A batch that names the same doc_id twice inserts
  // it once; the SECOND plan must take the "already exists" branch below and
  // adopt the row's canonical path, exactly as it did when the first plan's
  // insert had already committed.
  const insertedPlans = new Set<number>();
  for (const p of firsts) if (inserted.has(p.id)) insertedPlans.add(p.index);

  const undecided = plans.filter(
    (p) => results[p.index] === undefined && !insertedPlans.has(p.index),
  );
  const existing = new Map<
    string,
    {
      vault_id: string;
      rel_path: string;
      folder_id: string | null;
      title: string | null;
      deleted: boolean;
    }
  >();
  if (undecided.length > 0) {
    const { rows } = await ctx.db.query<{
      id: string;
      vault_id: string;
      rel_path: string;
      folder_id: string | null;
      title: string | null;
      deleted: boolean;
    }>(
      `SELECT id, vault_id, rel_path, folder_id, title, (deleted_at IS NOT NULL) AS deleted
         FROM notes WHERE id = ANY($1::text[])`,
      [[...new Set(undecided.map((p) => p.id))]],
    );
    for (const r of rows) existing.set(r.id, r);
  }

  for (const p of plans) {
    if (results[p.index] !== undefined) continue;
    const created: NoteRow = {
      id: p.id,
      folderId: p.folderId,
      title: p.title,
      relPath: p.storedRelPath,
    };
    if (insertedPlans.has(p.index)) {
      results[p.index] = { status: "created", wrote: true, row: created };
      continue;
    }
    const row = existing.get(p.id);
    // A note the caller cannot read answers exactly like one of another vault:
    // the adopt below names where the note lives, which is not theirs to know.
    if (row && (row.vault_id !== ctx.vaultId || (!row.deleted && !(await ctx.canAdoptDoc(p.id))))) {
      results[p.index] = {
        status: "conflict",
        code: "doc_id_conflict",
        message: "doc_id already belongs to another vault",
        id: p.id,
      };
      continue;
    }
    // The id names a note in THIS vault that has been soft-deleted. `DO NOTHING`
    // left `deleted_at` set, so answering "created" (as this used to) told the
    // client a dead row was live: it mapped the file, queued a content upload
    // whose token mint 404s, and — because "created" owes a `registry` broadcast
    // — made every member of the vault re-pull its full lists, every pass, for
    // as long as the refusing device kept its local copy (prod 2026-09-23).
    // Resurrecting a note a teammate deleted is not something a background
    // reconcile may do, so it is refused by name and writes nothing.
    if (row && row.deleted) {
      results[p.index] = {
        status: "conflict",
        code: "note_deleted",
        message: "this note was deleted on the server",
        id: p.id,
      };
      continue;
    }
    // Re-registering the same note in the same vault is the ordinary adopt path
    // — still a success. But `DO NOTHING` wrote nothing, so answering with the
    // REQUESTED path told the client "this note now lives at `relPath`" about a
    // move that never happened; it then mapped its file to a path the server
    // disagrees with and re-sent it on every reconcile. Echo the row's canonical
    // path/folder instead. Moving a note is `PATCH /api/notes/:id`.
    if (row && row.rel_path !== p.storedRelPath) {
      const adopted: NoteRow = {
        id: p.id,
        folderId: row.folder_id,
        title: row.title,
        relPath: row.rel_path,
      };
      ctx.cache.notes.set(pathKey(row.rel_path), adopted);
      results[p.index] = { status: "adopted", wrote: false, row: adopted };
      continue;
    }
    results[p.index] = { status: "created", wrote: true, row: created };
  }
}

/** One note — {@link registerNotes} with a list of one, so the single-item route
 *  and the batch route are literally the same code. */
export async function registerNote(
  ctx: RegisterCtx,
  input: NoteInput,
): Promise<RegisterResult<NoteRow>> {
  return (await registerNotes(ctx, [input]))[0];
}

// ── files (tree binaries) ──────────────────────────────────────────────────

async function fileByPath(
  ctx: RegisterCtx,
  path: string,
  /** Read past the cache — the 23505 race fallback, like {@link folderByPath}. */
  fresh = false,
): Promise<FileRow | null> {
  const key = pathKey(path);
  if (!fresh) {
    const hit = ctx.cache.files.get(key);
    if (hit !== undefined) return hit;
  }
  const { rows } = await ctx.db.query<{ id: string; folder_id: string | null; path: string }>(
    "SELECT id, folder_id, path FROM files WHERE vault_id = $1 AND vault_path_key(path) = vault_path_key($2) ORDER BY id ASC LIMIT 1",
    [ctx.vaultId, path],
  );
  const r = rows[0];
  const row = r ? { id: r.id, folderId: r.folder_id, path: r.path } : null;
  ctx.cache.files.set(key, row);
  return row;
}

/** One `vault_path_key(path) = ANY($1)` read for a whole file batch's adopt probes, plus
 *  one for the parent folders their paths name. See {@link RegisterCache}. */
export async function prefetchFiles(ctx: RegisterCtx, paths: string[]): Promise<void> {
  const wanted = [...new Set(paths.filter((p) => p !== "").map(pathKey))].filter(
    (k) => !ctx.cache.files.has(k),
  );
  if (wanted.length > 0) {
    const { rows } = await ctx.db.query<{ id: string; folder_id: string | null; path: string }>(
      `SELECT DISTINCT ON (vault_path_key(path)) id, folder_id, path FROM files
        WHERE vault_id = $1 AND vault_path_key(path) = ANY(ARRAY(SELECT vault_path_key(k) FROM unnest($2::text[]) k))
        ORDER BY vault_path_key(path), id ASC`,
      [ctx.vaultId, wanted],
    );
    for (const k of wanted) ctx.cache.files.set(k, null);
    for (const r of rows) {
      ctx.cache.files.set(pathKey(r.path), { id: r.id, folderId: r.folder_id, path: r.path });
    }
  }
  await prefetchFolders(ctx, paths.map(dirname));
}

export interface FileInput {
  path: string;
  docId?: string;
  folderId?: string | null;
}

/**
 * A `files` write lost a same-path race (23505 on `files_vault_path_ci_uq`):
 * answer with the winner, the way the folder insert does. `null` when the error
 * is anything else, or the winner is already gone again (the caller rethrows).
 */
async function adoptPathRace(
  ctx: RegisterCtx,
  err: unknown,
  path: string,
): Promise<StructResult<FileRow> | null> {
  if ((err as { code?: string })?.code !== "23505") return null;
  const winner = await fileByPath(ctx, path, true);
  if (!winner) return null;
  ctx.cache.files.set(pathKey(winner.path), winner);
  if (!(await ctx.canAdoptDoc(winner.id))) return NOT_READABLE;
  return { status: "adopted", row: winner, wrote: false };
}

export async function registerFile(
  ctx: RegisterCtx,
  input: FileInput,
): Promise<FileResult> {
  const id = typeof input.docId === "string" && input.docId ? input.docId : randomUUID();
  if (unusableId(id)) return ID_UNUSABLE;

  // A file already at this path IS this file. First, before anything else:
  // re-registration is the NORMAL case (every device registers every binary it
  // holds on every pass), it lets a second device adopt the incumbent's id
  // rather than earning a bare 23505 from `files_vault_path_ci_uq` (m023), and
  // it runs before `resolveParentFolder` — which THROWS for a folder this server
  // does not know yet, so a device one pass behind on folders would otherwise be
  // told `path_folder_mismatch` about a file that is already registered.
  const byPath = await fileByPath(ctx, input.path);
  if (byPath) {
    if (!(await ctx.canAdoptDoc(byPath.id))) return NOT_READABLE;
    return { status: "adopted", row: byPath, wrote: false };
  }

  // An app's lock file (`~$Report.docx`, #265) is not the user's file. Refused
  // only HERE, after the adoption above, so a row an older client already
  // registered keeps answering exactly as it did — nothing existing is touched.
  if (isTransientPath(input.path)) {
    return {
      status: "error",
      code: "transient_file",
      message: `"${input.path}" is a temporary lock file and is not synced.`,
    };
  }

  let resolvedFolder: string | null;
  let storedPath: string;
  try {
    const loc = await resolveParentFolder(
      ctx.db,
      ctx.vaultId,
      input.path,
      input.folderId ?? null,
      cachedFolderLookup(ctx),
    );
    resolvedFolder = loc.folderId;
    storedPath = loc.relPath;
  } catch (err) {
    if (err instanceof TreeOpError) {
      logMismatch("file", ctx.vaultId, input.path, err.message);
      return { status: "error", code: "path_folder_mismatch", message: err.message };
    }
    throw err;
  }

  // Resolution can normalise the path (a `folderId` whose folder is spelled
  // differently), so ask once more for the canonical form. Same adoption.
  if (!samePath(storedPath, input.path)) {
    const canonical = await fileByPath(ctx, storedPath);
    if (canonical) {
      if (!(await ctx.canAdoptDoc(canonical.id))) return NOT_READABLE;
      return { status: "adopted", row: canonical, wrote: false };
    }
  }

  // This id exists but not at this path: the file was renamed or moved on disk.
  // It is a MOVE, never a second row — `doc_id` is identity.
  const { rows: byId } = await ctx.db.query<{ path: string; folder_id: string | null }>(
    "SELECT path, folder_id FROM files WHERE id = $1 AND vault_id = $2",
    [id, ctx.vaultId],
  );

  // Same create gate as notes and folders; a `files` row is a syncable doc like
  // any other. The check is on the DESTINATION folder either way; a move
  // additionally needs edit on the file itself, since moving it is a write.
  if (!(await ctx.canCreateIn(resolvedFolder))) {
    return {
      status: "error",
      code: "no_write_access",
      message: "You do not have permission to create a file here.",
    };
  }

  if (byId[0]) {
    if (!(await canEditDoc(ctx.userId, id, ctx.db))) {
      return {
        status: "error",
        code: "no_write_access",
        message: "You do not have permission to create a file here.",
      };
    }
    // Creator-only, like delete: a plain member moves only a file they added.
    {
      const { rows: org } = await ctx.db.query<{ organization_id: string }>(
        "SELECT organization_id FROM vaults WHERE id = $1",
        [ctx.vaultId],
      );
      const gate = org[0]
        ? await canRenameItem(ctx.db, { orgId: org[0].organization_id, userId: ctx.userId, kind: "file", id })
        : ({ ok: false, code: "rename_not_creator" } as const);
      if (!gate.ok) {
        return {
          status: "error",
          code: gate.code,
          message: gate.code === "account_read_only" ? "Sync is read-only for this vault." : RENAME_NOT_CREATOR_MESSAGE,
        };
      }
    }
    // Frozen root: nothing new arrives there, a file moved out of a folder
    // included, exactly as for a note.
    if (resolvedFolder === null && byId[0].folder_id !== null && (await ctx.rootFrozen())) {
      return {
        status: "error",
        code: "root_frozen",
        message: "This vault's root is frozen. Keep this inside a folder instead.",
      };
    }
    try {
      await ctx.db.query("UPDATE files SET folder_id = $2, path = $3 WHERE id = $1", [
        id,
        resolvedFolder,
        storedPath,
      ]);
    } catch (err) {
      // 23505 on `files_vault_path_ci_uq` (m023): another file reached the
      // destination between the adopt probe above and this move (#266). The
      // same answer the probe would have given had it run a moment later —
      // the occupant IS the file at that path — so adopt it, and leave this id
      // where it was. Never a bare 500: the client retried that forever.
      const won = await adoptPathRace(ctx, err, storedPath);
      if (won) return won;
      throw err;
    }
    // A MOVE: the row changed, so this adopt does owe a broadcast.
    const moved = { id, folderId: resolvedFolder, path: storedPath };
    // The row left `byId[0].path` and landed here — forget the old key (the
    // cache would otherwise still claim a file at a path nothing occupies) and
    // remember the new one.
    ctx.cache.files.delete(pathKey(byId[0].path));
    ctx.cache.files.set(pathKey(storedPath), moved);
    return { status: "adopted", wrote: true, row: moved };
  }

  // Frozen root: same rule as notes — refuse only files that do not exist yet
  // (an existing one was answered by the adoption branch above).
  if (resolvedFolder === null && (await ctx.rootFrozen())) {
    return {
      status: "error",
      code: "root_frozen",
      message: "This vault's root is frozen. Create this inside a folder instead.",
    };
  }

  // One id is one thing. A note holding it, or a file of ANOTHER vault (this
  // vault's was a move, above), would have the permission check judge this file
  // by that row: `ON CONFLICT DO NOTHING` used to answer "created" for a row
  // that was never written.
  const { rows: taken } = await ctx.db.query(
    "SELECT 1 FROM notes WHERE id = $1 UNION ALL SELECT 1 FROM files WHERE id = $1 LIMIT 1",
    [id],
  );
  if (taken[0]) return DOC_ID_TAKEN;

  try {
    const ins = await ctx.db.query(
      "INSERT INTO files (id, vault_id, folder_id, path, created_by) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (id) DO NOTHING RETURNING id",
      [id, ctx.vaultId, resolvedFolder, storedPath, ctx.userId],
    );
    if ((ins.rowCount ?? 0) === 0) return DOC_ID_TAKEN;
  } catch (err) {
    if (isDocIdConflict(err)) return DOC_ID_TAKEN;
    // 23505 on the PATH index: a concurrent registration of the same path
    // (case-insensitively) won the insert (#266) — a second device, a batch and
    // a single-item call racing, or a rename landing on it. Adopt the winner
    // exactly as the probe at the top would have, rather than surface a 500.
    const won = await adoptPathRace(ctx, err, storedPath);
    if (won) return won;
    throw err;
  }
  const created = { id, folderId: resolvedFolder, path: storedPath };
  ctx.noteCreated(id);
  ctx.cache.files.set(pathKey(storedPath), created);
  return { status: "created", wrote: true, row: created };
}

/**
 * Depth of a vault-relative path, for ordering a folder batch.
 *
 * The server sorts the batch by this and resolves each parent in-request, which
 * is what deletes the client's level-by-level `runPool` loop: the caller sends
 * every folder it has in one request, in any order, and `a/b/c` still finds
 * `a/b` because `a/b` was inserted three items earlier in the same pass.
 */
export function pathDepth(path: string): number {
  let n = 1;
  for (let i = 0; i < path.length; i++) if (path[i] === "/") n++;
  return n;
}
