// SPDX-License-Identifier: Apache-2.0
/**
 * Which version of an `attachments/` file is the current one (migration 144).
 *
 * An attachment has no `files` row, so its identity is its path, ignoring
 * capitals, and every version stays a ready row of its own. One rule for every
 * reader: the current version is the row with the latest
 * `coalesce(current_at, created_at)`; the id settles a tie. Nothing points AT a
 * version, so a deleted one can never leave a path without a current file.
 */
import type { PoolClient } from "pg";
import { pool } from "../db/pool.js";

type Queryable = Pick<PoolClient, "query">;

/** SQL: since when this version is the current one. */
export const VERSION_AT = (b: string) => `coalesce(${b}.current_at, ${b}.created_at)`;

/** SQL: `ORDER BY` that puts the current version of a path first. */
export const CURRENT_FIRST = (b: string) => `${VERSION_AT(b)} DESC, ${b}.id DESC`;

/** SQL: the `attachments/` row aliased `b` is an older version of its path. */
export const SUPERSEDED = (b: string) => `EXISTS (
  SELECT 1 FROM blobs newer
   WHERE newer.vault_id = ${b}.vault_id AND lower(newer.rel_path) = lower(${b}.rel_path)
     AND newer.doc_id IS NULL AND newer.status = 'ready'
     AND (${VERSION_AT("newer")}, newer.id) > (${VERSION_AT(b)}, ${b}.id))`;

/** What an app names when it knows of no version at this path. */
export const NO_VERSION = "none";

/** The version a change started from: a sha256, {@link NO_VERSION}, or null
 *  from an app that names none (the newest upload is then the current one). */
export function versionBase(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim().toLowerCase();
  return s === NO_VERSION || /^[0-9a-f]{64}$/.test(s) ? s : null;
}

export interface VersionRow {
  id: string;
  sha256: string;
  size: string | number;
  mime: string | null;
  rel_path: string | null;
  filename: string | null;
  doc_id: string | null;
}

export async function currentVersion(
  vaultId: string,
  relPath: string,
  db: Queryable = pool,
): Promise<VersionRow | null> {
  const { rows } = await db.query<VersionRow>(
    `SELECT b.id, b.sha256, b.size, b.mime, b.rel_path, b.filename, b.doc_id
       FROM blobs b
      WHERE b.vault_id = $1 AND lower(b.rel_path) = lower($2) AND b.doc_id IS NULL AND b.status = 'ready'
      ORDER BY ${CURRENT_FIRST("b")} LIMIT 1`,
    [vaultId, relPath],
  );
  return rows[0] ?? null;
}

/** The current version when it is neither what the change started from nor
 *  what it brings: a teammate's, which that change must not replace. */
export async function versionConflict(
  vaultId: string,
  relPath: string,
  base: string | null,
  incomingSha: string,
  db: Queryable = pool,
): Promise<VersionRow | null> {
  if (!base) return null;
  const current = await currentVersion(vaultId, relPath, db);
  return current && current.sha256 !== base && current.sha256 !== incomingSha ? current : null;
}

/** One change of a path's current version at a time, until the transaction ends. */
export async function lockVersions(db: Queryable, vaultId: string, relPath: string): Promise<void> {
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1 || lower($2), 0))", [
    `blob-version:${vaultId}:`,
    relPath,
  ]);
}

/** SQL value for `current_at`: later than every version at `$path`, whatever
 *  the clock did meanwhile. */
export const NEXT_VERSION_AT = (vault: string, path: string) => `greatest(clock_timestamp(), (
  SELECT max(${VERSION_AT("v")}) + interval '1 microsecond' FROM blobs v
   WHERE v.vault_id = ${vault} AND lower(v.rel_path) = lower(${path}) AND v.doc_id IS NULL AND v.status = 'ready'))`;

/**
 * Make the ready row `blobId` the current version of its path. `moved` is false
 * when it already was; `conflict` when the path moved on from `base`.
 */
export async function makeCurrent(
  vaultId: string,
  relPath: string,
  blobId: string,
  incomingSha: string,
  base: string,
): Promise<{ moved: boolean; conflict: VersionRow | null }> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await lockVersions(client, vaultId, relPath);
    const conflict = await versionConflict(vaultId, relPath, base, incomingSha, client);
    let moved = false;
    if (!conflict && (await currentVersion(vaultId, relPath, client))?.id !== blobId) {
      const { rowCount } = await client.query(
        `UPDATE blobs SET current_at = ${NEXT_VERSION_AT("$2", "$3")}, updated_at = now()
          WHERE id = $1 AND vault_id = $2 AND status = 'ready' AND doc_id IS NULL`,
        [blobId, vaultId, relPath],
      );
      moved = !!rowCount;
    }
    await client.query("COMMIT");
    return { moved, conflict };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
