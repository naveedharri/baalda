// SPDX-License-Identifier: Apache-2.0
import { randomBytes } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { pool } from "../src/db/pool.js";
import { searchNoteIndex } from "../src/index/indexer.js";
import { encodeSegment } from "../src/index/search-columns.js";
import { resetDb } from "./helpers/db.js";
import { seedBlob, seedFile, seedNote, seedOrg, seedVault } from "./helpers/seed.js";

describe("search over very long rows", () => {
  beforeEach(resetDb);
  afterAll(() => pool.end());

  it("reads long rows one at a time and finds the same things", async () => {
    const org = await seedOrg("Long", "long-rows");
    const vault = await seedVault(org);
    const ids: string[] = [];
    for (let i = 0; i < 12; i++) {
      const id = await seedNote(vault, null, `n${i}.md`);
      ids.push(id);
      const long = i % 2 === 0;
      const body = `${i % 3 === 0 ? "walnut" : "pine"} ${long ? "filler ".repeat(20_000) : "short"}`;
      await pool.query(
        "INSERT INTO note_index (doc_id, vault_id, title, content, vector, search_tokens) VALUES ($1, $2, $3, $4, '[]', NULL)",
        [id, vault, `n${i}`, body],
      );
      const rel = `f${i}.pdf`;
      const file = await seedFile(vault, null, rel);
      ids.push(file);
      await pool.query(
        "INSERT INTO blob_text (blob_id, vault_id, doc_id, chars, content, vector, source, search_tokens) VALUES ($1, $2, $3, $4, $5, '[]', 'client', NULL)",
        [await seedBlob(vault, org, rel, { docId: file }), vault, file, body.length, body],
      );
    }
    let biggest = 0;
    const db = {
      query: async (...a: unknown[]) => {
        const res = await (pool.query as (...x: unknown[]) => Promise<{ rows: unknown[] }>).apply(pool, a);
        biggest = Math.max(biggest, JSON.stringify(res.rows).length);
        return res;
      },
    };
    const hits = await searchNoteIndex({
      vaultId: vault, query: "walnut", k: 50, readableDocIds: ids, vaultWideReader: true, db: db as never,
    } as Parameters<typeof searchNoteIndex>[0]);
    const found = hits.filter((h) => h.score > 0);
    expect(found.filter((h) => h.kind === "note").map((h) => h.relPath).sort()).toEqual(["n0.md", "n3.md", "n6.md", "n9.md"]);
    expect(found.filter((h) => h.kind === "file").map((h) => h.relPath).sort()).toEqual(["f0.pdf", "f3.pdf", "f6.pdf", "f9.pdf"]);
    expect(biggest).toBeLessThan(200_000);
  });

  it("lets other work run while a segment with very many words is built", async () => {
    const terms = Array.from({ length: 300_000 }, (_, i) => `w${i.toString(36)}`);
    let last = performance.now();
    let gap = 0;
    const t = setInterval(() => {
      gap = Math.max(gap, performance.now() - last);
      last = performance.now();
    }, 1);
    const from = performance.now();
    const seg = await encodeSegment([{ docId: "a", stamp: "s", terms, n: terms.length }], randomBytes(32));
    const took = performance.now() - from;
    gap = Math.max(gap, performance.now() - last);
    clearInterval(t);
    expect(seg.blocks.length).toBeGreaterThan(0);
    expect(gap).toBeLessThan(took / 2);
  });
});
