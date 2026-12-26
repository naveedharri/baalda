// SPDX-License-Identifier: Apache-2.0
import { randomBytes } from "node:crypto";
import * as Y from "yjs";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pool } from "../src/db/pool.js";
import { appendUpdate, compact, loadDocState } from "../src/yjs/persistence.js";
import { applyDocPushBatch, setDocBatchRuntime, type DocApplyItem } from "../src/sync/doc-batch.js";
import { formatDocName } from "../src/sync/doc-name.js";
import { stampManyLastEdited } from "../src/versions/capture.js";
import { makeVkCheck } from "../src/crypto/vk-check.js";
import type { DocCrypto } from "../src/crypto/doc-crypto.js";
import { resetDb } from "./helpers/db.js";
import { seedNote, seedOrg, seedUser, seedVault } from "./helpers/seed.js";

/**
 * The first content of a batch of new notes goes in with ONE statement
 * (`applyNewDocs`). It must answer and store exactly what the one-by-one path
 * does, and leave every doc that is not plainly new to that path.
 */
function updateWith(text: string, edits = 1): Uint8Array {
  const doc = new Y.Doc();
  const t = doc.getText("content");
  for (let i = 0; i < edits; i++) t.insert(t.length, text);
  if (edits > 1) t.delete(0, 2);
  const u = Y.encodeStateAsUpdate(doc);
  doc.destroy();
  return u;
}
async function textOf(docId: string, crypto?: DocCrypto): Promise<string | null> {
  const state = await loadDocState(docId, pool, crypto);
  if (!state) return null;
  const doc = new Y.Doc();
  Y.applyUpdate(doc, state);
  const t = doc.getText("content").toString();
  doc.destroy();
  return t;
}
const rowsOf = async (docId: string) =>
  (await pool.query("SELECT update, update_enc FROM doc_updates WHERE doc_id = $1", [docId])).rows as Array<{
    update: Buffer | null;
    update_enc: Buffer | null;
  }>;

describe("new notes written together", () => {
  let vaultId: string;
  beforeEach(async () => {
    await resetDb();
    vaultId = await seedVault(await seedOrg("Together", `t-${Date.now()}`));
  });
  afterEach(() => {
    setDocBatchRuntime(null);
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });
  afterAll(async () => {
    await pool.end();
  });

  const fresh = async (n: number, make = (i: number) => updateWith(`note ${i}\n`, (i % 3) + 1)): Promise<DocApplyItem[]> => {
    const items: DocApplyItem[] = [];
    for (let i = 0; i < n; i++) {
      items.push({ docId: await seedNote(vaultId, null, `n${i}.md`), update: make(i), expectEmpty: true, isNew: true });
    }
    return items;
  };

  it("stores and answers the same as one by one, with one insert for all", async () => {
    const together = await fresh(12, (i) => (i === 5 ? Y.encodeStateAsUpdate(new Y.Doc()) : updateWith(`note ${i}\n`, (i % 3) + 1)));
    const alone: DocApplyItem[] = [];
    for (const [i, it] of together.entries()) {
      alone.push({ docId: await seedNote(vaultId, null, `alone ${i}.md`), update: it.update, expectEmpty: true });
    }
    const published: string[] = [];
    const written: string[] = [];
    setDocBatchRuntime({
      server: { hocuspocus: { documents: new Map() } } as never,
      hooks: { publishUpdate: (_v, d) => void published.push(d), onDocWritten: (_v, d, _u, s) => void written.push(`${d}:${s}`) },
    });
    const spy = vi.spyOn(pool, "query");
    const a = await applyDocPushBatch(vaultId, together, { userId: "u" });
    const inserts = spy.mock.calls.filter((c) => String(c[0]).includes("INSERT INTO doc_updates")).length;
    spy.mockRestore();
    expect(inserts).toBe(1);
    const said = [published.length, written.length];
    const b = await applyDocPushBatch(vaultId, alone, { userId: "u" });
    expect(a.map((r) => r.outcome)).toEqual(b.map((r) => r.outcome));
    expect(a[5].outcome).toBe("skipped");
    // Everyone is told about the same docs, in the same words.
    expect(said).toEqual([11, 11]);
    expect([published.length, written.length]).toEqual([22, 22]);
    expect(new Set(written.map((w) => w.split(":")[1])).size).toBe(1);
    for (let i = 0; i < 12; i++) {
      expect(await textOf(together[i].docId)).toBe(await textOf(alone[i].docId));
      expect(await rowsOf(together[i].docId)).toEqual(await rowsOf(alone[i].docId));
    }
  });

  it("a note that already holds text keeps it, in the log or in a snapshot", async () => {
    const items = await fresh(4);
    await appendUpdate(items[1].docId, updateWith("theirs"));
    await appendUpdate(items[2].docId, updateWith("folded"));
    await compact(items[2].docId);
    const res = await applyDocPushBatch(vaultId, items);
    expect(res.map((r) => r.outcome)).toEqual(["applied", "conflict", "conflict", "applied"]);
    expect(await textOf(items[1].docId)).toBe("theirs");
    expect(await textOf(items[2].docId)).toBe("folded");
  });

  it("a note somebody has open goes through the open document", async () => {
    const items = await fresh(3);
    const live = new Y.Doc();
    setDocBatchRuntime({
      server: { hocuspocus: { documents: new Map([[formatDocName(vaultId, items[1].docId), live]]) } } as never,
      hooks: {},
    });
    const res = await applyDocPushBatch(vaultId, items);
    expect(res.every((r) => r.outcome === "applied")).toBe(true);
    expect(live.getText("content").toString()).not.toBe("");
    expect(await rowsOf(items[1].docId)).toHaveLength(0); // the open document's own store writes it
    expect(await rowsOf(items[0].docId)).toHaveLength(1);
  });

  it("the same note twice in one batch is not doubled", async () => {
    const [one, two] = await fresh(2);
    const res = await applyDocPushBatch(vaultId, [one, two, { ...one, update: updateWith("again") }]);
    expect(res.map((r) => r.outcome)).toEqual(["applied", "applied", "conflict"]);
    expect(await rowsOf(one.docId)).toHaveLength(1);
  });

  it("two batches over the same notes at once: one writes, the other is refused", async () => {
    const items = await fresh(20);
    const [a, b] = await Promise.all([
      applyDocPushBatch(vaultId, items),
      applyDocPushBatch(vaultId, [...items].reverse().map((i) => ({ ...i, update: updateWith("other") }))),
    ]);
    for (const i of items) expect(await rowsOf(i.docId)).toHaveLength(1);
    const wins = [...a, ...b].filter((r) => r.outcome === "applied").length;
    expect(wins).toBe(20);
  });

  it("a keyed vault stores only sealed bytes, and nothing without its key", async () => {
    vi.stubEnv("BAALDA_VAULT_KEYS", "on");
    const key = randomBytes(32);
    await pool.query("UPDATE vaults SET vk_check = $2, key_generation = 1 WHERE id = $1", [vaultId, makeVkCheck(key, vaultId)]);
    const crypto: DocCrypto = { vaultId, key, generation: 1 };
    const items = await fresh(3, () => updateWith("a private plan"));
    const refused = await applyDocPushBatch(vaultId, items, { userId: "u" });
    expect(refused.every((r) => r.outcome === "error")).toBe(true);
    for (const i of items) expect(await rowsOf(i.docId)).toHaveLength(0);
    const res = await applyDocPushBatch(vaultId, items, { userId: "u", crypto });
    expect(res.every((r) => r.outcome === "applied")).toBe(true);
    for (const i of items) {
      const [row] = await rowsOf(i.docId);
      expect(row.update).toBeNull();
      expect(row.update_enc!.includes(Buffer.from("private"))).toBe(false);
      expect(await textOf(i.docId, crypto)).toBe("a private plan");
    }
  });

  it("falls back to one by one when the joint write fails", async () => {
    const items = await fresh(3);
    const real = pool.query.bind(pool);
    let failed = 0;
    vi.spyOn(pool, "query").mockImplementation(((q: string, p: unknown[]) => {
      if (String(q).includes("unnest($1::text[], $2::bytea[]")) {
        failed++;
        return Promise.reject(new Error("no"));
      }
      return real(q, p);
    }) as never);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const res = await applyDocPushBatch(vaultId, items);
    expect(failed).toBe(1);
    expect(res.every((r) => r.outcome === "applied")).toBe(true);
    for (const i of items) expect(await rowsOf(i.docId)).toHaveLength(1);
  });

  it("stamping many notes never gets in the way of a rename or delete holding some of them", async () => {
    const [a, b, c] = (await fresh(3)).map((i) => i.docId);
    const who = await seedUser(`stamps-${Date.now()}@example.com`);
    const other = await pool.connect();
    try {
      await other.query("BEGIN");
      await other.query("UPDATE notes SET updated_at = now() WHERE id = $1", [b]);
      const stamps = stampManyLastEdited([a, b, c], who, pool);
      stamps.catch(() => {});
      await new Promise((r) => setTimeout(r, 150));
      // The other one goes on to the notes around it: neither may wait on the other.
      await other.query("UPDATE notes SET updated_at = now() WHERE id = ANY($1::text[])", [[a, c]]);
      await other.query("COMMIT");
      expect([...(await stamps)].sort()).toEqual([a, b, c].sort());
    } finally {
      await other.query("ROLLBACK").catch(() => {});
      other.release();
    }
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM notes WHERE id = ANY($1) AND last_edited_at IS NOT NULL", [[a, b, c]]);
    expect(rows[0].n).toBe(3);
  });

  it("a note read while it is being compacted is never short", async () => {
    const [{ docId }] = await fresh(1);
    const doc = new Y.Doc();
    const ups: Uint8Array[] = [];
    doc.on("update", (u: Uint8Array) => ups.push(u));
    for (let i = 0; i < 40; i++) doc.getText("content").insert(0, `line ${i}\n`);
    let stored = 0;
    let stop = false;
    const reads = Promise.all(
      Array.from({ length: 4 }, async () => {
        while (!stop) {
          const atLeast = stored;
          const t = (await textOf(docId)) ?? "";
          expect(t.split("\n").length - 1).toBeGreaterThanOrEqual(atLeast);
        }
      }),
    );
    for (const u of ups) {
      await appendUpdate(docId, u, pool, 1000);
      stored++;
      if (stored % 5 === 0) await compact(docId);
    }
    stop = true;
    await reads;
    expect(await textOf(docId)).toBe(doc.getText("content").toString());
  });
});
