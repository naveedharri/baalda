// SPDX-License-Identifier: Apache-2.0
//
// A checkpoint's structure as shared, compressed pieces (migration 113).
//
// The structure is the vault's live notes (id, rel_path, folder_id, title) in
// `rel_path` byte order, then its folders (id, parent_id, name, path, sort) in
// `path` byte order. It is cut into pieces whose boundaries depend only on
// the entries' ids (a piece ends after an entry whose id hashes to 0 modulo
// {@link CHUNK_TARGET}, or at {@link CHUNK_MAX} entries), so an entry added,
// moved or renamed changes only the piece(s) around it. Each piece is stored
// once per vault, keyed by the sha256 of its kind and JSON; a checkpoint lists
// its pieces in order. Daily checkpoints of a quiet vault reuse every piece.
//
// Read page by page in ONE repeatable-read view (never one statement: a
// 2.7M-folder vault could not be built within the statement timeout, and
// JSONB stops at 256 MB), and published atomically: the pieces are written
// first, then the checkpoint row and its piece list in a single statement, so
// a crash leaves unreferenced pieces (swept later), never a checkpoint with
// half a structure (a revert treats a missing note as one to remove).
import { createHash } from "node:crypto";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import type pg from "pg";
import type { CheckpointFolder, CheckpointNote, CheckpointStructure } from "./checkpoints.js";

type Queryable = Pick<pg.Pool, "query">;
type Connectable = Queryable & { connect?: () => Promise<pg.PoolClient> };

/** Average piece size in entries (boundary when an id hashes to 0 modulo this). */
export const CHUNK_TARGET = 512;
/** A piece never holds more entries than this. */
export const CHUNK_MAX = 4096;
/** Rows read per page while building. */
const READ_PAGE = 5000;
/** Pieces written per statement. */
const WRITE_BATCH = 50;
/** A piece no checkpoint lists is removed once untouched this long. */
export const CHUNK_SWEEP_GRACE_MS = 60 * 60_000;

type Kind = "note" | "folder";
type Entry = CheckpointNote | CheckpointFolder;

/** 32-bit FNV-1a over UTF-16 code units: cheap, stable, and only used for boundaries. */
function fnv(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

export function isBoundary(id: string): boolean {
  return fnv(id) % CHUNK_TARGET === 0;
}

interface Piece {
  hash: string;
  kind: Kind;
  entries: number;
  body: Buffer;
}

function makePiece(kind: Kind, entries: Entry[]): Piece {
  const json = JSON.stringify(entries);
  const hash = createHash("sha256").update(kind).update("\0").update(json).digest("hex");
  return { hash, kind, entries: entries.length, body: deflateRawSync(Buffer.from(json, "utf8")) };
}

async function writePieces(db: Queryable, vaultId: string, pieces: Piece[]): Promise<number> {
  if (pieces.length === 0) return 0;
  // Re-using a stored piece moves its touched_at, so the sweep's grace covers
  // the time between this write and the checkpoint that lists it.
  const { rows } = await db.query<{ inserted: boolean }>(
    `INSERT INTO vault_structure_chunks (vault_id, hash, kind, entries, body)
     SELECT $1, p.hash, p.kind, p.entries, p.body
       FROM unnest($2::text[], $3::text[], $4::int[], $5::bytea[]) AS p(hash, kind, entries, body)
     ON CONFLICT (vault_id, hash) DO UPDATE SET touched_at = now()
     RETURNING (xmax = 0) AS inserted`,
    [vaultId, pieces.map((p) => p.hash), pieces.map((p) => p.kind), pieces.map((p) => p.entries), pieces.map((p) => p.body)],
  );
  return rows.filter((r) => r.inserted).length;
}

export interface BuiltStructure {
  /** Piece hashes in order: note pieces, then folder pieces. */
  hashes: string[];
  /** Live note ids in structure order. */
  noteIds: string[];
  notes: number;
  folders: number;
  newPieces: number;
}

/**
 * Read the vault's structure in one consistent view and store its pieces.
 * Nothing references them until {@link publishChunkedCheckpoint}.
 */
export async function buildStructurePieces(db: Connectable, vaultId: string): Promise<BuiltStructure> {
  // A pool: read through one client in a repeatable-read, read-only view, so a
  // note renamed between pages is neither missed nor counted twice. A client
  // already inside a transaction (a revert's undo snapshot under its lock):
  // read through it.
  // A pg.Pool has `totalCount`; a PoolClient also has `connect` (the Client's
  // own, which must not be called again), so that is not the test.
  const own = typeof db.connect === "function" && "totalCount" in db ? await db.connect() : null;
  const reader: Queryable = own ?? db;
  const out: BuiltStructure = { hashes: [], noteIds: [], notes: 0, folders: 0, newPieces: 0 };
  let batch: Piece[] = [];
  const flush = async () => {
    out.newPieces += await writePieces(db, vaultId, batch);
    batch = [];
  };
  const emit = async (piece: Piece) => {
    out.hashes.push(piece.hash);
    batch.push(piece);
    if (batch.length >= WRITE_BATCH) await flush();
  };
  try {
    if (own) await own.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const walk = async <T extends Entry>(kind: Kind, page: (after: string | null) => Promise<T[]>, key: (e: T) => string) => {
      let current: Entry[] = [];
      let after: string | null = null;
      for (;;) {
        const rows = await page(after);
        if (rows.length === 0) break;
        for (const e of rows) {
          current.push(e);
          if (kind === "note") out.noteIds.push(e.id);
          if (isBoundary(e.id) || current.length >= CHUNK_MAX) {
            await emit(makePiece(kind, current));
            current = [];
          }
        }
        after = key(rows[rows.length - 1]);
        if (kind === "note") out.notes += rows.length;
        else out.folders += rows.length;
        if (rows.length < READ_PAGE) break;
      }
      if (current.length > 0) await emit(makePiece(kind, current));
    };
    await walk<CheckpointNote>(
      "note",
      async (after) =>
        (
          await reader.query<CheckpointNote>(
            `SELECT id, rel_path, folder_id, title FROM notes
              WHERE vault_id = $1 AND deleted_at IS NULL
                AND ($2::text IS NULL OR rel_path COLLATE "C" > $2::text)
              ORDER BY rel_path COLLATE "C" LIMIT $3`,
            [vaultId, after, READ_PAGE],
          )
        ).rows,
      (n) => n.rel_path,
    );
    await walk<CheckpointFolder>(
      "folder",
      async (after) =>
        (
          await reader.query<CheckpointFolder>(
            `SELECT id, parent_id, name, path, sort FROM folders
              WHERE vault_id = $1 AND ($2::text IS NULL OR path COLLATE "C" > $2::text)
              ORDER BY path COLLATE "C" LIMIT $3`,
            [vaultId, after, READ_PAGE],
          )
        ).rows,
      (f) => f.path,
    );
    await flush();
    if (own) await own.query("COMMIT");
  } catch (err) {
    if (own) await own.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    own?.release();
  }
  return out;
}

/** Insert the checkpoint row and its ordered piece list in ONE statement. */
export async function publishChunkedCheckpoint(
  db: Queryable,
  row: { id: string; vaultId: string; kind: string; label: string | null; createdBy: string | null },
  hashes: string[],
): Promise<void> {
  await db.query(
    `WITH c AS (
       INSERT INTO vault_checkpoints (id, vault_id, kind, label, created_by, structure)
       VALUES ($1, $2, $3, $4, $5, '{"chunked": true}'::jsonb)
       RETURNING id
     )
     INSERT INTO vault_checkpoint_chunks (checkpoint_id, seq, hash)
     SELECT c.id, h.seq::int - 1, h.hash
       FROM c, unnest($6::text[]) WITH ORDINALITY AS h(hash, seq)`,
    [row.id, row.vaultId, row.kind, row.label, row.createdBy, hashes],
  );
}

async function isChunked(db: Queryable, checkpointId: string): Promise<{ found: boolean; chunked: boolean; structure: Partial<CheckpointStructure> | null }> {
  const { rows } = await db.query<{ structure: (Partial<CheckpointStructure> & { chunked?: boolean }) | null }>(
    "SELECT structure FROM vault_checkpoints WHERE id = $1",
    [checkpointId],
  );
  if (!rows[0]) return { found: false, chunked: false, structure: null };
  const s = rows[0].structure;
  return { found: true, chunked: s?.chunked === true, structure: s };
}

async function readPieces(db: Queryable, checkpointId: string, kind?: Kind): Promise<Array<{ kind: Kind; entries: Entry[] }>> {
  const { rows } = await db.query<{ kind: Kind; body: Buffer }>(
    `SELECT k.kind, k.body
       FROM vault_checkpoint_chunks r
       JOIN vault_checkpoints c ON c.id = r.checkpoint_id
       JOIN vault_structure_chunks k ON k.vault_id = c.vault_id AND k.hash = r.hash
      WHERE r.checkpoint_id = $1 AND ($2::text IS NULL OR k.kind = $2)
      ORDER BY r.seq`,
    [checkpointId, kind ?? null],
  );
  return rows.map((r) => ({ kind: r.kind, entries: JSON.parse(inflateRawSync(r.body).toString("utf8")) as Entry[] }));
}

/** The structure a checkpoint recorded, from either form. Null when no such checkpoint. */
export async function readCheckpointStructure(
  db: Queryable,
  checkpointId: string,
): Promise<(CheckpointStructure & { carriedPreShrink?: string[] }) | null> {
  const c = await isChunked(db, checkpointId);
  if (!c.found) return null;
  const carried = (c.structure as { carriedPreShrink?: string[] } | null)?.carriedPreShrink;
  if (!c.chunked) {
    return {
      notes: (c.structure?.notes as CheckpointNote[] | undefined) ?? [],
      folders: (c.structure?.folders as CheckpointFolder[] | undefined) ?? [],
      ...(carried ? { carriedPreShrink: carried } : {}),
    };
  }
  const notes: CheckpointNote[] = [];
  const folders: CheckpointFolder[] = [];
  for (const p of await readPieces(db, checkpointId)) {
    if (p.kind === "note") for (const e of p.entries) notes.push(e as CheckpointNote);
    else for (const e of p.entries) folders.push(e as CheckpointFolder);
  }
  return { notes, folders, ...(carried ? { carriedPreShrink: carried } : {}) };
}

/**
 * How many entries (notes + folders) a checkpoint's structure holds, without
 * reading it. Pieces carry their count; the older JSONB form is measured in SQL.
 */
export async function checkpointStructureSize(db: Queryable, checkpointId: string): Promise<number> {
  const { rows } = await db.query<{ n: string | null }>(
    `SELECT CASE WHEN (c.structure->>'chunked')::boolean IS TRUE THEN
              (SELECT coalesce(sum(k.entries), 0) FROM vault_checkpoint_chunks r
                 JOIN vault_structure_chunks k ON k.vault_id = c.vault_id AND k.hash = r.hash
                WHERE r.checkpoint_id = c.id)
            ELSE coalesce(jsonb_array_length(c.structure->'notes'), 0) + coalesce(jsonb_array_length(c.structure->'folders'), 0)
            END AS n
       FROM vault_checkpoints c WHERE c.id = $1`,
    [checkpointId],
  );
  return Number(rows[0]?.n ?? 0);
}

/** The note ids a checkpoint recorded, in its order, from either form. */
export async function checkpointNoteIds(db: Queryable, checkpointId: string): Promise<string[]> {
  const c = await isChunked(db, checkpointId);
  if (!c.found) return [];
  if (!c.chunked) return ((c.structure?.notes as CheckpointNote[] | undefined) ?? []).map((n) => n.id);
  const ids: string[] = [];
  for (const p of await readPieces(db, checkpointId, "note")) for (const e of p.entries) ids.push(e.id);
  return ids;
}

/** Remove the vault's pieces no checkpoint lists, once untouched past the grace. */
export async function sweepStructureChunks(
  db: Queryable,
  vaultId: string,
  graceMs: number = CHUNK_SWEEP_GRACE_MS,
): Promise<number> {
  const { rowCount } = await db.query(
    `DELETE FROM vault_structure_chunks k
      WHERE k.vault_id = $1
        AND k.touched_at < now() - make_interval(secs => $2::double precision / 1000)
        AND NOT EXISTS (
          SELECT 1 FROM vault_checkpoint_chunks r
            JOIN vault_checkpoints c ON c.id = r.checkpoint_id
           WHERE r.hash = k.hash AND c.vault_id = k.vault_id
        )`,
    [vaultId, graceMs],
  );
  return rowCount ?? 0;
}
