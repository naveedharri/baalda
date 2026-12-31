import { withNoteQuota } from "../billing/note-quota.js";
import { RegisterBusyError } from "../registry/register-turns.js";
import { createHash, randomUUID } from "node:crypto";
import { config } from "../config.js";
import { pool } from "../db/pool.js";
import { mcpBuckets, NOTES_PER_UNIT, rateLimitKey } from "./rate-limit.js";
import { deleteFolderAs } from "../registry/delete-folder.js";
import { CURRENT_FIRST, SUPERSEDED } from "../blobs/versions.js";
import { resolveResource } from "../permissions/lookup.js";
import { createResolverCache, effectivePermission, type Permission } from "../permissions/resolver.js";
import { listVisibleFolders } from "../permissions/vault-docs.js";
import {
  canCreateIn,
  canEditFolder,
  canReadAttachment,
  filterReadableBlobs,
  vaultRootWritable,
  canDeleteItem,
  canRenameItem,
  RENAME_NOT_CREATOR_MESSAGE,
  billingReadOnly,
  ACCOUNT_READ_ONLY,
} from "../permissions/http-gates.js";
import {
  TreeOpError,
  findFolder,
  findNote,
  folderPathOf,
  moveFolder,
  moveNote,
  planFolderMove,
  planNoteMove,
  resolveFolderParent,
  resolveParentFolder,
  itemName,
} from "../registry/tree-ops.js";
import { indexDoc, newSearchStats, purgeNoteIndex, type NoteSearchHit } from "../index/indexer.js";
import { InvalidSearchCursor, searchPage } from "../index/search-pages.js";
import { searchScope } from "../index/search-scope.js";

/** A search slower than this logs where its time went. */
const SLOW_SEARCH_MS = 5_000;
import { vaultKeyCache } from "../crypto/key-cache.js";
import type { McpAuth } from "./tokens.js";
import {
  NoteTooLargeError,
  noteTooLargeMessage,
  StaleRevisionError,
  replacementOp,
  revisionOf,
  type DocWriter,
  type TextOp,
} from "./doc-writer.js";
import {
  AccessManagementError,
  applyBulkAccess,
  clearTeamAccess,
  getJoinDefault,
  requireAccessManager,
  setJoinDefault,
  type AccessAudience,
  type AccessMode,
  type AccessResource,
} from "../permissions/access-management.js";
import { buildAccessContext, resolveAccessForUser } from "../permissions/resolver.js";
import { softDeleteSet } from "../trash/retention.js";
import { purgeDeletedSoon } from "../trash/service.js";
import { deleteRegisteredFile } from "../http/routes/registry.js";
import { registerCtx, registerFile } from "../registry/batch-ops.js";
import { vaultKeysEnabled } from "../crypto/config.js";
import { KeyRequiredError, KEY_REQUIRED_CODE, loadVkCheck } from "../crypto/transport.js";
import { verifyVk } from "../crypto/vk-check.js";
import { keyVaultNow, serverVaultKey } from "../crypto/server-keys.js";
import type { DocCrypto } from "../crypto/doc-crypto.js";
import { openBlobTextRow } from "../index/sealed-index.js";

/**
 * The CRUD operations the MCP exposes, each one gated by the SAME ACL the rest
 * of the app uses (src/permissions/resolver.ts). Every function takes an
 * McpContext (who is calling + which vault) so the MCP can never reach
 * outside the token's (user, vault) scope.
 *
 * Read ops need `view`; write ops need `edit`; create/delete of folders needs
 * `edit` on the parent (owner/admin get `edit` everywhere).
 */

export interface McpContext {
  auth: McpAuth;
  docWriter: DocWriter;
  /** Force-close live sync sockets for a doc (used on delete). */
  disconnectDoc: (vaultId: string, docId: string) => void;
  /**
   * Announce a folder/note create/delete so connected apps re-pull the tree —
   * the same broadcast the HTTP registry routes fire.
   *
   * Writing the row is only half a write. Without this the note exists in
   * Postgres and nowhere else anyone can see: no `registry-changed` frame goes
   * out, every open sidebar keeps showing the old tree, and the note surfaces
   * only when a client next does a full reconcile — i.e. on restart. MCP is
   * meant to be indistinguishable from a teammate's edit, and a teammate's
   * edit announces itself.
   */
  onRegistryChanged?: (vaultId: string) => void;
  onAclChanged?: (vaultId: string, users?: readonly string[]) => void;
}

/** A tool tried to touch something it may not, or that doesn't exist. */
export class McpToolError extends Error {
  /** Machine-readable refusal code, surfaced on the tool result (e.g. `delete_not_creator`). */
  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}

const KEY_REQUIRED_MESSAGE =
  "This connection does not have this vault's key yet. It picks it up automatically the next time someone on " +
  "the team has Baalda open; if it still fails after that, reconnect Baalda in this app's connector settings " +
  "(for a token, make a new one in Baalda: Vault Settings > MCP).";

/**
 * W3: the caller's verified key for a keyed vault, unwrapped from the token's
 * own wrap for this call (`McpAuth.vaultKeys`, never the process cache).
 * Unkeyed vault or flag off: undefined, today's path. Keyed vault without a
 * usable key: a hard `key_required` refusal BEFORE anything is read or written.
 */
async function vaultCrypto(auth: McpAuth, vaultId: string): Promise<DocCrypto | undefined> {
  if (!vaultKeysEnabled()) return undefined;
  let state = await loadVkCheck(vaultId);
  if (!state) {
    // Not keyed yet: keyed first (when the server may), so this call's
    // write is sealed at once. Otherwise unkeyed, as before.
    await keyVaultNow(vaultId);
    state = await loadVkCheck(vaultId);
    if (!state) return undefined;
  }
  const held = auth.vaultKeys?.get(vaultId);
  if (held && held.generation === state.generation) return { vaultId, key: held.key, generation: held.generation };
  // The token carries no key for this vault (made before it was keyed, or
  // after keys moved to the server): the server's own copy.
  const own = await serverVaultKey(vaultId, undefined, { state });
  if (!own) throw new McpToolError(KEY_REQUIRED_MESSAGE, KEY_REQUIRED_CODE);
  return { vaultId, key: own.key, generation: own.generation };
}

/**
 * W3: re-index a keyed vault's note with THIS call's key, so the write is
 * searchable with no desktop online (background indexing only has the keys of
 * connected members). Unkeyed: nothing to do here, the usual queue indexes it.
 * Best-effort: the write is already durable.
 */
async function indexWithCallKey(docId: string, crypto: DocCrypto | undefined): Promise<void> {
  if (!crypto) return;
  // A write with a key unwrapped from this token/grant keeps the vault keyed
  // for background work (idle versions ~10 min later, the index queue), as a
  // connected member would. One-way: the call itself never reads the cache.
  // Verified against the vault's check first: a wrong key in the cache would
  // seal background writes the members could not open.
  try {
    const state = await loadVkCheck(crypto.vaultId);
    if (state && state.generation === crypto.generation && verifyVk(crypto.key, crypto.vaultId, state.vkCheck)) {
      vaultKeyCache.holdForRequest(crypto.vaultId, crypto.key, crypto.generation);
    }
  } catch (err) {
    console.warn("[mcp] could not hold the call's key for background work:", (err as Error).message);
  }
  try {
    await indexDoc(docId, pool, crypto);
  } catch (err) {
    console.warn(`[mcp] keyed re-index of ${docId} failed:`, (err as Error).message);
  }
}

// What an AI tool is told, and only that: AI app directories don't allow an
// answer that names or sells a plan. The app itself says what to do.
const VAULT_READ_ONLY_MESSAGE = "This vault is read-only at the moment. Its owner can see why in the Baalda app.";
const VAULT_FULL_MESSAGE = "This vault can't take more notes at the moment. Its owner can see why in the Baalda app.";

/** A write refusal: `account_read_only` when the vault's billing account has
 *  lapsed, else the caller's ordinary message. */
async function writeRefusal(orgId: string, message: string, code?: string): Promise<McpToolError> {
  try {
    if (await billingReadOnly(orgId)) return new McpToolError(VAULT_READ_ONLY_MESSAGE, ACCOUNT_READ_ONLY.code);
  } catch { /* fall through to the ordinary refusal */ }
  return new McpToolError(message, code);
}

/** Members rename/move only what they created; owners/admins anything (`canRenameItem`). */
async function requireRenamable(
  ctx: McpContext,
  kind: "note" | "file" | "folder",
  id: string,
): Promise<void> {
  const gate = await canRenameItem(pool, {
    orgId: ctx.auth.organizationId,
    userId: ctx.auth.userId,
    kind,
    id,
  });
  if (gate.ok) return;
  throw await writeRefusal(ctx.auth.organizationId, RENAME_NOT_CREATOR_MESSAGE, gate.code);
}

/** Members delete only what they created; owners/admins delete anything (`canDeleteItem`). */
async function requireDeletable(
  ctx: McpContext,
  kind: "note" | "file" | "folder",
  id: string,
): Promise<void> {
  const gate = await canDeleteItem(pool, {
    orgId: ctx.auth.organizationId,
    userId: ctx.auth.userId,
    kind,
    id,
  });
  if (gate.ok) return;
  throw await writeRefusal(
    ctx.auth.organizationId,
    gate.code === "folder_has_others_items"
      ? "This folder holds items someone else created. Only an owner or admin can delete it."
      : "Only the person who created this, or an owner or admin, can delete it.",
    gate.code,
  );
}

function accessToolError(error: unknown): never {
  if (error instanceof AccessManagementError) throw new McpToolError(error.message, error.code);
  throw error;
}

export async function getAccessDefaultTool(ctx: McpContext) {
  try {
    return { mode: await getJoinDefault(ctx.auth.organizationId, ctx.auth.userId) };
  } catch (error) {
    accessToolError(error);
  }
}

export async function setAccessDefaultTool(ctx: McpContext, mode: AccessMode) {
  try {
    return { mode: await setJoinDefault(ctx.auth.organizationId, ctx.auth.userId, mode) };
  } catch (error) {
    accessToolError(error);
  }
}

export async function manageAccessTool(
  ctx: McpContext,
  resources: AccessResource[],
  audience: AccessAudience,
  mode: AccessMode | "inherit",
) {
  try {
    if (mode === "inherit") {
      if (audience.type !== "org") throw new McpToolError("inherit is only for the org audience", "invalid_argument");
      return await clearTeamAccess(
        { organizationId: ctx.auth.organizationId, actorUserId: ctx.auth.userId, resources },
        { disconnectDoc: ctx.disconnectDoc, onAclChanged: ctx.onAclChanged },
      );
    }
    return await applyBulkAccess(
      {
        organizationId: ctx.auth.organizationId,
        actorUserId: ctx.auth.userId,
        resources,
        audience,
        mode,
      },
      { disconnectDoc: ctx.disconnectDoc, onAclChanged: ctx.onAclChanged },
    );
  } catch (error) {
    accessToolError(error);
  }
}

export async function listResourceAccessTool(
  ctx: McpContext,
  resourceType: "folder" | "file",
  resourceId: string,
) {
  try {
    await requireAccessManager(ctx.auth.organizationId, ctx.auth.userId);
    const resource = await resolveResource(resourceType, resourceId);
    if (!resource || resource.organizationId !== ctx.auth.organizationId) {
      throw new McpToolError("Unknown resource or outside this token's vault", "not_found");
    }
    const accessContext = await buildAccessContext(resourceType, resourceId);
    if (!accessContext) throw new McpToolError("Unknown resource", "not_found");
    const { rows } = await pool.query<{
      user_id: string;
      role: string;
      name: string | null;
      email: string | null;
    }>(
      `SELECT m."userId" AS user_id, m.role, u.name, u.email
         FROM member m JOIN "user" u ON u.id = m."userId"
        WHERE m."organizationId" = $1`,
      [ctx.auth.organizationId],
    );
    return Promise.all(
      rows.map(async (member) => ({
        userId: member.user_id,
        name: member.name,
        email: member.email,
        role: member.role,
        ...(await resolveAccessForUser(accessContext, member.user_id, member.role)),
      })),
    );
  } catch (error) {
    accessToolError(error);
  }
}

function relPathStem(relPath: string): string {
  const base = relPath.split("/").pop() ?? relPath;
  return base.replace(/\.[^.]+$/, "");
}

// ── scope + permission guards ───────────────────────────────────────────────

/** Confirm a vault (a `vaults` note-collection row) exists and is in scope —
 *  i.e. it belongs to the token's vault (the organization) — and return its id.
 *
 *  Agents often pass what they were shown instead of the collection id: the
 *  organization id the token is bound to, or the vault's name from
 *  `list_vaults`. Both name exactly one collection when they match, so they
 *  resolve to it rather than failing; anything else is refused with the ids
 *  this token CAN use, so the retry is one step. Only this token's own vaults
 *  are ever listed or matched. */
async function requireVaultInScope(auth: McpAuth, vaultId: string): Promise<string> {
  const { rows } = await pool.query<{ id: string; name: string }>(
    "SELECT id, name FROM vaults WHERE organization_id = $1 ORDER BY created_at ASC",
    [auth.organizationId],
  );
  if (rows.some((r) => r.id === vaultId)) return vaultId;
  if (vaultId === auth.organizationId && rows.length === 1) return rows[0].id;
  const byName = rows.filter((r) => r.name.trim().toLowerCase() === vaultId.trim().toLowerCase());
  if (byName.length === 1) return byName[0].id;
  // One answer for "no such id" and "another team's id": a differing message
  // would let a token probe which ids exist outside its vault.
  const valid = rows.map((r) => `${r.id} (${r.name})`).join(", ");
  throw notFound("vault", vaultId, valid ? `. Use a vaultId from list_vaults: ${valid}` : "");
}

/** The only vault this token reaches, for a call that left `vaultId` out. */
export async function onlyVaultOf(auth: McpAuth): Promise<string | null> {
  const { rows } = await pool.query<{ id: string }>("SELECT id FROM vaults WHERE organization_id = $1 LIMIT 2", [
    auth.organizationId,
  ]);
  return rows.length === 1 ? rows[0].id : null;
}

/** The refusal for an id that does not exist OR lives outside the token's vault. */
function outOfScope(kind: "vault" | "folder" | "note" | "file", id: string): string {
  return `Unknown ${kind}, or it is outside the scope of this token: ${id}`;
}

/** {@link outOfScope} as a tool error, coded so the metrics can count it. */
function notFound(kind: "vault" | "folder" | "note" | "file", id: string, hint = ""): McpToolError {
  return new McpToolError(outOfScope(kind, id) + hint, "not_found");
}

/** {@link requireVaultInScope} for an item lookup: refuse with the ITEM's
 *  not-found answer, so a foreign item reads exactly like a missing one. */
async function requireItemVaultInScope(
  auth: McpAuth,
  kind: "folder" | "file",
  id: string,
  vaultId: string | undefined,
): Promise<string> {
  if (vaultId) {
    const { rows } = await pool.query<{ organization_id: string }>(
      "SELECT organization_id FROM vaults WHERE id = $1",
      [vaultId],
    );
    if (rows[0]?.organization_id === auth.organizationId) return vaultId;
  }
  throw notFound(kind, id);
}

/**
 * Deleting something that is already deleted: the end state the caller asked
 * for already holds, so the delete tools answer success with `alreadyDeleted`
 * instead of "Unknown …". Agents retry deletes (a lost response, a note that
 * went with its folder) and each retry used to count as a failed call. Only
 * this token's own vault is consulted, so it reveals nothing outside it.
 */
async function tombstonedInScope(
  auth: McpAuth,
  table: "folder_tombstones" | "file_tombstones",
  id: string,
): Promise<boolean> {
  const { rows } = await pool.query(
    `SELECT 1 FROM ${table} t JOIN vaults v ON v.id = t.vault_id
      WHERE t.id = $1 AND v.organization_id = $2`,
    [id, auth.organizationId],
  );
  return rows.length > 0;
}

/** A soft-deleted note in this token's vault that the caller could read. */
async function noteAlreadyDeleted(auth: McpAuth, docId: string): Promise<boolean> {
  const { rows } = await pool.query(
    `SELECT 1 FROM notes n JOIN vaults v ON v.id = n.vault_id
      WHERE n.id = $1 AND n.deleted_at IS NOT NULL AND v.organization_id = $2`,
    [docId, auth.organizationId],
  );
  if (rows.length === 0) return false;
  const perm = await effectivePermission(auth.userId, docId, pool, undefined, { includeDeleted: true });
  return perm !== "none";
}

/**
 * Highest permission the caller has to CREATE/DELETE inside a folder: admins
 * get `edit`; otherwise the max `edit` share on the folder or any ancestor.
 * A null folder is the vault root, judged like HTTP (`vaultRootWritable`).
 *
 * A lock on the folder (or any ancestor) makes it read-only for EVERYONE,
 * owners/admins included — the same deny-overlay `effectivePermission` applies
 * to note edits. It is checked before the admin short-circuit so create/delete
 * of notes and subfolders is blocked inside a locked folder, not just edits to
 * existing notes.
 */
async function folderWritePermission(
  auth: McpAuth,
  folderId: string | null,
): Promise<Permission> {
  // The vault root has no folder row to resolve against, so it can't go through
  // `canEditFolder`. It goes through the same root gate as HTTP
  // (`canCreateIn(…, null)` → `vaultRootWritable`): Can edit everything opens
  // it (a person's own level or a group's whole-vault edit), a Read-only or
  // sealed vault closes it for everyone else, billing lapse closes it for all.
  // It used to be admin-only here, so someone the board shows on Can edit
  // everything (a person or an agent) was refused a root note over MCP while
  // the app made it, and could still create one in a folder and move it out
  // (moves already used this gate): two doors with different locks.
  if (!folderId) {
    return (await vaultRootWritable(auth.userId, auth.organizationId)) ? "edit" : "none";
  }
  // Otherwise defer to the HTTP gate rather than keeping a second implementation.
  // The copy that used to live here was missing the creator rule, so a member who
  // made a folder in the app could rename and delete it over HTTP but couldn't
  // create a note in it over MCP — two doors onto the same data with different
  // locks. `canEditFolder` also checks membership, which this didn't.
  return (await canEditFolder(auth.userId, folderId)) ? "edit" : "none";
}

// ── vaults / folders ────────────────────────────────────────────────────────

/**
 * Who this connection acts for (#423): the person (or agent account) the
 * token belongs to, the vault, their role and the rules the server applies to
 * them. The per-item answer stays the server's: every write is checked again.
 */
export async function whoami(ctx: McpContext) {
  const { rows } = await pool.query<{
    id: string;
    name: string;
    email: string;
    role: string;
    vault_name: string;
    agent: boolean;
  }>(
    `SELECT u.id, u.name, u.email, m.role, o.name AS vault_name,
            EXISTS (SELECT 1 FROM agent_accounts a WHERE a.user_id = u.id) AS agent
       FROM "user" u
       JOIN member m ON m."userId" = u.id AND m."organizationId" = $2
       JOIN organization o ON o.id = m."organizationId"
      WHERE u.id = $1`,
    [ctx.auth.userId, ctx.auth.organizationId],
  );
  const me = rows[0];
  if (!me) throw new McpToolError("This connection no longer belongs to a member of the vault.", "no_access");
  const manages = me.role === "owner" || me.role === "admin";
  return {
    userId: me.id,
    name: me.name || null,
    // An agent account's address is a placeholder nobody reads.
    email: me.agent ? null : me.email,
    agent: me.agent,
    vault: { orgId: ctx.auth.organizationId, name: me.vault_name },
    role: me.role,
    rules: [
      "Only notes and files this account may read are listed or searched; others do not exist for it.",
      "An edit to something this account may only view is refused (no_edit_permission).",
      manages
        ? "This account may delete, rename and move anything it can edit."
        : "This account may delete, rename or move only what it created; anything else is refused.",
      "Comments in notes are written %%Name: text%%. Reply by adding %%YourName: reply%% right after the comment you answer (edit_note); never change or remove anyone else's.",
      "The server checks every write again, so its answer is the final word.",
    ],
  };
}

export async function listVaults(ctx: McpContext) {
  const { rows } = await pool.query<{ id: string; name: string }>(
    "SELECT id, name FROM vaults WHERE organization_id = $1 ORDER BY created_at ASC",
    [ctx.auth.organizationId],
  );
  return rows.map((r) => ({ vaultId: r.id, name: r.name }));
}

export async function listFolders(ctx: McpContext, vaultId: string) {
  vaultId = await requireVaultInScope(ctx.auth, vaultId);
  const rows = await listVisibleFolders(ctx.auth.userId, vaultId);
  return rows.map((r) => ({
    folderId: r.id,
    parentId: r.parent_id,
    name: r.name,
    path: r.path,
  }));
}

/**
 * Refuse a root-level create when the vault's root is frozen.
 *
 * The MCP surface has to honour the same latch as the HTTP registry, and for
 * the same reason: an assistant asked to "add a note" with no folder in mind is
 * one of the likelier ways a stray root file appears.
 */
async function assertRootNotFrozen(
  vaultId: string,
  parentId: string | null,
  action: "create" | "move" = "create",
): Promise<void> {
  if (parentId) return;
  const { rows } = await pool.query<{ root_frozen: boolean }>(
    "SELECT root_frozen FROM vaults WHERE id = $1",
    [vaultId],
  );
  if (rows[0]?.root_frozen) {
    throw new McpToolError(
      `This vault's root is frozen. ${action === "move" ? "Move" : "Create"} this inside a folder instead.`,
      "root_frozen",
    );
  }
}

const NOT_READABLE_MESSAGE = "Something already exists at this path that you do not have access to.";

/**
 * An adopt by path answers only for an item the caller can see on its own,
 * like HTTP's `canSeeFolder` / `canAdoptDoc` (registry/batch-ops.ts). Edit on
 * the parent alone is not enough: a group's No access, a Private item or an
 * "Only what's shared" vault hides an item inside a folder the caller edits.
 */
async function folderVisibleTo(auth: McpAuth, vaultId: string, folderId: string): Promise<boolean> {
  const rows = await listVisibleFolders(auth.userId, vaultId, pool);
  return rows.some((f) => f.id === folderId);
}

/**
 * The refusal for a place to create in. A folder the caller can't see is
 * answered like one that isn't there, whether it was named by its id or path.
 */
async function hiddenParent(
  auth: McpAuth,
  vaultId: string,
  path: string,
  named: string | null | undefined,
  found: string | null,
): Promise<McpToolError | null> {
  const id = named ?? found;
  if (!id || (await folderVisibleTo(auth, vaultId, id))) return null;
  const dir = path.split("/").slice(0, -1).join("/");
  return new McpToolError(named ? "Unknown folder" : `No folder at "${dir}". Create it first`, "invalid_target");
}

export async function createFolder(
  ctx: McpContext,
  input: { vaultId: string; name: string; path: string; parentId?: string | null },
) {
  input = { ...input, vaultId: await requireVaultInScope(ctx.auth, input.vaultId) };
  // `path` is authoritative; `parentId` must be the folder at its dirname or is
  // resolved from it. Done before the permission check so the check judges the
  // real parent (see `resolveParentFolder`).
  let parentId: string | null;
  let storedPath: string;
  try {
    const loc = await resolveFolderParent(pool, input.vaultId, input.path, input.parentId ?? null);
    parentId = loc.folderId;
    storedPath = loc.relPath;
  } catch (err) {
    if (err instanceof TreeOpError) {
      throw (await hiddenParent(ctx.auth, input.vaultId, input.path, input.parentId, null)) ?? new McpToolError(err.message, "invalid_target");
    }
    throw err;
  }
  if ((await folderWritePermission(ctx.auth, parentId)) !== "edit") {
    const hidden = await hiddenParent(ctx.auth, input.vaultId, input.path, input.parentId, parentId);
    if (hidden) throw hidden;
    throw await writeRefusal(ctx.auth.organizationId, "You do not have edit access to create a folder here", "no_access");
  }
  // Adopt an existing row at this path instead of inserting a duplicate, exactly
  // as `POST /api/folders` does. Matched case-insensitively and echoing the
  // stored spelling: `Ideas` and `ideas` are one directory on macOS/Windows, and
  // an assistant that creates the second one forks the subtree into two rows the
  // desktop then ping-pongs between (see `samePath`). Idempotent is also just
  // the right shape for a tool an LLM retries.
  const existing = await pool.query<{ id: string; name: string; path: string }>(
    `SELECT id, name, path FROM folders
      WHERE vault_id = $1 AND vault_path_key(path) = vault_path_key($2)
      ORDER BY created_at ASC, id ASC LIMIT 1`,
    [input.vaultId, storedPath],
  );
  if (existing.rows[0]) {
    const row = existing.rows[0];
    if (!(await folderVisibleTo(ctx.auth, input.vaultId, row.id))) {
      throw new McpToolError(NOT_READABLE_MESSAGE, "not_readable");
    }
    return { folderId: row.id, parentId, name: row.name, path: row.path, adopted: true };
  }
  // After the adopt path: freezing the root must not break re-registering a
  // root folder that already exists.
  await assertRootNotFrozen(input.vaultId, parentId);

  const id = randomUUID();
  try {
    await pool.query(
      // `created_by` matters beyond bookkeeping: it's what `canEditFolder` and
      // `listVisibleFolders` use to give a non-admin rights over folders they made.
      // Omitting it (as this did) meant a member who created a folder through an
      // assistant couldn't see it in their own sidebar or rename it in the app.
      `INSERT INTO folders (id, vault_id, parent_id, name, path, sort, created_by)
       VALUES ($1, $2, $3, $4, $5, 0, $6)`,
      [id, input.vaultId, parentId, itemName(input.name), storedPath, ctx.auth.userId],
    );
  } catch (err) {
    // Lost the race against a concurrent create at this path (unique index
    // `folders_vault_path_uq` m022, or `folders_vault_path_ci_uq` m023 for a
    // case-variant): adopt the winner, same as the HTTP route.
    if ((err as { code?: string }).code === "23505") {
      const winner = await pool.query<{ id: string; name: string; path: string }>(
        `SELECT id, name, path FROM folders
          WHERE vault_id = $1 AND vault_path_key(path) = vault_path_key($2)
          ORDER BY created_at ASC, id ASC LIMIT 1`,
        [input.vaultId, storedPath],
      );
      const w = winner.rows[0];
      if (w) {
        if (!(await folderVisibleTo(ctx.auth, input.vaultId, w.id))) {
          throw new McpToolError(NOT_READABLE_MESSAGE, "not_readable");
        }
        return { folderId: w.id, parentId, name: w.name, path: w.path, adopted: true };
      }
    }
    throw err;
  }
  ctx.onRegistryChanged?.(input.vaultId);
  return { folderId: id, parentId, name: input.name, path: input.path, adopted: false };
}

/**
 * Delete a folder. Empty-only by default; `recursive` also deletes its contents.
 *
 * The refusal stays the default deliberately. An assistant that has been getting
 * "Folder is not empty" as a brake should not start removing subtrees on the same
 * tool call it always used — destruction has to be asked for, and asking for it
 * leaves `recursive: true` visible in the tool log.
 */
export async function deleteFolder(
  ctx: McpContext,
  folderId: string,
  opts: { recursive?: boolean } = {},
) {
  const { rows } = await pool.query<{ vault_id: string }>(
    "SELECT vault_id FROM folders WHERE id = $1",
    [folderId],
  );
  if (!rows[0] && (await tombstonedInScope(ctx.auth, "folder_tombstones", folderId))) {
    return { deleted: folderId, deletedNotes: 0, alreadyDeleted: true };
  }
  const vaultId = await requireItemVaultInScope(ctx.auth, "folder", folderId, rows[0]?.vault_id);
  if ((await folderWritePermission(ctx.auth, folderId)) !== "edit") {
    throw await writeRefusal(ctx.auth.organizationId, "You do not have edit access to delete this folder", "no_access");
  }
  // The code first (what is refused, before why); judged again with the delete.
  await requireDeletable(ctx, "folder", folderId);
  const out = await deleteFolderAs({
    orgId: ctx.auth.organizationId,
    userId: ctx.auth.userId,
    folderId,
    onlyIfEmpty: !opts.recursive,
  });
  if (!out.ok) {
    if (out.code === "folder_not_empty") {
      throw new McpToolError(
        "Folder is not empty. Move its contents first, or pass recursive: true to delete them with it",
        "folder_not_empty",
      );
    }
    if (out.code === "no_edit_permission") {
      throw new McpToolError("Something in this folder is view-only for you, so it can't be deleted", "no_access");
    }
    await requireDeletable(ctx, "folder", folderId);
    throw new McpToolError("This folder just changed. Look again, then try once more", "no_access");
  }
  const { deletedNoteIds } = out;
  // Same trailing work as `delete_note`: drop derived index rows and kick anyone
  // whose editor is still attached to a doc that no longer exists.
  await purgeNoteIndex(deletedNoteIds);
  for (const docId of deletedNoteIds) ctx.disconnectDoc(vaultId, docId);
  purgeDeletedSoon(deletedNoteIds);
  ctx.onRegistryChanged?.(vaultId);
  return { deleted: folderId, deletedNotes: deletedNoteIds.length };
}

/**
 * Rename and/or move a folder, taking its whole subtree with it. Every descendant
 * path is rewritten and every id preserved, so backlinks and edit history survive.
 */
export async function moveFolderTool(
  ctx: McpContext,
  input: { folderId: string; path?: string; name?: string; parentId?: string | null },
) {
  const folder = await findFolder(pool, input.folderId);
  await requireItemVaultInScope(ctx.auth, "folder", input.folderId, folder?.vault_id);
  if (!folder) throw notFound("folder", input.folderId);
  if ((await folderWritePermission(ctx.auth, input.folderId)) !== "edit") {
    throw await writeRefusal(ctx.auth.organizationId, "You do not have edit access to move this folder", "no_access");
  }
  await requireRenamable(ctx, "folder", input.folderId);
  // Re-parenting must not be a way to change inherited access, so edit on the
  // destination is required too — but only for a real folder. `parentId: null`
  // means the vault root, which `folderWritePermission` treats as admin-only;
  // applying that here would make moving to the root admin-only over MCP while
  // HTTP allows it for the same user (it short-circuits on null the same way).
  const moveInput = { path: input.path, name: input.name, parentId: input.parentId };
  // Judge the RESOLVED destination: a `path`-only move is a re-parent too.
  let plan;
  try {
    plan = await planFolderMove(pool, folder, moveInput);
  } catch (err) {
    if (err instanceof TreeOpError) throw new McpToolError(err.message, "invalid_target");
    throw err;
  }
  if (
    plan.parentId != null &&
    plan.parentId !== folder.parent_id &&
    (await folderWritePermission(ctx.auth, plan.parentId)) !== "edit"
  ) {
    throw await writeRefusal(ctx.auth.organizationId, "You do not have edit access to the destination folder", "no_access");
  }
  // Moving a folder OUT to the root is a root creation by another name — the
  // same latch the HTTP registry honours (a rename in place at root is fine).
  if (plan.parentId === null && folder.parent_id !== null) {
    await assertRootNotFrozen(folder.vault_id, null, "move");
    // ...and needs the right to create at the root, as over HTTP.
    if (!(await canCreateIn(ctx.auth.userId, folder.vault_id, null))) {
      throw await writeRefusal(ctx.auth.organizationId, "You do not have permission to move this folder to the top of the vault", "no_access");
    }
  }
  try {
    const moved = await moveFolder(pool, input.folderId, moveInput);
    ctx.onRegistryChanged?.(moved.vaultId);
    return { folderId: moved.id, name: moved.name, path: moved.path };
  } catch (err) {
    if (err instanceof TreeOpError) throw new McpToolError(err.message, "invalid_target");
    throw err;
  }
}

/** Rename, retitle, and/or move a single note. Its docId never changes. */
export async function moveNoteTool(
  ctx: McpContext,
  input: { docId: string; relPath?: string; title?: string; folderId?: string | null },
) {
  const note = await requireEditableNote(ctx.auth, input.docId);
  if ((input.relPath !== undefined && input.relPath !== note.rel_path) || input.folderId !== undefined) {
    await requireRenamable(ctx, "note", input.docId);
  }
  const moveInput = { relPath: input.relPath, title: input.title, folderId: input.folderId };
  // Judge the RESOLVED destination: `relPath` alone can move the note to another
  // folder or out to the root, and both gates below must see that.
  // Deleted while the gates above ran: the same answer as an unknown note.
  const row = await findNote(pool, input.docId);
  if (!row) throw notFound("note", input.docId);
  let plan;
  try {
    plan = await planNoteMove(pool, row, moveInput);
  } catch (err) {
    if (err instanceof TreeOpError) throw new McpToolError(err.message, "invalid_target");
    throw err;
  }
  // Moving a note INTO a folder inherits that folder's grants, so it needs edit
  // on the destination as well as on the note. Same null-is-the-root carve-out as
  // `moveFolderTool`.
  if (
    plan.folderId != null &&
    plan.folderId !== note.folder_id &&
    (await folderWritePermission(ctx.auth, plan.folderId)) !== "edit"
  ) {
    throw await writeRefusal(ctx.auth.organizationId, "You do not have edit access to the destination folder", "no_access");
  }
  // Same root-freeze latch as HTTP's PATCH /api/notes/:id: dragging a note out
  // to a frozen root is refused; a rename in place at root is allowed.
  if (plan.folderId === null && note.folder_id !== null) {
    await assertRootNotFrozen(note.vault_id, null, "move");
    // ...and needs the right to create at the root, as over HTTP.
    if (!(await canCreateIn(ctx.auth.userId, note.vault_id, null))) {
      throw await writeRefusal(ctx.auth.organizationId, "You do not have permission to move this note to the top of the vault", "no_access");
    }
  }
  try {
    const moved = await moveNote(pool, input.docId, moveInput);
    ctx.onRegistryChanged?.(moved.vaultId);
    return {
      docId: moved.id,
      relPath: moved.relPath,
      title: moved.title,
      folderId: moved.folderId,
    };
  } catch (err) {
    if (err instanceof TreeOpError) throw new McpToolError(err.message, "invalid_target");
    throw err;
  }
}

// ── notes (markdown docs) ─────────────────────────────────────────────────────

/** Page size used when `cursor` is given without `limit`. */
export const LIST_NOTES_DEFAULT_PAGE = 500;
/** Largest page `list_notes` hands back in one call. */
export const LIST_NOTES_MAX_PAGE = 5000;
/**
 * Rows read per query while a page fills. Never fewer: a small page in a vault
 * where most notes are hidden from the caller read the whole vault two rows a
 * query, thousands of queries for one cheap call.
 */
export const LIST_NOTES_SCAN_CHUNK = 1000;
/**
 * An unpaged list_notes is read and resolved this many notes at a time (the
 * answer is the same), and refused past {@link LIST_NOTES_UNPAGED_MAX} notes,
 * since the whole list, its access answers and the JSON grow with the vault.
 */
export const LIST_NOTES_UNPAGED_MAX = 100_000;
let unpagedChunk = 5000;
let unpagedMax = LIST_NOTES_UNPAGED_MAX;
/** Tests only: smaller chunks and bound. */
export function setUnpagedListBoundsForTests(chunk: number, max: number): void {
  unpagedChunk = chunk;
  unpagedMax = max;
}

export interface ListedNote {
  docId: string;
  folderId: string | null;
  title: string;
  relPath: string;
  permission: Permission;
  updatedAt: string;
}

/** Opaque keyset cursor over `(rel_path in byte order, id)`, the listing's sort
 *  order: the order of the path index, so a page reads only its own rows. */
interface NotesCursor {
  relPath: string;
  id: string;
  /** Handed out before pages were in byte order: that listing goes on in the order
   *  it began with, or its remaining pages would leave notes out. */
  oldOrder: boolean;
}

function encodeNotesCursor(c: NotesCursor): string {
  return Buffer.from(JSON.stringify([c.relPath, c.id, ...(c.oldOrder ? [] : [1])]), "utf8").toString("base64url");
}

function decodeNotesCursor(cursor: string): NotesCursor {
  try {
    const v: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (
      Array.isArray(v) &&
      (v.length === 2 || (v.length === 3 && v[2] === 1)) &&
      typeof v[0] === "string" &&
      typeof v[1] === "string"
    ) {
      return { relPath: v[0], id: v[1], oldOrder: v.length === 2 };
    }
  } catch {
    // fall through to the refusal
  }
  throw new McpToolError("Invalid cursor: pass the nextCursor from a previous list_notes call", "invalid_argument");
}

/**
 * SQL: `rel_path` starts with the text in `param`. The range lets the path index
 * find those rows (the test beside it alone read every note of the vault); its end is
 * the prefix with its last character moved on by one, or left out when no character
 * follows it.
 */
function pathStartsWith(params: unknown[], prefix: string): string {
  params.push(prefix);
  const at = `$${params.length}`;
  let sql = ` AND left(rel_path, length(${at})) = ${at} AND rel_path COLLATE "C" >= ${at}`;
  const chars = [...prefix];
  const last = chars.pop()?.codePointAt(0) ?? 0;
  const next = last + 1;
  const isCharacter = (c: number) => c <= 0x10ffff && (c < 0xd800 || c > 0xdfff);
  if (isCharacter(last) && isCharacter(next)) {
    params.push(chars.join("") + String.fromCodePoint(next));
    sql += ` AND rel_path COLLATE "C" < $${params.length}`;
  }
  return sql;
}

/**
 * List the notes the caller can read.
 *
 * With neither `limit` nor `cursor` this returns EVERY readable note as a bare
 * array, exactly as before: existing scripts depend on that shape. With either,
 * it returns one page `{ results, nextCursor }`, keyset-paged on
 * `(rel_path, id)` in byte order. Permission filtering happens before the page is cut, so a
 * page is short only when it is the last one, and `nextCursor` is null exactly
 * then. `pathPrefix` keeps notes whose relPath starts with it (case-sensitive).
 */
export async function listNotes(
  ctx: McpContext,
  vaultId: string,
  folderId?: string | null,
  opts: { limit?: number; cursor?: string; pathPrefix?: string } = {},
): Promise<ListedNote[] | { results: ListedNote[]; nextCursor: string | null }> {
  vaultId = await requireVaultInScope(ctx.auth, vaultId);
  const paged = opts.limit !== undefined || opts.cursor !== undefined;
  let pageSize = Number.POSITIVE_INFINITY;
  if (paged) {
    const raw = opts.limit ?? LIST_NOTES_DEFAULT_PAGE;
    if (!Number.isInteger(raw) || raw < 1) {
      throw new McpToolError("limit must be a positive integer", "invalid_argument");
    }
    pageSize = Math.min(raw, LIST_NOTES_MAX_PAGE);
  }
  let after = opts.cursor !== undefined ? decodeNotesCursor(opts.cursor) : null;
  const firstAfter = after;
  const oldOrder = after?.oldOrder ?? false;
  const byPath = oldOrder ? "rel_path" : 'rel_path COLLATE "C"';

  // effectivePermission honours role AND locks, and never returns 'none' for an
  // admin — so this both filters (members see only what's shared) and reports an
  // accurate permission (a locked note shows 'view' even for an owner/admin).
  const out: ListedNote[] = [];
  // One request-scoped cache, prefetched per fetched chunk (it merges across
  // calls): the same per-doc resolver, answered from three batch reads instead
  // of ~8 queries per note (#263). See `permissions/resolver.ts ResolverCache`.
  // A paged call only prefetches its own page, not the whole vault.
  const resolverCache = createResolverCache();
  if (!paged) {
    // Bounded count, same filter: never more than the bound + 1 index entries.
    const params: unknown[] = [vaultId];
    let where = "vault_id = $1 AND deleted_at IS NULL";
    if (folderId !== undefined && folderId !== null) {
      params.push(folderId);
      where += ` AND folder_id = $${params.length}`;
    }
    if (opts.pathPrefix) {
      where += pathStartsWith(params, opts.pathPrefix);
    }
    params.push(unpagedMax + 1);
    const { rows: counted } = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM (SELECT 1 FROM notes WHERE ${where} LIMIT $${params.length}) x`,
      params,
    );
    if ((counted[0]?.n ?? 0) > unpagedMax) {
      throw new McpToolError(
        `This holds more than ${unpagedMax} notes, too many to list at once. Pass limit (up to ${LIST_NOTES_MAX_PAGE}) and follow nextCursor until it is null.`,
        "too_many_to_list",
      );
    }
  }
  for (;;) {
    const params: unknown[] = [vaultId];
    let where = "vault_id = $1 AND deleted_at IS NULL";
    if (folderId !== undefined && folderId !== null) {
      params.push(folderId);
      where += ` AND folder_id = $${params.length}`;
    }
    if (opts.pathPrefix) {
      where += pathStartsWith(params, opts.pathPrefix);
    }
    if (after) {
      params.push(after.relPath, after.id);
      where += ` AND (${byPath}, id) > ($${params.length - 1}, $${params.length})`;
    }
    // Paged: fetch one past what the page still needs, so a full page knows
    // whether a readable note follows it.
    // The first chunk is just the page (+1): most callers read everything they
    // list, and resolving 1000 notes for a page of 200 was wasted work.
    // Hidden notes that keep a page
    // short make later chunks the full scan size.
    const want = paged ? Math.max(pageSize - out.length + 1, after === firstAfter ? 0 : LIST_NOTES_SCAN_CHUNK) : unpagedChunk;
    params.push(want);
    const { rows } = await pool.query<{
      id: string;
      folder_id: string | null;
      title: string | null;
      rel_path: string;
      updated_at: string;
    }>(
      `SELECT id, folder_id, title, rel_path, updated_at
         FROM notes WHERE ${where} ORDER BY ${byPath}, id LIMIT $${params.length}`,
      params,
    );
    await resolverCache.prefetch(pool, rows.map((r) => r.id));
    for (const r of rows) {
      const permission = await effectivePermission(ctx.auth.userId, r.id, pool, resolverCache);
      if (permission === "none") continue; // members only see what's shared with them
      if (out.length === pageSize) {
        // A readable note exists past this page: point the cursor at the last
        // note handed back.
        const last = out[out.length - 1]!;
        return { results: out, nextCursor: encodeNotesCursor({ relPath: last.relPath, id: last.docId, oldOrder }) };
      }
      out.push({
        docId: r.id,
        folderId: r.folder_id,
        title: r.title ?? relPathStem(r.rel_path),
        relPath: r.rel_path,
        permission,
        updatedAt: r.updated_at,
      });
    }
    if (rows.length < want) return paged ? { results: out, nextCursor: null } : out;
    // The chunk was full but hidden notes kept the page short: read on, and
    // count what is read beyond the page that was paid for.
    if (paged) mcpBuckets.charge(rateLimitKey(ctx.auth), LIST_NOTES_SCAN_CHUNK / NOTES_PER_UNIT);
    const tail = rows[rows.length - 1]!;
    after = { relPath: tail.rel_path, id: tail.id, oldOrder };
  }
}

/** Locate a live note + confirm it's in scope. Throws McpToolError otherwise. */
async function locateNote(auth: McpAuth, docId: string) {
  const { rows } = await pool.query<{
    vault_id: string;
    folder_id: string | null;
    title: string | null;
    rel_path: string;
    organization_id: string;
  }>(
    `SELECT n.vault_id, n.folder_id, n.title, n.rel_path, v.organization_id
       FROM notes n JOIN vaults v ON v.id = n.vault_id
      WHERE n.id = $1 AND n.deleted_at IS NULL`,
    [docId],
  );
  const note = rows[0];
  // Same answer for missing and foreign, so a token cannot probe other vaults.
  if (!note || note.organization_id !== auth.organizationId) {
    throw notFound("note", docId);
  }
  return note;
}

export async function readNote(ctx: McpContext, docId: string) {
  const note = await locateNote(ctx.auth, docId);
  const perm = await effectivePermission(ctx.auth.userId, docId);
  if (perm === "none") throw new McpToolError("You do not have access to this note", "no_access");
  const crypto = await vaultCrypto(ctx.auth, note.vault_id);
  const content = await writeOrToolError(() => ctx.docWriter.readContent(note.vault_id, docId, crypto));
  return {
    docId,
    vaultId: note.vault_id,
    folderId: note.folder_id,
    title: note.title ?? relPathStem(note.rel_path),
    relPath: note.rel_path,
    permission: perm,
    content,
    // Hand back with `expectedRevision` on update/append/edit to refuse a write
    // against text that has since changed (#78).
    revision: revisionOf(content),
  };
}

export async function createNote(
  ctx: McpContext,
  input: {
    vaultId: string;
    relPath: string;
    title?: string | null;
    folderId?: string | null;
    content?: string;
  },
) {
  input = { ...input, vaultId: await requireVaultInScope(ctx.auth, input.vaultId) };
  // W3: content needs the key; refuse before any row is written.
  const crypto = input.content ? await vaultCrypto(ctx.auth, input.vaultId) : undefined;
  // `relPath` is authoritative; `folderId` must be the folder at its dirname or
  // is resolved from it. An assistant that computes the two inconsistently
  // (the 2026-08-27 phantom-root-folder: `folderId` of `Team/BenAI/…/Daily`,
  // `relPath` without the `Team/`) is told so instead of writing a row every
  // client renders at the root while the root-freeze latch sees a parent.
  let folderId: string | null;
  let storedRelPath: string;
  try {
    const loc = await resolveParentFolder(pool, input.vaultId, input.relPath, input.folderId ?? null);
    folderId = loc.folderId;
    storedRelPath = loc.relPath;
  } catch (err) {
    if (err instanceof TreeOpError) {
      throw (await hiddenParent(ctx.auth, input.vaultId, input.relPath, input.folderId, null)) ?? new McpToolError(err.message, "invalid_target");
    }
    throw err;
  }
  if ((await folderWritePermission(ctx.auth, folderId)) !== "edit") {
    const hidden = await hiddenParent(ctx.auth, input.vaultId, input.relPath, input.folderId, folderId);
    if (hidden) throw hidden;
    throw await writeRefusal(ctx.auth.organizationId, "You do not have edit access to create a note here", "no_access");
  }
  // Adopt the live note already at this path instead of inserting a second row,
  // exactly as `createFolder` does. A vault-relative path addresses ONE note —
  // nothing in the schema enforces that, and the desktop's path→docId map just
  // picks one of a duplicate pair, so the loser becomes a row no client can see
  // or delete. An LLM retrying a tool call must not be able to create that.
  const existing = await pool.query<{
    id: string;
    title: string | null;
    folder_id: string | null;
    rel_path: string;
  }>(
    `SELECT id, title, folder_id, rel_path FROM notes
      WHERE vault_id = $1 AND vault_path_key(rel_path) = vault_path_key($2) AND deleted_at IS NULL
      ORDER BY created_at ASC, id ASC LIMIT 1`,
    [input.vaultId, storedRelPath],
  );
  if (existing.rows[0]) {
    const row = existing.rows[0];
    // Judged on the note's OWN access, like HTTP's `canAdoptDoc`: edit on the
    // parent folder alone answered with a hidden note's id and title, and
    // wrote into it while it was empty.
    const notePerm = await effectivePermission(ctx.auth.userId, row.id);
    if (notePerm === "none") throw new McpToolError(NOT_READABLE_MESSAGE, "not_readable");
    // Seed content only into an EMPTY note. "Create" must never become a way to
    // overwrite a note that already says something — that's `update_note`, which
    // the caller can reach for once `adopted` has told it what happened.
    let seeded = false;
    if (input.content && notePerm === "edit") {
      const current = await writeOrToolError(() => ctx.docWriter.readContent(input.vaultId, row.id, crypto));
      if (current.trim().length === 0) {
        const content = input.content;
        await writeOrToolError(() =>
          ctx.docWriter.setContent(input.vaultId, row.id, content, {
            userId: ctx.auth.userId,
            crypto,
          }),
        );
        seeded = true;
        await indexWithCallKey(row.id, crypto);
      }
    }
    return {
      docId: row.id,
      vaultId: input.vaultId,
      folderId: row.folder_id,
      title: row.title ?? relPathStem(row.rel_path),
      // The row's OWN spelling: the caller asked for a case-variant of a path
      // that already exists, and needs to learn which one this vault uses.
      relPath: row.rel_path,
      adopted: true,
      seeded,
    };
  }
  // After the adopt path, for the same reason as `createFolder`.
  await assertRootNotFrozen(input.vaultId, folderId);

  const docId = randomUUID();
  await withNoteQuota(input.vaultId, pool, async (db, remaining, cap) => {
    if (remaining !== null && remaining <= 0) throw new McpToolError(VAULT_FULL_MESSAGE, "note_limit_reached");
    await db.query(
    `INSERT INTO notes (id, vault_id, folder_id, title, rel_path, doc_id, created_by)
     VALUES ($1, $2, $3, $4, $5, $1, $6)`,
      [docId, input.vaultId, folderId, itemName(input.title) ?? null, storedRelPath, ctx.auth.userId],
    );
  }).catch((e) => {
    throw e instanceof RegisterBusyError ? new McpToolError(e.message, e.code) : e;
  });
  if (input.content) {
    const content = input.content;
    await writeOrToolError(() =>
      ctx.docWriter.setContent(input.vaultId, docId, content, {
        userId: ctx.auth.userId,
        crypto,
      }),
    );
  }
  if (input.content) await indexWithCallKey(docId, crypto);
  // After the content, so a client that reacts to the announcement by pulling
  // the note finds it already written rather than briefly empty.
  ctx.onRegistryChanged?.(input.vaultId);
  return {
    docId,
    vaultId: input.vaultId,
    folderId,
    title: input.title ?? relPathStem(storedRelPath),
    relPath: storedRelPath,
    adopted: false,
    seeded: Boolean(input.content),
  };
}

async function requireEditableNote(auth: McpAuth, docId: string) {
  const note = await locateNote(auth, docId);
  const perm = await effectivePermission(auth.userId, docId);
  if (perm !== "edit") {
    throw await writeRefusal(
      auth.organizationId,
      perm === "view"
        ? "This note is read-only for you (view access or locked)"
        : "You do not have access to this note",
      perm === "view" ? "read_only" : "no_access",
    );
  }
  return note;
}

/**
 * Content-only, so deliberately **no** `onRegistryChanged` here or in
 * `appendNote` — do not "fix" this by adding one.
 *
 * A registry broadcast makes every subscriber recompute its readable-doc set and
 * re-pull the whole folder+note listing. Nothing structural changed, so that work
 * buys nothing, and an assistant writing 20 notes in a session would trigger 20
 * full reconciles on every connected app.
 *
 * The `updated_at` bump below is the one thing that then goes unannounced: a
 * client's mirror of the modified time stays stale until its next full reconcile.
 * The content itself does fan out (the doc-writer publishes it), so what a user
 * sees is correct. If a live modified time is ever wanted, the instrument is a
 * doc-scoped frame (`{t:"touched", docId, updatedAt}`) the client applies to one
 * row — not a whole-tree re-pull.
 */
/**
 * Refuse a write whose caller read a different text (#78). Runs inside the
 * doc's write lock (see `DocWriter.editContent`), so "checked" and "applied"
 * cannot straddle a concurrent edit.
 */
function requireRevision(current: string, expected: string | undefined): void {
  if (expected === undefined) return;
  const actual = revisionOf(current);
  if (actual !== expected) throw new StaleRevisionError(expected, actual);
}

/** Map the doc writer's failures onto user-facing tool errors. */
async function writeOrToolError<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof StaleRevisionError) throw new McpToolError(err.message, "stale_revision");
    if (err instanceof EditError) throw new McpToolError(err.message, err.code);
    if (err instanceof NoteTooLargeError) throw new McpToolError(err.message, "note_too_large");
    // Never "" or a partial write: the sealed doc could not be read, so nothing
    // was applied and the caller is told so.
    if (err instanceof KeyRequiredError) throw new McpToolError(KEY_REQUIRED_MESSAGE, KEY_REQUIRED_CODE);
    throw err;
  }
}

/** The smallest single replacement between two bodies — lives beside the writer
 *  it feeds (`setContent` uses it too); re-exported for the MCP tools. */
export { replacementOp };

export async function updateNote(
  ctx: McpContext,
  docId: string,
  content: string,
  expectedRevision?: string,
) {
  const note = await requireEditableNote(ctx.auth, docId);
  const crypto = await vaultCrypto(ctx.auth, note.vault_id);
  // The actor rides along so the edit is attributed to the MCP token's user —
  // an AI write shows up as "edited by <that user>" like any teammate's.
  const { revision } = await writeOrToolError(() =>
    ctx.docWriter.editContent(
      note.vault_id,
      docId,
      (current) => {
        requireRevision(current, expectedRevision);
        return replacementOp(current, content);
      },
      { userId: ctx.auth.userId, crypto },
    ),
  );
  await pool.query("UPDATE notes SET updated_at = now() WHERE id = $1", [docId]);
  await indexWithCallKey(docId, crypto);
  return { docId, bytes: content.length, revision };
}

/**
 * Appends already seen, keyed by (docId, idempotencyKey) → the result returned
 * the first time. An agent that retries a timed-out `append_note` with the same
 * key gets that result back instead of a second copy of the text (#78).
 * In-memory and bounded: a key is remembered for {@link APPEND_KEY_TTL_MS} or
 * until the map fills, whichever comes first — a best-effort dedupe window for
 * retries, not a durable ledger (a restart forgets it).
 */
const APPEND_KEY_TTL_MS = 24 * 60 * 60 * 1000;
const APPEND_KEY_CAP = 10_000;
const seenAppends = new Map<string, { at: number; result: { revision: string } }>();

function rememberAppend(key: string, result: { revision: string }): void {
  if (seenAppends.size >= APPEND_KEY_CAP) {
    // Map iteration is insertion-ordered: the first key is the oldest.
    const oldest = seenAppends.keys().next().value;
    if (oldest !== undefined) seenAppends.delete(oldest);
  }
  seenAppends.set(key, { at: Date.now(), result });
}

function recallAppend(key: string): { revision: string } | null {
  const hit = seenAppends.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > APPEND_KEY_TTL_MS) {
    seenAppends.delete(key);
    return null;
  }
  return hit.result;
}

/** Test hook: the characters the remembered keys hold. */
export function appendKeyChars(): number {
  let n = 0;
  for (const k of seenAppends.keys()) n += k.length;
  return n;
}

/** Test hook: forget every idempotency key. */
export function resetAppendKeys(): void {
  seenAppends.clear();
}

export async function appendNote(
  ctx: McpContext,
  docId: string,
  text: string,
  opts: { expectedRevision?: string; idempotencyKey?: string } = {},
) {
  const note = await requireEditableNote(ctx.auth, docId);
  const crypto = await vaultCrypto(ctx.auth, note.vault_id);
  // Hashed: the key is caller-chosen and of any length, and is kept a day.
  const key = opts.idempotencyKey
    ? `${docId}\n${createHash("sha256").update(opts.idempotencyKey).digest("base64url")}`
    : null;
  if (key) {
    const prior = recallAppend(key);
    if (prior) return { docId, appended: 0, duplicate: true, revision: prior.revision };
  }
  const { revision } = await writeOrToolError(() =>
    ctx.docWriter.editContent(
      note.vault_id,
      docId,
      (current) => {
        requireRevision(current, opts.expectedRevision);
        return [{ index: current.length, deleteLength: 0, insert: text }];
      },
      { userId: ctx.auth.userId, crypto },
    ),
  );
  if (key) rememberAppend(key, { revision });
  await pool.query("UPDATE notes SET updated_at = now() WHERE id = $1", [docId]);
  await indexWithCallKey(docId, crypto);
  return { docId, appended: text.length, duplicate: false, revision };
}

// ── targeted edits (#78) ────────────────────────────────────────────────────

/** One `edit_note` instruction. Anchors are matched EXACTLY (no regex). */
export type NoteEdit =
  | { type: "replace"; find: string; replace: string; all?: boolean }
  | { type: "insert_before"; anchor: string; text: string }
  | { type: "insert_after"; anchor: string; text: string }
  | { type: "delete"; find: string; all?: boolean };

/**
 * An edit's anchor was missing or ambiguous — nothing was written. `code` is
 * surfaced on the tool result (and counted in the sync metrics) so a refusal can
 * be told apart from a crash without reading prose.
 */
export class EditError extends Error {
  constructor(
    message: string,
    readonly code: "anchor_not_found" | "anchor_ambiguous" | "bad_edit" = "bad_edit",
  ) {
    super(message);
  }
}

/** Most edits one call may carry, and most places they may change together. */
export const EDIT_NOTE_MAX_EDITS = 500;
export const EDIT_NOTE_MAX_PLACES = 10_000;
/**
 * Most text one call may read to find its anchors, in characters: every edit
 * looks through the note as the edits before it left it, and one with no exact
 * match reads it {@link FOLD_COST} times slower. A single edit is never refused.
 */
const EDIT_NOTE_MAX_READ = 400_000_000;
const FOLD_COST = 20;

/** Where `needle` is (the first `EDIT_NOTE_MAX_PLACES + 1`), and how often in all. */
function occurrences(haystack: string, needle: string): { at: number[]; count: number } {
  const at: number[] = [];
  let count = 0;
  let from = 0;
  for (;;) {
    const i = haystack.indexOf(needle, from);
    if (i === -1) return { at, count };
    count++;
    if (at.length <= EDIT_NOTE_MAX_PLACES) at.push(i);
    from = i + needle.length;
  }
}

function anchorOf(edit: NoteEdit): string {
  return edit.type === "replace" || edit.type === "delete" ? edit.find : edit.anchor;
}

// ── tolerant anchor matching ────────────────────────────────────────────────
//
// An agent copies its anchor out of `read_note`'s JSON, and that copy is not
// always byte-exact: a model rewrites a non-breaking or ideographic space as a
// plain space, drops zero-width characters it cannot see, straightens curly
// quotes, turns an en/em dash into a hyphen, collapses doubled spaces, loses the
// trailing spaces before a newline, or hands back NFC where the note holds NFD.
// Each of those used to be "anchor not found" (an `isError` result), and they
// were the bulk of edit_note's failures. Exact matching still runs first and
// wins; folding is a FALLBACK that only engages when the exact anchor is absent,
// and the same exactly-once rule applies to the folded text, so a tolerant match
// can never pick between two candidates.
//
// `foldForMatch` returns the folded string plus `map`, where `map[i]` is the
// original index of folded character `i` and `map[folded.length]` is the
// original length. A folded span `[a, b)` therefore covers the original span
// `[map[a], map[b])`, which is what the op deletes — the agent's replacement
// text goes in verbatim; folding never rewrites the note.

const UNICODE_SPACES = new Set([
  "\u00a0", "\u1680", "\u2000", "\u2001", "\u2002", "\u2003", "\u2004", "\u2005",
  "\u2006", "\u2007", "\u2008", "\u2009", "\u200a", "\u202f", "\u205f", "\u3000",
]);
const ZERO_WIDTH = new Set(["\u200b", "\u200c", "\u200d", "\u2060", "\ufeff", "\u00ad"]);
const FOLD_CHAR: Record<string, string> = {
  "\u2018": "'", "\u2019": "'", "\u201a": "'", "\u201b": "'", "\u2032": "'",
  "\u201c": '"', "\u201d": '"', "\u201e": '"', "\u201f": '"', "\u2033": '"',
  "\u2010": "-", "\u2011": "-", "\u2012": "-", "\u2013": "-", "\u2014": "-", "\u2015": "-", "\u2212": "-",
};
const COMBINING = /\p{M}/u;

/** Fold one already-NFC character (or the empty string to drop it). */
function foldChar(ch: string): string {
  if (ch === "\t" || UNICODE_SPACES.has(ch)) return " ";
  if (ZERO_WIDTH.has(ch)) return "";
  return FOLD_CHAR[ch] ?? ch;
}

export interface Folded {
  folded: string;
  map: number[];
}

/**
 * Normalise `s` for matching. Rules (all many-to-one or many-to-zero, never
 * one-to-many, so every folded index maps back to one original index):
 * CRLF/CR → LF · tabs and Unicode spaces → space · a run of spaces collapses to
 * one, and vanishes before a line break or the end · zero-width characters and
 * soft hyphens vanish · curly quotes, primes and dashes straighten · a base
 * character plus its combining marks is NFC-composed as one group.
 */
export function foldForMatch(s: string): Folded {
  const out: string[] = [];
  const map: number[] = [];
  const hasMarks = COMBINING.test(s);
  let i = 0;
  const n = s.length;
  while (i < n) {
    const start = i;
    let group = s[i];
    i++;
    // Surrogate pair → one code point.
    if (group.charCodeAt(0) >= 0xd800 && group.charCodeAt(0) <= 0xdbff && i < n) {
      group += s[i];
      i++;
    }
    if (hasMarks) {
      while (i < n && COMBINING.test(s[i])) {
        group += s[i];
        i++;
      }
      group = group.normalize("NFC");
    }
    if (group === "\r") {
      if (s[i] === "\n") i++;
      out.push("\n");
      map.push(start);
      continue;
    }
    const folded = group.length === 1 ? foldChar(group) : group;
    if (folded === " ") {
      // Swallow the whole run; drop it entirely before a line break / the end.
      while (i < n && (s[i] === " " || s[i] === "\t" || UNICODE_SPACES.has(s[i]))) i++;
      const atBreak = i >= n || s[i] === "\n" || s[i] === "\r";
      if (!atBreak) {
        out.push(" ");
        map.push(start);
      }
      continue;
    }
    for (const c of folded) {
      out.push(c);
      map.push(start);
    }
  }
  map.push(n);
  return { folded: out.join(""), map };
}

/** `[start, end)` original spans of `anchor` in `text`, exact first, folded as a
 *  fallback; `count` is how many there are, even past the most that are listed. */
export function findAnchor(
  text: string,
  anchor: string,
): { spans: Array<[number, number]>; count: number; folded: boolean } {
  const exact = occurrences(text, anchor);
  if (exact.count > 0) {
    return { spans: exact.at.map((at) => [at, at + anchor.length]), count: exact.count, folded: false };
  }
  const fa = foldForMatch(anchor).folded;
  if (fa.length === 0) return { spans: [], count: 0, folded: true };
  const ft = foldForMatch(text);
  const hits = occurrences(ft.folded, fa);
  return {
    spans: hits.at.map((at) => [ft.map[at], ft.map[at + fa.length]]),
    count: hits.count,
    folded: true,
  };
}

/** 1-based line of `index` in `text`. */
function lineAt(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i++) if (text[i] === "\n") line++;
  return line;
}

/**
 * When the whole anchor is absent, say where its first line is — an agent that
 * pasted a multi-line anchor usually got the first line right and drifted after
 * it, and a line number lets it re-read just that part instead of guessing.
 */
function notFoundHint(text: string, anchor: string): string {
  const first = anchor.split(/\r?\n/).map((l) => l.trim()).find((l) => l.length > 0);
  if (!first || first === anchor.trim()) return "";
  const { spans } = findAnchor(text, first);
  if (spans.length !== 1) return "";
  return ` Its first line appears alone at line ${lineAt(text, spans[0][0])}; the rest differs from the note.`;
}

/**
 * Turn `edits` into ops against `current`, in order — each edit is matched in
 * the text as left by the previous ones, and its ops are emitted with indices
 * relative to that text (which is exactly how `TextOp`s are applied).
 *
 * Strict on purpose: an anchor must occur EXACTLY once unless the edit says
 * `all`. "Not found" and "ambiguous" are both refused with the count, so an
 * agent gets a conflict it can reason about instead of a change in the wrong
 * place — the failure mode this tool exists to remove. Exact matches win; when
 * there is none, the tolerant fold above gets one try under the same rule.
 */
export function planEdits(
  current: string,
  edits: NoteEdit[],
  maxChars = config.maxNoteMb * 1024 * 1024,
): TextOp[] {
  if (edits.length === 0) throw new EditError("edit_note needs at least one edit");
  if (edits.length > EDIT_NOTE_MAX_EDITS) {
    throw new EditError(`edit_note takes at most ${EDIT_NOTE_MAX_EDITS} edits per call. Send the rest in another call`);
  }
  const ops: TextOp[] = [];
  let text = current;
  let read = 0;
  edits.forEach((edit, n) => {
    const anchor = anchorOf(edit);
    if (typeof anchor !== "string" || anchor.length === 0) {
      throw new EditError(`edit ${n + 1}: the anchor text must be a non-empty string`);
    }
    if (read > EDIT_NOTE_MAX_READ) {
      throw new EditError(
        `this note is too long for ${edits.length} edits in one call; nothing was written. Send fewer edits per call`,
      );
    }
    const { spans, count, folded } = findAnchor(text, anchor);
    read += text.length * (folded ? FOLD_COST : 1);
    const all = (edit.type === "replace" || edit.type === "delete") && edit.all === true;
    if (spans.length === 0) {
      throw new EditError(
        `edit ${n + 1} (${edit.type}): anchor not found. The note may have changed; read it again.` +
          notFoundHint(text, anchor),
        "anchor_not_found",
      );
    }
    if (spans.length > 1 && !all) {
      throw new EditError(
        `edit ${n + 1} (${edit.type}): anchor matches ${count} times. Include more surrounding text to make it unique` +
          (edit.type === "replace" || edit.type === "delete" ? ", or set all: true" : ""),
        "anchor_ambiguous",
      );
    }
    if (ops.length + spans.length > EDIT_NOTE_MAX_PLACES) {
      throw new EditError(
        `edit ${n + 1} (${edit.type}): the edits change more than ${EDIT_NOTE_MAX_PLACES} places in one call; nothing was written. Use a longer anchor, or update_note with the whole new text`,
      );
    }
    const first = ops.length;
    // Right-to-left, so earlier indices stay valid within this one edit.
    for (const [at, end] of spans.reverse()) {
      let op: TextOp;
      switch (edit.type) {
        case "replace":
          op = { index: at, deleteLength: end - at, insert: edit.replace };
          break;
        case "delete":
          op = { index: at, deleteLength: end - at, insert: "" };
          break;
        case "insert_before":
          op = { index: at, deleteLength: 0, insert: edit.text };
          break;
        case "insert_after":
          op = { index: end, deleteLength: 0, insert: edit.text };
          break;
      }
      ops.push(op);
    }
    // The text as this edit leaves it, in one go over its places (left to right).
    const mine = ops.slice(first).reverse();
    let length = text.length;
    for (const op of mine) length += op.insert.length - op.deleteLength;
    if (length > maxChars) throw new NoteTooLargeError(noteTooLargeMessage());
    const parts: string[] = [];
    let from = 0;
    for (const op of mine) {
      parts.push(text.slice(from, op.index), op.insert);
      from = op.index + op.deleteLength;
    }
    parts.push(text.slice(from));
    text = parts.join("");
  });
  return ops;
}

export async function editNote(
  ctx: McpContext,
  docId: string,
  edits: NoteEdit[],
  expectedRevision?: string,
) {
  const note = await requireEditableNote(ctx.auth, docId);
  const crypto = await vaultCrypto(ctx.auth, note.vault_id);
  const { revision, content } = await writeOrToolError(() =>
    ctx.docWriter.editContent(
      note.vault_id,
      docId,
      (current) => {
        requireRevision(current, expectedRevision);
        return planEdits(current, edits);
      },
      { userId: ctx.auth.userId, crypto },
    ),
  );
  await pool.query("UPDATE notes SET updated_at = now() WHERE id = $1", [docId]);
  await indexWithCallKey(docId, crypto);
  return { docId, applied: edits.length, bytes: content.length, revision };
}

/** Soft-delete a note (matches the app: sets deleted_at, keeps CRDT history). */
export async function deleteNote(ctx: McpContext, docId: string) {
  if (await noteAlreadyDeleted(ctx.auth, docId)) return { deleted: docId, alreadyDeleted: true };
  const note = await requireEditableNote(ctx.auth, docId);
  await requireDeletable(ctx, "note", docId);
  await pool.query(`UPDATE notes SET ${softDeleteSet("$2")} WHERE id = $1`, [
    docId,
    ctx.auth.userId ?? null,
  ]);
  // Drop derived index rows and kick any live editors off the now-gone doc.
  await purgeNoteIndex([docId]);
  ctx.disconnectDoc(note.vault_id, docId);
  purgeDeletedSoon([docId]);
  // `disconnectDoc` only kicks editors off the doc itself; without this the
  // note stays listed in every open sidebar.
  ctx.onRegistryChanged?.(note.vault_id);
  return { deleted: docId };
}

// ── tree files (non-note binaries) ─────────────────────────────────────────

/** Delete a tree file through the SAME gate as `DELETE /api/files/:id`. */
export async function deleteFileTool(ctx: McpContext, fileId: string) {
  const out = await deleteRegisteredFile(ctx.auth.userId, fileId, ctx.auth.organizationId);
  if (out.status === "gone" && (await tombstonedInScope(ctx.auth, "file_tombstones", fileId))) {
    return { deleted: fileId, alreadyDeleted: true };
  }
  if (out.status === "gone" || out.status === "not_member") {
    throw notFound("file", fileId);
  }
  if (out.status === "account_read_only") throw new McpToolError(VAULT_READ_ONLY_MESSAGE, ACCOUNT_READ_ONLY.code);
  if (out.status === "forbidden") throw await writeRefusal(ctx.auth.organizationId, "You do not have edit access to this file", "no_access");
  if (out.status === "not_creator") {
    throw new McpToolError(
      "Only the person who created this, or an owner or admin, can delete it.",
      "delete_not_creator",
    );
  }
  ctx.disconnectDoc(out.vaultId, fileId);
  ctx.onRegistryChanged?.(out.vaultId);
  return { deleted: fileId, path: out.path };
}

/**
 * Rename or move a tree file, keeping its id: the same re-registration
 * (`registerFile` with the file's id and a new path) `POST /api/files` does.
 */
export async function moveFileTool(ctx: McpContext, fileId: string, path: string) {
  const { rows } = await pool.query<{ vault_id: string; path: string }>(
    "SELECT vault_id, path FROM files WHERE id = $1",
    [fileId],
  );
  const row = rows[0];
  await requireItemVaultInScope(ctx.auth, "file", fileId, row?.vault_id);
  if (!row) throw notFound("file", fileId);
  const out = await registerFile(registerCtx(row.vault_id, ctx.auth.userId), {
    path,
    docId: fileId,
    folderId: null,
  });
  if (out.status === "error") {
    if (out.code === "rename_not_creator" || out.code === "account_read_only") {
      throw await writeRefusal(ctx.auth.organizationId, out.message ?? RENAME_NOT_CREATOR_MESSAGE, out.code);
    }
    throw new McpToolError(out.message ?? "move refused", "invalid_target");
  }
  if (out.wrote) ctx.onRegistryChanged?.(row.vault_id);
  return { fileId: out.row.id, path: out.row.path, folderId: out.row.folderId };
}

// ── search ────────────────────────────────────────────────────────────────

export async function searchNotes(
  ctx: McpContext,
  vaultId: string,
  query: string,
  k = 10,
  includeFiles = true,
  folder?: string,
  /** With either, one page as `{ results, nextCursor }`, like `listNotes`;
   *  with neither, the bare list the tool always gave. */
  page: { limit?: number; cursor?: string } = {},
): Promise<NoteSearchHit[] | { results: NoteSearchHit[]; nextCursor: string | null }> {
  vaultId = await requireVaultInScope(ctx.auth, vaultId);
  const paged = page.limit !== undefined || page.cursor !== undefined;
  const size = page.limit ?? k;
  const limit = Number.isFinite(size) && size >= 1 ? Math.min(Math.trunc(size), 50) : 10;

  // Two changes, neither of which alters the result shape or the ranking:
  //
  //  - the candidate set comes from `listReadableDocsInVault` (ONE query) rather
  //    than an O(N) sequential `effectivePermission` loop. That function is the
  //    documented readable-set dual of the resolver — same owner/admin, creator,
  //    folder/file/vault-grant and membership rules; `locked` only caps edit
  //    down to view, so it can't change which notes are readable. It also
  //    subsumes the old `isAdmin` short-circuit.
  //  - scoring runs in index/indexer.ts, which walks note_index in keyset
  //    batches and never pulls note bodies onto the heap. The old version
  //    selected `ni.content` + `ni.vector` for every row in the vault with no
  //    LIMIT and then pinned that whole array across the permission loop.
  //  - files are ranked alongside notes out of `blob_text` and tagged
  //    `kind: "file"`, gated by the SAME readable set; the vault-wide flag only
  //    decides whether the doc-less `attachments/` blobs are candidates, which
  //    mirrors what the download gate would answer for them.
  // W3: a keyed vault's sealed rows are scored with this call's own key.
  const started = Date.now();
  const crypto = await vaultCrypto(ctx.auth, vaultId);
  const keyMs = Date.now() - started;
  const scope = await searchScope(ctx.auth.userId, vaultId, folder);
  // Answered with no results, a mistyped folder read as "nothing mentions this".
  // One answer for a folder that isn't there, is empty or is hidden from them.
  if (folderPathOf(folder) !== null && scope.readableDocIds.size === 0) {
    throw new McpToolError("Nothing you can see is in that folder. Check the path with list_folders.", "not_found");
  }
  const readableMs = Date.now() - started - keyMs;
  const stats = newSearchStats();
  const beforeScore = Date.now();
  try {
    // A note or file that shares no word with the query is not a result,
    // even when fewer than k things match.
    const found = await writeOrToolError(() =>
      searchPage({ vaultId, query, k: limit, scope, folder, cursor: page.cursor, includeFiles, crypto, stats }),
    );
    return paged ? found : found.results;
  } catch (err) {
    if (err instanceof InvalidSearchCursor) throw new McpToolError(err.message, "invalid_argument");
    throw err;
  } finally {
    // Where a slow search went (production showed 9-25 s with no breakdown).
    // Ids and counts only.
    if (Date.now() - started > SLOW_SEARCH_MS) {
      console.warn(
        `[mcp] search_notes timing vault=${vaultId} keyed=${!!crypto} files=${includeFiles} keyMs=${keyMs} readableMs=${readableMs} ` +
          `otherMs=${beforeScore - started - keyMs - readableMs} scoreMs=${Date.now() - beforeScore} candidates=${stats.candidates} ` +
          `fromPages=${stats.fromPages} fromRows=${stats.fromRows} bodyFetches=${stats.bodyFetches} pagesMs=${stats.pagesMs} ` +
          `notesMs=${stats.notesMs} filesMs=${stats.filesMs}`,
      );
    }
  }
}

// ── attachments / files ───────────────────────────────────────────────────

/** Biggest `blob_text` body one `read_attachment_text` call may return, and the
 *  default when the caller names no bound. A whole spreadsheet's text in one
 *  tool result is rarely what an assistant wants and always what it pays for. */
const ATTACHMENT_TEXT_DEFAULT_CHARS = 20_000;
const ATTACHMENT_TEXT_MAX_CHARS = 200_000;

/** Most blobs one `list_attachments` call may consider before ACL filtering.
 *  Bounds the listing of a vault with thousands of attachments. */
const ATTACHMENT_LIST_SCAN = 2000;

/**
 * The files stored in a vault that the caller may read.
 *
 * Filtered by `filterReadableBlobs` — the same gate the HTTP list route uses —
 * so a registered tree file follows its folder's ACL and a hash-named
 * `attachments/` drop follows the notes that embed it. `hasText` says whether
 * `read_attachment_text` has anything to give back for it.
 */
export async function listAttachments(
  ctx: McpContext,
  vaultId: string,
  opts: { folder?: string; limit?: number } = {},
) {
  vaultId = await requireVaultInScope(ctx.auth, vaultId);
  const limit = Number.isFinite(opts.limit) && (opts.limit as number) > 0
    ? Math.min(Math.trunc(opts.limit as number), 200)
    : 50;
  // A folder prefix, matched case-insensitively like every other path
  // comparison here. `%`/`_` are escaped so a folder called `50%` is a folder
  // and not a wildcard.
  const folder = folderPathOf(opts.folder);
  const prefix = folder ? `${folder.toLowerCase().replace(/[\\%_]/g, (ch) => `\\${ch}`)}/%` : null;

  const { rows } = await pool.query<{
    id: string;
    doc_id: string | null;
    rel_path: string | null;
    filename: string | null;
    mime: string | null;
    size: string | number;
    has_text: boolean;
  }>(
    // A file's CURRENT path (its `files` row), like `GET /vaults/:id/blobs`:
    // the blob's own `rel_path` is where it was uploaded, and a rename or a
    // folder move only moves the `files` row.
    `SELECT b.id, b.doc_id, COALESCE(f.path, b.rel_path) AS rel_path,
            COALESCE(regexp_replace(f.path, '^.*/', ''), b.filename) AS filename,
            b.mime, b.size, (bt.blob_id IS NOT NULL) AS has_text
       FROM blobs b
       LEFT JOIN files f ON f.id = b.doc_id AND f.vault_id = b.vault_id
       LEFT JOIN blob_text bt ON bt.blob_id = b.id
      WHERE b.vault_id = $1 AND b.status = 'ready'
        AND ($2::text IS NULL OR lower(COALESCE(f.path, b.rel_path)) LIKE $2 ESCAPE '\\')
        AND NOT (b.doc_id IS NULL AND ${SUPERSEDED("b")})
      ORDER BY 3
      LIMIT $3`,
    [vaultId, prefix, ATTACHMENT_LIST_SCAN],
  );

  // W3: the attachment ACL may read sealed note text (embed references).
  const crypto = await vaultCrypto(ctx.auth, vaultId);
  const visible = await writeOrToolError(() =>
    filterReadableBlobs(ctx.auth.userId, vaultId, rows, pool, crypto),
  );
  return visible.slice(0, limit).map((r) => ({
    docId: r.doc_id,
    blobId: r.id,
    relPath: r.rel_path,
    filename: r.filename ?? (r.rel_path ? (r.rel_path.split("/").pop() ?? null) : null),
    mime: r.mime,
    size: Number(r.size),
    hasText: r.has_text,
  }));
}

/**
 * The plain text extracted from a file — NOT the file.
 *
 * The bytes are never served here: an assistant asking for a 20 MB workbook
 * over JSON-RPC wants its words, and the words are what the vault indexed. A
 * file nobody has extracted yet answers with an empty string rather than an
 * error, because "not indexed yet" is a normal state (extraction happens on the
 * device that holds the file) and not a mistake the caller made.
 *
 * Gated by `canReadAttachment`, which for a registered tree file is the
 * resolver itself — so a folder share, a revoke, a sealed vault and a `locked`
 * cap all reach this tool without it knowing they exist.
 */
export async function readAttachmentText(
  ctx: McpContext,
  vaultId: string,
  ref: { relPath?: string; blobId?: string },
  maxChars?: number,
) {
  vaultId = await requireVaultInScope(ctx.auth, vaultId);
  if (!ref.relPath && !ref.blobId) {
    throw new McpToolError("read_attachment_text needs either relPath or blobId", "invalid_argument");
  }
  const cap = Number.isFinite(maxChars) && (maxChars as number) > 0
    ? Math.min(Math.trunc(maxChars as number), ATTACHMENT_TEXT_MAX_CHARS)
    : ATTACHMENT_TEXT_DEFAULT_CHARS;

  const { rows } = await pool.query<{
    id: string;
    doc_id: string | null;
    rel_path: string | null;
    sha256: string;
    chars: number | null;
    content: string | null;
    search_enc: Buffer | null;
  }>(
    // By the file's CURRENT path (see `listAttachments`).
    `SELECT b.id, b.doc_id, COALESCE(f.path, b.rel_path) AS rel_path, b.sha256, bt.chars, bt.content, bt.search_enc
       FROM blobs b
       LEFT JOIN files f ON f.id = b.doc_id AND f.vault_id = b.vault_id
       LEFT JOIN blob_text bt ON bt.blob_id = b.id
      WHERE b.vault_id = $1 AND b.status = 'ready'
        AND ($2::text IS NULL OR b.id = $2)
        AND ($3::text IS NULL OR lower(COALESCE(f.path, b.rel_path)) = lower($3))
      ORDER BY (b.doc_id IS NOT NULL) DESC, ${CURRENT_FIRST("b")}
      LIMIT 1`,
    [vaultId, ref.blobId ?? null, ref.relPath ?? null],
  );
  const row = rows[0];
  if (!row) throw new McpToolError("No such file in this vault", "not_found");
  const crypto = await vaultCrypto(ctx.auth, vaultId);
  // The same answer as for no file at all: a guess must not confirm a name.
  if (!(await writeOrToolError(() => canReadAttachment(ctx.auth.userId, vaultId, row.rel_path, row.doc_id, pool, crypto)))) {
    throw new McpToolError("No such file in this vault", "not_found");
  }

  // W3: sealed text is opened with this call's own key (the token's wrap);
  // without one, `vaultCrypto` refuses with key_required. Never "" for it.
  let full = row.content ?? "";
  if (row.search_enc) {
    if (!crypto) throw new McpToolError(KEY_REQUIRED_MESSAGE, KEY_REQUIRED_CODE);
    full = openBlobTextRow(crypto, row.id, row.search_enc).body;
  }
  const text = full.length > cap ? full.slice(0, cap) : full;
  return {
    blobId: row.id,
    docId: row.doc_id,
    relPath: row.rel_path,
    text,
    chars: row.chars ?? full.length,
    truncated: full.length > text.length,
    sha256: row.sha256,
  };
}
