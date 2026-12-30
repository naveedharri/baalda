import type pg from "pg";
import { pool as defaultPool } from "../db/pool.js";
import { buildSet } from "./set-builds.js";
import {
  memberAccessSnapshot,
  memberGroupIds,
  personalVaultLevel,
  type PersonalVaultLevel,
  vaultBaseline,
  createResolverCache,
  effectivePermission,
  raiseMarksFor,
} from "./resolver.js";

type Queryable = Pick<pg.Pool, "query">;

/**
 * The set of doc_ids in a vault a user may **read** (spec 05 §3.1). This is the
 * set-based dual of `effectivePermission` ([[resolver]]) for one whole vault, so
 * the vault channel can compute a subscriber's readable set in a couple of
 * queries instead of one resolve per doc.
 *
 * Mirrors the resolver exactly (here "vault" is the note collection; the
 * owner/admin/member role belongs to its owning organization, the user-facing
 * vault):
 *   - a vault-scoped view/edit grant (org-wide "Open"/"Read-only" for
 *     members, or per-user) -> every (non-deleted) note + file in the vault.
 *     Owner and admin reach this through the org-wide grant like anyone else,
 *     so a Private vault (no grant) leaves them scoped too;
 *   - otherwise             -> docs reachable via a share (view/edit) on the doc
 *     itself or any ancestor folder (folder grants inherit down), plus the docs
 *     the caller created — except in a SEALED vault (the Access panel's
 *     Private), which drops authorship for everyone and leaves only the shares.
 *
 * `locked` is a cap overlay that only takes edit->view; it never grants read, so
 * it's absent here. `denied` (per-member "No access") IS here: it removes read,
 * so every set below subtracts it last — see `deniedDocsInVault`.
 *
 * Read = view OR edit, so the channel streams content to view-only grantees too.
 */
/**
 * Resolve a user's vault-level posture: their org, role, and whether they have
 * vault-wide read (a vault-scoped Open/Read-only grant, org-wide or per-user).
 *
 * Owner and admin used to answer `vaultWide: true` outright, before any grant
 * was read. That made a Private vault mean "private from the team" to a member
 * and nothing at all to the person who set it, and it was the single widest
 * bypass in the system: this one boolean feeds the readable set, the folder
 * tree, blob reads, the graph, MCP search, the registry pull and the live
 * channel's `ready.revoked`. The role now buys exactly what it buys everywhere
 * else — the org-wide grant, which Shared and Read-only write and Private does
 * not — so all eight surfaces follow the posture without a line of their own.
 * See [[resolver]] `vaultBaseline`.
 *
 * A person's OWN vault level (`personal`, a per-user row on the vault resource)
 * replaces the org posture for them — [[resolver]] `personalVaultLevel`:
 * `edit`/`view` is vault-wide read whatever the posture, `denied` is NOT
 * vault-wide read even in a Shared vault.
 */
export async function vaultAccess(
  db: Queryable,
  userId: string,
  vaultId: string,
): Promise<{
  organizationId: string;
  role: string | null;
  vaultWide: boolean;
  personal: PersonalVaultLevel;
  /** The access groups whose grants apply to this person: their groups while
   *  they are a member with no vault level of their own, else none ([[resolver]]
   *  `rowsGroupGrant` — a person's own level ignores groups). */
  groupIds: string[];
  /** One of `groupIds` holds a grant on the whole vault. */
  groupVault: boolean;
  /** One of `groupIds` holds a grant on the whole vault AND no No access row
   *  anywhere in it, so it reaches every doc ([[resolver]] `rowsGroupGrant`). */
  groupWhole: boolean;
} | null> {
  const org = await db.query<{ organization_id: string; role: string | null }>(
    `SELECT v.organization_id, m.role
       FROM vaults v
       LEFT JOIN member m
         ON m."organizationId" = v.organization_id AND m."userId" = $2
      WHERE v.id = $1`,
    [vaultId, userId],
  );
  const row = org.rows[0];
  // Unknown vault, or somebody who isn't in it (resolver: a sharing row left
  // behind by a removal gives nothing).
  if (!row || row.role === null) return null;
  const personal = await personalVaultLevel(db, row.organization_id, userId);
  const base = { organizationId: row.organization_id, role: row.role, personal };
  if (personal !== null) {
    return { ...base, vaultWide: personal !== "denied", groupIds: [], groupVault: false, groupWhole: false };
  }
  const groupIds = row.role !== null ? await memberGroupIds(db, row.organization_id, userId) : [];
  const groupVaultRows =
    groupIds.length > 0
      ? (
          await db.query<{ whole: boolean }>(
            `SELECT NOT EXISTS (
                     SELECT 1 FROM shares d
                      WHERE d.principal_type = 'group' AND d.principal_id = s.principal_id
                        AND d.permission = 'denied'
                   ) AS whole
               FROM shares s
              WHERE s.resource_type = 'vault' AND s.resource_id = $1
                AND s.principal_type = 'group' AND s.principal_id = ANY($2::text[])
                AND s.permission IN ('view', 'edit')`,
            [row.organization_id, groupIds],
          )
        ).rows
      : [];
  const groupVault = groupVaultRows.length > 0;
  const groupWhole = groupVaultRows.some((r) => r.whole);
  const orgClause = row.role !== null ? "principal_type = 'org' OR" : "";
  const grant = await db.query(
    `SELECT 1 FROM shares
      WHERE resource_type = 'vault' AND resource_id = $1
        AND permission IN ('view', 'edit', 'readonly')
        AND (${orgClause} (principal_type = 'user' AND principal_id = $2))
      LIMIT 1`,
    [row.organization_id, userId],
  );
  return { ...base, vaultWide: groupWhole || (grant.rowCount ?? 0) > 0, groupIds, groupVault, groupWhole };
}

/**
 * True only when `userId` can read EVERY note and file in the vault, which is
 * what the shortcuts for path-only data assume: hash-named `attachments/`
 * blobs, their extracted text in search, and a whole-vault checkpoint revert.
 *
 * `vaultWide` alone is not that. It says a vault-level grant reaches the
 * person, but a per-user or team `denied` row on a folder or file still takes
 * items away (the readable set subtracts them last), and a Private join
 * snapshot hides what existed before they joined. In either case the caller
 * must judge each item instead, so this answers false and the attachment gates
 * fall back to "referenced by a note you can read".
 */
export async function readsWholeVault(
  db: Queryable,
  userId: string,
  vaultId: string,
  access?: Awaited<ReturnType<typeof vaultAccess>>,
): Promise<boolean> {
  const a = access === undefined ? await vaultAccess(db, userId, vaultId) : access;
  return !!a?.vaultWide && !(await blockingItems(db, userId, vaultId, a, 1, true)).length && (await readsAllButDenied(db, userId, vaultId, a));
}

/**
 * May this person put the whole vault back to a checkpoint? Like
 * {@link readsWholeVault}, but an item closed to EVERYONE does not count
 * against someone with a level of their own: Can edit / Can view everything is
 * not reduced by it ([[resolver]]), and counting it refused an owner who could
 * open every note. The other callers stay stricter: what decides about files no
 * readable note shows is not loosened here.
 */
export async function opensWholeVault(
  db: Queryable,
  userId: string,
  vaultId: string,
  access: Awaited<ReturnType<typeof vaultAccess>>,
): Promise<boolean> {
  return !!access?.vaultWide && !(await blockingItems(db, userId, vaultId, access, 1)).length && (await readsAllButDenied(db, userId, vaultId, access));
}

/** The part both share, once no No access row stands in the way. */
async function readsAllButDenied(
  db: Queryable,
  userId: string,
  vaultId: string,
  a: NonNullable<Awaited<ReturnType<typeof vaultAccess>>>,
): Promise<boolean> {
  if (a.personal === null) {
    const snapshot = await memberAccessSnapshot(db, a.organizationId, userId);
    if (snapshot?.mode === "private") {
      // A Private snapshot hides only what existed at the join, so most such
      // members still read everything. Ask exactly: the readable set is a
      // subset of the live docs, so equal sizes mean equal sets.
      const readable = await listReadableDocsInVault(userId, vaultId, db);
      const { rows } = await db.query<{ n: string }>(
        `SELECT (SELECT count(*) FROM notes WHERE vault_id = $1 AND deleted_at IS NULL)
              + (SELECT count(*) FROM files WHERE vault_id = $1) AS n`,
        [vaultId],
      );
      return readable.size === Number(rows[0]?.n ?? -1);
    }
  }
  return true;
}

/**
 * The folders and items whose No access can keep something from this person,
 * by path. An item closed to EVERYONE counts only for someone without a level
 * of their own, unless `everyClosed`.
 */
export async function blockingItems(
  db: Queryable,
  userId: string,
  vaultId: string,
  access: { organizationId: string; personal: PersonalVaultLevel },
  limit: number,
  everyClosed = false,
): Promise<string[]> {
  const { rows } = await db.query<{ path: string }>(
    `SELECT i.path FROM shares s
       CROSS JOIN LATERAL (
         SELECT f.path FROM folders f WHERE f.id = s.resource_id AND f.vault_id = $3
         UNION ALL SELECT n.rel_path FROM notes n WHERE n.id = s.resource_id AND n.vault_id = $3
         UNION ALL SELECT fl.path FROM files fl WHERE fl.id = s.resource_id AND fl.vault_id = $3
       ) i
      WHERE s.org_id = $1
        AND s.permission = 'denied'
        AND s.resource_type IN ('folder', 'file')
        AND ((s.principal_type = 'user' AND s.principal_id = $2)
          OR (s.principal_type = 'org' AND $4::boolean))
      LIMIT $5`,
    [access.organizationId, userId, vaultId, everyClosed || access.personal === null, limit],
  );
  return rows.map((r) => r.path);
}

/**
 * doc_ids in this vault covered by a `denied` row for `principalId`, folded
 * down through folder inheritance.
 *
 * Two callers, matching the resolver's two kinds of deny ([[resolver]]):
 *   - `'user'` — the per-member Private. Subtracted from EVERY set below,
 *     because it has to beat the owner/admin branch, the vault-wide grant
 *     branch and the created_by branch, which are three different queries.
 *     One subtraction at the end can't be forgotten in one of them.
 *   - `'org'`  — the item set to Private. Subtracted only from what the TEAM
 *     could otherwise reach, so the creator and explicit grantees keep it.
 */
async function anyDenyRows(
  db: Queryable,
  principalType: "user" | "org",
  principalId: string,
): Promise<boolean> {
  // The overwhelmingly common answer is "none", and without this the two calls
  // below each scan the vault's whole `notes` UNION `files` to fold an EMPTY
  // seed down through folder inheritance — twice per `listReadableDocsInVault`,
  // which every connect, every registry pull and every backfill runs. This is
  // one indexed probe on `shares`, and it is only ever skipped when the answer
  // it protects is provably the empty set.
  const { rows } = await db.query<{ ok: number }>(
    `SELECT 1 AS ok FROM shares
      WHERE permission = 'denied'
        AND principal_type = $1 AND principal_id = $2
        AND resource_type IN ('folder', 'file')
      LIMIT 1`,
    [principalType, principalId],
  );
  return rows.length > 0;
}

/**
 * A PER-USER deny decides only where it is the deepest of that person's rows
 * ([[resolver]] `userItemVerdict`): a per-user grant (edit/view/readonly) on a
 * deeper folder or on the file lifts it, a deeper deny re-applies it. `locked`
 * never decides. `dec` walks every folder of the vault top-down carrying the
 * nearest per-user decisive permission.
 */
const USER_DECISION_CTE = `
  user_rows AS (
     SELECT resource_type, resource_id, permission FROM shares
      WHERE principal_type = 'user' AND principal_id = $1
        AND resource_type IN ('folder', 'file')
        AND permission IN ('edit', 'view', 'readonly', 'denied')
  ),
  dec AS (
     -- Only the person's denied folders and what inherits from them: a folder
     -- is denied exactly when its nearest folder (itself or an ancestor) with
     -- a row of theirs holds 'denied'. So the walk starts at those rows and
     -- goes down through folders with no row of theirs; a deeper grant stops
     -- it, a deeper deny is a start of its own. It used to walk EVERY folder
     -- of the vault from the root on every listing. UNION, not UNION ALL:
     -- overlapping starts meet.
     SELECT f.id, 'denied'::text AS perm
       FROM folders f
       JOIN user_rows u ON u.resource_type = 'folder' AND u.resource_id = f.id AND u.permission = 'denied'
      WHERE f.vault_id = $2
     UNION
     SELECT f.id, d.perm
       FROM folders f
       JOIN dec d ON f.parent_id = d.id AND f.vault_id = $2
      -- "No row of theirs": NOT IN is asked against a hash of their own rows,
      -- built once (resource_id is never null). NOT EXISTS on the CTE compared
      -- every candidate with every one of their rows; on the shares table it
      -- was an index probe per folder and per note.
      WHERE f.id NOT IN (SELECT resource_id FROM user_rows WHERE resource_type = 'folder')
  )`;

async function userDeniedDocsInVault(db: Queryable, userId: string, vaultId: string): Promise<Set<string>> {
  const { rows } = await db.query<{ id: string }>(
    // A doc is denied when its own row says so, or when it has no row of its
    // own and sits in a denied folder: reached from those rows and folders by
    // id, never by reading every note of the vault.
    `WITH RECURSIVE ${USER_DECISION_CTE}
     SELECT n.id FROM notes n
       JOIN dec d ON d.id = n.folder_id
      WHERE n.vault_id = $2
        AND n.id NOT IN (SELECT resource_id FROM user_rows WHERE resource_type = 'file')
     UNION
     SELECT n.id FROM notes n
       JOIN user_rows u ON u.resource_type = 'file' AND u.resource_id = n.id AND u.permission = 'denied'
      WHERE n.vault_id = $2
     UNION
     SELECT fi.id FROM files fi
       JOIN dec d ON d.id = fi.folder_id
      WHERE fi.vault_id = $2
        AND fi.id NOT IN (SELECT resource_id FROM user_rows WHERE resource_type = 'file')
     UNION
     SELECT fi.id FROM files fi
       JOIN user_rows u ON u.resource_type = 'file' AND u.resource_id = fi.id AND u.permission = 'denied'
      WHERE fi.vault_id = $2`,
    [userId, vaultId],
  );
  return new Set(rows.map((r) => r.id));
}

async function userDeniedFolderIds(db: Queryable, userId: string, vaultId: string): Promise<Set<string>> {
  const { rows } = await db.query<{ id: string }>(
    `WITH RECURSIVE ${USER_DECISION_CTE}
     SELECT id FROM dec WHERE perm = 'denied'`,
    [userId, vaultId],
  );
  return new Set(rows.map((r) => r.id));
}

async function deniedDocsInVault(
  db: Queryable,
  principalType: "user" | "org",
  principalId: string,
  vaultId: string,
): Promise<Set<string>> {
  if (!(await anyDenyRows(db, principalType, principalId))) return new Set();
  if (principalType === "user") return userDeniedDocsInVault(db, principalId, vaultId);
  const { rows } = await db.query<{ id: string }>(
    `WITH RECURSIVE denied_seed AS (
        SELECT resource_id AS id FROM shares
         WHERE resource_type = 'folder' AND permission = 'denied'
           AND principal_type = $3 AND principal_id = $1
     ),
     denied_subtree AS (
        SELECT id, parent_id FROM folders WHERE vault_id = $2 AND id IN (SELECT id FROM denied_seed)
        UNION
        SELECT f.id, f.parent_id FROM folders f JOIN denied_subtree d ON f.parent_id = d.id AND f.vault_id = $2
     ),
     denied_files AS (
        SELECT resource_id AS id FROM shares
         WHERE resource_type = 'file' AND permission = 'denied'
           AND principal_type = $3 AND principal_id = $1
     )
     -- One arm per way in: joined by OR, every note of the vault was read.
     SELECT n.id FROM notes n JOIN denied_subtree d ON d.id = n.folder_id WHERE n.vault_id = $2
     UNION
     SELECT n.id FROM notes n JOIN denied_files d ON d.id = n.id WHERE n.vault_id = $2
     UNION
     SELECT fi.id FROM files fi JOIN denied_subtree d ON d.id = fi.folder_id WHERE fi.vault_id = $2
     UNION
     SELECT fi.id FROM files fi JOIN denied_files d ON d.id = fi.id WHERE fi.vault_id = $2`,
    [principalId, vaultId, principalType],
  );
  return new Set(rows.map((r) => r.id));
}

/**
 * The denies the queries above cannot see: a deleted note whose folder was
 * hard-deleted has no `folder_id` left, so a No access row on that folder (or
 * on one of its ancestors) matched nothing, and the deleted listing named it to
 * someone the row kept out (a grant above reaches it by path through
 * `folder_tombstones`). The rows outlive the folder, keyed by its id, which its
 * tombstone keeps; so the same rules are applied by PATH here:
 *  - `user`: the deepest of the person's own rows on the note's old folder
 *    chain is `denied`, and the note has no row of its own (as `USER_DECISION_CTE`);
 *  - `org`: a team `denied` row sits on that chain (as the org deny subtree).
 * A deleted folder's row counts only for notes made before it was deleted, like
 * its grants. Only deleted notes with no folder are judged; live ones and those
 * still in a folder keep the queries above.
 */
async function deadFolderDenies(
  db: Queryable,
  userId: string,
  organizationId: string,
  vaultId: string,
): Promise<{ user: Set<string>; org: Set<string> }> {
  const out = { user: new Set<string>(), org: new Set<string>() };
  const { rows: rules } = await db.query<{ path: string; perm: string; pt: string; dead_at: string | null }>(
    `SELECT lower(COALESCE(ft.path, f.path)) AS path, s.permission AS perm, s.principal_type AS pt,
            ft.deleted_at::text AS dead_at
       FROM shares s
       LEFT JOIN folder_tombstones ft ON ft.id = s.resource_id AND ft.vault_id = $3
       LEFT JOIN folders f ON f.id = s.resource_id AND f.vault_id = $3
      WHERE s.resource_type = 'folder'
        AND (ft.id IS NOT NULL OR f.id IS NOT NULL)
        AND ((s.principal_type = 'user' AND s.principal_id = $1 AND s.permission IN ('edit', 'view', 'readonly', 'denied'))
          OR (s.principal_type = 'org' AND s.principal_id = $2 AND s.permission = 'denied'))`,
    [userId, organizationId, vaultId],
  );
  const denies = rules.filter((r) => r.perm === "denied");
  if (denies.length === 0) return out;
  const { rows: notes } = await db.query<{ id: string; path: string; created_at: string; own: boolean }>(
    `SELECT n.id, lower(n.rel_path) AS path, n.created_at::text AS created_at,
            EXISTS (SELECT 1 FROM shares u
                     WHERE u.resource_type = 'file' AND u.resource_id = n.id
                       AND u.principal_type = 'user' AND u.principal_id = $3
                       AND u.permission IN ('edit', 'view', 'readonly', 'denied')) AS own
       FROM notes n
      WHERE n.vault_id = $1 AND n.deleted_at IS NOT NULL AND n.folder_id IS NULL
        AND lower(n.rel_path) LIKE ANY ($2::text[])`,
    [vaultId, [...new Set(denies.map((d) => d.path.replace(/[\\%_]/g, "\\$&") + "/%"))], userId],
  );
  if (notes.length === 0) return out;
  const time = (s: string) => new Date(s).getTime();
  for (const n of notes) {
    const chain = new Set<string>();
    const parts = n.path.split("/");
    for (let i = 1; i < parts.length; i++) chain.add(parts.slice(0, i).join("/"));
    const applies = rules.filter((r) => chain.has(r.path) && (r.dead_at === null || time(r.dead_at) >= time(n.created_at)));
    if (applies.some((r) => r.pt === "org")) out.org.add(n.id);
    if (n.own) continue;
    const own = applies.filter((r) => r.pt === "user");
    if (own.length === 0) continue;
    const depthOf = (r: { path: string }) => r.path.split("/").length;
    const deepest = Math.max(...own.map(depthOf));
    // Two rows at one depth (a folder and its deleted namesake): No access wins.
    if (own.some((r) => depthOf(r) === deepest && r.perm === "denied")) out.user.add(n.id);
  }
  return out;
}

/**
 * Note/file ids in this vault that an item-level Private hides from `userId` —
 * a per-member deny, or the team's (org) deny. The registry's adopt-by-path
 * refuses exactly these when the caller cannot read them: answering with their
 * id named private items to anyone who guessed the path.
 */
export async function listPrivateHiddenDocsInVault(
  userId: string,
  organizationId: string,
  vaultId: string,
  db: Queryable = defaultPool,
): Promise<Set<string>> {
  const [mine, team] = await Promise.all([
    deniedDocsInVault(db, "user", userId, vaultId),
    deniedDocsInVault(db, "org", organizationId, vaultId),
  ]);
  for (const id of team) mine.add(id);
  return mine;
}

/** Folder ids denied to `principalId`, including everything below them. */
async function deniedFolderIds(
  db: Queryable,
  principalType: "user" | "org",
  principalId: string,
  vaultId: string,
): Promise<Set<string>> {
  // Same short-circuit as {@link deniedDocsInVault}: an empty seed can only fold
  // down to an empty set, so the recursive walk is worth a cheap probe first.
  if (!(await anyDenyRows(db, principalType, principalId))) return new Set();
  if (principalType === "user") return userDeniedFolderIds(db, principalId, vaultId);
  const { rows } = await db.query<{ id: string }>(
    `WITH RECURSIVE denied_seed AS (
        SELECT resource_id AS id FROM shares
         WHERE resource_type = 'folder' AND permission = 'denied'
           AND principal_type = $2 AND principal_id = $1
     ),
     denied_subtree AS (
        SELECT id, parent_id FROM folders WHERE id IN (SELECT id FROM denied_seed)
        UNION
        SELECT f.id, f.parent_id FROM folders f JOIN denied_subtree d ON f.parent_id = d.id
     )
     SELECT DISTINCT id FROM denied_subtree`,
    [principalId, principalType],
  );
  return new Set(rows.map((r) => r.id));
}

/**
 * One implementation, two questions. `deleted: false` answers "what may this user
 * read?"; `deleted: true` answers "which of this vault's docs that they'd be
 * allowed to read are now **gone**?" — the tombstone set the desktop reconciler
 * needs to tell a delete from a revoke.
 *
 * They MUST share one body. The client applies the difference between them by
 * removing files from disk, so if the two permission algebras ever drifted, the
 * drift would show up as a note being deleted off someone's disk. A single
 * predicate swap can't drift.
 */
/**
 * A memo for the USER-INDEPENDENT reads inside {@link listDocsInVault}, shared
 * by several users' computations that answer the SAME event (the vault
 * channel's per-message ACL refresh, where every connected member recomputes at
 * once). Only reads whose SQL takes no user id go in it — the vault's whole doc
 * list, the team's (org) item denies and the org posture — so sharing one can
 * never hand one person another's answer. Callers must create a fresh memo per
 * event, AFTER that event arrived: a memo is as fresh as its first read, and
 * that read started after the change it answers was committed.
 */
export type SharedVaultReads = Map<string, Promise<unknown>>;

function shareRead<T>(shared: SharedVaultReads | undefined, key: string, read: () => Promise<T>): Promise<T> {
  if (!shared) return read();
  let p = shared.get(key) as Promise<T> | undefined;
  if (!p) {
    const fresh = read();
    p = fresh;
    shared.set(key, fresh);
    // A failed read is never handed to a later caller.
    fresh.catch(() => {
      if (shared.get(key) === fresh) shared.delete(key);
    });
  }
  return p;
}


/**
 * What a person's access GROUPS reach in one collection, folded exactly as
 * [[resolver]] `rowsGroupGrant` decides one item: for each group the deepest of
 * its rows wins (a file row, else the nearest folder row, else the vault row),
 * a group's `denied` stops only that group, groups combine highest-wins, and a
 * join snapshot skips group GRANTS at or below its revision for content that
 * existed at the join (a `denied` row is never skipped).
 *
 * `docs` = readable notes (+ files, live only); `folders` = folders a group
 * reaches itself (the tree's seeds). Empty when the person has no group rows.
 */
export async function groupReachInVault(
  db: Queryable,
  organizationId: string,
  vaultId: string,
  groupIds: readonly string[],
  snapshot: Awaited<ReturnType<typeof memberAccessSnapshot>> | null,
  opts: { deleted: boolean; vaultRowSeedsFolders?: boolean } = { deleted: false },
): Promise<{ docs: Set<string>; folders: Set<string> }> {
  // Reach is about READING, and an Open or Read-only join snapshot already
  // gives the person the existing content (the resolver's snapshot branch), so
  // skipping the team's older group rows only changes anything under a Private
  // snapshot. Ignoring the others keeps empty pre-join folders in their tree.
  if (snapshot && snapshot.mode !== "private") snapshot = null;
  const out = { docs: new Set<string>(), folders: new Set<string>() };
  if (groupIds.length === 0) return out;
  const { rows: grows } = await db.query<{
    resource_type: string; resource_id: string; principal_id: string; permission: string; access_revision: string | number;
    legacy_team_grant: boolean;
  }>(
    `SELECT resource_type, resource_id, principal_id, permission, access_revision, legacy_team_grant FROM shares
      WHERE principal_type = 'group' AND principal_id = ANY($1::text[])
        AND permission IN ('view', 'edit', 'denied')
        AND ((resource_type = 'vault' AND resource_id = $2)
          OR (resource_type = 'folder' AND resource_id IN (SELECT id FROM folders WHERE vault_id = $3))
          OR resource_type = 'file')`,
    [[...groupIds], organizationId, vaultId],
  );
  if (grows.length === 0) return out;
  const live = opts.deleted ? "deleted_at IS NOT NULL" : "deleted_at IS NULL";
  const [{ rows: folders }, { rows: docs }] = await Promise.all([
    db.query<{ id: string; parent_id: string | null; created_at: Date }>(
      `SELECT id, parent_id, created_at FROM folders WHERE vault_id = $1`,
      [vaultId],
    ),
    db.query<{ id: string; folder_id: string | null; created_at: Date }>(
      opts.deleted
        ? `SELECT id, folder_id, created_at FROM notes WHERE vault_id = $1 AND ${live}`
        : `SELECT id, folder_id, created_at FROM notes WHERE vault_id = $1 AND ${live}
           UNION ALL
           SELECT id, folder_id, created_at FROM files fi
            WHERE vault_id = $1 AND NOT EXISTS (SELECT 1 FROM notes n WHERE n.id = fi.id AND n.vault_id = $1 AND n.deleted_at IS NULL)`,
      [vaultId],
    ),
  ]);
  type P = "edit" | "view" | "denied";
  const rank = (p: P | undefined) => (p === "edit" ? 2 : p === "view" ? 1 : 0);
  const parent = new Map(folders.map((f) => [f.id, f.parent_id]));
  const atJoin = (at: Date | undefined) => !!snapshot && !!at && at <= snapshot.snapshotAt;
  // Per group, per variant (all rows / rows a snapshot does not skip): row maps.
  const byGroup = new Map<string, { all: Map<string, P>; fresh: Map<string, P> }>();
  // Groups whose vault row stands for the old team posture (migration 101).
  const legacyVault = new Set<string>();
  for (const r of grows) {
    const g = byGroup.get(r.principal_id) ?? { all: new Map(), fresh: new Map() };
    byGroup.set(r.principal_id, g);
    const key = `${r.resource_type}:${r.resource_id}`;
    const p = r.permission as P;
    g.all.set(key, p);
    if (r.legacy_team_grant && r.resource_type === "vault") legacyVault.add(r.principal_id);
    // Only the converted Everyone groups' rows are skipped by a snapshot (see
    // resolver `rowsGroupGrant`); any other group gives what it opens.
    if (p === "denied" || !snapshot || !r.legacy_team_grant || Number(r.access_revision) > snapshot.accessRevision) g.fresh.set(key, p);
  }
  // The deepest row of one group on a folder chain (folder itself first).
  const folderDecision = (rowsOf: Map<string, P>, folderId: string | null, memo: Map<string | null, P | undefined>): P | undefined => {
    const seen: Array<string | null> = [];
    let cur = folderId;
    let found: P | undefined;
    for (let guard = 0; guard < 10_000; guard++) {
      if (memo.has(cur)) { found = memo.get(cur); break; }
      seen.push(cur);
      if (cur === null) { found = rowsOf.get(`vault:${organizationId}`); break; }
      const own = rowsOf.get(`folder:${cur}`);
      if (own) { found = own; break; }
      cur = parent.get(cur) ?? null;
    }
    for (const s of seen) memo.set(s, found);
    return found;
  };
  const memos = new Map<string, { all: Map<string | null, P | undefined>; fresh: Map<string | null, P | undefined> }>();
  for (const g of byGroup.keys()) memos.set(g, { all: new Map(), fresh: new Map() });
  const best = (fileKey: string | null, folderId: string | null, existing: boolean): number => {
    let top = 0;
    for (const [g, maps] of byGroup) {
      const rowsOf = existing ? maps.fresh : maps.all;
      const memo = existing ? memos.get(g)!.fresh : memos.get(g)!.all;
      const own = fileKey ? rowsOf.get(fileKey) : undefined;
      const p = own ?? folderDecision(rowsOf, folderId, memo);
      top = Math.max(top, rank(p));
      if (top === 2) break;
    }
    return top;
  };
  for (const d of docs) if (best(`file:${d.id}`, d.folder_id, atJoin(d.created_at)) > 0) out.docs.add(d.id);
  // Under a Private join snapshot the team's whole-vault grant never put EMPTY
  // folders in the tree (only folder rows and readable notes did), so for those
  // people the converted Everyone group's vault row does not seed folders either.
  if (opts.vaultRowSeedsFolders === false) {
    for (const [g, maps] of byGroup) {
      if (!legacyVault.has(g)) continue;
      maps.all.delete(`vault:${organizationId}`);
      maps.fresh.delete(`vault:${organizationId}`);
    }
    for (const m of memos.values()) { m.all.clear(); m.fresh.clear(); }
  }
  for (const f of folders) if (best(null, f.id, atJoin(f.created_at)) > 0) out.folders.add(f.id);
  return out;
}

async function listDocsInVault(
  userId: string,
  vaultId: string,
  db: Queryable,
  opts: { deleted: boolean; reach?: Promise<{ docs: Set<string>; folders: Set<string> }> },
  shared?: SharedVaultReads,
): Promise<Set<string>> {
  const access = await vaultAccess(db, userId, vaultId);
  if (!access) return new Set(); // unknown vault
  const { organizationId, role, vaultWide, personal, groupIds } = access;
  // Groups are folded in TypeScript ({@link groupReachInVault}) because a
  // group's No access row decides by depth, which these set queries cannot
  // express. Tombstones keep the plain SQL lift (their folder may be gone, and
  // the only cost is naming a deleted id the person never held).
  const sqlGroupIds = opts.deleted ? groupIds : [];

  // The ONLY difference between the two sets. `files` has no `deleted_at`
  // column, so a tombstone can never be a file — the UNIONs below drop out.
  const livePredicate = opts.deleted ? "deleted_at IS NOT NULL" : "deleted_at IS NULL";

  // Non-privileged (private-by-default): readable docs are the union of
  //   - notes the user created (created_by) — ONLY while still a member;
  //   - docs under a folder shared to the user OR the team (org grant), walking
  //     the subtree since folder grants inherit down;
  //   - files/notes shared directly to the user or the team.
  // Both the creator branch and the org ($3) branches are gated by membership
  // ($4) so a REMOVED member (session outlives removal) loses read on notes
  // they authored — matching resolver.effectivePermission's creator rule.
  //
  // `orgGrants` ($5) is run BOTH ways when an item is set to Private: once
  // normally, and once with the team's grants switched off, which yields
  // exactly the docs this user reaches personally (created, or shared to them
  // by name). Subtracting `orgDenied` minus that personal set is what makes
  // Private mean "not the team" rather than "not anyone".
  //
  // A soft-deleted note keeps `created_by`, `folder_id` and its `shares` rows, so
  // this resolves a tombstone's permission exactly as it did while the note lived.
  const isMember = role !== null;
  const filesUnion = opts.deleted
    ? ""
    : `UNION
     SELECT fi.id FROM files fi
       WHERE fi.vault_id = $2
         AND (($4 AND $6 AND fi.created_by = $1
               AND NOT EXISTS (SELECT 1 FROM notes n WHERE n.id = fi.id AND n.deleted_at IS NULL))
              OR fi.folder_id IN (SELECT id FROM subtree) OR fi.id IN (SELECT id FROM shared_files)
              OR EXISTS (SELECT 1 FROM user_vault_grant))`;
  // Deleting a folder HARD-deletes its rows (`tree-ops.ts deleteFolder`) after
  // soft-deleting the notes inside, and `notes.folder_id` is `ON DELETE SET
  // NULL`. So for a tombstone the walk above finds nothing: the folder that
  // carried the member's share no longer exists, the note's `folder_id` is null,
  // and a member whose access ran through a folder share was told nothing at all.
  //
  // That is not a cosmetic gap. "Absent from BOTH lists" is how the desktop
  // spells REVOKED, and a revocation is removed outright with no recoverable
  // copy, under a cap an authoritative pass lifts. An owner deleting a shared
  // folder while the member's app was closed therefore erased those files on the
  // next launch, with the deletion cap and the trash copy — the two things built
  // for exactly this — never consulted.
  //
  // `folder_tombstones` still holds the deleted subtree's ids AND paths, so the
  // ancestry is recoverable from the path even though the rows are gone. Only
  // the tombstone question asks for this: a LIVE note's `folder_id` is
  // authoritative and must stay the only thing that decides it.
  //
  // Expand each path into its bounded list of ancestor paths, then equijoin.
  // Prefix EXISTS joins compared every tombstone to every shared folder and
  // every deleted note to every tombstone (#317). Materializing that scan only
  // prevented repeated planning; it still grew as the product of both sets.
  // Each path is expanded into its bounded list of ancestor paths and
  // equijoined (prefix EXISTS joins compared every tombstone to every shared
  // folder, #317). It runs from the PERSON's side: first the deleted folders
  // their grants reach (none, for most people, and then nothing else runs),
  // then the deleted notes under just those. Expanding
  // every tombstone and every deleted note of the vault inside the listing
  // query materialized an ancestor row per tombstone and ancestor on every
  // call, and on a vault with many deletions that listing timed out.
  const deadFolderDocs = async (orgGrants: boolean, groups: string[]): Promise<string[]> => {
    // Step by step, so no step depends on the planner guessing a set's size:
    // with one query, a person whose shares covered thousands of folders got a
    // plan that compared every deleted folder's ancestors with every shared
    // folder's path one string at a time, and the listing timed out.
    // 1. The folders their grants name (a handful per person).
    const { rows: grantRows } = await db.query<{ id: string }>(
      `SELECT DISTINCT resource_id AS id FROM shares
        WHERE resource_type = 'folder' AND permission IN ('view', 'edit', 'readonly')
          AND (
            (principal_type = 'user' AND principal_id = $1)
            OR ($3 AND $4 AND principal_type = 'org' AND principal_id = $2)
            OR (principal_type = 'group' AND principal_id = ANY($5::text[]))
          )`,
      [userId, organizationId, isMember, orgGrants, groups],
    );
    if (grantRows.length === 0) return [];
    const granted = new Set(grantRows.map((r) => r.id));
    // 2. The vault's deleted folders (at most a few thousand).
    const { rows: tombs } = await db.query<{ id: string; path: string; deleted_at: string }>(
      `SELECT id, lower(path) AS path, deleted_at::text AS deleted_at FROM folder_tombstones WHERE vault_id = $1`,
      [vaultId],
    );
    if (tombs.length === 0) return [];
    // 3. Every live folder that is a proper ancestor of one of them, by path,
    // read through the (vault, lower(path)) index; then each is walked up its
    // parent links here (memoised) to see whether a granted folder is on the
    // way. Parents whose paths are out of step with their links are read too,
    // so the answer is exactly "inside a granted folder's subtree".
    const ancestorPaths = new Set<string>();
    for (const t of tombs) {
      if (granted.has(t.id)) continue;
      const parts = t.path.split("/");
      for (let n = 1; n < parts.length; n++) ancestorPaths.add(parts.slice(0, n).join("/"));
    }
    const folderAt = new Map<string, { parent: string | null; path: string }>();
    if (ancestorPaths.size > 0) {
      const { rows } = await db.query<{ id: string; parent_id: string | null; path: string }>(
        `SELECT f.id, f.parent_id, lower(f.path) AS path
           FROM unnest($2::text[]) AS a(path)
           JOIN folders f ON f.vault_id = $1 AND lower(f.path) = a.path`,
        [vaultId, [...ancestorPaths]],
      );
      for (const r of rows) folderAt.set(r.id, { parent: r.parent_id, path: r.path });
    }
    const notInVault = new Set<string>();
    for (;;) {
      const missing = new Set<string>();
      for (const f of folderAt.values()) {
        if (f.parent !== null && !folderAt.has(f.parent) && !notInVault.has(f.parent)) missing.add(f.parent);
      }
      if (missing.size === 0) break;
      const { rows } = await db.query<{ id: string; parent_id: string | null; path: string }>(
        `SELECT f.id, f.parent_id, lower(f.path) AS path
           FROM unnest($2::text[]) AS i(id)
           JOIN folders f ON f.id = i.id AND f.vault_id = $1`,
        [vaultId, [...missing]],
      );
      for (const r of rows) folderAt.set(r.id, { parent: r.parent_id, path: r.path });
      for (const id of missing) if (!folderAt.has(id)) notInVault.add(id);
    }
    const inGranted = new Map<string, boolean>();
    const underGrant = (id: string): boolean => {
      const walked: string[] = [];
      const seen = new Set<string>();
      let answer = false;
      for (let cur: string | null = id; cur !== null; ) {
        const known = inGranted.get(cur);
        if (known !== undefined) {
          answer = known;
          break;
        }
        const f = folderAt.get(cur);
        if (!f || seen.has(cur)) break;
        seen.add(cur);
        walked.push(cur);
        if (granted.has(cur)) {
          answer = true;
          break;
        }
        cur = f.parent;
      }
      for (const w of walked) inGranted.set(w, answer);
      return answer;
    };
    const reached = new Set<string>();
    for (const [id, f] of folderAt) if (ancestorPaths.has(f.path) && underGrant(id)) reached.add(f.path);
    const dead: Array<{ path: string; deleted_at: string }> = [];
    for (const t of tombs) {
      let hit = granted.has(t.id);
      if (!hit) {
        const parts = t.path.split("/");
        for (let n = 1; n < parts.length && !hit; n++) hit = reached.has(parts.slice(0, n).join("/"));
      }
      if (hit) dead.push({ path: t.path, deleted_at: t.deleted_at });
    }
    if (dead.length === 0) return [];
    const { rows } = await db.query<{ id: string }>(
      `WITH dead AS MATERIALIZED (
          SELECT path, deleted_at FROM unnest($2::text[], $3::timestamptz[]) AS d(path, deleted_at)
       )
       SELECT DISTINCT a.id FROM (
          SELECT n.id, n.created_at, array_to_string(p.parts[1:depth.n], '/') AS path
            FROM notes n
            CROSS JOIN LATERAL (SELECT string_to_array(lower(n.rel_path), '/') AS parts) p
            -- Only at the depths a deleted folder of theirs sits at.
            CROSS JOIN LATERAL unnest($4::int[]) depth(n)
           WHERE n.vault_id = $1 AND n.deleted_at IS NOT NULL AND depth.n < cardinality(p.parts)
       ) a
       JOIN dead d ON d.path = a.path
        -- A historical folder share cannot claim a later same-path note.
        AND d.deleted_at >= a.created_at`,
      [
        vaultId,
        dead.map((r) => r.path),
        dead.map((r) => r.deleted_at),
        [...new Set(dead.map((r) => r.path.split("/").length))],
      ],
    );
    return rows.map((r) => r.id);
  };
  // `creatorCounts` exists for the rescue call below: under item-Private,
  // authorship no longer keeps a doc, so the "reaches it personally" set is
  // per-user shares ONLY. The normal call keeps it — a member still reads the
  // notes they wrote.
  const scopedDocs = async (orgGrants: boolean, creatorCounts = true, withGroups = true): Promise<Set<string>> => {
    const { rows } = await db.query<{ id: string }>(
      `WITH RECURSIVE shared_folders AS (
          SELECT resource_id AS id FROM shares
           WHERE resource_type = 'folder' AND permission IN ('view', 'edit', 'readonly')
             AND (
               (principal_type = 'user' AND principal_id = $1)
               OR ($4 AND $5 AND principal_type = 'org' AND principal_id = $3)
               OR (principal_type = 'group' AND principal_id = ANY($7::text[]))
             )
       ),
       subtree AS (
          SELECT id FROM folders WHERE vault_id = $2 AND id IN (SELECT id FROM shared_folders)
          UNION
          SELECT f.id FROM folders f JOIN subtree s ON f.parent_id = s.id AND f.vault_id = $2
       ),
       shared_files AS (
          SELECT resource_id AS id FROM shares
           WHERE resource_type = 'file' AND permission IN ('view', 'edit', 'readonly')
             AND (
               (principal_type = 'user' AND principal_id = $1)
               OR ($4 AND $5 AND principal_type = 'org' AND principal_id = $3)
               OR (principal_type = 'group' AND principal_id = ANY($7::text[]))
             )
       ),
       -- A per-USER grant on the VAULT resource, which reaches every doc in it.
       -- resolver.sharePermission has always matched this row in its personal
       -- branch and this set did not, so a user holding one on an item-Private
       -- doc was READABLE to the resolver and ABSENT from the set. By the
       -- desktop's rule a disagreement leaves the WHOLE revoked group, so one
       -- such doc stalled every revocation cleanup on that device, forever.
       --
       -- Deliberately per-user only: the ORG-principal vault grant is the vault
       -- posture, which vaultAccess has already answered as vaultWide.
       --
       -- A group's vault grant reaches every doc the same way (groups are a
       -- named set of people: they rescue from item-Private like a per-user
       -- grant does). $7 is empty when groups do not apply to this person.
       user_vault_grant AS (
          SELECT 1 FROM shares
           WHERE resource_type = 'vault' AND resource_id = $3
             AND permission IN ('view', 'edit', 'readonly')
             AND ((principal_type = 'user' AND principal_id = $1)
               OR (principal_type = 'group' AND principal_id = ANY($7::text[])))
       )
       SELECT n.id FROM notes n
         WHERE n.vault_id = $2 AND n.${livePredicate}
           AND (
             ($4 AND $6 AND n.created_by = $1)
             OR n.folder_id IN (SELECT id FROM subtree)
             OR n.id IN (SELECT id FROM shared_files)
             OR EXISTS (SELECT 1 FROM user_vault_grant)
           )
       ${filesUnion}`,
      [userId, vaultId, organizationId, isMember, orgGrants, creatorCounts, withGroups ? sqlGroupIds : []],
    );
    const docs = new Set(rows.map((r) => r.id));
    if (opts.deleted) for (const id of await deadFolderDocs(orgGrants, withGroups ? sqlGroupIds : [])) docs.add(id);
    return docs;
  };

  // Both denies apply to everyone, owners and admins included — see
  // [[resolver]] for why a restriction its author is exempt from is not one.
  // The org deny is rescued only by an explicit per-user share (`personal`
  // below, which deliberately does NOT count authorship): Private means
  // "nobody until you name them", and in a vault you set up yourself you wrote
  // nearly everything.
  const userDenied = await deniedDocsInVault(db, "user", userId, vaultId);
  // Read-only below (never mutated), so a shared instance is safe.
  let orgDenied = await shareRead(shared, `orgDenied\u0000${organizationId}\u0000${vaultId}`, () =>
    deniedDocsInVault(db, "org", organizationId, vaultId),
  );
  if (opts.deleted) {
    // …and the denies on folders that no longer exist (`deadFolderDenies`).
    const dead = await deadFolderDenies(db, userId, organizationId, vaultId);
    for (const id of dead.user) userDenied.add(id);
    if (dead.org.size > 0) orgDenied = new Set([...orgDenied, ...dead.org]);
  }

  // A SEALED vault (the Access panel's Private) stops authorship keeping a doc,
  // exactly as an item set Private does — the resolver's posture branch skips
  // both the role and the creator rule, so `creatorCounts` has to go with it or
  // the set and the resolver disagree about every note its author wrote. Org and
  // per-user grants still lift, which is what makes "sealed vault, one folder
  // shared with the team" work. A vault that was merely never shared is NOT
  // this: there, people keep what they wrote.
  //
  // A person's own vault level replaces the posture for them, and drops
  // authorship the same way (`view` reaches everything anyway; `denied` is the
  // per-person sealed).
  const sealed =
    personal !== null ||
    (await shareRead(shared, `baseline\u0000${organizationId}`, () => vaultBaseline(db, organizationId))) ===
      "sealed";

  let reachable: Set<string>;
  if (vaultWide) {
    const all = await shareRead(shared, `all\u0000${opts.deleted ? "deleted" : "live"}\u0000${vaultId}`, async () => {
      const { rows } = await db.query<{ id: string }>(
        opts.deleted
          ? `SELECT id FROM notes WHERE vault_id = $1 AND ${livePredicate}`
          : // UNION ALL: the rows land in a Set, and a note and a file never
            // share an id (migration 107). UNION sorted 700k ids on disk.
            `SELECT id FROM notes WHERE vault_id = $1 AND ${livePredicate}
             UNION ALL
             SELECT id FROM files WHERE vault_id = $1`,
        [vaultId],
      );
      return new Set(rows.map((r) => r.id));
    });
    // `reachable` is edited below; a shared set must stay untouched. One read
    // just for this call is ours to edit (it was copied too: a second set of
    // every id in the vault per build).
    reachable = shared ? new Set(all) : all;
  } else {
    // A personal `denied` drops org item grants too (resolver
    // `personalVaultLevel`): only per-user shares reach the person.
    reachable = await scopedDocs(personal !== "denied", !sealed);
  }

  // The join snapshot is part of the vault-wide baseline a person's own vault
  // level replaces, so it is ignored when they have one.
  const snapshot = personal !== null ? null : await memberAccessSnapshot(db, organizationId, userId);
  if (snapshot) {
    const existingRows = await db.query<{ id: string }>(
      opts.deleted
        ? `SELECT id FROM notes
            WHERE vault_id = $1 AND ${livePredicate} AND created_at <= $2`
        : `SELECT id FROM notes
            WHERE vault_id = $1 AND ${livePredicate} AND created_at <= $2
           UNION ALL
           SELECT id FROM files WHERE vault_id = $1 AND created_at <= $2`,
      [vaultId, snapshot.snapshotAt],
    );
    const existing = new Set(existingRows.rows.map((row) => row.id));
    if (snapshot.mode === "private") {
      for (const id of existing) reachable.delete(id);

      // Personal and group grants always survive the initial snapshot, except
      // the converted Everyone groups' (`legacy_team_grant`), which stand for
      // the team: team grants only survive when their ACL revision is newer
      // than the one captured at join.
      const allowed = await db.query<{ id: string }>(
        `WITH RECURSIVE allowed_folders AS (
           SELECT resource_id AS id FROM shares
            WHERE resource_type = 'folder'
              AND permission IN ('view', 'edit', 'readonly')
              AND ((principal_type = 'user' AND principal_id = $1)
                OR (principal_type = 'group' AND principal_id = ANY($6::text[])
                    AND (access_revision > $4 OR NOT legacy_team_grant))
                OR (principal_type = 'org' AND principal_id = $3
                    AND access_revision > $4))
         ), subtree AS (
           SELECT id FROM folders WHERE vault_id = $2 AND id IN (SELECT id FROM allowed_folders)
           UNION
           SELECT f.id FROM folders f JOIN subtree s ON f.parent_id = s.id AND f.vault_id = $2
         ), allowed_files AS (
           SELECT resource_id AS id FROM shares
            WHERE resource_type = 'file'
              AND permission IN ('view', 'edit', 'readonly')
              AND ((principal_type = 'user' AND principal_id = $1)
                OR (principal_type = 'group' AND principal_id = ANY($6::text[])
                    AND (access_revision > $4 OR NOT legacy_team_grant))
                OR (principal_type = 'org' AND principal_id = $3
                    AND access_revision > $4))
         ), vault_grant AS (
           SELECT 1 FROM shares
            WHERE resource_type = 'vault' AND resource_id = $3
              AND permission IN ('view', 'edit', 'readonly')
              AND ((principal_type = 'user' AND principal_id = $1)
                OR (principal_type = 'group' AND principal_id = ANY($6::text[])
                    AND (access_revision > $4 OR NOT legacy_team_grant))
                OR (principal_type = 'org' AND principal_id = $3
                    AND access_revision > $4))
         )
         SELECT n.id FROM notes n
          WHERE n.vault_id = $2 AND n.${livePredicate} AND n.created_at <= $5
            AND (n.folder_id IN (SELECT id FROM subtree)
              OR n.id IN (SELECT id FROM allowed_files)
              OR EXISTS (SELECT 1 FROM vault_grant))
         ${
           opts.deleted
             ? ""
             : `UNION
                SELECT f.id FROM files f
                 WHERE f.vault_id = $2 AND f.created_at <= $5
                   AND (f.folder_id IN (SELECT id FROM subtree)
                     OR f.id IN (SELECT id FROM allowed_files)
                     OR EXISTS (SELECT 1 FROM vault_grant))`
         }`,
        [userId, vaultId, organizationId, snapshot.accessRevision, snapshot.snapshotAt, sqlGroupIds],
      );
      for (const row of allowed.rows) reachable.add(row.id);
    } else {
      for (const id of existing) reachable.add(id);
    }
  }

  // What the person's groups reach: they lift through an item set Private and
  // past a join snapshot (minus the grants it accounts for), like a grant does.
  // Skipped when it cannot add anything: a whole-vault group already made the
  // set everything, and nothing below removes from it.
  // Tombstones: the SQL lift above already counts groups, but it cannot see a
  // group's own No access rows, so inside an item the team cannot reach only
  // this fold (which can) rescues a tombstone for the person's groups.
  const needGroups = groupIds.length > 0 &&
    (opts.deleted ? orgDenied.size > 0 : !vaultWide || orgDenied.size > 0 || snapshot?.mode === "private");
  const groupDocs = needGroups
    ? (await (opts.reach ?? groupReachInVault(db, organizationId, vaultId, groupIds, snapshot, { deleted: opts.deleted }))).docs
    : new Set<string>();
  if (orgDenied.size > 0) {
    const personal = await scopedDocs(false, false, false);
    for (const id of orgDenied) if (!personal.has(id) && !groupDocs.has(id)) reachable.delete(id);
  }
  for (const id of groupDocs) reachable.add(id);
  const result = subtract(reachable, userDenied);
  // "Sales may raise Sam here" marks can lift a doc a setting just for the
  // person keeps from them (resolver `RaiseMark`). Rare, so resolve those
  // candidates one by one through the enforcer rather than in SQL.
  if (!opts.deleted && role !== null && (await raiseMarksFor(db, organizationId, userId)).length > 0) {
    const { rows } = await db.query<{ id: string }>(
      `SELECT id FROM notes WHERE vault_id = $1 AND deleted_at IS NULL
       UNION SELECT id FROM files WHERE vault_id = $1`,
      [vaultId],
    );
    const candidates = rows.map((r) => r.id).filter((id) => !result.has(id));
    const cache = createResolverCache();
    await cache.prefetch(db, candidates);
    for (const id of candidates) if ((await effectivePermission(userId, id, db, cache)) !== "none") result.add(id);
  }
  return result;
}

/** `a` minus `b`, in place on `a`. */
function subtract(a: Set<string>, b: Set<string>): Set<string> {
  for (const id of b) a.delete(id);
  return a;
}

/**
 * The returned Set may be handed to several callers at once
 * (`permissions/set-builds.ts`): read it, never edit it.
 */
export async function listReadableDocsInVault(
  userId: string,
  vaultId: string,
  db: Queryable = defaultPool,
  shared?: SharedVaultReads,
): Promise<Set<string>> {
  return buildSet(`live\u0000${userId}\u0000${vaultId}`, vaultId, db === defaultPool, () =>
    listDocsInVault(userId, vaultId, db, { deleted: false }, shared),
  );
}

/**
 * doc_ids in this vault the caller could read but that are now **soft-deleted**.
 *
 * Why this exists: "absent from `GET /api/notes`" is ambiguous — it means either
 * *deleted* or *you lost read access*, because that route is ACL-filtered.
 * Absence alone can't distinguish them, and neither can `effectivePermission`:
 * `locateDoc` filters `deleted_at IS NULL`, so a deleted doc resolves to "none",
 * exactly like no access. So deletion has to be *stated*, never inferred.
 *
 * Both outcomes now remove the local file (a revocation that leaves a readable
 * `.md` on the ex-reader's disk is cosmetic), but they remain distinct: the
 * client caps them against separate budgets and reports them differently, and
 * an unanswered tombstone question still means "change nothing" — see
 * `lib/sync/inbound.ts`.
 *
 * Permission-filtered rather than "every deleted id in the vault". If a teammate
 * lost the share AND the note was deleted, the id is withheld and the client
 * falls into its "absent from both" branch — where the file is removed as a
 * REVOCATION rather than as a delete.
 *
 * That fallback is the harsher route, not the gentler one, and it is worth being
 * plain about: a revocation is removed outright with no `.context/trash` copy,
 * and on an authoritative pass its cap is lifted. So every case where a doc the
 * caller could once read is *deleted* must be answered here rather than left to
 * fall through — which is why the `deleted` branch resolves a share through
 * `folder_tombstones` when the folder that carried it has been hard-deleted.
 * An endpoint that cannot answer at all still means "change nothing".
 */
export async function listDeletedReadableDocsInVault(
  userId: string,
  vaultId: string,
  db: Queryable = defaultPool,
): Promise<Set<string>> {
  return buildSet(`deleted\u0000${userId}\u0000${vaultId}`, vaultId, db === defaultPool, () =>
    listDocsInVault(userId, vaultId, db, { deleted: true }),
  );
}

export interface VaultFolderRow {
  id: string;
  vault_id: string;
  parent_id: string | null;
  name: string;
  path: string;
  sort: number;
  created_by: string | null;
  created_at: Date;
  /** Palette id from the client's `lib/appearance`, or null. Vault-wide, so a
   *  folder tinted on one machine is tinted for the whole team. */
  color: string | null;
}

/**
 * Folders a user may SEE in the tree (private-by-default). An Open/Read-only
 * vault shows every folder to everyone who holds its grant, owners and admins
 * included — and a Private vault shows them no more than anyone else;
 * otherwise a member sees folders
 * they created, folders shared to them or the team (+ their subtrees, since
 * grants inherit down), and the ANCESTORS of anything visible so the path to a
 * shared note/folder is never missing a link.
 *
 * Which folders of a vault a person sees, worked out without reading every
 * folder row, which on a very large vault is a lot of memory. Either "every
 * folder except these" (a
 * whole-vault reader: only their hidden folders are read) or "only these" (a
 * scoped member: the ids the database walks to). {@link listVisibleFolders}
 * and the paged `GET /api/folders` both apply it, so there is one rule.
 */
export type FolderVisibility = { kind: "except"; hidden: Set<string> } | { kind: "only"; ids: Set<string> };

export function folderShown(v: FolderVisibility, id: string): boolean {
  return v.kind === "except" ? !v.hidden.has(id) : v.ids.has(id);
}

export async function folderVisibility(
  userId: string,
  vaultId: string,
  db: Queryable = defaultPool,
): Promise<FolderVisibility | null> {
  const access = await vaultAccess(db, userId, vaultId);
  if (!access) return null;
  // A per-member deny hides the folder from that person outright. An org deny
  // (item Private) hides it from the TEAM — so it does not apply to an
  // owner/admin or to someone with a personal vault grant, and a folder the
  // user created themselves stays visible either way (that's "only you").
  const userDenied = await deniedFolderIds(db, "user", userId, vaultId);
  const orgDenied = await deniedFolderIds(db, "org", access.organizationId, vaultId);
  // A person's own vault level replaces the join snapshot (see `listDocsInVault`).
  const snapshot = access.personal !== null ? null : await memberAccessSnapshot(db, access.organizationId, userId);
  // Folders the person's groups reach, folded by depth ({@link groupReachInVault}).
  // Worked out once and handed to the readable set below, which needs the same.
  const reach = groupReachInVault(db, access.organizationId, vaultId, access.groupIds, snapshot);
  const groupFolders =
    snapshot?.mode === "private"
      ? (await groupReachInVault(db, access.organizationId, vaultId, access.groupIds, snapshot, {
          deleted: false,
          vaultRowSeedsFolders: false,
        })).folders
      : (await reach).folders;
  let readableOnce: Promise<Set<string>> | null = null;
  // Through the shared build on the pool, so the notes listing the desktop
  // sends beside this one joins it: a member's set was built twice per pull.
  const readableHereOnce = () =>
    (readableOnce ??=
      db === defaultPool
        ? buildSet(`live\u0000${userId}\u0000${vaultId}`, vaultId, true, () =>
            listDocsInVault(userId, vaultId, db, { deleted: false, reach }),
          )
        : listDocsInVault(userId, vaultId, db, { deleted: false, reach }));
  // Item Private withdraws the team grant, but explicit per-user grants still
  // reach their subtree, exactly as they do for notes. Empty folders have no
  // readable note to bring them into the tree, so this must be folder-based.
  if (orgDenied.size > 0) {
    // A group's whole-vault grant rescues like a personal one ([[resolver]]
    // `rowsGroupGrant` applies on an item set Private).
    if (access.personal === "edit" || access.personal === "view") {
      orgDenied.clear();
    } else {
      for (const id of groupFolders) orgDenied.delete(id);
      const { rows: personalFolders } = await db.query<{ id: string }>(
        `WITH RECURSIVE granted AS (
           SELECT f.id FROM folders f JOIN shares s ON s.resource_id = f.id
            WHERE f.vault_id = $2 AND s.resource_type = 'folder'
              AND s.principal_type = 'user' AND s.principal_id = $1
              AND s.permission IN ('view', 'edit', 'readonly')
           UNION
           SELECT f.id FROM folders f JOIN granted g ON f.parent_id = g.id AND f.vault_id = $2
         ) SELECT id FROM granted`,
        [userId, vaultId],
      );
      for (const row of personalFolders) orgDenied.delete(row.id);
    }
  }
  // Neither deny is undone by authorship — see `listDocsInVault`.
  const hiddenIds = new Set([...userDenied, ...orgDenied]);
  // A per-user grant deeper than a per-user deny lifts that subfolder, so its
  // denied ANCESTORS stay in the tree as the path to it (names only; their
  // notes stay hidden) — the same "never a missing link" rule as below.
  // Folders a deny hides but that hold a note a deeper row lifted — the path
  // to that note. Only read when such a deny exists.
  const liftedHomes = new Set<string>();
  if (hiddenIds.size > 0) {
    const readableHere = await readableHereOnce();
    const { rows: homes } = await db.query<{ folder_id: string }>(
      `SELECT DISTINCT folder_id FROM notes
        WHERE vault_id = $1 AND deleted_at IS NULL AND folder_id = ANY($2::text[]) AND id = ANY($3::text[])
       UNION
       SELECT DISTINCT folder_id FROM files
        WHERE vault_id = $1 AND folder_id = ANY($2::text[]) AND id = ANY($3::text[])`,
      [vaultId, [...hiddenIds], [...readableHere]],
    );
    for (const h of homes) liftedHomes.add(h.folder_id);
  }

  if (access.vaultWide && snapshot?.mode !== "private") {
    // Every folder but the hidden ones; a hidden folder stays as a link when it
    // holds a lifted note or sits on the path to a folder that is shown. A
    // shown folder's hidden ancestors are found from its first hidden parent,
    // so only the hidden folders and their direct children are read.
    if (hiddenIds.size === 0) return { kind: "except", hidden: hiddenIds };
    const hiddenList = [...hiddenIds];
    const [{ rows: hiddenRows }, { rows: linkRows }] = await Promise.all([
      db.query<{ id: string; parent_id: string | null }>(
        "SELECT id, parent_id FROM folders WHERE vault_id = $1 AND id = ANY($2::text[])",
        [vaultId, hiddenList],
      ),
      db.query<{ parent_id: string }>(
        `SELECT DISTINCT parent_id FROM folders
          WHERE vault_id = $1 AND parent_id = ANY($2::text[]) AND NOT (id = ANY($2::text[]))`,
        [vaultId, hiddenList],
      ),
    ]);
    const parentOf = new Map(hiddenRows.map((r) => [r.id, r.parent_id]));
    const kept = new Set<string>();
    const keep = (start: string) => {
      let id: string | null | undefined = start;
      while (id && hiddenIds.has(id) && !kept.has(id)) {
        kept.add(id);
        id = parentOf.get(id);
      }
    };
    for (const id of liftedHomes) keep(id);
    for (const r of linkRows) keep(r.parent_id);
    for (const id of kept) hiddenIds.delete(id);
    return { kind: "except", hidden: hiddenIds };
  }

  const readable = await readableHereOnce();
  // A personal `denied` drops org item grants, so team folder shares seed nothing.
  const isMember = access.role !== null && access.personal !== "denied";
  // Authorship seeds the tree everywhere EXCEPT in a SEALED vault, which drops
  // it for everyone (see `listDocsInVault`). Leaving it in would show a folder
  // whose every note has gone — the tree and the notes in it disagreeing about
  // the same setting.
  const authorSeeds =
    access.personal === null && (await vaultBaseline(db, access.organizationId)) !== "sealed";
  const { rows: visibleIds } = await db.query<{ id: string }>(
    `WITH RECURSIVE seed AS (
        SELECT id FROM folders WHERE vault_id = $2 AND $6 AND created_by = $1
        UNION
        SELECT resource_id AS id FROM shares
         WHERE resource_type = 'folder' AND permission IN ('view', 'edit', 'readonly')
           AND (
             (principal_type = 'user' AND principal_id = $1)
             OR ($4 AND principal_type = 'org' AND principal_id = $3)
             OR (principal_type = 'group' AND principal_id = ANY($7::text[]))
           )
     ),
     down AS (
        SELECT id, parent_id FROM folders WHERE vault_id = $2 AND id IN (SELECT id FROM seed)
        UNION
        SELECT f.id, f.parent_id FROM folders f JOIN down d ON f.parent_id = d.id AND f.vault_id = $2
     ),
     note_folders AS (
        SELECT DISTINCT folder_id AS id FROM notes
         WHERE vault_id = $2 AND deleted_at IS NULL AND folder_id IS NOT NULL
           AND id = ANY($5::text[])
     ),
     up AS (
        SELECT id, parent_id FROM folders
         WHERE vault_id = $2
           AND id IN (SELECT id FROM down UNION SELECT id FROM note_folders)
        UNION
        SELECT f.id, f.parent_id FROM folders f JOIN up u ON f.id = u.parent_id AND f.vault_id = $2
     )
     SELECT DISTINCT id FROM up`,
    [userId, vaultId, access.organizationId, isMember, [...readable], authorSeeds, []],
  );
  const visible = new Set(visibleIds.map((r) => r.id));
  for (const id of groupFolders) visible.add(id);
  if (snapshot?.mode === "private") {
    const { rows: snapshotVisible } = await db.query<{ id: string }>(
      `WITH RECURSIVE granted AS (
         SELECT resource_id AS id FROM shares
          WHERE resource_type = 'folder'
            AND permission IN ('view', 'edit', 'readonly')
            AND ((principal_type = 'user' AND principal_id = $1)
              OR (principal_type = 'group' AND principal_id = ANY($6::text[]))
              OR (principal_type = 'org' AND principal_id = $3
                  AND access_revision > $4))
       ), down AS (
         SELECT id, parent_id FROM folders
          WHERE vault_id = $2 AND id IN (SELECT id FROM granted)
         UNION
         SELECT f.id, f.parent_id FROM folders f JOIN down d ON f.parent_id = d.id AND f.vault_id = $2
       ), note_folders AS (
         SELECT DISTINCT folder_id AS id FROM notes
          WHERE vault_id = $2 AND deleted_at IS NULL AND folder_id IS NOT NULL
            AND id = ANY($5::text[])
         UNION
         SELECT DISTINCT folder_id AS id FROM files
          WHERE vault_id = $2 AND folder_id IS NOT NULL AND id = ANY($5::text[])
       ), up AS (
         SELECT id, parent_id FROM folders
          WHERE vault_id = $2
            AND id IN (SELECT id FROM down UNION SELECT id FROM note_folders)
         UNION
         SELECT f.id, f.parent_id FROM folders f JOIN up u ON f.id = u.parent_id AND f.vault_id = $2
       )
       SELECT id FROM up`,
      [userId, vaultId, access.organizationId, snapshot.accessRevision, [...readable], []],
    );
    const admitted = new Set(snapshotVisible.map((row) => row.id));
    for (const id of groupFolders) admitted.add(id);
    // Folders that existed at the join and were not let in since. Compared at
    // the millisecond, as the JavaScript Dates the rows used to become were.
    const { rows: atJoin } = await db.query<{ id: string }>(
      `SELECT id FROM folders
        WHERE vault_id = $1 AND id = ANY($2::text[]) AND date_trunc('milliseconds', created_at) <= $3`,
      [vaultId, [...visible], snapshot.snapshotAt],
    );
    for (const { id } of atJoin) if (!admitted.has(id)) visible.delete(id);
  }
  // Shown folders, the hidden ones holding a lifted note, and every ancestor
  // of either as the path to them.
  const starts = [...visible].filter((id) => !hiddenIds.has(id));
  for (const id of liftedHomes) starts.push(id);
  const { rows: shownRows } = await db.query<{ id: string }>(
    `WITH RECURSIVE up AS (
        SELECT id, parent_id FROM folders WHERE vault_id = $1 AND id = ANY($2::text[])
        UNION
        SELECT f.id, f.parent_id FROM folders f JOIN up u ON f.id = u.parent_id AND f.vault_id = $1
     ) SELECT id FROM up`,
    [vaultId, starts],
  );
  return { kind: "only", ids: new Set(shownRows.map((r) => r.id)) };
}

/**
 * Folders a user may SEE in the tree (private-by-default): every folder row of
 * the vault, filtered by {@link folderVisibility}, in `sort, path` order. The
 * paged `GET /api/folders` reads only one page of rows instead.
 */
export async function listVisibleFolders(
  userId: string,
  vaultId: string,
  db: Queryable = defaultPool,
): Promise<VaultFolderRow[]> {
  const visibility = await folderVisibility(userId, vaultId, db);
  if (!visibility) return [];
  const all = await db.query<VaultFolderRow>(
    "SELECT id, vault_id, parent_id, name, path, sort, created_by, created_at, color FROM folders WHERE vault_id = $1 ORDER BY sort, path",
    [vaultId],
  );
  return all.rows.filter((f) => folderShown(visibility, f.id));
}

/** @internal Tests only: the reference copy in tests/helpers/visible-folders-before.ts. */
export { deniedFolderIds as _deniedFolderIds, listDocsInVault as _listDocsInVault };
