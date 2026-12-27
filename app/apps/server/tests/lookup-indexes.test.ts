// SPDX-License-Identifier: Apache-2.0
//
// Migration 141: questions whose answer is nearly always "none" must not read the
// whole vault (or the whole table) to say so, and building the indexes for that must
// neither hold up writes nor leave a server that cannot start.
import { afterAll, describe, expect, it } from "vitest";
import { pool } from "../src/db/pool.js";
import { runMigrations, splitStatements } from "../src/db/migrate.js";

const FILE = "141_leftover_and_lookup_indexes.sql";

afterAll(async () => {
  await pool.end();
});

/**
 * The plan when `index` is the only choice besides the table's own keys. Which index
 * wins on a tiny table is chance; that this one CAN answer the question is not.
 */
async function plan(index: string, sql: string): Promise<string> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL enable_seqscan = off");
    const { rows: others } = await client.query<{ name: string }>(
      `SELECT o.indexrelid::regclass::text AS name FROM pg_index o
        WHERE o.indrelid = (SELECT indrelid FROM pg_index WHERE indexrelid = $1::regclass)
          AND o.indexrelid <> $1::regclass
          AND NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conindid = o.indexrelid)`,
      [index],
    );
    if (others.length > 0) await client.query(`DROP INDEX ${others.map((o) => o.name).join(", ")}`);
    const { rows } = await client.query<{ "QUERY PLAN": string }>(`EXPLAIN ${sql}`);
    return rows.map((r) => r["QUERY PLAN"]).join("\n");
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
}

describe("leftover and lookup indexes", () => {
  it.each([
    ["note_index_plain_idx", "SELECT count(*) FROM note_index WHERE vault_id = 'v' AND search_enc IS NULL"],
    [
      "note_index_plain_idx",
      "SELECT count(*) FROM note_index WHERE vault_id = 'v' AND (content <> '' OR vector IS NOT NULL OR search_tokens IS NOT NULL OR ref_text IS NOT NULL)",
    ],
    ["blob_text_plain_idx", "SELECT count(*) FROM blob_text WHERE vault_id = 'v' AND search_enc IS NULL"],
    [
      "blob_text_plain_idx",
      "SELECT count(*) FROM blob_text WHERE vault_id = 'v' AND (content <> '' OR vector IS NOT NULL OR search_tokens IS NOT NULL)",
    ],
    ["note_texts_plain_idx", "SELECT count(*) FROM note_texts WHERE vault_id = 'v' AND content_enc IS NULL"],
    ["note_texts_plain_idx", "SELECT count(*) FROM note_texts WHERE vault_id = 'v' AND content <> ''"],
    ["note_versions_plain_idx", "SELECT count(*) FROM note_versions WHERE vault_id = 'v' AND content IS NOT NULL"],
    ["blobs_vault_sha_idx", "SELECT id FROM blobs b WHERE b.vault_id = 'v' AND b.sha256 = 's' AND b.status = 'ready' AND (b.doc_id IS NULL OR b.doc_id = 'd')"],
    ["blobs_vault_size_idx", "SELECT sum(size) FROM blobs WHERE vault_id = 'v' AND status IN ('pending', 'ready') AND id <> 'x'"],
    ["doc_updates_doc_stamp_idx", "SELECT max(created_at) FROM doc_updates WHERE doc_id = 'd'"],
  ])("%s answers its question", async (index, sql) => {
    expect(await plan(index, sql)).toContain(index);
  });

  it("can be run again after stopping half way, by two servers starting together", async () => {
    // A build that was cut short: the index is there, but not valid.
    await pool.query("DROP INDEX blobs_vault_sha_idx");
    await pool.query("DELETE FROM _migrations WHERE name = $1", [FILE]);
    const applied = await Promise.all([runMigrations(), runMigrations()]);
    expect(applied.flat()).toEqual([FILE]);
    const { rows } = await pool.query<{ name: string; ok: boolean }>(
      `SELECT c.relname AS name, i.indisvalid AS ok FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
        WHERE c.relname LIKE '%\\_plain\\_idx' OR c.relname IN ('blobs_vault_sha_idx', 'doc_updates_doc_stamp_idx', 'doc_updates_doc_id_idx')`,
    );
    expect(rows.every((r) => r.ok)).toBe(true);
    expect(rows.map((r) => r.name).sort()).toEqual([
      "blob_text_plain_idx",
      "blobs_vault_sha_idx",
      "doc_snapshots_plain_idx",
      "doc_updates_doc_stamp_idx",
      "doc_updates_plain_idx",
      "note_index_plain_idx",
      "note_texts_plain_idx",
      "note_versions_plain_idx",
      "vault_checkpoint_docs_plain_idx",
    ]);
  });

  it("splits a file into its statements, comments and all", () => {
    expect(splitStatements("-- no-transaction\n-- a; b;\nSET x = 0;\n\nCREATE INDEX i ON t (a)\n  WHERE b <> ';';\n-- end\n")).toEqual([
      "SET x = 0",
      "CREATE INDEX i ON t (a)\n  WHERE b <> ';'",
    ]);
  });
});
