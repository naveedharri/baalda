// SPDX-License-Identifier: Apache-2.0
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { pool } from "../src/db/pool.js";
import { reconcileIndexQueue, staleIndexDocs } from "../src/crypto/backfill.js";
import { backfillIndex } from "../src/index/indexer.js";
import { resetDb } from "./helpers/db.js";
import { seedNote, seedOrg, seedVault } from "./helpers/seed.js";

/**
 * The daily "which notes need re-indexing" read, against its plain definition:
 * a live note of the vault whose search row is missing, or older than the note
 * or than its newest stored change.
 */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("notes that need re-indexing", () => {
  beforeEach(async () => {
    await resetDb();
  });
  afterAll(async () => {
    await pool.end();
  });

  for (const seed of [1, 2, 3, 4, 5]) {
    it(`match the plain rule, one vault at a time (corpus ${seed})`, async () => {
      const rnd = prng(seed);
      const base = Date.parse("2026-11-01T00:00:00Z");
      const at = (min: number) => new Date(base + min * 60_000).toISOString();
      const org = await seedOrg("Org", `org-${seed}-${Date.now()}`);
      const vaults = [await seedVault(org, "A"), await seedVault(org, "B")];
      const expected = new Map<string, string[]>(vaults.map((v) => [v, []]));
      for (let i = 0; i < 60; i++) {
        const vaultId = vaults[Math.floor(rnd() * vaults.length)];
        const id = await seedNote(vaultId, null, `n-${i}.md`);
        const noteAt = Math.floor(rnd() * 100);
        const deleted = rnd() < 0.15;
        await pool.query("UPDATE notes SET updated_at = $2, deleted_at = $3 WHERE id = $1", [id, at(noteAt), deleted ? at(200) : null]);
        const updates = Math.floor(rnd() * 3);
        let newest = -Infinity;
        for (let u = 0; u < updates; u++) {
          const m = Math.floor(rnd() * 100);
          newest = Math.max(newest, m);
          await pool.query("INSERT INTO doc_updates (doc_id, update, created_at) VALUES ($1, $2, $3)", [id, Buffer.from([u]), at(m)]);
        }
        const indexed = rnd() < 0.8;
        const indexAt = Math.floor(rnd() * 100);
        if (indexed) {
          await pool.query("INSERT INTO note_index (doc_id, vault_id, content, updated_at) VALUES ($1, $2, '', $3)", [id, vaultId, at(indexAt)]);
        }
        const stale = !indexed || indexAt < noteAt || indexAt < newest;
        if (!deleted && stale) expected.get(vaultId)!.push(id);
      }
      for (const v of vaults) {
        expect(await staleIndexDocs(v, pool, 100_000)).toEqual([...expected.get(v)!].sort());
        expect(await reconcileIndexQueue(v, pool)).toBe(expected.get(v)!.length);
        const { rows } = await pool.query<{ doc_id: string }>(
          "SELECT doc_id FROM index_pending WHERE vault_id = $1 ORDER BY doc_id",
          [v],
        );
        expect(rows.map((r) => r.doc_id)).toEqual([...expected.get(v)!].sort());
      }
      // The start-up catch-up skips what is queued; nothing is left for it.
      expect(await backfillIndex(pool)).toBe(0);
    });
  }
});
