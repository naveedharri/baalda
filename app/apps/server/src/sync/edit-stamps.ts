import type { EditStamp } from "./vault-protocol.js";
import { pool } from "../db/pool.js";

type Queryable = Pick<typeof pool, "query">;

/** Most "edited by" lines one meta frame carries; past it the client lists as before. */
export const EDIT_STAMPS_MAX = 100;

/** The "last edited by" line of these notes, exactly as the notes listing gives it. */
export async function loadEditStamps(
  vaultId: string,
  docIds: string[],
  db: Queryable = pool,
): Promise<Map<string, EditStamp>> {
  const { rows } = await db.query<{ id: string; by: string | null; name: string | null; at: Date }>(
    `SELECT n.id, n.last_edited_by AS by, u.name, n.last_edited_at AS at
       FROM notes n
       LEFT JOIN "user" u ON u.id = n.last_edited_by
      WHERE n.vault_id = $1 AND n.id = ANY($2::text[])
        AND n.deleted_at IS NULL AND n.last_edited_at IS NOT NULL`,
    [vaultId, docIds],
  );
  return new Map(rows.map((r) => [r.id, { docId: r.id, by: r.by, name: r.name, at: r.at.toISOString() }]));
}
