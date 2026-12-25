// SPDX-License-Identifier: Apache-2.0
import { pool } from "../db/pool.js";
import type { Queryable } from "../yjs/persistence.js";
import { canDeleteItem, subtreeAllEditable, type DeleteGate } from "../permissions/http-gates.js";
import { deleteFolderCascade, folderIsEmpty } from "./tree-ops.js";

export type FolderDelete =
  | ({ ok: true } & Awaited<ReturnType<typeof deleteFolderCascade>>)
  | { ok: false; code: Extract<DeleteGate, { ok: false }>["code"] | "folder_not_empty" | "no_edit_permission" };

/**
 * Hold the folder and everything under it still. Adding a note, a file or a
 * folder to one of them waits for this, then finds the folder gone.
 */
async function lockSubtree(db: Queryable, folderId: string): Promise<void> {
  // A folder added just before its parent was held is caught by another look.
  for (let held = -1, tries = 0; tries < 5; tries++) {
    const { rowCount } = await db.query(
      `WITH RECURSIVE subtree AS (
          SELECT id FROM folders WHERE id = $1
          UNION
          SELECT f.id FROM folders f JOIN subtree s ON f.parent_id = s.id
       )
       SELECT 1 FROM folders WHERE id IN (SELECT id FROM subtree) ORDER BY path FOR UPDATE`,
      [folderId],
    );
    if (rowCount === held) return;
    held = rowCount ?? 0;
  }
}

/**
 * Delete a folder with everything in it, if this person may: what is in it is
 * judged and deleted as one step, so nothing a teammate adds meanwhile goes
 * with it. The caller has checked edit access on the folder itself.
 */
export async function deleteFolderAs(input: {
  orgId: string;
  userId: string;
  folderId: string;
  onlyIfEmpty: boolean;
}): Promise<FolderDelete> {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    await lockSubtree(db, input.folderId);
    const refuse = async (code: Extract<FolderDelete, { ok: false }>["code"]): Promise<FolderDelete> => {
      await db.query("ROLLBACK");
      return { ok: false, code };
    };
    const gate = await canDeleteItem(db, { orgId: input.orgId, userId: input.userId, kind: "folder", id: input.folderId });
    if (!gate.ok) return await refuse(gate.code);
    if (input.onlyIfEmpty && !(await folderIsEmpty(db, input.folderId))) return await refuse("folder_not_empty");
    if (!(await subtreeAllEditable(db, input.userId, input.folderId))) return await refuse("no_edit_permission");
    const out = await deleteFolderCascade(db, input.folderId, input.userId);
    await db.query("COMMIT");
    return { ok: true, ...out };
  } catch (err) {
    await db.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    db.release();
  }
}
