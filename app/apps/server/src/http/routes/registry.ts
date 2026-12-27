import { randomUUID } from "node:crypto";
import { takeHeavyTurn } from "../admission.js";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { parseState, seedRegistered } from "../../registry/seed-on-register.js";
import { config } from "../../config.js";
import { pool } from "../../db/pool.js";
import { planEnforced } from "../../billing/plan.js";
import { deleteFolderAs } from "../../registry/delete-folder.js";
import { orgRole, vaultOrg } from "../../permissions/lookup.js";
import { forListingPage, recentListingSet } from "../../permissions/set-builds.js";
import {
  canCreateIn,
  canDeleteItem,
  canRenameItem,
  RENAME_NOT_CREATOR_MESSAGE,
  canEditDoc,
  canEditFolder,
  canWriteBlob,
  vaultRootWritable,
} from "../../permissions/http-gates.js";
import type { DeleteRefusalCode } from "../../permissions/http-gates.js";
import { ACCOUNT_READ_ONLY_BODY, refusedForBilling } from "../../permissions/http-gates.js";
import { deleteDocBlobs } from "./blobs.js";
import { createResolverCache, effectivePermission, loadAccessIndex } from "../../permissions/resolver.js";
import { boardModes, encodeBoardModes } from "../../permissions/access-board.js";
import {
  listDeletedReadableDocsInVault,
  listReadableDocsInVault,
  listVisibleFolders,
  folderShown,
  folderVisibility,
} from "../../permissions/vault-docs.js";
import { purgeNoteIndex } from "../../index/indexer.js";
import { keyVaultOnServer } from "../../crypto/server-keys.js";
import {
  isRootFrozen,
  normalizeColor,
  registerCtx,
  registerFile,
  registerFolder,
  registerNote,
} from "../../registry/batch-ops.js";
import {
  TreeOpError,
  findFolder,
  findNote,
  moveFolder,
  moveNote,
  cycleFolders,
  FOLDER_CYCLE_MAX,
  planFolderMove,
  planNoteMove,
  resolveFolderParent,
  resolveParentFolder,
  samePath,
  tombstoneFile,
} from "../../registry/tree-ops.js";
import { getSession } from "../session.js";
import { wantsReadOnly } from "../read-only-copy.js";
import { docCryptoOf, refuseKeyIncapableClient, requireVaultKey } from "../../crypto/transport.js";
import { vaultKeysEnabled } from "../../crypto/config.js";
import type { DocCrypto } from "../../crypto/doc-crypto.js";
import { softDeleteSet } from "../../trash/retention.js";
import { trashChanged } from "../../trash/activity.js";
import { purgeDeletedSoon } from "../../trash/service.js";
import { gainsConflictSuffix, takeForeignRename } from "../../registry/rename-guard.js";
import {
  CONFIRM_EMPTY_MAX,
  STALLED_UPLOAD_MIN_AGE_MINUTES,
  confirmEmptyNotes,
  uploadHealth,
} from "../../registry/upload-health.js";

/** Most doc ids one `POST /vaults/:id/access-check` may ask about — the same
 *  bound the vault channel's `ready.revoked` uses for the list it corroborates,
 *  and mirrored client-side as `lib/api.ts ACCESS_CHECK_MAX` so the desktop
 *  chunks to it rather than earning a 400. */
export const ACCESS_CHECK_MAX = 2000;

/** Run `fn` over items with at most `limit` in flight, preserving nothing about
 *  order (callers here collect into a set/array they sort or don't care about).
 *  A rejection propagates, which is what turns a database failure into a 500
 *  rather than a partial, quietly-wrong answer. */
async function runPool<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  if (items.length === 0) return;
  const width = Math.max(1, Math.min(limit, items.length));
  let cursor = 0;
  await Promise.all(
    Array.from({ length: width }, async () => {
      while (cursor < items.length) await fn(items[cursor++]);
    }),
  );
}

export interface RegistryDeps {
  /** Force-close live sync sockets for a doc, so an editor open on a note that
   *  just got deleted out from under it reconnects and learns it's gone. */
  disconnectDoc?: (vaultId: string, docId: string) => void;
  /** Stronger than {@link disconnectDoc}: also drops the server's cached
   *  `Y.Doc`, so the next connect reloads from Postgres instead of being handed
   *  the state we just deleted. Used by the folder cascade. */
  evictDoc?: (vaultId: string, docId: string) => Promise<void> | void;
  /**
   * Called after any change to a vault's folder/note structure (create, rename,
   * move, delete). The vault channel broadcasts a `registry` control frame so
   * every open client re-pulls the registry and updates its local tree live —
   * without this, structural changes only surfaced on the next app restart.
   *
   * `originId` is the calling client's `x-baalda-origin` (the same opaque id it
   * sends in its vault-channel hello), or null when it didn't send one. The
   * channel uses it to skip notifying the client that caused the change: a
   * 500-note reconcile otherwise bounced ~1,100 `registry` frames back at its
   * own author, each triggering a full per-subscriber ACL recompute.
   */
  onRegistryChanged?: (vaultId: string, originId: string | null) => void;
}

/** Header carrying the calling client's opaque instance id (see RegistryDeps). */
export const ORIGIN_HEADER = "x-baalda-origin";

/**
 * Re-exported from `registry/batch-ops.ts`, where it now lives so the batch
 * routes can apply the latch without importing a route module. Kept exported
 * here because several call sites (and tests) import it from this path.
 */
export { isRootFrozen };

/** The 403 body every frozen-root refusal shares, so clients can match on a code. */
const ROOT_FROZEN_ERROR = {
  error: "This vault's root is frozen. Create this inside a folder instead.",
  code: "root_frozen",
} as const;

/**
 * The 403 body every permission refusal on a CREATE shares.
 *
 * It carries a `code` for the same reason `ROOT_FROZEN_ERROR` does: the desktop
 * explains a failed registration by its code and nothing else
 * (`lib/sync/registry.ts recordFailure`), so a refusal without one counts
 * silently toward "N items not synced" with no reason attached.
 *
 * **Precedence, deliberately: permission first, frozen root second.** Both
 * checks can fire on the same request (a read-only user creating at a frozen
 * root), and the permission gate runs first — telling someone to "move it into
 * a folder" is useless advice when they may not write to that folder either,
 * and it would leak that the root is frozen to someone with no write access at
 * all. A caller who may write still gets `root_frozen`, which is the case the
 * desktop's toast is for.
 */
const NO_WRITE_ACCESS_ERROR = (kind: "note" | "folder" | "file") =>
  ({
    error: `You do not have permission to create a ${kind} here.`,
    code: "no_write_access",
  }) as const;

/** 400 body for a path that disagrees with its folder (or names a folder that
 *  does not exist). Terminal for the desktop's `withRetry`, which is right: the
 *  request is wrong, not the network. */
function pathFolderMismatch(err: TreeOpError) {
  return { error: err.message, code: "path_folder_mismatch" } as const;
}

/** Ceiling on one keyset page. Bigger than any client asks for and small
 *  enough that a page is bounded work; a caller wanting more asks again. */
export const PAGE_LIMIT_MAX = 5000;

interface PageRequest {
  limit: number;
  /** Exclusive lower bound on the ordering column; null starts at the top. */
  after: string | null;
}

/**
 * Read `?limit=&after=` off a registry listing.
 *
 * `null` (no `limit`) means **today's exact behaviour**: one unpaginated
 * snapshot with its tombstones. That default is load-bearing rather than
 * politeness — every shipped client reads these listings as the complete truth
 * and subtracts what is missing, so silently capping an un-paginated request
 * would have an old client delete every note past the cap.
 */
function readPage(c: { req: { query: (k: string) => string | undefined } }): PageRequest | null | "invalid" {
  const raw = c.req.query("limit");
  if (raw === undefined || raw === "") return null;
  const limit = Number.parseInt(raw, 10);
  if (!Number.isFinite(limit) || limit < 1 || limit > PAGE_LIMIT_MAX) return "invalid";
  const after = c.req.query("after");
  return { limit, after: after === undefined || after === "" ? null : after };
}

/**
 * One page of READABLE rows. The window is cut after the readable filter, so
 * the cursor (`nextAfter`) is always the path of a row the caller may see:
 * cut before it, the cursor handed out the path of the next hidden note, and
 * `limit=1` walked a member through every private path in the vault. Rows are
 * read in chunks of at least 1000, so a tiny limit never costs a query per row.
 */
async function readablePage<T extends Record<string, unknown>>(
  fetchRows: (after: string | null, n: number) => Promise<T[]>,
  key: (row: T) => string,
  isReadable: (row: T) => boolean,
  page: PageRequest,
): Promise<{ rows: T[]; nextAfter: string | null }> {
  const out: T[] = [];
  const chunk = Math.max(page.limit + 1, 1000);
  let cursor = page.after;
  for (;;) {
    const rows = await fetchRows(cursor, chunk);
    for (const r of rows) {
      if (!isReadable(r)) continue;
      out.push(r);
      if (out.length > page.limit) {
        const shown = out.slice(0, page.limit);
        return { rows: shown, nextAfter: key(shown[shown.length - 1]) };
      }
    }
    if (rows.length < chunk) return { rows: out, nextAfter: null };
    cursor = key(rows[rows.length - 1]);
  }
}

/**
 * Up to this many readable ids, a listing asks the database for exactly those
 * rows (`id = ANY`) instead of reading the vault's rows in order and dropping
 * the hidden ones here: a member who sees one folder of a big vault had every
 * row of the vault read; with the ids it is one query. Past about one page
 * it stops paying (every page sorts all the ids again), so a member who sees
 * more keeps the ordered read. The same rows either way: the filter here stays.
 */
export const ID_FILTER_MAX = 5000;
let idFilterMax = ID_FILTER_MAX;
/** Tests: force either read (0 = always the ordered read). */
export function setIdFilterMaxForTests(n?: number): void {
  idFilterMax = n ?? ID_FILTER_MAX;
}

function idFilter(ids: Set<string>): string[] | null {
  return ids.size <= idFilterMax ? [...ids] : null;
}

/** Byte-wise string order — the JS twin of `COLLATE "C"`, used where a page is
 *  cut in memory (folders) so it matches the SQL-side cut (notes, files). A
 *  locale collation is not a stable total order across libc versions, and a
 *  cursor that means something different after a base-image bump silently skips
 *  or repeats rows. */
function compareC(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

/** The access-tree listing: every folder, live note and file of one
 *  collection, ACL-bypassed (owner/admin routes only), in path order. Shared by
 *  `GET /access-tree` and `GET /access-board` so both answer the same arrays. */
async function loadAccessTreeRows(vaultId: string): Promise<{
  folders: Array<{ id: string; path: string; color: string | null }>;
  notes: Array<{ id: string; relPath: string }>;
  files: Array<{ id: string; path: string }>;
}> {
  const [folders, notes, files] = await Promise.all([
    pool.query<{ id: string; path: string; color: string | null }>(
      "SELECT id, path, color FROM folders WHERE vault_id = $1 ORDER BY path",
      [vaultId],
    ),
    // Paths and titles only. This bypasses the ACL, so it carries the minimum
    // that lets someone administer the tree and nothing that would let them
    // read a note they've shut themselves out of.
    pool.query<{ id: string; rel_path: string }>(
      "SELECT id, rel_path FROM notes WHERE vault_id = $1 AND deleted_at IS NULL ORDER BY rel_path",
      [vaultId],
    ),
    // `files` rows — the tree binaries. They are docs like any note (one
    // `shares.resource_type = 'file'` namespace, one `effectivePermission`),
    // so leaving them out made a `.pdf` in a shared folder the one thing in
    // the vault whose access could be enforced but never seen or set.
    // A hidden root `attachments/` blob has no `files` row at all — its bytes
    // carry a null `doc_id` — so nothing here has to filter it out.
    pool.query<{ id: string; path: string }>(
      "SELECT id, path FROM files WHERE vault_id = $1 ORDER BY path",
      [vaultId],
    ),
  ]);
  return {
    folders: folders.rows.map((f) => ({ id: f.id, path: f.path, color: f.color })),
    notes: notes.rows.map((n) => ({ id: n.id, relPath: n.rel_path })),
    files: files.rows.map((f) => ({ id: f.id, path: f.path })),
  };
}

/**
 * Registry API (session-authenticated). Lets the client map local vault files to
 * server doc_ids: create/list/rename/delete vaults, folders, notes, files.
 * doc_id is the join key between the .md file, the Yjs doc, and the relational
 * rows, and is NEVER changed by a rename/move — only the path columns move, so a
 * note keeps one identity across devices (spec: "key by doc_id, never by path").
 */
/** Note collections in one vault where plans apply. Two computers turning sync
 *  on at the same moment can make a second one; nothing needs more. */
const MAX_COLLECTIONS = 3;

export function createRegistryRoutes(deps: RegistryDeps = {}): Hono {
  const registryRoutes = new Hono();
  // `c` is threaded in so the origin travels with the notification. It is a hint
  // only — a client that omits or forges it just gets told to re-pull, which is
  // exactly the pre-existing behaviour. It never affects authorization.
  const changed = (c: { req: { header: (n: string) => string | undefined } }, vaultId: string) =>
    deps.onRegistryChanged?.(vaultId, c.req.header(ORIGIN_HEADER) ?? null);

  // ── vaults ─────────────────────────────────────────────────────────────────
  registryRoutes.post("/vaults", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);

    const body = await c.req.json().catch(() => ({}));
    const name = body.name;
    const organizationId = body.organizationId ?? session.activeOrganizationId;
    if (typeof name !== "string" || !name) {
      return c.json({ error: "name is required" }, 400);
    }
    if (typeof organizationId !== "string" || !organizationId) {
      return c.json({ error: "organizationId is required (no active org)" }, 400);
    }

    const role = await orgRole(organizationId, session.userId);
    if (role !== "owner" && role !== "admin") {
      return c.json({ error: "Only vault owner/admin can create vaults" }, 403);
    }

    // Is this the org's FIRST note collection? Asked before the insert, because
    // the answer decides whether the default access posture applies (below).
    const { rows: existing } = await pool.query<{ n: string }>(
      "SELECT count(*)::text AS n FROM vaults WHERE organization_id = $1",
      [organizationId],
    );
    const isFirstVault = existing[0]?.n === "0";
    // Notes and storage are counted per collection, and the apps make one.
    if (planEnforced() && Number(existing[0]?.n ?? 0) >= MAX_COLLECTIONS) {
      return c.json({ error: "This vault has all the collections it can have", code: "too_many_collections" }, 409);
    }

    const id = randomUUID();
    // Vault keys: a vault created while the feature is on is encrypted from
    // the start (the creator's desktop keys it). Existing vaults are opt-in
    // through keys/request-encryption; nothing here touches them.
    const requestEncryption = vaultKeysEnabled();
    await pool.query(
      `INSERT INTO vaults (id, organization_id, name, encryption_requested_at, encryption_requested_by)
       VALUES ($1, $2, $3, CASE WHEN $4::boolean THEN now() END, CASE WHEN $4::boolean THEN $5 END)`,
      [id, organizationId, name, requestEncryption, session.userId],
    );

    // Only what's shared by default (decided 2026-11-23): a brand-new vault is
    // SEALED for the team (an org `denied` row: nobody, owners and admins
    // included, reads anything until something is shared with them or their
    // group), and people who join later start there too (`join_default`
    // private). The person creating it gets Can edit everything as THEIR OWN
    // level (a per-user vault `edit` row, "person wins either way"): without
    // it they could not read or add a note in their own vault, and turning on
    // sync for a folder of notes would fail to upload them. It is an ordinary
    // personal setting, so it shows on their profile and can be lowered.
    //
    // This reverses the 2026-07-30 shared-by-default posture, for NEW vaults
    // only: existing vaults keep whatever they have.
    //
    // Only on the first collection. These rows are keyed on the ORG (one org
    // can own several collections), so re-running them later would overwrite
    // what an owner chose since. A default is only a default at creation time.
    if (isFirstVault) {
      await pool.query(
        `INSERT INTO shares
           (id, org_id, resource_type, resource_id, principal_type, principal_id, permission, created_by)
         VALUES ($1, $2, 'vault', $2, 'org', $2, 'denied', $4),
                ($3, $2, 'vault', $2, 'user', $4, 'edit', $4)
         ON CONFLICT (resource_type, resource_id, principal_type, principal_id) DO NOTHING`,
        [randomUUID(), organizationId, randomUUID(), session.userId],
      );
      await pool.query(
        `INSERT INTO organization_access_settings (organization_id, join_default)
         VALUES ($1, 'private')
         ON CONFLICT (organization_id) DO UPDATE SET join_default = 'private', updated_at = now()`,
        [organizationId],
      );
    }
    // Encrypted from its first note: the server keys it now when it holds the
    // keys itself (crypto/server-keys.ts); otherwise a member's app does.
    await keyVaultOnServer(id);
    return c.json({ id, organizationId, name, rootFrozen: false }, 201);
  });

  registryRoutes.get("/vaults", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const { rows } = await pool.query(
      `SELECT v.id, v.organization_id, v.name, v.created_at, v.root_frozen
         FROM vaults v
         JOIN member m ON m."organizationId" = v.organization_id
        WHERE m."userId" = $1
          AND ($2::text IS NULL OR v.organization_id = $2)
        ORDER BY v.created_at ASC`,
      // A token (#435) sees only its own vault.
      [session.userId, session.token?.organizationId ?? null],
    );
    return c.json({ vaults: rows });
  });

  /**
   * Vault-level settings. Today that is one latch: `rootFrozen`.
   *
   * Owner/admin only to WRITE; every member reads it from `GET /api/vaults`, so
   * a member's Settings page shows the toggle in its real state (disabled) and
   * their client can explain a refusal before the server has to.
   */
  registryRoutes.patch("/vaults/:vaultId", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const vaultId = c.req.param("vaultId");
    const org = await vaultOrg(vaultId);
    if (!org) return c.json({ error: "Unknown vault" }, 404);
    const role = await orgRole(org, session.userId);
    if (role !== "owner" && role !== "admin") {
      return c.json({ error: "Only a vault owner or admin can change vault settings" }, 403);
    }
    const body = await c.req.json().catch(() => ({}));
    if (typeof body.rootFrozen !== "boolean") {
      return c.json({ error: "rootFrozen (boolean) required" }, 400);
    }
    const { rows } = await pool.query<{ id: string; name: string; root_frozen: boolean }>(
      "UPDATE vaults SET root_frozen = $2 WHERE id = $1 RETURNING id, name, root_frozen",
      [vaultId, body.rootFrozen],
    );
    // Every open client re-pulls the registry on this frame, which is also how
    // they learn the latch moved — no separate broadcast to keep in step.
    changed(c, vaultId);
    return c.json({ id: rows[0].id, name: rows[0].name, rootFrozen: rows[0].root_frozen }, 200);
  });

  /**
   * The vault's WHOLE structure, unfiltered — folders, notes and files, ids and
   * paths, no content. Owner/admin only.
   *
   * Every other listing here is ACL-filtered, which is right for sync and fatal
   * for administration: the moment an item is set to Private it leaves
   * `GET /api/notes`, its file leaves the manager's disk, and the Access panel —
   * which was drawing its list from that disk — lost the only row you could
   * un-Private it from. A restriction you cannot see is a restriction you cannot
   * lift.
   *
   * Deliberately a separate endpoint rather than a flag on the sync listings.
   * Those feed the reconciler, and an unfiltered response reaching it would have
   * the client materialise notes it has no right to sync. The two must not be
   * one call with a mode switch.
   */
  registryRoutes.get("/vaults/:vaultId/access-tree", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const vaultId = c.req.param("vaultId");
    const org = await vaultOrg(vaultId);
    if (!org) return c.json({ error: "Unknown vault" }, 404);
    const role = await orgRole(org, session.userId);
    if (role !== "owner" && role !== "admin") {
      return c.json({ error: "Only a vault owner or admin can manage access" }, 403);
    }
    return c.json(await loadAccessTreeRows(vaultId));
  });

  /**
   * The member Access tab in one request: the access-tree arrays plus `modes`,
   * one char per item (folders, then notes, then files, each in the array
   * order): `e` edit, `v` view, `n` none, `m` a folder whose subtree disagrees.
   * Each char equals what `POST /orgs/:orgId/access/summaries` answers for that
   * single row and this one person; the index is loaded once and every item is
   * resolved once (`permissions/access-board.ts`). Same owner/admin gate and
   * ACL bypass as access-tree: paths and modes only.
   */
  registryRoutes.get("/vaults/:vaultId/access-board", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const vaultId = c.req.param("vaultId");
    const userId = c.req.query("userId") ?? "";
    // `groupId` instead of `userId`: a group's own board (what its rows give).
    const groupId = c.req.query("groupId") ?? "";
    if (!userId && !groupId) {
      return c.json({ error: "invalid_request", message: "userId or groupId is required" }, 400);
    }
    const org = await vaultOrg(vaultId);
    if (!org) return c.json({ error: "Unknown vault" }, 404);
    const role = await orgRole(org, session.userId);
    if (role !== "owner" && role !== "admin") {
      return c.json({ error: "Only a vault owner or admin can manage access" }, 403);
    }
    let targetRole: string | null = null;
    if (groupId) {
      const g = await pool.query("SELECT 1 FROM access_groups WHERE id = $1 AND organization_id = $2", [groupId, org]);
      if (!g.rowCount) return c.json({ error: "group_not_found", message: "That group does not exist" }, 404);
    } else {
      targetRole = await orgRole(org, userId);
      if (!targetRole) {
        return c.json({ error: "not_member", message: "That person is not a member of this vault" }, 404);
      }
    }
    const [index, tree] = await Promise.all([loadAccessIndex(pool, org), loadAccessTreeRows(vaultId)]);
    const items = {
      folderIds: tree.folders.map((f) => f.id),
      noteIds: tree.notes.map((n) => n.id),
      fileIds: tree.files.map((f) => f.id),
    };
    const result = await boardModes({
      db: pool,
      index,
      cache: createResolverCache(),
      vaultId,
      userId,
      role: targetRole,
      ...(groupId ? { groupId } : {}),
      items,
    });
    const modes = encodeBoardModes(result, items);
    const totals = { edit: 0, view: 0, none: 0, mixed: 0 };
    for (const ch of modes) {
      if (ch === "e") totals.edit++;
      else if (ch === "v") totals.view++;
      else if (ch === "n") totals.none++;
      else totals.mixed++;
    }
    return c.json({ ...tree, modes, totals, complete: true as const });
  });

  /**
   * Second opinion on a set of docs, before the client deletes their files.
   *
   * `GET /api/notes` and the vault channel's `ready.revoked` both come from
   * `listReadableDocsInVault` — one function, so "absent from the listing" and
   * "named as revoked" are not two answers, they are the same answer read twice.
   * A regression inside that resolver would therefore make a client both see an
   * empty listing AND be told the docs were revoked, which is precisely the
   * authority it needs to remove every one of them, outright and uncapped.
   *
   * This route is the independent one. It answers per doc through
   * `permissions/resolver.ts effectivePermission` — different SQL, a different
   * walk (`locateDoc` + parent chain) — and the two are held in agreement by
   * `tests/vault-docs.test.ts` rather than by sharing code. So a bug in either
   * alone shows up here as a DISAGREEMENT, and the client's rule is that a
   * disagreement leaves the file on disk.
   *
   * Member-gated only: a member asking "may I still read the notes I already
   * hold?" is asking about ids they already have. It names nothing back — the
   * response is the subset that resolves to `none`, so it cannot be used to
   * enumerate a vault.
   *
   * **An id is either ANSWERED or left out.** Only ids with a row in THIS vault
   * reach the resolver; anything else — an id from another vault, an id that was
   * never here — is simply absent from `none`, and the client's rule for an
   * unanswered id is to keep the file. Reporting those as `none` would have been
   * a false confirmation on the one route whose entire job is to be a second
   * opinion: an id the caller can read perfectly well in a different vault would
   * have come back corroborated-unreadable. A doc that is merely REVOKED still
   * has a live row here, so a real revocation always reaches the resolver and is
   * always answered.
   */
  registryRoutes.post("/vaults/:vaultId/access-check", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const vaultId = c.req.param("vaultId");
    const org = await vaultOrg(vaultId);
    if (!org) return c.json({ error: "Unknown vault" }, 404);
    if (!(await orgRole(org, session.userId))) {
      return c.json({ error: "Not a member of this vault" }, 403);
    }
    const body = await c.req.json().catch(() => ({}));
    const docIds: unknown = (body as { docIds?: unknown }).docIds;
    if (!Array.isArray(docIds)) return c.json({ error: "docIds array required" }, 400);
    const ids = [...new Set(docIds.filter((d): d is string => typeof d === "string" && d !== ""))];
    // Bounded like every other list this protocol carries: a caller asking about
    // more docs than a vault channel will name in one frame is not a client.
    if (ids.length > ACCESS_CHECK_MAX) {
      return c.json({ error: `at most ${ACCESS_CHECK_MAX} docIds per request` }, 400);
    }
    // Scoped to THIS vault. An id with no row here is left UNANSWERED (see the
    // doc comment) rather than reported as unreadable. No `deleted_at` filter:
    // a soft-deleted note does have a row, and it should reach the resolver,
    // which answers `none` for it through `locateDoc`.
    //
    // `files` as well as `notes`, and for the same reason `locateDoc` unions the
    // two: a tree binary's id IS a doc id. Leaving it out made a revoked `.pdf`
    // permanently UNANSWERED, which the desktop reads as "no second opinion" and
    // so leaves the whole group on disk — the file stayed readable on the disk of
    // someone who had just been shut out of it.
    const { rows } = await pool.query<{ id: string }>(
      `SELECT id FROM notes WHERE vault_id = $1 AND id = ANY($2::text[])
       UNION
       SELECT id FROM files WHERE vault_id = $1 AND id = ANY($2::text[])`,
      [vaultId, ids],
    );
    const present = new Set(rows.map((r) => r.id));
    const inVault = ids.filter((id) => present.has(id));
    // A turn among the heavy requests, taken only now: the caller is known and
    // its body is read (http/admission.ts).
    const turn = await takeHeavyTurn(c, session.userId);
    if (turn instanceof Response) return turn;
    try {
    // Bounded concurrency rather than a sequential await per doc.
    // `effectivePermission` is roughly seven queries (locate, ancestry, two
    // deny checks, role, vault baseline, share), so 2000 ids in series is
    // thousands of sequential round trips holding one pool connection — tens of
    // seconds on a managed database, and any proxy timeout in front of it turns
    // this into the client's "no answer, remove nothing" branch on every pass.
    // The same width the vault channel backfills at.
    //
    // One request-scoped `ResolverCache` for the whole batch (#263): the role,
    // vault posture, join snapshot and each folder's ancestry are the same for
    // every id, so 2,000 ids used to re-walk the same folders and re-read the
    // same vault rows 2,000 times. The cache memoises those INPUTS only, never a
    // verdict, and dies with this request — every answer is bit-for-bit the
    // uncached one (`resolveManyEqualsPerDoc`), which is what this route's
    // "do not remove on doubt" contract needs.
    //
    // `prefetch` then loads every id's location, folder chain and share rows in
    // three reads, so the pool below runs almost entirely in memory. An id it
    // cannot vouch for is resolved live, exactly as before.
    const none: string[] = [];
    // `editable: true` also names the ids the caller may edit: an app about to
    // send many changed notes asked for a socket token per note to learn it. A
    // read-only copy edits nothing, like the token it would have been given.
    const wantsEditable = (body as { editable?: unknown }).editable === true;
    const mayEdit = wantsEditable && !wantsReadOnly(c);
    const edit: string[] = [];
    const resolverCache = createResolverCache();
    await resolverCache.prefetch(pool, inVault);
    await runPool(inVault, config.backfillConcurrency, async (id) => {
      const permission = await effectivePermission(session.userId, id, pool, resolverCache);
      if (permission === "none") none.push(id);
      else if (permission === "edit" && mayEdit) edit.push(id);
    });
    return c.json(wantsEditable ? { none, edit } : { none });
    } finally {
      turn?.();
    }
  });

  // ── confirmed-empty notes / stalled uploads (#257) ───────────────────────
  // The desktop settles a `ready.empty` doc whose file AND local CRDT are
  // empty as "nothing anywhere"; this records that answer so a contentless
  // note without the marker can be counted as an upload that never arrived.
  // Informational only — see `registry/upload-health.ts`: nothing here or
  // downstream clears, skips or overwrites content because of the marker.
  registryRoutes.post("/vaults/:vaultId/notes/confirm-empty", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const vaultId = c.req.param("vaultId");
    const org = await vaultOrg(vaultId);
    if (!org) return c.json({ error: "Unknown vault" }, 404);
    if (!(await orgRole(org, session.userId))) {
      return c.json({ error: "Not a member of this vault" }, 403);
    }
    const body = await c.req.json().catch(() => ({}));
    const docIds: unknown = (body as { docIds?: unknown }).docIds;
    if (!Array.isArray(docIds)) return c.json({ error: "docIds array required" }, 400);
    const ids = [...new Set(docIds.filter((d): d is string => typeof d === "string" && d !== ""))];
    if (ids.length > CONFIRM_EMPTY_MAX) {
      return c.json({ error: `at most ${CONFIRM_EMPTY_MAX} docIds per request` }, 400);
    }
    // Only someone who could have written the content may vouch that there is
    // none: the same per-doc resolver every write path uses, with its inputs
    // memoised and prefetched for this request only (#263).
    const { rows } = await pool.query<{ id: string }>(
      "SELECT id FROM notes WHERE vault_id = $1 AND id = ANY($2::text[]) AND deleted_at IS NULL",
      [vaultId, ids],
    );
    const inVault = rows.map((r) => r.id);
    const turn = await takeHeavyTurn(c, session.userId);
    if (turn instanceof Response) return turn;
    try {
      const editable: string[] = [];
      const resolverCache = createResolverCache();
      await resolverCache.prefetch(pool, inVault);
      await runPool(inVault, config.backfillConcurrency, async (id) => {
        if ((await effectivePermission(session.userId, id, pool, resolverCache)) === "edit") editable.push(id);
      });
      const confirmed = await confirmEmptyNotes(vaultId, editable);
      return c.json({ confirmed });
    } finally {
      turn?.();
    }
  });

  registryRoutes.get("/vaults/:vaultId/upload-health", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const vaultId = c.req.param("vaultId");
    const org = await vaultOrg(vaultId);
    if (!org) return c.json({ error: "Unknown vault" }, 404);
    const role = await orgRole(org, session.userId);
    if (!role) return c.json({ error: "Not a member of this vault" }, 403);
    // A vault-wide census (it counts notes the caller may not read), so it is
    // for the people who manage the vault, like the access tree.
    if (role !== "owner" && role !== "admin") {
      return c.json({ error: "Owner or admin only", code: "not_manager" }, 403);
    }
    const raw = Number(c.req.query("minAgeMinutes"));
    const minAge = Number.isFinite(raw)
      ? Math.min(60 * 24 * 30, Math.max(0, Math.floor(raw)))
      : STALLED_UPLOAD_MIN_AGE_MINUTES;
    return c.json(await uploadHealth(vaultId, minAge));
  });

  // ── folders ──────────────────────────────────────────────────────────────
  registryRoutes.post("/folders", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);

    const body = await c.req.json().catch(() => ({}));
    const { vaultId, name, path, parentId } = body;
    if (typeof vaultId !== "string" || typeof name !== "string" || typeof path !== "string") {
      return c.json({ error: "vaultId, name, path are required" }, 400);
    }
    const org = await vaultOrg(vaultId);
    if (!org) return c.json({ error: "Unknown vault" }, 404);
    if (!(await orgRole(org, session.userId))) {
      return c.json({ error: "Not a member of this vault" }, 403);
    }

    // Everything below the auth gate is `registry/batch-ops.ts registerFolder`
    // — the same adopt-by-path → resolve-parent → write-gate → frozen-root →
    // insert → 23505-adopt sequence the `/folders/batch` route runs, so the two
    // surfaces cannot drift. This route decides only the HTTP shape.
    const ctx = registerCtx(vaultId, session.userId);
    const out = await registerFolder(ctx, {
      path,
      name,
      parentId: parentId ?? null,
      color: body.color,
      sort: body.sort,
    });
    if (out.status === "error") {
      if (out.code === "note_limit_reached") return c.json({ error: out.message, code: out.code, limit: ("limit" in out && out.limit) || 20000 }, 402);
      if (out.code === "path_folder_mismatch") return c.json({ error: out.message, code: out.code }, 400);
      if (out.code === "root_frozen") return c.json(ROOT_FROZEN_ERROR, 403);
      if (out.code === "not_readable") return c.json({ error: out.message, code: out.code }, 409);
      if (await refusedForBilling(org)) return c.json(ACCOUNT_READ_ONLY_BODY, 402);
      return c.json(NO_WRITE_ACCESS_ERROR("folder"), 403);
    }
    const f = out.row;
    if (out.status === "adopted") {
      return c.json({ id: f.id, vaultId, parentId: f.parentId, name: f.name, path: f.path }, 200);
    }
    changed(c, vaultId);
    return c.json(
      { id: f.id, vaultId, parentId: f.parentId, name: f.name, path: f.path, color: f.color },
      201,
    );
  });

  registryRoutes.get("/folders", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const vaultId = c.req.query("vaultId");
    if (!vaultId) return c.json({ error: "vaultId query param required" }, 400);
    const org = await vaultOrg(vaultId);
    // A vault row that is GONE answers 404, never `200 []`. This is the only
    // thing standing between a teammate's disk and a mass delete: after a vault
    // is deleted or unsynced, every client's readable set is empty, and an
    // empty 200 here reads as "everything you hold was revoked" — the inbound
    // planner would then remove the lot. The listing has to THROW (R1).
    if (!org) return c.json({ error: "vault_not_found" }, 404);
    if (!(await orgRole(org, session.userId))) {
      return c.json({ error: "Not a member of this vault" }, 403);
    }
    const page = readPage(c);
    if (page === "invalid") {
      return c.json({ error: `limit must be an integer 1..${PAGE_LIMIT_MAX}` }, 400);
    }
    if (!page) {
      // Private-by-default: only folders the caller may see (created / shared /
      // path-to-a-shared-note). Owner/admin + Open vaults see everything.
      const all = await listVisibleFolders(session.userId, vaultId);
      // Folder tombstones ride the same response as note tombstones do on
      // GET /api/notes, and for the same reason: the client subtracts one set
      // from the other, so both must come from one snapshot. Ids only — an id is
      // the minimum that lets a client stop re-registering (and remove) a local
      // folder, and it leaks nothing about what the folder was called.
      const { rows: tombstones } = await pool.query<{ id: string }>(
        "SELECT id FROM folder_tombstones WHERE vault_id = $1",
        [vaultId],
      );
      return c.json({ folders: all, tombstones: tombstones.map((t) => t.id) });
    }
    // Paged: which folders this person sees is worked out once per listing
    // (`permissions/set-builds.ts`) and without reading every folder row; then
    // one page of rows is read in `path COLLATE "C"` order, the same cursor
    // convention as notes and files. A vault with millions of folders used to
    // be read whole, sorted in memory and cut, for every page.
    const visibility = await forListingPage(
      `folders\u0000${session.userId}\u0000${vaultId}`,
      vaultId,
      page.after === null,
      () => folderVisibility(session.userId, vaultId),
    );
    const onlyFolders = visibility?.kind === "only" ? idFilter(visibility.ids) : null;
    const { rows: window, nextAfter } = await readablePage(
      async (after, n) =>
        (
          await pool.query(
            `SELECT id, vault_id, parent_id, name, path, sort, created_by, created_at, color
               FROM folders
              WHERE vault_id = $1${onlyFolders ? " AND id = ANY($4::text[])" : ""}
                AND ($3::text IS NULL OR path COLLATE "C" > $3::text)
              ORDER BY path COLLATE "C" LIMIT $2`,
            onlyFolders ? [vaultId, n, after, onlyFolders] : [vaultId, n, after],
          )
        ).rows,
      (f) => f.path as string,
      (f) => visibility !== null && folderShown(visibility, f.id as string),
      page,
    );
    if (nextAfter !== null) return c.json({ folders: window, nextAfter });
    const { rows: tombstones } = await pool.query<{ id: string }>(
      "SELECT id FROM folder_tombstones WHERE vault_id = $1",
      [vaultId],
    );
    return c.json({ folders: window, tombstones: tombstones.map((t) => t.id), nextAfter: null });
  });

  /**
   * The vault's tree BINARIES, ACL-filtered — the listing `files` never had.
   *
   * Until now a client learned about them only from the owner/admin
   * `GET /vaults/:id/access-tree` or from the unpaginated whole-vault
   * `GET /vaults/:id/blobs`, neither of which a scoped member can page through.
   * Same shape and same cursor convention as `/notes`, minus tombstones: a
   * `files` row is hard-deleted (see `DELETE /files/:id`), so there is no
   * tombstone to carry and absence already means gone.
   */
  registryRoutes.get("/files", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const vaultId = c.req.query("vaultId");
    if (!vaultId) return c.json({ error: "vaultId query param required" }, 400);
    const org = await vaultOrg(vaultId);
    // A vault row that is GONE answers 404, never `200 []`. This is the only
    // thing standing between a teammate's disk and a mass delete: after a vault
    // is deleted or unsynced, every client's readable set is empty, and an
    // empty 200 here reads as "everything you hold was revoked" — the inbound
    // planner would then remove the lot. The listing has to THROW (R1).
    if (!org) return c.json({ error: "vault_not_found" }, 404);
    if (!(await orgRole(org, session.userId))) {
      return c.json({ error: "Not a member of this vault" }, 403);
    }
    const page = readPage(c);
    if (page === "invalid") {
      return c.json({ error: `limit must be an integer 1..${PAGE_LIMIT_MAX}` }, 400);
    }
    const SELECT = `SELECT id, vault_id, folder_id, path, created_by, created_at
         FROM files WHERE vault_id = $1`;
    // The SAME readable set the notes listing uses: a `files` id IS a doc id, so
    // a folder share reaches the binaries in it exactly as it reaches the notes.
    // A later page reuses the first page's set (`permissions/set-builds.ts`).
    const readable = page
      ? await forListingPage(`files\u0000${session.userId}\u0000${vaultId}`, vaultId, page.after === null, () =>
          listReadableDocsInVault(session.userId, vaultId),
        )
      : // Unpaged (the desktop's authorship read, right after its notes listing):
        // the set that listing just built, when nothing was announced since.
        (recentListingSet<Awaited<ReturnType<typeof listReadableDocsInVault>>>(
          `notes\u0000${session.userId}\u0000${vaultId}`,
          vaultId,
        ) ?? (await listReadableDocsInVault(session.userId, vaultId)));
    const onlyFiles = idFilter(readable);
    if (page) {
      const { rows: files, nextAfter } = await readablePage(
        async (after, n) =>
          (
            await pool.query(
              `${SELECT}${onlyFiles ? " AND id = ANY($4::text[])" : ""} AND ($3::text IS NULL OR path COLLATE "C" > $3::text)
                ORDER BY path COLLATE "C" LIMIT $2`,
              onlyFiles ? [vaultId, n, after, onlyFiles] : [vaultId, n, after],
            )
          ).rows,
        (f) => f.path as string,
        (f) => readable.has(f.id as string),
        page,
      );
      return c.json({ files, nextAfter });
    }
    const { rows } = await pool.query(
      `${SELECT}${onlyFiles ? " AND id = ANY($2::text[])" : ""} ORDER BY path COLLATE "C"`,
      onlyFiles ? [vaultId, onlyFiles] : [vaultId],
    );
    return c.json({ files: rows.filter((f) => readable.has(f.id)) });
  });

  // Rename / move a folder. Rewrites the folder's own row AND every descendant
  // folder + note's path prefix (old → new) in place — ids are untouched, so
  // backlinks and CRDT docs survive the move.
  registryRoutes.patch("/folders/:id", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const id = c.req.param("id");
    const body = await c.req.json().catch(() => ({}));
    const { rows } = await pool.query(
      "SELECT vault_id, path FROM folders WHERE id = $1",
      [id],
    );
    const row = rows[0];
    if (!row) return c.json({ error: "Unknown folder" }, 404);
    // Edit permission on the folder itself (not bare membership): owner/admin,
    // the folder's creator, or an edit share. Blocks renaming/moving folders a
    // member has no rights on.
    if (!(await canEditFolder(session.userId, id))) {
      if (await refusedForBilling(await vaultOrg(row.vault_id))) return c.json(ACCOUNT_READ_ONLY_BODY, 402);
      return c.json({ error: "You cannot modify this folder" }, 403);
    }
    // Creator-only, like delete: a plain member renames/moves only a folder
    // they made with nothing of anyone else's inside.
    {
      const org = await vaultOrg(row.vault_id);
      const gate = org
        ? await canRenameItem(pool, { orgId: org, userId: session.userId, kind: "folder", id })
        : ({ ok: false, code: "rename_not_creator" } as const);
      if (!gate.ok) {
        if (gate.code === "account_read_only") return c.json(ACCOUNT_READ_ONLY_BODY, 402);
        return c.json({ error: RENAME_NOT_CREATOR_MESSAGE, code: gate.code }, 403);
      }
    }
    const newParentId = body.parentId === undefined ? undefined : (body.parentId ?? null);
    const moveInput = {
      path: typeof body.path === "string" ? body.path : undefined,
      name: typeof body.name === "string" ? body.name : undefined,
      parentId: newParentId,
    };
    // Resolve where the folder will land BEFORE gating: a `path`-only move to
    // another directory (or to the root) is a re-parent whether or not the
    // caller said `parentId`, and both gates below must see the real target.
    // Deleted while the gates above ran (a teammate's delete racing this move):
    // the same answer as a folder that was already gone, never a 500.
    const current = await findFolder(pool, id);
    if (!current) return c.json({ error: "Unknown folder" }, 404);
    let plan;
    try {
      plan = await planFolderMove(pool, current, moveInput);
    } catch (err) {
      if (err instanceof TreeOpError) return c.json(pathFolderMismatch(err), 400);
      throw err;
    }
    // Re-parenting under another folder must not be a way to change inherited
    // access: require edit on the destination parent too (root/null is fine).
    if (
      plan.parentId != null &&
      plan.parentId !== current.parent_id &&
      !(await canEditFolder(session.userId, plan.parentId))
    ) {
      if (await refusedForBilling(await vaultOrg(row.vault_id))) return c.json(ACCOUNT_READ_ONLY_BODY, 402);
      return c.json({ error: "You cannot move this folder there" }, 403);
    }

    // Moving a folder OUT to the root is a root creation by another name.
    if (plan.parentId === null && current.parent_id !== null && (await isRootFrozen(row.vault_id))) {
      return c.json(ROOT_FROZEN_ERROR, 403);
    }
    // ...so it needs the same right as creating at the root (files already
    // judge their destination with `canCreateIn`). Without it a member with
    // edit on one folder could move a folder out to the root, where everyone
    // with a whole-vault level reads it, and then not move it back (2026-11-28).
    if (plan.parentId === null && current.parent_id !== null && !(await canCreateIn(session.userId, row.vault_id, null))) {
      if (await refusedForBilling(await vaultOrg(row.vault_id))) return c.json(ACCOUNT_READ_ONLY_BODY, 402);
      return c.json({ error: "You cannot move this folder to the top of the vault", code: "no_write_access" }, 403);
    }

    // Color is a vault-wide fact about the folder, so it rides the same PATCH
    // and syncs to every member like a rename does.
    const color = normalizeColor(body.color);
    if (color !== undefined) {
      await pool.query("UPDATE folders SET color = $2 WHERE id = $1", [id, color]);
    }

    try {
      const moved = await moveFolder(pool, id, moveInput);
      changed(c, moved.vaultId);
      return c.json(
        { id, vaultId: moved.vaultId, name: moved.name, path: moved.path, color },
        200,
      );
    } catch (err) {
      if (err instanceof TreeOpError) return c.json({ error: err.message }, 400);
      throw err;
    }
  });

  // Two folders trade places (`registry/tree-ops.ts swapFolders`). Each must
  // pass every gate a rename/move of it to the other's place would.
  registryRoutes.post("/folders/swap", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const body = await c.req.json().catch(() => ({}));
    // `{a, b}` (a swap) or `{cycle: [id…]}`: each takes the next one's place.
    const ids: string[] = Array.isArray(body.cycle)
      ? body.cycle.filter((x: unknown): x is string => typeof x === "string")
      : [body.a, body.b].filter((x: unknown): x is string => typeof x === "string");
    if (ids.length < 2 || ids.length > FOLDER_CYCLE_MAX || new Set(ids).size !== ids.length) {
      return c.json({ error: "Two different folders are needed" }, 400);
    }
    const found = await Promise.all(ids.map((id) => findFolder(pool, id)));
    if (found.some((f) => !f)) return c.json({ error: "Unknown folder" }, 404);
    const ring = found as NonNullable<(typeof found)[number]>[];
    if (ring.some((f) => f.vault_id !== ring[0]!.vault_id)) {
      return c.json({ error: "Destination folder is in a different vault" }, 400);
    }
    const vaultId = ring[0]!.vault_id;
    const org = await vaultOrg(vaultId);
    for (const [i, f] of ring.entries()) {
      const target = ring[(i + 1) % ring.length]!;
      if (!(await canEditFolder(session.userId, f.id))) {
        if (await refusedForBilling(org)) return c.json(ACCOUNT_READ_ONLY_BODY, 402);
        return c.json({ error: "You cannot modify this folder" }, 403);
      }
      const gate = org
        ? await canRenameItem(pool, { orgId: org, userId: session.userId, kind: "folder", id: f.id })
        : ({ ok: false, code: "rename_not_creator" } as const);
      if (!gate.ok) {
        if (gate.code === "account_read_only") return c.json(ACCOUNT_READ_ONLY_BODY, 402);
        return c.json({ error: RENAME_NOT_CREATOR_MESSAGE, code: gate.code }, 403);
      }
      if (target.parent_id === f.parent_id) continue;
      if (target.parent_id !== null && !(await canEditFolder(session.userId, target.parent_id))) {
        if (await refusedForBilling(org)) return c.json(ACCOUNT_READ_ONLY_BODY, 402);
        return c.json({ error: "You cannot move this folder there" }, 403);
      }
      if (target.parent_id === null && (await isRootFrozen(vaultId))) return c.json(ROOT_FROZEN_ERROR, 403);
      if (target.parent_id === null && !(await canCreateIn(session.userId, vaultId, null))) {
        if (await refusedForBilling(org)) return c.json(ACCOUNT_READ_ONLY_BODY, 402);
        return c.json({ error: "You cannot move this folder to the top of the vault", code: "no_write_access" }, 403);
      }
    }
    try {
      const folders = await cycleFolders(pool, ids);
      changed(c, vaultId);
      return c.json({ folders }, 200);
    } catch (err) {
      if (err instanceof TreeOpError) return c.json({ error: err.message }, 400);
      throw err;
    }
  });

  // Delete a folder subtree: soft-delete its notes (they keep their doc_id so a
  // teammate who has one open just loses tree visibility), then remove the
  // folder rows (ON DELETE CASCADE clears descendant folders).
  registryRoutes.delete("/folders/:id", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const id = c.req.param("id");
    const { rows } = await pool.query(
      "SELECT vault_id, path FROM folders WHERE id = $1",
      [id],
    );
    const row = rows[0];
    if (!row) return c.json({ error: "Unknown folder" }, 404);
    const folderOrg = await vaultOrg(row.vault_id);
    if (!(await canEditFolder(session.userId, id))) {
      if (await refusedForBilling(folderOrg)) return c.json(ACCOUNT_READ_ONLY_BODY, 402);
      return c.json({ error: "You cannot delete this folder" }, 403);
    }
    // `?ifEmpty=1`: a folder that vanished from a desktop's disk. Its notes and
    // files were deleted one by one first; anything still here (a teammate's
    // item that device cannot see, an upload that landed meanwhile) means the
    // folder is not the caller's to remove, so refuse rather than cascade.
    const ifEmpty = c.req.query("ifEmpty");
    const out = folderOrg
      ? await deleteFolderAs({
          orgId: folderOrg,
          userId: session.userId,
          folderId: id,
          onlyIfEmpty: ifEmpty === "1" || ifEmpty === "true",
        })
      : ({ ok: false, code: "delete_not_creator" } as const);
    if (!out.ok) {
      if (out.code === "account_read_only") return c.json(ACCOUNT_READ_ONLY_BODY, 402);
      if (out.code === "folder_not_empty") {
        return c.json({ error: "This folder is not empty", code: "folder_not_empty" }, 409);
      }
      // Like deleting one note: everything the folder takes with it must be
      // editable by the caller (a view-only or padlocked note is not theirs to
      // remove by removing its folder).
      if (out.code === "no_edit_permission") {
        return c.json({ error: "Something in this folder is view-only for you", code: "no_edit_permission" }, 403);
      }
      return c.json(deleteRefusal(out.code), 403);
    }
    const { deletedNoteIds } = out;
    // Their derived index rows go with them (see the single-note delete below)…
    await purgeNoteIndex(deletedNoteIds);
    purgeDeletedSoon(deletedNoteIds);
    changed(c, row.vault_id);
    if (deletedNoteIds.length > 0) trashChanged(row.vault_id);
    // …and anyone with one of them open is kicked off the now-gone doc. Without
    // this a folder delete left live editors happily typing into notes that no
    // longer exist anywhere in the tree — the single-note delete has always done
    // it, and there's no reason a cascade should be gentler.
    //
    // Moved OFF the response path: a 500-note cascade ran 500 of these in one
    // un-yielded tick, on the event loop the HTTP and WebSocket listeners share,
    // while the caller waited. `evictDoc` where it exists, because the rows are
    // gone and a cached `Y.Doc` handed to the next connect would re-materialise
    // the very state we just deleted; `disconnectDoc` remains the fallback.
    if (deletedNoteIds.length > 0) {
      const vaultId = row.vault_id;
      setImmediate(() => {
        void (async () => {
          for (const docId of deletedNoteIds) {
            try {
              if (deps.evictDoc) await deps.evictDoc(vaultId, docId);
              else deps.disconnectDoc?.(vaultId, docId);
            } catch (err) {
              console.warn(`[registry] evicting ${docId} after a folder delete failed:`, err);
            }
          }
        })();
      });
    }
    return c.json({ ok: true }, 200);
  });

  // ── notes (markdown docs; id == doc_id) ────────────────────────────────────
  //
  // Optional `state` (base64 `Y.encodeStateAsUpdate`) + `textSha256`: the note's
  // first content rides the create, exactly as on `notes/batch` (see
  // `registry/seed-on-register.ts`). One item, so up to `MAX_NOTE_MB` decoded,
  // under a 16 MiB raw body. A body without `state` answers exactly as before;
  // with it, the 200/201 payload adds `seeded`, `content`, `reason`, `sv`.
  // Refusals (402/403/409/400) write neither a row nor state, as before.
  registryRoutes.post("/notes", bodyLimit({ maxSize: 16 * 1024 * 1024 }), async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);

    const body = await c.req.json().catch(() => ({}));
    const { vaultId, folderId, title, relPath } = body;
    if (typeof vaultId !== "string" || typeof relPath !== "string") {
      return c.json({ error: "vaultId and relPath are required" }, 400);
    }
    const requestedDocId = typeof body.docId === "string" && body.docId ? body.docId : undefined;
    // Validated BEFORE registration: a malformed or oversized state gets no row.
    const stateParse = parseState(body.state, body.textSha256 ?? body.textSha, requestedDocId);
    if (!stateParse.ok) {
      return stateParse.code === "note_too_large"
        ? c.json({ error: stateParse.message, code: stateParse.code, seeded: false, content: "refused", reason: "too_large" }, 413)
        : c.json({ error: stateParse.message, code: stateParse.code }, 400);
    }
    const state = stateParse.state;
    const org = await vaultOrg(vaultId);
    if (!org) return c.json({ error: "Unknown vault" }, 404);
    if (!(await orgRole(org, session.userId))) {
      return c.json({ error: "Not a member of this vault" }, 403);
    }
    // A build without vault keys registers nothing in a keyed vault (426),
    // with or without state.
    const outdated = await refuseKeyIncapableClient(c, vaultId);
    if (outdated) return outdated;
    // W3: content into a keyed vault needs this request's key, checked BEFORE
    // registration so a refusal registers nothing.
    let seedCrypto: DocCrypto | undefined;
    if (state) {
      const vkr = await requireVaultKey(c, vaultId);
      if (!vkr.ok) return vkr.response;
      seedCrypto = docCryptoOf(vaultId, vkr);
    }

    // Shared with `/notes/batch` — see `registry/batch-ops.ts registerNote` for
    // the sequence and the incidents each step closes.
    const ctx = registerCtx(vaultId, session.userId);
    const out = await registerNote(ctx, {
      relPath,
      docId: requestedDocId,
      folderId: folderId ?? null,
      title: title ?? null,
      color: body.color,
    });
    if (out.status === "conflict") {
      return c.json({ error: out.message, code: out.code, docId: out.id }, 409);
    }
    if (out.status === "error") {
      if (out.code === "note_limit_reached") return c.json({ error: out.message, code: out.code, limit: ("limit" in out && out.limit) || 20000 }, 402);
      if (out.code === "path_folder_mismatch") return c.json({ error: out.message, code: out.code }, 400);
      if (out.code === "root_frozen") return c.json(ROOT_FROZEN_ERROR, 403);
      if (out.code === "not_readable") return c.json({ error: out.message, code: out.code }, 409);
      if (await refusedForBilling(org)) return c.json(ACCOUNT_READ_ONLY_BODY, 402);
      return c.json(NO_WRITE_ACCESS_ERROR("note"), 403);
    }
    const n = out.row;
    const payload: Record<string, unknown> = {
      id: n.id,
      docId: n.id,
      vaultId,
      folderId: n.folderId,
      title: n.title,
      relPath: n.relPath,
    };
    if (state) {
      // Created, or the SAME id already registered without content: seed it
      // (covered check, then `expectEmpty`). An adopt onto a different winner
      // id writes nothing.
      const sameId = out.status === "created" || (requestedDocId !== undefined && n.id === requestedDocId);
      if (sameId) {
        const seeded = await seedRegistered(vaultId, session.userId, [
          { key: 0, docId: n.id, state, created: out.status === "created" },
        ], seedCrypto);
        Object.assign(payload, seeded.get(0));
      } else {
        Object.assign(payload, { seeded: false, content: "skipped", reason: "adopted" });
      }
    }
    if (out.status === "adopted") return c.json(payload, 200);
    // After the state apply, so a receiver's pull finds content.
    changed(c, vaultId);
    return c.json(payload, 201);
  });

  registryRoutes.get("/notes", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const vaultId = c.req.query("vaultId");
    if (!vaultId) return c.json({ error: "vaultId query param required" }, 400);
    const org = await vaultOrg(vaultId);
    // A vault row that is GONE answers 404, never `200 []`. This is the only
    // thing standing between a teammate's disk and a mass delete: after a vault
    // is deleted or unsynced, every client's readable set is empty, and an
    // empty 200 here reads as "everything you hold was revoked" — the inbound
    // planner would then remove the lot. The listing has to THROW (R1).
    if (!org) return c.json({ error: "vault_not_found" }, 404);
    if (!(await orgRole(org, session.userId))) {
      return c.json({ error: "Not a member of this vault" }, 403);
    }
    const page = readPage(c);
    if (page === "invalid") {
      return c.json({ error: `limit must be an integer 1..${PAGE_LIMIT_MAX}` }, 400);
    }
    // last_edited_* rides this pull deliberately: the file rows that show
    // "edited by X" are already re-fetched on every `registry` frame, so
    // attribution stays live without a second endpoint or a new wire frame.
    const SELECT = `SELECT n.id, n.vault_id, n.folder_id, n.title, n.rel_path, n.doc_id, n.created_by,
              n.created_at, n.updated_at, n.color,
              n.last_edited_by, u.name AS last_edited_by_name, n.last_edited_at
         FROM notes n
         LEFT JOIN "user" u ON u.id = n.last_edited_by
        WHERE n.vault_id = $1 AND n.deleted_at IS NULL`;
    // One row past the limit is read, never returned: it is the only honest
    // proof that another page exists. Ordered by `rel_path COLLATE "C"` against
    // the m030 index, so the cursor is an index seek rather than an offset scan.
    // A later page reuses the first page's set while nothing was announced in
    // between (`permissions/set-builds.ts`): on a 700k-note vault each page
    // rebuilt an 80 MB set, 144 times for one listing.
    const readable = page
      ? await forListingPage(`notes\u0000${session.userId}\u0000${vaultId}`, vaultId, page.after === null, () =>
          listReadableDocsInVault(session.userId, vaultId),
        )
      : await listReadableDocsInVault(session.userId, vaultId);
    let notes: Array<Record<string, unknown>>;
    let nextAfter: string | null = null;
    const onlyNotes = idFilter(readable);
    if (page) {
      ({ rows: notes, nextAfter } = await readablePage(
        async (after, n) =>
          (
            await pool.query(
              `${SELECT}${onlyNotes ? " AND n.id = ANY($4::text[])" : ""} AND ($3::text IS NULL OR n.rel_path COLLATE "C" > $3::text)
                ORDER BY n.rel_path COLLATE "C" LIMIT $2`,
              onlyNotes ? [vaultId, n, after, onlyNotes] : [vaultId, n, after],
            )
          ).rows,
        (n) => n.rel_path as string,
        (n) => readable.has(n.id as string),
        page,
      ));
    } else {
      notes = (
        await pool.query(
          `${SELECT}${onlyNotes ? " AND n.id = ANY($2::text[])" : ""} ORDER BY n.rel_path COLLATE "C"`,
          onlyNotes ? [vaultId, onlyNotes] : [vaultId],
        )
      ).rows.filter((n) => readable.has(n.id));
    }
    const more = nextAfter !== null;
    // Private-by-default: notes the caller can't read are hidden (title/path
    // would leak, and the client would materialize a note it can't sync), and
    // the page is cut AFTER that filter (`readablePage`), so the cursor is
    // always a readable note's path. The client's stop condition stays
    // `nextAfter`, never the count.
    // Tombstones ride the SAME response as the notes, deliberately. The client's
    // whole reason for asking is to subtract one set from the other, and two
    // requests would let a note deleted in between land in neither list (or, on
    // the other ordering, in both) — forcing the client to invent a precedence
    // rule. One request, one snapshot, no rule needed.
    //
    // Which is exactly why a paginated read carries them on the LAST page only:
    // the subtraction is meaningful against the whole listing, never against a
    // page of it, and a client that saw tombstones mid-scan would delete files
    // whose live rows it had not reached yet.
    //
    // Ids only, no path or title: this is the signal that lets a client delete a
    // local file, so it carries the minimum that can justify that.
    if (more) return c.json({ notes, nextAfter });
    const tombstones = await listDeletedReadableDocsInVault(session.userId, vaultId);
    // Two booleans for the empty state of a member who can read nothing yet
    // (owner decision 2026-10-09). Without `hiddenContent` the desktop cannot
    // tell "nothing is shared with you" from "this vault is empty", and without
    // `canCreateRoot` it offers ⌘N where the create would be refused. Last page
    // only, beside the tombstones, so both halves of the client's check (zero
    // readable rows AND something hidden) come from one snapshot. A boolean,
    // never ids: it says that something exists, not what or where.
    const [hiddenContent, canCreateRoot] = await Promise.all([
      vaultHasHiddenContent(vaultId, readable),
      vaultRootWritable(session.userId, org),
    ]);
    return c.json({
      notes,
      tombstones: [...tombstones],
      hiddenContent,
      canCreateRoot,
      ...(page ? { nextAfter: null } : {}),
    });
  });

  // Rename / move a single note (rel_path / folder / title). doc_id unchanged.
  registryRoutes.patch("/notes/:id", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const id = c.req.param("id");
    const body = await c.req.json().catch(() => ({}));
    const { rows } = await pool.query(
      "SELECT vault_id, rel_path, title, folder_id, created_by FROM notes WHERE id = $1 AND deleted_at IS NULL",
      [id],
    );
    const row = rows[0];
    if (!row) return c.json({ error: "Unknown note" }, 404);
    // Edit permission on the note itself (owner/admin, creator, or edit share),
    // not bare membership. This also closes the relocate-to-escalate path: a
    // member with no access to the note can't rename/move it at all.
    if (!(await canEditDoc(session.userId, id))) {
      if (await refusedForBilling(await vaultOrg(row.vault_id))) return c.json(ACCOUNT_READ_ONLY_BODY, 402);
      return c.json({ error: "You cannot modify this note" }, 403);
    }
    const folderId = body.folderId === undefined ? undefined : (body.folderId ?? null);
    // Creator-only rename/move, like delete (a retitle alone is not a move).
    if (
      (typeof body.relPath === "string" && body.relPath !== row.rel_path) ||
      folderId !== undefined
    ) {
      const org = await vaultOrg(row.vault_id);
      const gate = org
        ? await canRenameItem(pool, { orgId: org, userId: session.userId, kind: "note", id })
        : ({ ok: false, code: "rename_not_creator" } as const);
      if (!gate.ok) {
        if (gate.code === "account_read_only") return c.json(ACCOUNT_READ_ONLY_BODY, 402);
        return c.json({ error: RENAME_NOT_CREATOR_MESSAGE, code: gate.code }, 403);
      }
    }
    const moveInput = {
      relPath: typeof body.relPath === "string" ? body.relPath : undefined,
      title: body.title,
      folderId,
    };
    // Brakes on renaming someone else's note (see `registry/rename-guard.ts`):
    // never to a conflict name, and never hundreds at a time.
    if (
      moveInput.relPath !== undefined &&
      moveInput.relPath !== row.rel_path &&
      row.created_by !== session.userId
    ) {
      if (gainsConflictSuffix(row.rel_path, moveInput.relPath)) {
        return c.json(
          {
            error: "A teammate's note can't be renamed to a conflict name. Keep yours as the copy",
            code: "conflict_rename_refused",
          },
          409,
        );
      }
      const budget = takeForeignRename(session.userId, row.vault_id);
      if (!budget.ok) {
        c.header("Retry-After", String(budget.retryAfter));
        return c.json(
          {
            error: "Too many of your teammates' notes renamed at once. Try again shortly",
            code: "rename_rate_limited",
          },
          429,
        );
      }
    }
    // Resolve the destination from the PATH first: a `relPath`-only move to
    // another folder (or out to the root) is a re-parent whether or not the
    // client also said `folderId`, and both gates below must judge the real one.
    // Deleted while the gates above ran (a teammate's delete racing this move):
    // the same answer as a note that was already gone, never a 500.
    const note = await findNote(pool, id);
    if (!note) return c.json({ error: "Unknown note" }, 404);
    let plan;
    try {
      plan = await planNoteMove(pool, note, moveInput);
    } catch (err) {
      if (err instanceof TreeOpError) return c.json(pathFolderMismatch(err), 400);
      throw err;
    }
    // Same rule the folder route has always had, applied here too: moving a note
    // INTO a folder must not be a way to hand out access to it. Folder grants
    // inherit down, so without this a member could take a note only they can read
    // and drop it into a team-shared folder, granting the whole team edit on it.
    if (
      plan.folderId != null &&
      plan.folderId !== row.folder_id &&
      !(await canEditFolder(session.userId, plan.folderId))
    ) {
      if (await refusedForBilling(await vaultOrg(row.vault_id))) return c.json(ACCOUNT_READ_ONLY_BODY, 402);
      return c.json({ error: "You cannot move this note there" }, 403);
    }
    // Dragging a note out to the root is a root creation by another name —
    // unless it already lives there, which is a rename, not a move.
    if (plan.folderId === null && row.folder_id !== null && (await isRootFrozen(row.vault_id))) {
      return c.json(ROOT_FROZEN_ERROR, 403);
    }
    // ...so it needs the same right as creating at the root, like a file move.
    // Without it a member with edit on a group's folder could move a note out
    // to the root, where everyone with a whole-vault level reads it, and then
    // not move it back (2026-11-28 five-app test).
    if (plan.folderId === null && row.folder_id !== null && !(await canCreateIn(session.userId, row.vault_id, null))) {
      if (await refusedForBilling(await vaultOrg(row.vault_id))) return c.json(ACCOUNT_READ_ONLY_BODY, 402);
      return c.json({ error: "You cannot move this note to the top of the vault", code: "no_write_access" }, 403);
    }

    const color = normalizeColor(body.color);
    if (color !== undefined) {
      await pool.query("UPDATE notes SET color = $2 WHERE id = $1", [id, color]);
    }

    try {
      const moved = await moveNote(pool, id, moveInput);
      changed(c, moved.vaultId);
      return c.json(
        {
          id,
          docId: id,
          vaultId: moved.vaultId,
          relPath: moved.relPath,
          title: moved.title,
          folderId: moved.folderId,
          color,
        },
        200,
      );
    } catch (err) {
      if (err instanceof TreeOpError) return c.json({ error: err.message }, 400);
      throw err;
    }
  });

  // Soft-delete a note (keeps its row/doc_id; excluded from the registry list).
  registryRoutes.delete("/notes/:id", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const id = c.req.param("id");
    const { rows } = await pool.query(
      "SELECT vault_id FROM notes WHERE id = $1 AND deleted_at IS NULL",
      [id],
    );
    const row = rows[0];
    if (!row) return c.json({ error: "Unknown note" }, 404);
    // Edit permission required to destroy a note — not bare membership.
    const noteOrg = await vaultOrg(row.vault_id);
    if (!(await canEditDoc(session.userId, id))) {
      if (await refusedForBilling(noteOrg)) return c.json(ACCOUNT_READ_ONLY_BODY, 402);
      return c.json({ error: "You cannot delete this note", code: "no_edit_permission" }, 403);
    }
    const noteGate = noteOrg
      ? await canDeleteItem(pool, { orgId: noteOrg, userId: session.userId, kind: "note", id })
      : ({ ok: false, code: "delete_not_creator" } as const);
    if (!noteGate.ok) {
      if (noteGate.code === "account_read_only") return c.json(ACCOUNT_READ_ONLY_BODY, 402);
      return c.json(deleteRefusal(noteGate.code), 403);
    }
    await pool.query(`UPDATE notes SET ${softDeleteSet("$2")} WHERE id = $1`, [id, session.userId]);
    // Deleted means deleted: its content is purged right after the evictions.
    purgeDeletedSoon([id]);
    // Drop the DERIVED search/graph rows with the note. They are a rebuildable
    // cache of the canonical Yjs state (migration 005), and note_index keeps a
    // full plain-text copy of the body — leaving it behind grew those tables
    // without bound and kept "deleted" content readable server-side. The Yjs
    // doc and the doc_id survive untouched, so re-creating the note re-indexes
    // it on its next store (indexer.scheduleIndex).
    await purgeNoteIndex([id]);
    changed(c, row.vault_id);
    trashChanged(row.vault_id);
    // Kick live editors so their provider re-authenticates and learns the doc
    // is in Trash (pushes into it stay accepted until purge_after). Same as
    // MCP's delete_note; `evictDoc` so the next connect reloads from Postgres.
    try {
      if (deps.evictDoc) await deps.evictDoc(row.vault_id, id);
      else deps.disconnectDoc?.(row.vault_id, id);
    } catch (err) {
      console.warn(`[registry] evicting ${id} after a note delete failed:`, err);
    }
    return c.json({ ok: true }, 200);
  });

  // ── files (generic vault-file <-> doc mapping; id == doc_id) ────────────────
  registryRoutes.post("/files", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const body = await c.req.json().catch(() => ({}));
    const { vaultId, folderId, path } = body;
    if (typeof vaultId !== "string" || typeof path !== "string") {
      return c.json({ error: "vaultId and path are required" }, 400);
    }
    const org = await vaultOrg(vaultId);
    if (!org) return c.json({ error: "Unknown vault" }, 404);
    if (!(await orgRole(org, session.userId))) {
      return c.json({ error: "Not a member of this vault" }, 403);
    }
    // A build without vault keys registers no file in a keyed vault (426): its
    // bytes would be refused anyway, leaving a `files` row with nothing behind it.
    const outdatedClient = await refuseKeyIncapableClient(c, vaultId);
    if (outdatedClient) return outdatedClient;
    // Client-supplied stable id, under either spelling: notes call it `docId`,
    // and the desktop's local `files.id` is sometimes sent as `id`. Both mean
    // the same thing — this doc's identity was minted on the device.
    const docId =
      (typeof body.docId === "string" && body.docId) ||
      (typeof body.id === "string" && body.id) ||
      undefined;
    // Shared with `/files/batch` — see `registry/batch-ops.ts registerFile`.
    const ctx = registerCtx(vaultId, session.userId);
    const out = await registerFile(ctx, { path, docId, folderId: folderId ?? null });
    if (out.status === "error") {
      if (out.code === "note_limit_reached") return c.json({ error: out.message, code: out.code, limit: ("limit" in out && out.limit) || 20000 }, 402);
      if (out.code === "path_folder_mismatch") return c.json({ error: out.message, code: out.code }, 400);
      if (out.code === "transient_file") return c.json({ error: out.message, code: out.code }, 400);
      if (out.code === "root_frozen") return c.json(ROOT_FROZEN_ERROR, 403);
      if (out.code === "not_readable" || out.code === "doc_id_conflict") return c.json({ error: out.message, code: out.code }, 409);
      if (out.code === "rename_not_creator") return c.json({ error: out.message, code: out.code }, 403);
      if (await refusedForBilling(org)) return c.json(ACCOUNT_READ_ONLY_BODY, 402);
      return c.json(NO_WRITE_ACCESS_ERROR("file"), 403);
    }
    const fileRow = out.row;
    if (out.wrote) changed(c, vaultId);
    return c.json(
      {
        id: fileRow.id,
        docId: fileRow.id,
        vaultId,
        folderId: fileRow.folderId,
        path: fileRow.path,
      },
      out.status === "created" ? 201 : 200,
    );
  });

  /**
   * Delete a tree file — the row AND the bytes behind it.
   *
   * The binary counterpart of `DELETE /notes/:id`, and deliberately not its
   * twin. A note is SOFT-deleted because its doc_id, its Yjs history and its
   * tombstone all have work left to do: the tombstone is how a teammate's
   * device tells a deletion from a revocation (`vault-docs.ts`). A file has
   * none of that. It owns no CRDT, `files` has no `deleted_at` column (see
   * migration 023's note), and no client removes a local binary on the strength
   * of a missing server row — so a hard delete costs nobody their bytes and
   * leaves nothing to reconcile. What it DOES do is make the file stop existing
   * for every listing at once: the readable set, `listDocsInVault`, the folder
   * tree, and — because the blobs go with it — `GET /vaults/:id/blobs`, which is
   * the one the desktop's attachment diff reads. Without that last part a file
   * deleted on one device came straight back down on the next pass, which is
   * the bug this route exists for.
   *
   * Idempotent: an id with no row answers 204, not 404. The goal state is "this
   * file is gone", a retried delete (an offline queue draining twice) has
   * reached it, and there is no membership to check on a row that isn't there —
   * so the answer is the same for an id that never existed, which tells a prober
   * nothing.
   */
  registryRoutes.delete("/files/:id", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const id = c.req.param("id");
    const out = await deleteRegisteredFile(session.userId, id);
    if (out.status === "gone") return c.body(null, 204);
    if (out.status === "not_member") return c.json({ error: "Not a member of this vault" }, 403);
    if (out.status === "account_read_only") return c.json(ACCOUNT_READ_ONLY_BODY, 402);
    if (out.status === "forbidden") return c.json(NO_WRITE_ACCESS_ERROR("file"), 403);
    if (out.status === "not_creator") return c.json(deleteRefusal("delete_not_creator"), 403);
    changed(c, out.vaultId);
    return c.body(null, 204);
  });

  return registryRoutes;
}

export type FileDeleteResult =
  | { status: "gone" }
  | { status: "not_member" }
  | { status: "forbidden" }
  | { status: "account_read_only" }
  | { status: "not_creator" }
  | { status: "deleted"; vaultId: string; path: string };

/** 403 body for a refusal from `canDeleteItem` (members delete only what they created). */
export function deleteRefusal(code: DeleteRefusalCode): { error: string; code: DeleteRefusalCode } {
  return {
    error:
      code === "folder_has_others_items"
        ? "This folder holds items someone else created. Only an owner or admin can delete it."
        : "Only the person who created this, or an owner or admin, can delete it.",
    code,
  };
}

/**
 * Delete a registered tree file — row, bytes, tombstone. Shared by
 * `DELETE /api/files/:id` and MCP `delete_file`, so both use one gate.
 * `allowedOrg`: an MCP token is scoped to one org; a row in another org
 * answers `not_member`.
 */
export async function deleteRegisteredFile(
  userId: string,
  id: string,
  allowedOrg?: string,
): Promise<FileDeleteResult> {
    const { rows } = await pool.query<{ vault_id: string; path: string }>(
      "SELECT vault_id, path FROM files WHERE id = $1",
      [id],
    );
    const row = rows[0];
    if (!row) return { status: "gone" };
    const org = await vaultOrg(row.vault_id);
    if (!org || (allowedOrg && org !== allowedOrg) || !(await orgRole(org, userId))) {
      return { status: "not_member" };
    }
    // The SAME gate that let these bytes be uploaded decides who may take them
    // away (`canWriteBlob` → `canCreateIn` on the file's folder): a Read-only
    // vault, a locked share or a sealed posture refuses both ends.
    if (!(await canWriteBlob(userId, { vault_id: row.vault_id, rel_path: row.path, doc_id: id }))) {
      return (await refusedForBilling(org)) ? { status: "account_read_only" } : { status: "forbidden" };
    }
    // Members delete only files they registered; owners/admins delete anything.
    const fileGate = await canDeleteItem(pool, { orgId: org, userId, kind: "file", id });
    if (!fileGate.ok) {
      if (fileGate.code === "account_read_only") return { status: "account_read_only" };
      return { status: "not_creator" };
    }

    // Bytes first, row second. The other order would leave blobs whose `doc_id`
    // resolves to nothing if the process died between the two — and that is
    // exactly the shape `canReadAttachment` falls back to the path heuristic
    // for, i.e. bytes nobody can see and nothing will collect.
    const blobs = await deleteDocBlobs(id, row.vault_id);
    // Tombstone BEFORE the row goes, as a folder delete does. Without it the id
    // simply stops existing, and nothing on the server can say this file was
    // deleted rather than never registered — which is the first question when a
    // device turns up still holding the id. Re-registering the id stays allowed.
    await tombstoneFile(pool, id);
    await pool.query("DELETE FROM files WHERE id = $1", [id]);
    // Ids and counts only — never the path (#267).
    console.info(`[registry] deleted file ${id} in vault ${row.vault_id} and ${blobs} blob(s)`);
    return { status: "deleted", vaultId: row.vault_id, path: row.path };
}

/**
 * Does `vaultId` hold at least one live note or file outside `readable`?
 *
 * Counted, never anti-joined. The old shape was `EXISTS (... NOT EXISTS (SELECT
 * 1 FROM r ...))` over a CTE of the readable ids, and EXISTS plans for the
 * first row: Postgres picked a fast-start Nested Loop Anti Join that compared
 * every live note against every readable id. On a 10.8k-note vault (15.9k
 * readable ids) that was 85.7M comparisons — 13.9 s under EXPLAIN ANALYZE, and
 * the bulk of `GET /api/notes`' ~6.4 s median on production (2026-10-13).
 *
 * Same answer, linear plan: per table, the vault's live rows vs how many of
 * them are in `readable` (`= ANY` → bitmap scan of the primary key). Ids are
 * primary keys, so duplicates in the array cannot inflate a count; a hidden row
 * exists exactly when the two counts differ. ~70 ms on the same vault.
 */
export async function vaultHasHiddenContent(
  vaultId: string,
  readable: Set<string>,
): Promise<boolean> {
  // `readable` is drawn only from this vault's live notes and its files
  // (`listDocsInVault`), so something is hidden exactly when the vault holds
  // more of them than the set: two counts of the vault's own rows, where
  // matching every readable id against the primary keys was among the
  // heaviest reads on the server (most people can read the whole vault).
  const { rows: totals } = await pool.query<{ total: string }>(
    `SELECT (SELECT count(*) FROM notes WHERE vault_id = $1 AND deleted_at IS NULL)
           + (SELECT count(*) FROM files WHERE vault_id = $1) AS total`,
    [vaultId],
  );
  const total = Number(totals[0]?.total ?? 0);
  if (total > readable.size) return true;
  if (total === readable.size) return false;
  // Fewer rows than readable ids: a note in the set was deleted since the set
  // was built (a listing reuses one briefly). Answer exactly.
  const ids = [...readable];
  const { rows } = await pool.query<{ hidden: boolean }>(
    `SELECT (SELECT count(*) FROM notes n
              WHERE n.vault_id = $1 AND n.deleted_at IS NULL)
          <> (SELECT count(*) FROM notes n
              WHERE n.vault_id = $1 AND n.deleted_at IS NULL AND n.id = ANY ($2::text[]))
         OR (SELECT count(*) FROM files f WHERE f.vault_id = $1)
          <> (SELECT count(*) FROM files f WHERE f.vault_id = $1 AND f.id = ANY ($2::text[]))
            AS hidden`,
    [vaultId, ids],
  );
  return rows[0]?.hidden === true;
}
