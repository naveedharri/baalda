// SPDX-License-Identifier: Apache-2.0
import { randomBytes } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pool } from "../src/db/pool.js";
import { searchNoteIndex } from "../src/index/indexer.js";
import { embed } from "../src/index/embedder.js";
import { searchTokenSet } from "../src/index/search-tokens.js";
import { fileWords, noteWords, queryWords, ruleScore, tokenWords } from "./helpers/search-rule.js";
import { openBlobScoreRow, openBlobTextRow, sealBlobScoreRow, sealBlobTextRow } from "../src/index/sealed-index.js";
import { buildSearchColumns, refreshSearchColumns, setColumnSegDocsForTests, setColumnSegTermsForTests } from "../src/index/search-columns.js";
import { makeVkCheck } from "../src/crypto/vk-check.js";
import { vaultKeyCache } from "../src/crypto/key-cache.js";
import type { DocCrypto } from "../src/crypto/doc-crypto.js";
import { resetDb } from "./helpers/db.js";
import { seedBlob, seedFile, seedOrg, seedVault } from "./helpers/seed.js";

/**
 * File search through the column index must equal the ranking rule
 * (helpers/search-rule.ts) with no cap: every file the reader may see, its
 * words being its upload path's and its text's, stable-sorted by score over
 * blob_id order.
 */

const WORDS = (
  "quarterly revenue plan planning northern region hiring engineers designer recipe lemon cake poppy seeds " +
  "forecast churn analysis roadmap launch pricing customers onboarding retention budget marketing sales report"
).split(" ");
const QUERIES = ["revenue plan", "plan", "report", "q3", "données", "été", "e\u0301te\u0301", "izmir", "i̇zmir", "straße", "lemon cake", "", "zzz", "xlsx", WORDS.join(" ")];

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s ^ (s >>> 15), 0x2c1b3c6d) + 0x9e3779b9) >>> 0;
    return (s & 0xffffff) / 0x1000000;
  };
}

describe("file search through the column index", () => {
  let vaultId: string;
  let orgId: string;
  let crypto: DocCrypto;

  beforeEach(async () => {
    vi.stubEnv("BAALDA_VAULT_KEYS", "on");
    await resetDb();
    vaultKeyCache.clear();
    setColumnSegDocsForTests(150);
    orgId = await seedOrg("F", `colf-${Date.now()}`);
    vaultId = await seedVault(orgId);
    const key = randomBytes(32);
    await pool.query("UPDATE vaults SET vk_check = $2, key_generation = 1 WHERE id = $1", [vaultId, makeVkCheck(key, vaultId)]);
    crypto = { vaultId, key, generation: 1 };
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vaultKeyCache.clear();
    setColumnSegDocsForTests(null);
    setColumnSegTermsForTests(null);
  });
  afterAll(async () => {
    await pool.end();
  });

  /** Write a file's text rows: `mode` "score" (score + full), "full" (full only), "legacy" (full, no word set). */
  async function putText(blobId: string, docId: string | null, body: string, mode: "score" | "full" | "legacy") {
    const vector = embed(body);
    const tokens = mode === "legacy" ? null : searchTokenSet(body);
    await pool.query(
      `INSERT INTO blob_text (blob_id, vault_id, doc_id, chars, content, source, search_enc, search_score_enc, updated_at)
       VALUES ($1, $2, $3, $4, '', 'client', $5, $6, clock_timestamp())
       ON CONFLICT (blob_id) DO UPDATE SET search_enc = EXCLUDED.search_enc, search_score_enc = EXCLUDED.search_score_enc,
         chars = EXCLUDED.chars, updated_at = clock_timestamp()`,
      [blobId, vaultId, docId, body.length, sealBlobTextRow(crypto, blobId, { body, vector, tokens }),
       mode === "score" ? sealBlobScoreRow(crypto, blobId, { vector, tokens }) : null],
    );
  }

  async function addFile(r: () => number, i: number, text: string, opts: { drop?: boolean } = {}) {
    const roll0 = r();
    // Non-ASCII paths, composed and decomposed ("e" + accent), and a letter whose lower case is two characters.
    const rel = opts.drop
      ? `attachments/drop ${i}.pdf`
      : roll0 < 0.06
        ? `Données/été ${i} Straße.pdf`
        : roll0 < 0.12
          ? `Donne\u0301es/e\u0301te\u0301 ${i} İzmir.pdf`
          : `docs/q3 report ${i}.xlsx`;
    const fileId = opts.drop ? null : await seedFile(vaultId, null, rel);
    const blobId = await seedBlob(vaultId, orgId, rel, { docId: fileId });
    const roll = r();
    await putText(blobId, fileId, text, roll < 0.04 ? "legacy" : roll < 0.08 ? "full" : "score");
    return { blobId, fileId };
  }

  async function reference(query: string, k: number, docIds: string[] | null, wide: boolean) {
    const { rows } = await pool.query<{ blob_id: string; enc: Buffer | null; full: Buffer | null; rel_path: string | null }>(
      `SELECT bt.blob_id, bt.search_score_enc AS enc, bt.search_enc AS full, b.rel_path
         FROM blob_text bt
         JOIN blobs b ON b.id = bt.blob_id AND b.status = 'ready'
         LEFT JOIN files f ON f.id = b.doc_id AND f.vault_id = b.vault_id
        WHERE bt.vault_id = $1
          AND ((b.doc_id IS NOT NULL AND (CASE WHEN $2::text[] IS NULL
                 THEN (f.id IS NOT NULL OR EXISTS (SELECT 1 FROM notes nx WHERE nx.id = b.doc_id AND nx.vault_id = $1 AND nx.deleted_at IS NULL))
                 ELSE b.doc_id = ANY($2::text[]) END))
               OR (b.doc_id IS NULL AND $3::boolean))
        ORDER BY bt.blob_id`,
      [vaultId, docIds, wide],
    );
    const q = queryWords(query);
    const scored = rows.map((row) => {
      let s = null;
      try {
        s = row.enc ? openBlobScoreRow(crypto, row.blob_id, row.enc) : null;
      } catch {
        s = null;
      }
      let text: Set<string>;
      if (s && typeof s.tokens === "string") text = tokenWords(s.tokens);
      else {
        const full = openBlobTextRow(crypto, row.blob_id, row.full!);
        text = full.tokens !== null ? tokenWords(full.tokens) : noteWords(null, full.body);
      }
      return { blobId: row.blob_id, score: ruleScore(q, fileWords(row.rel_path ?? "", text)) };
    });
    return scored.sort((a, b) => b.score - a.score).slice(0, k).map((h) => [h.blobId, h.score]);
  }

  async function check(fileIds: string[], label: string) {
    const scoped = fileIds.filter((_, i) => i % 3 !== 0);
    for (const query of QUERIES) {
      for (const k of [1, 9, 30]) {
        const whole = await searchNoteIndex({ vaultId, query, k, readableDocIds: [], vaultWideReader: true, everyLiveDoc: true, crypto });
        expect(whole.map((h) => [h.blobId, h.score]), `${label} whole "${query}" k=${k}`).toEqual(await reference(query, k, null, true));
        const part = await searchNoteIndex({ vaultId, query, k, readableDocIds: scoped, vaultWideReader: false, crypto });
        expect(part.map((h) => [h.blobId, h.score]), `${label} scoped "${query}" k=${k}`).toEqual(await reference(query, k, scoped, false));
      }
    }
  }

  for (const seed of [5, 23, 61]) {
    it(`equals the row rule with no cap, through edits, removals and add-ons (seed ${seed})`, async () => {
      const r = rng(seed);
      const texts = Array.from({ length: 25 }, () => Array.from({ length: 3 + Math.floor(r() * 10) }, () => WORDS[Math.floor(r() * WORDS.length)]).join(" "));
      const made: Array<{ blobId: string; fileId: string | null }> = [];
      for (let i = 0; i < 360; i++) made.push(await addFile(r, i, texts[Math.floor(r() * texts.length)]));
      for (let i = 0; i < 30; i++) made.push(await addFile(r, 1000 + i, texts[Math.floor(r() * texts.length)], { drop: true }));
      const fileIds = made.flatMap((m) => (m.fileId ? [m.fileId] : []));
      expect(await buildSearchColumns(crypto, pool, "file")).toBeGreaterThan(1);
      await check(fileIds, "fresh");

      // After the build: edited texts, a file row removed, a blob not ready, new files.
      for (const m of made.filter(() => r() < 0.05)) await putText(m.blobId, m.fileId, texts[Math.floor(r() * texts.length)] + " churn", "score");
      for (const m of made.filter((x) => x.fileId && r() < 0.03)) await pool.query("DELETE FROM files WHERE id = $1", [m.fileId]);
      for (const m of made.filter(() => r() < 0.02)) await pool.query("UPDATE blobs SET status = 'pending' WHERE id = $1", [m.blobId]);
      for (let i = 0; i < 20; i++) {
        const m = await addFile(r, 2000 + i, texts[Math.floor(r() * texts.length)]);
        made.push(m);
        if (m.fileId) fileIds.push(m.fileId);
      }
      await check(fileIds, "changed");
      expect(await refreshSearchColumns(crypto, pool, { kind: "file", force: true })).toBe("delta");
      await check(fileIds, "add-on");
    }, 300_000);
  }

  it("a deleted file's text leaves the index at the next look, and a big delete leads to a rebuild", async () => {
    const r = rng(41);
    const made: Array<{ blobId: string; fileId: string | null }> = [];
    for (let i = 0; i < 300; i++) made.push(await addFile(r, i, WORDS.slice(i % 8, (i % 8) + 4).join(" ")));
    await buildSearchColumns(crypto, pool, "file");
    const left = async () =>
      (await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM search_col_docs WHERE vault_id = $1 AND kind = 'file'", [vaultId])).rows[0].n;
    expect(await left()).toBe(300);
    const gone = made.filter((_, i) => i % 5 < 2); // 40 %
    await pool.query("DELETE FROM blob_text WHERE blob_id = ANY($1::text[])", [gone.map((m) => m.blobId)]);
    expect(await refreshSearchColumns(crypto, pool, { kind: "file" })).toBe("built");
    expect(await left()).toBe(300 - gone.length);
    await check(made.flatMap((m) => (m.fileId ? [m.fileId] : [])), "after delete");
  }, 120_000);

  it("closes a segment on its word budget, keeps results equal, and does not rebuild for the build's own segments", async () => {
    // Entries per segment are not the limit here: words are.
    setColumnSegDocsForTests(null);
    setColumnSegTermsForTests(60);
    const r = rng(77);
    const made: Array<{ blobId: string; fileId: string | null }> = [];
    for (let i = 0; i < 320; i++) {
      // Long texts: shared words plus words of their own, as a long PDF has.
      const own = Array.from({ length: 6 + Math.floor(r() * 20) }, (_, j) => `w${i}x${j}`);
      const shared = Array.from({ length: 4 + Math.floor(r() * 8) }, () => WORDS[Math.floor(r() * WORDS.length)]);
      made.push(await addFile(r, i, [...shared, ...own].join(" ")));
    }
    const fileIds = made.flatMap((m) => (m.fileId ? [m.fileId] : []));
    const segs = await buildSearchColumns(crypto, pool, "file");
    expect(segs).toBeGreaterThanOrEqual(96);
    await check(fileIds, "word budget");

    // Nothing changed: the build's own segments are no reason to rebuild.
    expect(await refreshSearchColumns(crypto, pool, { kind: "file" })).toBe("fresh");

    // An add-on of long texts splits on the same budget and stays equal.
    for (let i = 0; i < 12; i++) {
      const own = Array.from({ length: 30 }, (_, j) => `n${i}y${j}`);
      const m = await addFile(r, 3000 + i, ["plan", ...own].join(" "));
      made.push(m);
      if (m.fileId) fileIds.push(m.fileId);
    }
    expect(await refreshSearchColumns(crypto, pool, { kind: "file", force: true })).toBe("delta");
    const { rows } = await pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM search_col_segments WHERE vault_id = $1 AND kind = 'file' AND seg_no >= $2",
      [vaultId, segs],
    );
    expect(rows[0].n).toBeGreaterThan(1);
    await check(fileIds, "word budget add-on");
  }, 300_000);

  it("finds files past the old 2,000-file window", async () => {
    setColumnSegDocsForTests(null);
    const r = rng(9);
    let last = "";
    let lastBlob = "";
    for (let i = 0; i < 2100; i++) {
      const fileId = await seedFile(vaultId, null, `f/${i}.txt`);
      const blobId = await seedBlob(vaultId, orgId, `f/${i}.txt`, { docId: fileId });
      await putText(blobId, fileId, `budget ${WORDS[Math.floor(r() * WORDS.length)]}`, "score");
      if (blobId > lastBlob) {
        lastBlob = blobId;
        last = fileId;
      }
    }
    // The file with the largest blob id gets the one rare word.
    await putText(lastBlob, last, "budget zebracorn", "score");
    await buildSearchColumns(crypto, pool, "file");
    const hits = await searchNoteIndex({ vaultId, query: "zebracorn", k: 3, readableDocIds: [], vaultWideReader: true, everyLiveDoc: true, crypto });
    expect(hits[0]?.blobId).toBe(lastBlob);
  }, 300_000);
});
