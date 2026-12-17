// SPDX-License-Identifier: Apache-2.0
//
// A scheduled re-index is written down (an `edit` row in index_pending) so a
// restart, which drops in-memory timers, cannot leave a note's search row
// describing old text; the vault's upkeep picks up rows whose timer died.
import { randomBytes } from "node:crypto";
import * as Y from "yjs";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pool } from "../src/db/pool.js";
import { makeVkCheck } from "../src/crypto/vk-check.js";
import { vaultKeyCache } from "../src/crypto/key-cache.js";
import { catchUpIndex, hasPendingIndex } from "../src/crypto/backfill.js";
import {
  flushIndexMarks,
  flushIndexQueue,
  INDEX_EDIT_GRACE_MS,
  indexOrphanedMarks,
  scheduleIndex,
} from "../src/index/indexer.js";
import { appendUpdate } from "../src/yjs/persistence.js";
import { resetDb } from "./helpers/db.js";
import { seedNote, seedOrg, seedVault } from "./helpers/seed.js";

const rows = async (vaultId: string) =>
  (
    await pool.query<{ doc_id: string; reason: string }>(
      "SELECT doc_id, reason FROM index_pending WHERE vault_id = $1 ORDER BY doc_id",
      [vaultId],
    )
  ).rows;

function update(text: string): Uint8Array {
  const d = new Y.Doc();
  d.getText("content").insert(0, text);
  const u = Y.encodeStateAsUpdate(d);
  d.destroy();
  return u;
}

async function vaultWithNote(keyed: boolean) {
  const orgId = await seedOrg("Marks", `marks-${Date.now()}-${Math.random()}`);
  const vaultId = await seedVault(orgId);
  const key = randomBytes(32);
  if (keyed) {
    await pool.query("UPDATE vaults SET vk_check = $2, key_generation = 1 WHERE id = $1", [vaultId, makeVkCheck(key, vaultId)]);
    await pool.query("INSERT INTO vault_crypto_state (vault_id, phase, generation) VALUES ($1, 'keyed', 1)", [vaultId]);
    vaultKeyCache.acquire(vaultId, key, 1);
  }
  const docId = await seedNote(vaultId, null, "a.md");
  await appendUpdate(docId, update("hello zanzibar"), pool, 1000, keyed ? { vaultId, key, generation: 1 } : undefined);
  return { vaultId, docId, key };
}

describe("scheduled re-indexes survive a restart", () => {
  beforeEach(async () => {
    vi.stubEnv("BAALDA_VAULT_KEYS", "on");
    await resetDb();
    vaultKeyCache.clear();
  });
  afterEach(() => vi.unstubAllEnvs());
  afterAll(async () => {
    await flushIndexQueue();
    await pool.end();
  });

  for (const keyed of [false, true]) {
    it(`a schedule writes an edit mark and indexing clears it (${keyed ? "keyed" : "plain"} vault)`, async () => {
      const { vaultId, docId } = await vaultWithNote(keyed);
      scheduleIndex(docId, 60_000);
      await flushIndexMarks();
      expect(await rows(vaultId)).toEqual([{ doc_id: docId, reason: "edit" }]);
      // A young mark belongs to a live timer: the upkeep leaves it alone.
      expect(await hasPendingIndex(vaultId)).toBe(false);
      await flushIndexQueue();
      expect(await rows(vaultId)).toEqual([]);
      const { rows: ni } = await pool.query("SELECT 1 FROM note_index WHERE doc_id = $1", [docId]);
      expect(ni).toHaveLength(1);
    });
  }

  it("a mark whose timer died with its process is indexed by the upkeep; a young one is not", async () => {
    const { vaultId, docId } = await vaultWithNote(true);
    const young = await seedNote(vaultId, null, "b.md");
    // The process stopped before either timer ran: only the marks are left.
    await pool.query(
      `INSERT INTO index_pending (doc_id, vault_id, queued_at, reason) VALUES
         ($1, $3, clock_timestamp() - make_interval(secs => $4), 'edit'),
         ($2, $3, clock_timestamp(), 'edit')`,
      [docId, young, vaultId, INDEX_EDIT_GRACE_MS / 1000 + 5],
    );
    expect(await hasPendingIndex(vaultId)).toBe(true);
    expect(await catchUpIndex(vaultId, pool, { throttleMs: 0 })).toBe(1);
    expect((await rows(vaultId)).map((r) => r.doc_id)).toEqual([young]);
    const { rows: ni } = await pool.query("SELECT doc_id FROM note_index WHERE vault_id = $1", [vaultId]);
    expect(ni.map((r) => r.doc_id)).toEqual([docId]);
  });

  it("an edit never turns a note waiting for a key into one that waits a minute", async () => {
    const { vaultId, docId } = await vaultWithNote(true);
    await pool.query("INSERT INTO index_pending (doc_id, vault_id, queued_at, reason) VALUES ($1, $2, clock_timestamp(), 'queued')", [docId, vaultId]);
    scheduleIndex(docId, 60_000);
    await flushIndexMarks();
    expect(await rows(vaultId)).toEqual([{ doc_id: docId, reason: "queued" }]);
    expect(await hasPendingIndex(vaultId)).toBe(true);
    await flushIndexQueue();
  });

  for (const keyed of [false, true]) {
    it(`after a restart, the marks the old process left are indexed once (${keyed ? "keyed" : "plain"} vault)`, async () => {
      const { vaultId, docId, key } = await vaultWithNote(keyed);
      const other = await seedNote(vaultId, null, "b.md");
      await appendUpdate(other, update("second note"), pool, 1000, keyed ? { vaultId, key, generation: 1 } : undefined);
      // The old process scheduled both, then stopped before either timer ran.
      await pool.query(
        `INSERT INTO index_pending (doc_id, vault_id, queued_at, reason)
         SELECT unnest($1::text[]), $2, clock_timestamp() - interval '5 seconds', 'edit'`,
        [[docId, other], vaultId],
      );
      // A mark this process writes belongs to its own timer: left alone.
      const mine = await seedNote(vaultId, null, "c.md");
      await pool.query(
        "INSERT INTO index_pending (doc_id, vault_id, queued_at, reason) VALUES ($1, $2, clock_timestamp() + interval '1 second', 'edit')",
        [mine, vaultId],
      );
      // Marks over a second old (on the database's clock) are the old process's.
      expect(await indexOrphanedMarks(1000, pool, { batch: 1 })).toBe(2);
      expect((await rows(vaultId)).map((r) => r.doc_id)).toEqual([mine]);
      const { rows: hits } = await pool.query("SELECT doc_id FROM note_index WHERE vault_id = $1 ORDER BY doc_id", [vaultId]);
      expect(hits.map((r) => r.doc_id).sort()).toEqual([docId, other].sort());
    });
  }

  it("a keyed vault whose key is not held keeps the note waiting for its key", async () => {
    const { vaultId, docId } = await vaultWithNote(true);
    vaultKeyCache.clear();
    await pool.query(
      "INSERT INTO index_pending (doc_id, vault_id, queued_at, reason) VALUES ($1, $2, clock_timestamp() - interval '5 seconds', 'edit')",
      [docId, vaultId],
    );
    expect(await indexOrphanedMarks(0, pool)).toBe(0);
    expect(await rows(vaultId)).toEqual([{ doc_id: docId, reason: "queued" }]);
  });

  it("a hundred notes scheduled together are marked by one statement", async () => {
    const { vaultId } = await vaultWithNote(false);
    const ids: string[] = [];
    for (let i = 0; i < 100; i++) ids.push(await seedNote(vaultId, null, `n-${i}.md`));
    const spy = vi.spyOn(pool, "query");
    for (const id of ids) scheduleIndex(id, 60_000);
    await flushIndexMarks();
    const marks = spy.mock.calls.filter((c) => String(c[0]).includes("'edit' FROM notes"));
    spy.mockRestore();
    expect(marks).toHaveLength(1);
    expect((await rows(vaultId)).length).toBe(100);
    await flushIndexQueue();
    expect((await rows(vaultId)).length).toBe(0);
  });

  it("a note indexed before its mark is written gets no mark", async () => {
    const { vaultId, docId } = await vaultWithNote(false);
    scheduleIndex(docId, 0);
    await flushIndexQueue();
    await flushIndexMarks();
    expect(await rows(vaultId)).toEqual([]);
  });

  it("keeps a mark for an edit that arrives while its note is being indexed", async () => {
    const { vaultId, docId } = await vaultWithNote(false);
    scheduleIndex(docId, 60_000); // edit 1
    await flushIndexMarks();
    expect(await rows(vaultId)).toEqual([{ doc_id: docId, reason: "edit" }]);
    const run = flushIndexQueue(); // edit 1's run is now in flight
    scheduleIndex(docId, 60_000); // edit 2 arrives during it
    await run;
    await flushIndexMarks();
    // Edit 2's re-index is written down, so a crash now cannot lose it.
    expect(await rows(vaultId)).toEqual([{ doc_id: docId, reason: "edit" }]);
    await flushIndexQueue();
    expect(await rows(vaultId)).toEqual([]);
  });

  it("drops the mark of a note deleted before a restart could index it", async () => {
    const { vaultId, docId } = await vaultWithNote(false);
    await pool.query(
      "INSERT INTO index_pending (doc_id, vault_id, queued_at, reason) VALUES ($1, $2, now() - interval '1 hour', 'edit')",
      [docId, vaultId],
    );
    await pool.query("UPDATE notes SET deleted_at = now() WHERE id = $1", [docId]);
    await indexOrphanedMarks(0);
    expect(await rows(vaultId)).toEqual([]);
  });
});
