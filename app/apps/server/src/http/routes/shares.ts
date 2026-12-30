import { takeHeavyTurn } from "../admission.js";
import { withAuditActor } from "../../audit/access.js";
import { randomUUID } from "node:crypto";
import { isAccountReadOnly } from "../../billing/lapse.js";
import { Hono } from "hono";
import type pg from "pg";
import { pool } from "../../db/pool.js";
import {
  docsForResource,
  docsForResources,
  orgRole,
  resolveResource,
} from "../../permissions/lookup.js";
import {
  buildAccessContext,
  buildAccessContextFromIndex,
  createResolverCache,
  loadAccessIndex,
  resolveAccessForUser,
  type AccessIndex,
  memberGroupIds,
  personalVaultLevel,
  raiseMarksFor,
  vaultBaseline,
} from "../../permissions/resolver.js";
import {
  indexHoldsResource,
  permissionMode,
  summarizeAccess,
  type SummaryResource,
} from "../../permissions/access-summary.js";
import { getSession } from "../session.js";
import {
  clearRaiseMarks,
  AccessManagementError,
  holdMembers,
  applyBulkAccess,
  clearTeamAccess,
  DEFAULT_ACCESS_FIXED_MESSAGE,
  canManageMemberAccess,
  getJoinDefault,
  nextAccessRevision,
  setJoinDefault,
  type AccessAudience,
  type AccessMode,
  type AccessResource,
} from "../../permissions/access-management.js";

/**
 * Share management API (session-authenticated) — spec 04 §3/§4.
 * Create/list/revoke shares on folders/files. Authorized for vault
 * owner/admin or the resource creator. On revoke we disconnect live sockets for
 * every affected doc (instant kill).
 */

type Queryable = Pick<pg.Pool, "query">;

/** The three postures the vault-level control offers. */
type TeamAccessMode = "open" | "readonly" | "private";

/**
 * Both `denied` (sealed) and no row at all report **Private**: the panel offers
 * three choices and a never-shared vault is not a fourth one to explain. They
 * differ only in what the resolver does with authorship, and pressing the
 * button is what turns the second into the first.
 */
function modeOf(permission: string | null | undefined): TeamAccessMode {
  if (permission === "edit") return "open";
  if (permission === "view") return "readonly";
  return "private";
}

export interface TeamAccessOverride {
  id: string;
  vaultId: string;
  resourceType: "folder" | "file";
  resourceId: string;
  permission: "edit" | "view" | "locked" | "denied" | "readonly";
}

/**
 * Every per-item row the vault-level control owns: the org-principal grants,
 * locks and denies on a folder or file living in one of the org's note
 * collections.
 *
 * Per-USER rows are deliberately absent. The per-item control clears an item's
 * own org rows and leaves named-person grants, per-member locks and per-member
 * denies standing; the vault-level control is the same control at vault scope,
 * so it must behave the same way.
 *
 * The membership subqueries mirror `GET /vaults/:vaultId/locks` — widened to
 * every collection of the org and to all four permissions. A row whose resource
 * no longer exists (or whose note is soft-deleted) produces no lateral row and
 * so drops out of the inner join, which is what keeps a deleted note's leftover
 * share off the list.
 */
async function teamOverrides(
  db: Queryable,
  orgId: string,
  vaultIds: string[],
): Promise<TeamAccessOverride[]> {
  if (vaultIds.length === 0) return [];
  const { rows } = await db.query<{
    id: string;
    vault_id: string;
    resource_type: "folder" | "file";
    resource_id: string;
    permission: "edit" | "view" | "locked" | "denied" | "readonly";
  }>(
    `SELECT s.id, loc.vault_id, s.resource_type, s.resource_id, s.permission
       FROM shares s
       JOIN LATERAL (
         SELECT f.vault_id FROM folders f
          WHERE s.resource_type = 'folder' AND f.id = s.resource_id
         UNION ALL
         SELECT n.vault_id FROM notes n
          WHERE s.resource_type = 'file' AND n.id = s.resource_id
            AND n.deleted_at IS NULL
         UNION ALL
         SELECT fi.vault_id FROM files fi
          WHERE s.resource_type = 'file' AND fi.id = s.resource_id
         LIMIT 1
       ) loc ON TRUE
      WHERE s.principal_type = 'org'
        AND s.principal_id = $2
        AND s.resource_type IN ('folder', 'file')
        AND loc.vault_id = ANY($1::text[])
      ORDER BY s.resource_type, s.resource_id`,
    [vaultIds, orgId],
  );
  return rows.map((r) => ({
    id: r.id,
    vaultId: r.vault_id,
    resourceType: r.resource_type,
    resourceId: r.resource_id,
    permission: r.permission,
  }));
}

/**
 * The org's own posture row on the vault resource. At most one: the unique key
 * is (resource_type, resource_id, principal_type, principal_id), so it is the
 * `principal_id = orgId` filter — not the key alone — that makes this single.
 * A row bearing some OTHER principal id is ignored here for the same reason
 * `sharePermission` ignores it: it grants that principal nothing on this org.
 */
async function vaultPostureRow(
  db: Queryable,
  orgId: string,
): Promise<{ id: string; permission: string; createdBy: string | null; createdAt: Date | null } | null> {
  const { rows } = await db.query<{
    id: string;
    permission: string;
    created_by: string | null;
    created_at: Date | null;
  }>(
    `SELECT id, permission, created_by, created_at FROM shares
      WHERE resource_type = 'vault' AND resource_id = $1
        AND principal_type = 'org' AND principal_id = $1`,
    [orgId],
  );
  const row = rows[0];
  // `created_by`/`created_at` are carried for `GET /locks`, which reports this
  // row in the same shape as the item rows beside it.
  return row
    ? { id: row.id, permission: row.permission, createdBy: row.created_by, createdAt: row.created_at }
    : null;
}

export interface ShareDeps {
  /** Force-close live sync sockets for a doc (instant revocation). */
  disconnectDoc: (vaultId: string, docId: string) => void;
  /** Notify the vault channel that shares changed so subscribers re-evaluate
   *  their readable-doc set (spec 05 §3.1). Optional; no-op if unset. */
  onAclChanged?: (vaultId: string, users?: readonly string[]) => void;
}

export function createShareRoutes(deps: ShareDeps): Hono {
  const app = new Hono();

  const accessError = (c: { json: (body: unknown, status: 400 | 403 | 404 | 409) => Response }, error: unknown) => {
    if (error instanceof AccessManagementError) {
      return c.json({ error: error.code, message: error.message }, error.status);
    }
    throw error;
  };

  async function canManage(
    userId: string,
    // 'vault' = the vault-wide grant (resourceId is the organization id).
    resourceType: "folder" | "file" | "vault",
    resourceId: string,
  ): Promise<{
    ok: boolean;
    organizationId?: string;
    /** Note collections whose subscribers should re-evaluate on an ACL change. A
     *  folder/file touches one note collection; a vault-wide grant touches all
     *  of the org's. */
    vaultIds?: string[];
    status?: number;
    error?: string;
  }> {
    const info = await resolveResource(resourceType, resourceId);
    if (!info) return { ok: false, status: 404, error: "Unknown resource" };
    const role = await orgRole(info.organizationId, userId);
    const isAdmin = role === "owner" || role === "admin";
    // Owners and admins only. A note's creator used to manage its rows too,
    // which let a member undo the No access / Can view / padlock an owner or
    // admin had put on them (or on others) for that note.
    if (!isAdmin) {
      return { ok: false, status: 403, error: "Not allowed to manage shares here" };
    }
    const vaultIds =
      resourceType === "vault"
        ? (
            await pool.query<{ id: string }>(
              "SELECT id FROM vaults WHERE organization_id = $1",
              [info.organizationId],
            )
          ).rows.map((r) => r.id)
        : [info.vaultId];
    return { ok: true, organizationId: info.organizationId, vaultIds };
  }

  app.get("/orgs/:orgId/access-default", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    try {
      return c.json({ mode: await getJoinDefault(c.req.param("orgId"), session.userId) });
    } catch (error) {
      return accessError(c, error);
    }
  });

  app.put("/orgs/:orgId/access-default", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const body = await c.req.json().catch(() => ({}));
    const mode = body.mode as AccessMode;
    if (mode !== "private" && mode !== "readonly" && mode !== "open") {
      return c.json({ error: "invalid_mode", message: "mode must be private, readonly, or open" }, 400);
    }
    try {
      return c.json({ mode: await setJoinDefault(c.req.param("orgId"), session.userId, mode) });
    } catch (error) {
      return accessError(c, error);
    }
  });

  app.post("/orgs/:orgId/access/bulk", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const body = await c.req.json().catch(() => ({}));
    const mode = body.mode as AccessMode | "inherit";
    if (mode !== "private" && mode !== "readonly" && mode !== "open" && mode !== "inherit") {
      return c.json({ error: "invalid_mode", message: "mode must be private, readonly, open, or inherit" }, 400);
    }
    if (!Array.isArray(body.resources) || !body.audience || typeof body.audience !== "object") {
      return c.json({ error: "invalid_request", message: "resources and audience are required" }, 400);
    }
    const resources: AccessResource[] = body.resources;
    const audience: AccessAudience = body.audience;
    if (
      resources.some(
        (resource) =>
          !resource ||
          (resource.resourceType !== "folder" &&
            resource.resourceType !== "file" &&
            resource.resourceType !== "vault") ||
          typeof resource.resourceId !== "string" ||
          !resource.resourceId,
      ) ||
      (audience.type !== "org" &&
        (audience.type !== "users" || !Array.isArray(audience.userIds)) &&
        (audience.type !== "group" || typeof audience.groupId !== "string" || !audience.groupId))
    ) {
      return c.json({ error: "invalid_request", message: "Invalid resources or audience" }, 400);
    }
    if (mode === "inherit" && audience.type !== "org") {
      return c.json({ error: "invalid_mode", message: "inherit is only for everyone" }, 400);
    }
    try {
      if (mode === "inherit") {
        return c.json(await clearTeamAccess({ organizationId: c.req.param("orgId"), actorUserId: session.userId, resources }, deps));
      }
      return c.json(
        await applyBulkAccess(
          {
            organizationId: c.req.param("orgId"),
            actorUserId: session.userId,
            resources,
            audience,
            mode,
          },
          deps,
        ),
      );
    } catch (error) {
      return accessError(c, error);
    }
  });

  const validSummaryResource = (resource: unknown): resource is SummaryResource => {
    const r = resource as SummaryResource | null;
    return !!r &&
      (r.resourceType === "folder" || r.resourceType === "file" || r.resourceType === "vault") &&
      typeof r.resourceId === "string" && !!r.resourceId;
  };

  /**
   * Shared by both summary routes: the people must be members, and every root
   * must be manageable by the actor and inside this organization. An owner or
   * admin may manage anything the index holds (the same answer `canManage`
   * gives them), so that check costs no query per root; an id the index does
   * not know goes through `canManage`.
   */
  async function prepareSummary(
    actorUserId: string,
    orgId: string,
    resources: readonly SummaryResource[],
    rawUserIds: unknown[],
  ): Promise<
    | { ok: true; userIds: string[]; roles: Map<string, string>; index: AccessIndex }
    | { ok: false; status: 400 | 403 | 404; body: { error: string; message?: string } }
  > {
    const userIds: string[] = [...new Set(
      rawUserIds.filter((id): id is string => typeof id === "string" && !!id),
    )];
    if (userIds.length === 0 || userIds.length > 100) {
      return { ok: false, status: 400, body: { error: "invalid_request", message: "Invalid access summary scope" } };
    }
    // Who is asking first: the index is the whole vault's structure.
    const actorRole = await orgRole(orgId, actorUserId);
    if (actorRole !== "owner" && actorRole !== "admin") {
      return { ok: false, status: 403, body: { error: "Not allowed to manage shares here" } };
    }
    const index = await loadAccessIndex(pool, orgId);
    const checked = new Set<string>();
    for (const resource of resources) {
      const key = `${resource.resourceType}\u0000${resource.resourceId}`;
      if (checked.has(key)) continue;
      checked.add(key);
      if (indexHoldsResource(index, resource)) continue;
      const gate = await canManage(actorUserId, resource.resourceType, resource.resourceId);
      if (!gate.ok) return { ok: false, status: (gate.status ?? 403) as 403 | 404, body: { error: gate.error ?? "Not allowed" } };
      if (gate.organizationId !== orgId) return { ok: false, status: 400, body: { error: "Resource is outside this vault" } };
    }
    const { rows: members } = await pool.query<{ user_id: string; role: string }>(
      `SELECT "userId" AS user_id, role FROM member
        WHERE "organizationId" = $1 AND "userId" = ANY($2::text[])`,
      [orgId, userIds],
    );
    if (members.length !== userIds.length) {
      return { ok: false, status: 400, body: { error: "invalid_request", message: "Every selected person must be a vault member" } };
    }
    return { ok: true, userIds, roles: new Map(members.map((m) => [m.user_id, m.role] as const)), index };
  }

  /** Resolve selected people's current mode across compact resource roots.
   * Folder and vault descendants are expanded on the server, so selecting a
   * 7,000-note vault remains one HTTP request and cannot create a client-side
   * request burst. The rows come from one per-request access index. */
  app.post("/orgs/:orgId/access/summary", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const orgId = c.req.param("orgId");
    const body = await c.req.json().catch(() => ({}));
    if (!Array.isArray(body.resources) || !Array.isArray(body.userIds)) {
      return c.json({ error: "invalid_request", message: "resources and userIds are required" }, 400);
    }
    const resources = body.resources as unknown[];
    if (resources.length === 0 || resources.length > 10_000 || !resources.every(validSummaryResource)) {
      return c.json({ error: "invalid_request", message: "Invalid access summary scope" }, 400);
    }
    const turn = await takeHeavyTurn(c, session.userId);
    if (turn instanceof Response) return turn;
    try {
      const prepared = await prepareSummary(session.userId, orgId, resources, body.userIds);
      if (!prepared.ok) return c.json(prepared.body, prepared.status);
      const [mode] = await summarizeAccess({
        db: pool,
        index: prepared.index,
        cache: createResolverCache(),
        groups: [resources],
        userIds: prepared.userIds,
        roles: prepared.roles,
      });
      return c.json({ mode });
    } finally {
      turn?.();
    }
  });

  /** Many summaries in one request — one per Access panel row. They share the
   * access index and resolver cache, so the per-person view of a whole tree
   * costs the same few queries as a single row. */
  app.post("/orgs/:orgId/access/summaries", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const orgId = c.req.param("orgId");
    const body = await c.req.json().catch(() => ({}));
    const groups = body.groups as unknown;
    if (
      !Array.isArray(groups) || !Array.isArray(body.userIds) ||
      groups.length === 0 || groups.length > 500 ||
      !groups.every((group) =>
        Array.isArray(group) && group.length > 0 && group.length <= 10_000 && group.every(validSummaryResource))
    ) {
      return c.json({ error: "invalid_request", message: "groups and userIds are required" }, 400);
    }
    const typed = groups as SummaryResource[][];
    const turn = await takeHeavyTurn(c, session.userId);
    if (turn instanceof Response) return turn;
    try {
      const prepared = await prepareSummary(session.userId, orgId, typed.flat(), body.userIds);
      if (!prepared.ok) return c.json(prepared.body, prepared.status);
      const modes = await summarizeAccess({
        db: pool,
        index: prepared.index,
        cache: createResolverCache(),
        groups: typed,
        userIds: prepared.userIds,
        roles: prepared.roles,
      });
      return c.json({ modes });
    } finally {
      turn?.();
    }
  });

  // Create or update a share (upsert on the unique resource+principal key).
  // permission 'locked' is the deny overlay (spec 04 §3 extension): it caps
  // everyone it matches at read-only. principalType 'org' targets the whole
  // vault (principalId may be omitted — it becomes the organization id).
  app.post("/shares", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);

    const body = await c.req.json().catch(() => ({}));
    const resourceType = body.resourceType;
    const resourceId = body.resourceId;
    const principalType = body.principalType ?? "user";
    const permission = body.permission;
    if (
      (resourceType !== "folder" && resourceType !== "file" && resourceType !== "vault") ||
      typeof resourceId !== "string" ||
      (principalType !== "user" && principalType !== "org") ||
      (permission !== "view" &&
        permission !== "edit" &&
        permission !== "locked" &&
        permission !== "denied")
    ) {
      return c.json(
        {
          error:
            "resourceType(folder|file|vault), resourceId, principalType(user|org), permission(view|edit|locked|denied) required",
        },
        400,
      );
    }
    // An org-wide edit/view grant on a folder/file is "Share with team" (spec:
    // private-by-default). On a vault resource it's the "Open"/"Read-only"
    // posture. Both are allowed; locks (cap overlays) may also be org-wide.
    //
    // `denied` comes in two shapes, both on a folder or file and never on the
    // vault resource (a vault-level deny is the Private posture, and would be a
    // way to lock an owner out of their own vault):
    //   - principal 'user' — the per-member Private: an absolute block.
    //   - principal 'org'  — the ITEM set to Private: it takes the item out of
    //     the team's reach. This is the row that makes item-Private possible at
    //     all; clearing an item's own grants could never achieve it, because a
    //     vault-wide Open grant still reached the item and the UI snapped back
    //     to Shared.
    //   - resource 'vault' + principal 'org' — the whole vault sealed. Written
    //     by `PUT /orgs/:orgId/team-access`, and accepted here so the two
    //     surfaces cannot disagree about what Private is.
    //
    //   - resource 'vault' + principal 'user' — that PERSON's level for the
    //     whole vault ("person wins either way", resolver
    //     `personalVaultLevel`). `denied` here is "No access" for them: it
    //     replaces the posture and withdraws authorship, owners and admins
    //     included; management stays role-based, so it can always be undone.
    //
    // The org row on the vault resource (default access) is fixed: refused here,
    // whatever its permission (`DEFAULT_ACCESS_FIXED_MESSAGE`).
    if (resourceType === "vault" && principalType === "org") {
      return c.json({ error: DEFAULT_ACCESS_FIXED_MESSAGE, code: "default_access_fixed" }, 409);
    }

    const gate = await canManage(session.userId, resourceType, resourceId);
    if (!gate.ok) return c.json({ error: gate.error }, (gate.status ?? 403) as 403 | 404);

    const principalId =
      principalType === "org" ? gate.organizationId : body.principalId;
    if (typeof principalId !== "string" || !principalId) {
      return c.json({ error: "principalId required for user shares" }, 400);
    }
    if (principalType === "user") {
      // A per-person row is that person's access: only for a member of this
      // vault (a row for anyone else would reach them after they left), and
      // an admin may set it for anyone but the owner (`canManageMemberAccess`).
      const actorRole = await orgRole(gate.organizationId!, session.userId);
      const targetRole = await orgRole(gate.organizationId!, principalId);
      if (!targetRole) {
        return c.json({ error: "not_a_member", message: "That person is not a member of this vault" }, 400);
      }
      if (actorRole === "admin") {
        if (!canManageMemberAccess(actorRole, targetRole, principalId === session.userId)) {
          return c.json({ error: "access_manager_required", message: "An admin can only change the access of members or themselves" }, 403);
        }
      }
    }

    // Locks are subsumption-aware: an Everyone/org lock on a resource makes any
    // per-user lock on the SAME resource redundant. Without this, a resource can
    // carry both an org lock and a user lock, and Unlock becomes misleading —
    // removing one leaves the resource locked by the other, so unlock appears to
    // do nothing. We keep a single authoritative lock per resource instead.
    if (permission === "locked" && principalType === "user") {
      // An org lock already covers everyone here — the per-user lock adds
      // nothing. No-op and report the effective (org) lock.
      const { rows: orgLock } = await pool.query<{ id: string }>(
        `SELECT id FROM shares
          WHERE resource_type = $1 AND resource_id = $2
            AND principal_type = 'org' AND permission = 'locked'
          LIMIT 1`,
        [resourceType, resourceId],
      );
      if (orgLock[0]) {
        return c.json(
          {
            id: orgLock[0].id,
            resourceType,
            resourceId,
            principalType: "org",
            principalId: gate.organizationId,
            permission: "locked",
            subsumed: true,
          },
          200,
        );
      }
    }

    const written = await withAuditActor(session.userId, async (client) => {
      const id = randomUUID();
      if (principalType === "user") await holdMembers(client, gate.organizationId!, [principalId]);
      const accessRevision = await nextAccessRevision(client, gate.organizationId!);
      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO shares
           (id, org_id, resource_type, resource_id, principal_type, principal_id, permission, created_by, access_revision)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (resource_type, resource_id, principal_type, principal_id)
         DO UPDATE SET permission = EXCLUDED.permission, access_revision = EXCLUDED.access_revision
         RETURNING id`,
        [
          id,
          gate.organizationId,
          resourceType,
          resourceId,
          principalType,
          principalId,
          permission,
          session.userId,
          accessRevision,
        ],
      );

      // A level just for this person is the newest word on this place: an older
      // "group may raise them" mark here or inside must not outvote it.
      if (principalType === "user" && permission !== "locked") {
        await clearRaiseMarks(client, gate.organizationId!, { resourceType, resourceId } as AccessResource, [principalId]);
      }

      // An Everyone/org lock subsumes any per-user locks on the same resource —
      // drop them so a single Unlock actually unlocks. (Those users stay locked by
      // the org lock, so no access change and no socket kick is needed.)
      if (permission === "locked" && principalType === "org") {
        await client.query(
          `DELETE FROM shares
            WHERE resource_type = $1 AND resource_id = $2
              AND principal_type = 'user' AND permission = 'locked'`,
          [resourceType, resourceId],
        );
      }

      return { rows };
    }).catch((err: unknown) => {
      // They were taken out of the vault at the same moment.
      if (err instanceof AccessManagementError && err.code === "member_not_found") return null;
      throw err;
    });
    if (!written) return c.json({ error: "not_a_member", message: "That person is not a member of this vault" }, 400);
    const { rows } = written;

    // Any downgrade to read-only must reach live editors immediately — force
    // reconnect so open sessions come back with fresh (now read-only) sync
    // tokens, same as revocation does. This covers a lock, a per-user edit→view
    // change, and a vault Open→Read-only posture flip (all land as
    // view/locked) — and a `denied`, which has to eject the member outright.
    // An 'edit' grant only widens access, so it needs no kick;
    // the onAclChanged push below lets background subscribers pick it up.
    // Reconnect re-mints each client's own permission, so a peer who still has
    // edit gets edit back — this only tightens editors that should go read-only.
    if (permission === "locked" || permission === "view" || permission === "denied") {
      const docs = await docsForResource(resourceType, resourceId);
      for (const d of docs) {
        deps.disconnectDoc(d.vaultId, d.docId);
      }
    }

    // A new grant can expand a user's readable set — tell background subscribers
    // (a level just for one person names them: see `encodePubsubAclChanged`).
    for (const v of gate.vaultIds ?? []) deps.onAclChanged?.(v, principalType === "user" ? [principalId] : []);

    return c.json(
      { id: rows[0].id, resourceType, resourceId, principalType, principalId, permission },
      201,
    );
  });

  // Every access OVERLAY row in a note collection: `locked` (read-only cap) and
  // `denied` (Private). Any member may read these — the client renders the
  // tree's lock badges and the Access panel's inherited-Private state from
  // them, and both need the whole vault's set, not one resource's.
  //
  // Still mounted at `/locks`: the shape is a superset and the client splits by
  // permission, so an older client that only understands `locked` is unaffected
  // by the extra rows only if it filters — which it does.
  //
  // Plus ONE synthetic row: a vault whose posture is Read-only is a lock on
  // everything, so it is reported as `resource_type: 'vault'` with
  // `permission: 'locked'` even though the stored row says `view`. Two reasons
  // for the rewrite rather than shipping the raw `view` row:
  //
  //  - It IS a lock to every reader. `vaultBaseline` caps the owner/admin and
  //    author shortcuts at view, so the sidebar has to put the same padlock on
  //    every folder and note that a per-item lock puts on one. Locking an item
  //    and making it read-only are the same thing to the person looking at it.
  //  - A vault-scoped `locked` row cannot exist in the table — it would collide
  //    with the vault GRANT on (resource_type, resource_id, principal_type,
  //    principal_id), which is exactly why `isLocked` is folder/file only. So
  //    `locked` is free on the wire and unambiguous: a `vault` row here always
  //    means the Read-only posture and never a stored lock.
  //
  // The `edit` posture is NOT reported: an open vault grants, it does not cap.
  // Neither is Private (no row at all) — that is a grant question, and the
  // per-item `denied` rows above already carry it.
  //
  // And when the posture IS Read-only, the LIFTS come with it. Read-only is a
  // baseline, not a ceiling: `sharePermission` takes the max over the vault
  // grant and every org/user row on the item and its ancestors, so a folder set
  // to Shared — or a personal `edit` grant on one note — puts the caller back
  // to edit inside it. A client that badged the posture alone would padlock a
  // folder the reader can write to and open its notes read-only on the first
  // frame. So the `edit` rows that can lift this caller ride along, at their
  // real permission, and the client subtracts their subtrees from the seed.
  //
  // Two rules on WHOSE rows: org-principal rows are the vault's own posture
  // exceptions and every member already sees their effect, so they are public
  // within the vault. Per-user rows are reported ONLY when they name the
  // CALLER — who else was lifted is nobody else's business, and a member must
  // not be able to enumerate their teammates' grants from a badge endpoint.
  app.get("/vaults/:vaultId/locks", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const vaultId = c.req.param("vaultId");

    const { rows: vrows } = await pool.query<{ organization_id: string }>(
      "SELECT organization_id FROM vaults WHERE id = $1",
      [vaultId],
    );
    const org = vrows[0]?.organization_id;
    if (!org) return c.json({ error: "Unknown vault" }, 404);
    const role = await orgRole(org, session.userId);
    if (!role) return c.json({ error: "Not a member of this vault" }, 403);

    // Per-user rows are reported only to the person they name: another
    // member's Can view / No access is nobody else's business, and a client
    // that saw it would padlock its own editor with it. The one exception is a
    // legacy per-user `locked` row, which owners/admins still see so the row
    // menu's Unlock can clear it (the desktop badges it, never blocks on it).
    const manager = role === "owner" || role === "admin";
    const { rows } = await pool.query(
      `SELECT s.id, s.resource_type, s.resource_id, s.principal_type, s.principal_id,
              s.permission, s.created_by, s.created_at
         FROM shares s
        WHERE s.permission IN ('locked', 'denied', 'readonly')
          -- Every share row carries the organization of the item it names
          -- (written from it); without this every organization's rows were
          -- tested against this vault.
          AND s.org_id = $4
          AND (
            s.principal_type = 'org'
            OR (s.principal_type = 'user' AND s.principal_id = $2)
            OR ($3::boolean AND s.principal_type = 'user' AND s.permission = 'locked')
          )
          -- Per row, not per vault: a handful of share rows each probe their
          -- item by id, instead of the whole vault's folders, notes and files
          -- being read to test membership.
          AND (
            (s.resource_type = 'folder' AND EXISTS
               (SELECT 1 FROM folders f WHERE f.id = s.resource_id AND f.vault_id = $1))
            OR (s.resource_type = 'file' AND (
               EXISTS (SELECT 1 FROM notes n WHERE n.id = s.resource_id AND n.vault_id = $1 AND n.deleted_at IS NULL)
               OR EXISTS (SELECT 1 FROM files fi WHERE fi.id = s.resource_id AND fi.vault_id = $1)))
          )`,
      [vaultId, session.userId, manager, org],
    );

    // Billing lapse (account read-only): padlock the whole vault for everyone
    // with NO lifts — no grant frees anyone from it. Non-routable id, as below.
    if (await isAccountReadOnly(pool, org)) {
      rows.push({
        id: `billing:${org}`,
        resource_type: "vault",
        resource_id: org,
        principal_type: "org",
        principal_id: org,
        permission: "locked",
        reason: "billing_lapsed",
        created_by: null,
        created_at: null,
      });
      return c.json({ locks: rows });
    }

    const posture = await vaultPostureRow(pool, org);
    // The caller's OWN vault level replaces the posture for them (resolver
    // `personalVaultLevel`): a personal `view` padlocks everything for this
    // caller even in a Shared vault, a personal `edit` frees them from a
    // Read-only one (reported as a lift below), and a personal `denied` needs
    // nothing here — their readable set is already empty.
    const personal = await personalVaultLevel(pool, org, session.userId);
    // The caller's access groups lift like their own grants do (resolver
    // `rowsGroupGrant`), unless they have a vault level of their own, which
    // ignores groups. A group's whole-vault `edit` lifts the Read-only seed
    // entirely, so no vault padlock is reported for them.
    // A personal Can view combines with groups (resolver); a personal No
    // access ignores them.
    // Since 2026-11-27 a setting just for a person decides over their groups:
    // with a vault level of their own, only groups MARKED as allowed to raise
    // them count (access_group_raises), and only through the marked places.
    const allGroupIds = personal !== "denied" ? await memberGroupIds(pool, org, session.userId) : [];
    const allMarks = await raiseMarksFor(pool, org, session.userId);
    const marks = personal ? allMarks : [];
    const vaultMarked = new Set(marks.filter((m) => m.resourceType === "vault").map((m) => m.groupId));
    const groupIds = personal ? allGroupIds.filter((g) => vaultMarked.has(g)) : allGroupIds;
    const groupVaultEdit =
      groupIds.length > 0 &&
      ((
        await pool.query(
          `SELECT 1 FROM shares
            WHERE resource_type = 'vault' AND resource_id = $1 AND permission = 'edit'
              AND principal_type = 'group' AND principal_id = ANY($2::text[])
            LIMIT 1`,
          [org, groupIds],
        )
      ).rowCount ?? 0) > 0;
    // A personal Can edit still gets the posture seed, with its own row as
    // the lift (the client's contract): only a group's vault edit drops it.
    const postureLocked = (posture?.permission === "view" || personal === "view") && !groupVaultEdit;
    if (postureLocked) {
      rows.push({
        // NOT `posture.id` (nor the caller's personal row id). That is the live vault GRANT row, and
        // `DELETE /shares/:id` would happily accept it from an owner — which is
        // "Entire vault → Private", silently, from something that looked like an
        // unlock. Nothing on the client reads this id (every unlock path
        // resolves a share by RESOURCE id, which the org id never matches), so
        // a deliberately non-routable value costs nothing and closes the hole.
        id: `vault:${org}`,
        resource_type: "vault",
        resource_id: org,
        principal_type: "org",
        principal_id: org,
        permission: "locked",
        created_by: posture?.createdBy ?? null,
        created_at: posture?.createdAt ?? null,
      });
    }
    // The caller's own per-user `edit` rows ride along in EVERY posture, not
    // just Read-only: among one person's rows the deepest wins (resolver
    // `userItemVerdict`), so a personal `edit` on a subfolder lifts that
    // person's own `readonly`/`locked` row on an ancestor folder. Without the
    // lift the client inherits the ancestor padlock and opens every note in the
    // subfolder read-only. Org `edit` rows only lift the vault posture seed, so
    // they are reported only when there is one.
    const { rows: lifts } = await pool.query(
      `SELECT s.id, s.resource_type, s.resource_id, s.principal_type, s.principal_id,
              s.permission, s.created_by, s.created_at
         FROM shares s
        WHERE s.permission = 'edit'
          AND (
            ($4::boolean AND s.principal_type = 'org' AND s.principal_id = $2)
            OR (s.principal_type = 'user' AND s.principal_id = $3)
            -- The caller's group edit rows lift only the posture seed: a
            -- person's own Can view / No access is never lifted by a group.
            OR ($4::boolean AND s.principal_type = 'group' AND s.principal_id = ANY($5::text[]))
          )
          -- Per row, like the first query above: each row probes its item by
          -- id instead of the whole vault's ids being read.
          AND (
            (s.resource_type = 'folder' AND EXISTS
               (SELECT 1 FROM folders f WHERE f.id = s.resource_id AND f.vault_id = $1))
            OR (s.resource_type = 'file' AND (
               EXISTS (SELECT 1 FROM notes n WHERE n.id = s.resource_id AND n.vault_id = $1 AND n.deleted_at IS NULL)
               OR EXISTS (SELECT 1 FROM files fi WHERE fi.id = s.resource_id AND fi.vault_id = $1)))
            -- The caller's own vault-level edit lifts the WHOLE vault out of
            -- a Read-only posture (never another member's row).
            OR ($4::boolean AND s.resource_type = 'vault' AND s.resource_id = $2
                AND s.principal_type = 'user' AND s.principal_id = $3)
          )`,
      [vaultId, org, session.userId, postureLocked, groupIds],
    );
    rows.push(...lifts);
    // A group marked to raise them on one folder or note lifts exactly there:
    // reported as a lift at the marked place when they can edit it now. In
    // every posture: the mark sits under a setting just for them (Can view or
    // No access on a folder above), which the client otherwise folds down.
    if (allMarks.length > 0) {
      const cache = createResolverCache();
      for (const m of allMarks) {
        if (m.resourceType === "vault" || !allGroupIds.includes(m.groupId)) continue;
        const ctx = await buildAccessContext(m.resourceType === "file" ? "file" : "folder", m.resourceId, pool, cache);
        if (!ctx || ctx.organizationId !== org) continue;
        const now = await resolveAccessForUser(ctx, session.userId, role, pool, cache);
        if (now.permission !== "edit") continue;
        rows.push({
          id: `raise:${m.groupId}:${m.resourceId}`,
          resource_type: m.resourceType,
          resource_id: m.resourceId,
          principal_type: "user",
          principal_id: session.userId,
          permission: "edit",
          created_by: null,
          created_at: null,
        });
      }
    }
    if (!postureLocked && groupIds.length > 0) {
      rows.push(...(await groupViewLocks(vaultId, org, session.userId, role, groupIds)));
    }
    return c.json({ locks: rows });
  });

  // ── Whole-vault team access ────────────────────────────────────────────────
  //
  // The Access panel's vault-level control ("This vault, by default") used to
  // write the vault row and nothing else, so every per-folder/per-file override
  // survived it. People read the control as "make the WHOLE vault Shared /
  // Read-only / Private" and were right to: it is the per-item control at vault
  // scope. So it now enforces the mode across the vault, clearing the item-level
  // org rows exactly as the per-item control clears an item's own.
  //
  // It lives on the server because the client cannot do it: one round trip per
  // item, no atomicity, and no way to even enumerate the org `edit`/`view`
  // overrides (`/locks` reports only the `locked`/`denied` overlay).
  //
  // Owner/admin only, both verbs — `canManage` on the vault resource, which is
  // role-based on purpose (an owner must be able to lift a restriction they
  // applied to themselves; see the note at the top of this file).

  // Report the posture plus every per-item override that currently survives it.
  app.get("/orgs/:orgId/team-access", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const orgId = c.req.param("orgId");

    const gate = await canManage(session.userId, "vault", orgId);
    if (!gate.ok) return c.json({ error: gate.error }, (gate.status ?? 403) as 403 | 404);

    // view/edit/denied all declare a posture — `vaultBaseline` reads the same
    // three. Anything else on that key (a stray `locked`) is inert and reads as
    // no posture at all.
    const row = await vaultPostureRow(pool, orgId);
    const posture =
      row?.permission === "edit" || row?.permission === "view" || row?.permission === "denied"
        ? row
        : null;
    return c.json({
      mode: modeOf(posture?.permission),
      // The stored posture itself, so a vault with NO org vault row (pre-reversal
      // vaults) is distinguishable from one sealed via Private — both read
      // `mode: "private"`.
      posture:
        posture?.permission === "edit" ? "edit"
          : posture?.permission === "view" ? "view"
            : posture?.permission === "denied" ? "sealed"
              : "none",
      grantId: posture?.id ?? null,
      overrides: await teamOverrides(pool, orgId, gate.vaultIds ?? []),
    });
  });

  // Enforce a posture on the entire vault.
  app.put("/orgs/:orgId/team-access", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const orgId = c.req.param("orgId");

    const body = await c.req.json().catch(() => ({}));
    const mode = body?.mode as TeamAccessMode;
    if (mode !== "open" && mode !== "readonly" && mode !== "private") {
      return c.json({ error: "mode must be one of open|readonly|private" }, 400);
    }

    const gate = await canManage(session.userId, "vault", orgId);
    if (!gate.ok) return c.json({ error: gate.error }, (gate.status ?? 403) as 403 | 404);

    // Default access is fixed to Only what's shared (2026-11-25): access comes
    // from groups and personal levels. Older desktops still offer the control,
    // so a change is refused in plain words, and re-applying Only what's shared
    // to a vault that already is changes nothing (it would otherwise clear the
    // folder settings the conversion kept).
    // A vault that was never shared is refused too: sealing it would take every
    // member's own notes off their disk.
    const sealedNow = (await vaultBaseline(pool, orgId)) === "sealed";
    if (mode !== "private" || !sealedNow) {
      return c.json({ error: DEFAULT_ACCESS_FIXED_MESSAGE, code: "default_access_fixed" }, 409);
    }
    return c.json({ mode: "private", cleared: 0, postureChanged: false, disconnectedDocs: 0 });
  });

  // List shares for a resource.
  app.get("/shares", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const resourceType = c.req.query("resourceType");
    const resourceId = c.req.query("resourceId");
    if (
      (resourceType !== "folder" && resourceType !== "file" && resourceType !== "vault") ||
      !resourceId
    ) {
      return c.json({ error: "resourceType and resourceId query params required" }, 400);
    }
    const gate = await canManage(session.userId, resourceType, resourceId);
    if (!gate.ok) return c.json({ error: gate.error }, (gate.status ?? 403) as 403 | 404);

    // Group rows (migration 097) only with `includeGroups=1`: an older desktop
    // reads every row here as a person or the team.
    const includeGroups = c.req.query("includeGroups") === "1";
    const { rows } = await pool.query(
      `SELECT id, resource_type, resource_id, principal_type, principal_id, permission, created_by, created_at
         FROM shares WHERE resource_type = $1 AND resource_id = $2
          AND ($3::boolean OR principal_type <> 'group')`,
      [resourceType, resourceId, includeGroups],
    );
    return c.json({ shares: rows });
  });

  // Resolve WHO can access one resource: every vault member with their
  // effective permission (role + shares + inherited folder shares, capped by
  // locks) and its source. Powers the "who can access" view. Same canManage
  // gate as listing shares.
  app.get("/resolve-access", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const resourceType = c.req.query("resourceType");
    const resourceId = c.req.query("resourceId");
    if ((resourceType !== "folder" && resourceType !== "file") || !resourceId) {
      return c.json({ error: "resourceType and resourceId query params required" }, 400);
    }
    const gate = await canManage(session.userId, resourceType, resourceId);
    if (!gate.ok) return c.json({ error: gate.error }, (gate.status ?? 403) as 403 | 404);

    const ctx = await buildAccessContext(resourceType, resourceId);
    if (!ctx) return c.json({ error: "Unknown resource" }, 404);

    const { rows: memberRows } = await pool.query<{
      user_id: string;
      role: string;
      name: string | null;
      email: string | null;
    }>(
      `SELECT m."userId" AS user_id, m.role, u.name, u.email
         FROM member m JOIN "user" u ON u.id = m."userId"
        WHERE m."organizationId" = $1`,
      [ctx.organizationId],
    );

    const members = await Promise.all(
      memberRows.map(async (m) => {
        const { permission, capped, denied } = await resolveAccessForUser(ctx, m.user_id, m.role);
        return {
          userId: m.user_id,
          name: m.name,
          email: m.email,
          role: m.role,
          permission,
          capped,
          denied: denied ?? false,
        };
      }),
    );
    return c.json({ members });
  });

  // Revoke a share, then instant-kill affected live sockets.
  app.delete("/shares/:id", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const shareId = c.req.param("id");

    const { rows } = await pool.query<{
      resource_type: "folder" | "file" | "vault";
      resource_id: string;
      principal_type: string;
      principal_id: string;
    }>("SELECT resource_type, resource_id, principal_type, principal_id FROM shares WHERE id = $1", [shareId]);
    const share = rows[0];
    if (!share) return c.json({ error: "Share not found" }, 404);
    // Removing the default-access row is a change of default access, too.
    if (share.resource_type === "vault" && share.principal_type === "org") {
      return c.json({ error: DEFAULT_ACCESS_FIXED_MESSAGE, code: "default_access_fixed" }, 409);
    }

    const gate = await canManage(session.userId, share.resource_type, share.resource_id);
    if (!gate.ok) return c.json({ error: gate.error }, (gate.status ?? 403) as 403 | 404);
    // Someone's own row: the same rule as writing one (an admin never removes the owner's).
    if (share.principal_type === "user") {
      const actorRole = await orgRole(gate.organizationId!, session.userId);
      const targetRole = await orgRole(gate.organizationId!, share.principal_id);
      if (actorRole === "admin" && targetRole && !canManageMemberAccess(actorRole, targetRole, share.principal_id === session.userId)) {
        return c.json({ error: "access_manager_required", message: "An admin can only change the access of members or themselves" }, 403);
      }
    }

    // Compute affected docs BEFORE deleting (folder subtree join needs the rows).
    const docs = await docsForResource(share.resource_type, share.resource_id);
    await withAuditActor(session.userId, client => client.query("DELETE FROM shares WHERE id = $1", [shareId]));

    for (const d of docs) {
      deps.disconnectDoc(d.vaultId, d.docId);
    }
    // Revoking a grant can shrink a user's readable set — background subscribers
    // re-evaluate and drop the now-inaccessible docs.
    for (const v of gate.vaultIds ?? []) deps.onAclChanged?.(v, share.principal_type === "user" ? [share.principal_id] : []);
    return c.json({ revoked: shareId, disconnectedDocs: docs.length });
  });

  return app;
}

/**
 * A group's Can view is a pure grant (`view`, never a cap), so `/locks` used to
 * say nothing about it and a member who could only VIEW a folder through a group
 * (in a vault whose Everyone level gives them less) saw it unlocked: rename, new
 * note and drag-in were offered and then refused by the server. Report it the way
 * the client already understands a view-only item — the caller's own `readonly`
 * row — but only where the caller's EFFECTIVE access is view, resolved by the same
 * resolver the Access board uses, and only at the top of each view-only subtree:
 * a folder is reported when it is not editable itself and nothing the caller can
 * SEE under it is editable (a deeper edit from another grant must stay editable,
 * and an item padlock is a cap the client does not lift; a hidden No access note
 * inside does not count, since the caller never sees it). Runs only for callers
 * with a group `view` row in this vault.
 */
async function groupViewLocks(
  vaultId: string,
  org: string,
  userId: string,
  role: string,
  groupIds: string[],
): Promise<Array<Record<string, unknown>>> {
  const { rows: viewRows } = await pool.query<{ resource_type: string; resource_id: string }>(
    `SELECT s.resource_type, s.resource_id FROM shares s
      WHERE s.principal_type = 'group' AND s.principal_id = ANY($3::text[]) AND s.permission = 'view'
        AND ((s.resource_type = 'vault' AND s.resource_id = $2)
          OR (s.resource_type = 'folder' AND EXISTS
               (SELECT 1 FROM folders f WHERE f.id = s.resource_id AND f.vault_id = $1))
          OR (s.resource_type = 'file' AND (
               EXISTS (SELECT 1 FROM notes n WHERE n.id = s.resource_id AND n.vault_id = $1 AND n.deleted_at IS NULL)
               OR EXISTS (SELECT 1 FROM files fi WHERE fi.id = s.resource_id AND fi.vault_id = $1))))`,
    [vaultId, org, groupIds],
  );
  if (viewRows.length === 0) return [];
  // The access index already holds this collection's folders and live notes/files.
  const index = await loadAccessIndex(pool, org);
  const pick = (m: Map<string, { vaultId: string; folderId: string | null }>) => ({
    rows: [...m].filter(([, d]) => d.vaultId === vaultId).map(([id, d]) => ({ id, folder_id: d.folderId })),
  });
  const allFolders = {
    rows: [...index.folders].filter(([, f]) => f.vaultId === vaultId).map(([id, f]) => ({ id, parent_id: f.parentId })),
  };
  const allNotes = pick(index.notes);
  const allFiles = pick(index.files);
  // Only what lies under a group's Can view can be view-only BECAUSE of a group,
  // so only those subtrees are resolved (a whole-vault Can view takes them all).
  const wholeVault = viewRows.some((r) => r.resource_type === "vault");
  const inScope = new Set<string>();
  if (!wholeVault) {
    const children = new Map<string, string[]>();
    for (const f of allFolders.rows) {
      if (f.parent_id === null) continue;
      const list = children.get(f.parent_id) ?? [];
      list.push(f.id);
      children.set(f.parent_id, list);
    }
    const stack = viewRows.filter((r) => r.resource_type === "folder").map((r) => r.resource_id);
    while (stack.length > 0) {
      const id = stack.pop()!;
      if (inScope.has(id)) continue;
      inScope.add(id);
      stack.push(...(children.get(id) ?? []));
    }
  }
  const viewDocs = new Set(viewRows.filter((r) => r.resource_type === "file").map((r) => r.resource_id));
  const docInScope = (d: { id: string; folder_id: string | null }) =>
    wholeVault || viewDocs.has(d.id) || (d.folder_id !== null && inScope.has(d.folder_id));
  const folders = { rows: wholeVault ? allFolders.rows : allFolders.rows.filter((f) => inScope.has(f.id)) };
  const notes = { rows: allNotes.rows.filter(docInScope) };
  const files = { rows: allFiles.rows.filter(docInScope) };
  // The same resolution the Access board makes for one item (`boardModes`), for
  // just these items: that board folds the whole vault, which on a large one is
  // most of the cost and buys nothing here.
  const cache = createResolverCache();
  const own = async (type: "folder" | "file", id: string) => {
    const ctx = await buildAccessContextFromIndex(index, type, id, pool, cache);
    return ctx ? permissionMode((await resolveAccessForUser(ctx, userId, role, pool, cache, index)).permission) : "private";
  };
  const modes = { ownFolders: new Map<string, string>(), docs: new Map<string, string>() };
  for (const f of folders.rows) modes.ownFolders.set(f.id, await own("folder", f.id));
  for (const d of [...notes.rows, ...files.rows]) modes.docs.set(d.id, await own("file", d.id));
  // A NOTE's own mode decides the editor; a FOLDER's decides create/rename/drag-in.
  // Fold each folder's own mode with every VISIBLE descendant: "open" anywhere
  // keeps it unpadlocked; No access items are skipped (not drawn at all).
  const editableBelow = new Set<string>();
  const parentOf = new Map(folders.rows.map((f) => [f.id, f.parent_id]));
  const markUp = (folderId: string | null) => {
    for (let cur = folderId, guard = 0; cur !== null && guard < 10_000; cur = parentOf.get(cur) ?? null, guard++) {
      if (editableBelow.has(cur)) return;
      editableBelow.add(cur);
    }
  };
  for (const f of folders.rows) if (modes.ownFolders.get(f.id) === "open") markUp(f.id);
  for (const d of [...notes.rows, ...files.rows]) if (modes.docs.get(d.id) === "open") markUp(d.folder_id);
  // Only folders the caller can see (readable itself, or a path to something
  // readable): never hand out the ids of folders hidden from them.
  const visible = new Set<string>();
  const markVisible = (folderId: string | null) => {
    for (let cur = folderId, guard = 0; cur !== null && guard < 10_000; cur = parentOf.get(cur) ?? null, guard++) {
      if (visible.has(cur)) return;
      visible.add(cur);
    }
  };
  for (const f of folders.rows) if (modes.ownFolders.get(f.id) !== "private") markVisible(f.id);
  for (const d of [...notes.rows, ...files.rows]) if (modes.docs.get(d.id) !== "private") markVisible(d.folder_id);
  // Only folders inside a group's Can view can carry (or absorb) the padlock. An
  // ancestor outside it is visible as a path, but nothing here reports it, so
  // counting it as view-only left the subtree's own top folder unreported: a
  // subfolder viewable through a group showed no padlock at all.
  const inRows = new Set(folders.rows.map((f) => f.id));
  const viewFolder = (id: string | null) =>
    id !== null && inRows.has(id) && visible.has(id) && !editableBelow.has(id);
  const lock = (resourceType: "folder" | "file", resourceId: string) => ({
    id: `group-view:${resourceId}`,
    resource_type: resourceType,
    resource_id: resourceId,
    principal_type: "user",
    principal_id: userId,
    permission: "readonly",
    reason: "group_view",
    created_by: null,
    created_at: null,
  });
  const out: Array<Record<string, unknown>> = [];
  for (const f of folders.rows) if (viewFolder(f.id) && !viewFolder(f.parent_id)) out.push(lock("folder", f.id));
  for (const d of [...notes.rows, ...files.rows]) {
    if (modes.docs.get(d.id) === "readonly" && !viewFolder(d.folder_id)) out.push(lock("file", d.id));
  }
  return out;
}
