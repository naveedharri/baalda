// SPDX-License-Identifier: Apache-2.0
// The folder-visibility rule exactly as it was before the 2026-12 paged
// rewrite (`folderVisibility` in src/permissions/vault-docs.ts). Tests compare
// the new code against this, on generated vaults; never used by the server.
import { pool as defaultPool } from "../../src/db/pool.js";
import { memberAccessSnapshot, vaultBaseline } from "../../src/permissions/resolver.js";
import {
  _deniedFolderIds as deniedFolderIds,
  _listDocsInVault as listDocsInVault,
  groupReachInVault,
  vaultAccess,
  type VaultFolderRow,
} from "../../src/permissions/vault-docs.js";

type Queryable = Pick<typeof defaultPool, "query">;

export async function listVisibleFoldersBefore(
  userId: string,
  vaultId: string,
  db: Queryable = defaultPool,
): Promise<VaultFolderRow[]> {
  const access = await vaultAccess(db, userId, vaultId);
  if (!access) return [];
  const all = await db.query<VaultFolderRow>(
    "SELECT id, vault_id, parent_id, name, path, sort, created_by, created_at, color FROM folders WHERE vault_id = $1 ORDER BY sort, path",
    [vaultId],
  );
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
  const readableHereOnce = () =>
    (readableOnce ??= listDocsInVault(userId, vaultId, db, { deleted: false, reach }));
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
  const hidden = (id: string) => userDenied.has(id) || orgDenied.has(id);
  // A per-user grant deeper than a per-user deny lifts that subfolder, so its
  // denied ANCESTORS stay in the tree as the path to it (names only; their
  // notes stay hidden) — the same "never a missing link" rule as below.
  // Folders a per-user deny hides but that hold a note a deeper per-user row
  // lifted — the path to that note. Only read when such a deny exists.
  const liftedHomes = new Set<string>();
  if (userDenied.size > 0 || orgDenied.size > 0) {
    const readableHere = await readableHereOnce();
    const { rows: homes } = await db.query<{ folder_id: string }>(
      `SELECT DISTINCT folder_id FROM notes
        WHERE vault_id = $1 AND deleted_at IS NULL AND folder_id = ANY($2::text[]) AND id = ANY($3::text[])
       UNION
       SELECT DISTINCT folder_id FROM files
        WHERE vault_id = $1 AND folder_id = ANY($2::text[]) AND id = ANY($3::text[])`,
      [vaultId, [...new Set([...userDenied, ...orgDenied])], [...readableHere]],
    );
    for (const h of homes) liftedHomes.add(h.folder_id);
  }
  const finish = (shown: VaultFolderRow[]): VaultFolderRow[] => {
    const byId = new Map(all.rows.map((f) => [f.id, f]));
    const ids = new Set(shown.map((f) => f.id));
    const starts = [...shown];
    for (const id of liftedHomes) {
      const home = byId.get(id);
      if (home && !ids.has(id)) {
        ids.add(id);
        starts.push(home);
      }
    }
    for (const f of starts) {
      let parent = f.parent_id;
      while (parent && !ids.has(parent)) {
        ids.add(parent);
        parent = byId.get(parent)?.parent_id ?? null;
      }
    }
    return all.rows.filter((f) => ids.has(f.id));
  };
  if (access.vaultWide && snapshot?.mode !== "private") {
    return finish(all.rows.filter((f) => !hidden(f.id)));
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
    for (const folder of all.rows) {
      if (folder.created_at <= snapshot.snapshotAt && !admitted.has(folder.id)) {
        visible.delete(folder.id);
      }
    }
  }
  return finish(all.rows.filter((f) => visible.has(f.id) && !hidden(f.id)));
}
