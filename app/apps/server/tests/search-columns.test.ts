// SPDX-License-Identifier: Apache-2.0
import { randomBytes } from "node:crypto";
import * as Y from "yjs";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pool } from "../src/db/pool.js";
import { appendUpdate } from "../src/yjs/persistence.js";
import { indexDoc, newSearchStats, purgeNoteIndex, searchNoteIndex } from "../src/index/indexer.js";
import { noteWords, queryWords, ruleScore, tokenWords } from "./helpers/search-rule.js";
import { openScoreRow, openSearchRow } from "../src/index/sealed-index.js";
import {
  buildSearchColumns,
  refreshSearchColumns,
  setColumnSegDocsForTests,
  setColumnSegTermsForTests,
} from "../src/index/search-columns.js";
import { makeVkCheck } from "../src/crypto/vk-check.js";
import { vaultKeyCache } from "../src/crypto/key-cache.js";
import type { DocCrypto } from "../src/crypto/doc-crypto.js";
import { resetDb } from "./helpers/db.js";
import { seedNote, seedOrg, seedVault } from "./helpers/seed.js";

/**
 * The column index must give exactly what scoring every candidate gives:
 * each live indexed note in the readable set scored from its own sealed row
 * by the ranking rule (helpers/search-rule.ts), stable-sorted by score over
 * Postgres doc_id order, first k.
 */

const WORDS = (
  "quarterly revenue plan planning northern region hiring engineers designer recipe lemon cake poppy seeds " +
  "forecast churn analysis roadmap launch pricing customers onboarding retention budget marketing sales " +
  "été naïve straße 東京 データ İstanbul"
).split(" ");

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s ^ (s >>> 15), 0x2c1b3c6d) + 0x9e3779b9) >>> 0;
    return (s & 0xffffff) / 0x1000000;
  };
}

function updateWith(text: string): Uint8Array {
  const d = new Y.Doc();
  d.getText("content").insert(0, text);
  const u = Y.encodeStateAsUpdate(d);
  d.destroy();
  return u;
}

const QUERIES = ["revenue plan", "plan", "an", "lemon cake poppy", "", "zzz nothing", "customers onboarding retention budget", "東京", "e", WORDS.join(" ")];

async function reference(vaultId: string, crypto: DocCrypto, query: string, k: number, readable: string[] | null) {
  const { rows } = await pool.query<{ doc_id: string; enc: Buffer | null; full: Buffer | null; title: string | null }>(
    `SELECT ni.doc_id, ni.search_score_enc AS enc, ni.search_enc AS full, ni.title
       FROM note_index ni JOIN notes n ON n.id = ni.doc_id AND n.deleted_at IS NULL
      WHERE ni.vault_id = $1 AND ($2::text[] IS NULL OR ni.doc_id = ANY($2::text[]))
        AND ($2::text[] IS NOT NULL OR n.vault_id = $1)
      ORDER BY ni.doc_id`,
    [vaultId, readable],
  );
  const q = queryWords(query);
  const scored = rows.map((r) => {
    const s = r.enc ? openScoreRow(crypto, r.doc_id, r.enc) : null;
    let words: Set<string>;
    if (s && typeof s.tokens === "string") words = tokenWords(s.tokens);
    else {
      const full = openSearchRow(crypto, r.doc_id, r.full!);
      words = full.tokens !== null ? tokenWords(full.tokens) : noteWords(r.title, full.body);
    }
    return { docId: r.doc_id, score: ruleScore(q, words) };
  });
  return scored.sort((a, b) => b.score - a.score).slice(0, k);
}

describe("column search index", () => {
  let vaultId: string;
  let crypto: DocCrypto;

  beforeEach(async () => {
    vi.stubEnv("BAALDA_VAULT_KEYS", "on");
    await resetDb();
    vaultKeyCache.clear();
    setColumnSegDocsForTests(150);
    const orgId = await seedOrg("S", `cols-${Date.now()}`);
    vaultId = await seedVault(orgId);
    const key = randomBytes(32);
    await pool.query("UPDATE vaults SET vk_check = $2, key_generation = 1 WHERE id = $1", [vaultId, makeVkCheck(key, vaultId)]);
    crypto = { vaultId, key, generation: 1 };
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vaultKeyCache.clear();
    setColumnSegDocsForTests(null);
  });
  afterAll(async () => {
    await pool.end();
  });

  async function addNote(i: number, text: string): Promise<string> {
    const id = await seedNote(vaultId, null, `n${i}.md`);
    await appendUpdate(id, updateWith(text), pool, 1000, crypto);
    return id;
  }
  async function reindex(ids: string[]) {
    const release = vaultKeyCache.acquire(vaultId, crypto.key, 1);
    try {
      for (const id of ids) await indexDoc(id);
    } finally {
      release();
    }
  }
  async function check(all: string[], scoped: string[], label: string, expectColumns = true) {
    for (const query of QUERIES) {
      for (const k of [1, 7, 40]) {
        const st = newSearchStats();
        const whole = await searchNoteIndex({ vaultId, query, k, readableDocIds: [], includeFiles: false, vaultWideReader: true, everyLiveDoc: true, crypto, stats: st });
        if (expectColumns) expect(st.columnSegments ?? 0, label).toBeGreaterThan(0);
        const want = await reference(vaultId, crypto, query, k, null);
        expect(whole.map((h) => [h.docId, h.score]), `${label} whole "${query}" k=${k}`).toEqual(want.map((h) => [h.docId, h.score]));
        const part = await searchNoteIndex({ vaultId, query, k, readableDocIds: scoped, includeFiles: false, crypto });
        const wantPart = await reference(vaultId, crypto, query, k, scoped);
        expect(part.map((h) => [h.docId, h.score]), `${label} scoped "${query}" k=${k}`).toEqual(wantPart.map((h) => [h.docId, h.score]));
      }
    }
  }

  it("a query found in almost every word gives the same answer and lets other work run", async () => {
    setColumnSegTermsForTests(20_000);
    try {
      const ids: string[] = [];
      for (let i = 0; i < 24; i++) {
        ids.push(await addNote(i, Array.from({ length: 12_000 }, (_, w) => `${(i * 12_000 + w).toString(36)}qwertyuiopasdfghjklzxcvbnm0123456789`).join(" ")));
      }
      await reindex(ids);
      await buildSearchColumns(crypto);
      const query = "a b c d e f g h i j k l m n o p q r s t u v w x y z 0 1 2 3 4 5 6 7 8 9";
      let longest = 0;
      let last = performance.now();
      const timer = setInterval(() => {
        longest = Math.max(longest, performance.now() - last);
        last = performance.now();
      }, 1);
      const st = newSearchStats();
      const got = await searchNoteIndex({ vaultId, query, k: 10, readableDocIds: [], includeFiles: false, vaultWideReader: true, everyLiveDoc: true, crypto, stats: st });
      longest = Math.max(longest, performance.now() - last);
      clearInterval(timer);
      expect(st.columnSegments ?? 0).toBeGreaterThan(5);
      const want = await reference(vaultId, crypto, query, 10, null);
      expect(got.map((h) => [h.docId, h.score])).toEqual(want.map((h) => [h.docId, h.score]));
      expect(longest).toBeLessThan(300);
    } finally {
      setColumnSegTermsForTests(null);
    }
  }, 120_000);

  for (const seed of [3, 19, 71]) {
    it(`equals scoring every note through edits, deletes, add-ons and odd rows (seed ${seed})`, async () => {
      const r = rng(seed);
      const texts = Array.from({ length: 30 }, () =>
        Array.from({ length: 4 + Math.floor(r() * 12) }, () => WORDS[Math.floor(r() * WORDS.length)]).join(r() < 0.2 ? ", " : " "),
      );
      const ids: string[] = [];
      for (let i = 0; i < 520; i++) ids.push(await addNote(i, texts[Math.floor(r() * texts.length)]));
      await reindex(ids);
      expect(await buildSearchColumns(crypto)).toBe(4);
      const scopedOf = (xs: string[]) => xs.filter(() => r() < 0.45);
      await check(ids, scopedOf(ids), "fresh build");

      // Edits after the build (scored from their rows), deletes, new notes,
      // a restored note, and rows with no score blob.
      const edited = ids.filter(() => r() < 0.05);
      for (const id of edited) await appendUpdate(id, updateWith(" " + WORDS[Math.floor(r() * WORDS.length)]), pool, 1000, crypto);
      await reindex(edited);
      const gone = ids.filter(() => r() < 0.04);
      for (const id of gone) await pool.query("UPDATE notes SET deleted_at = now() WHERE id = $1", [id]);
      await pool.query("UPDATE notes SET deleted_at = NULL WHERE id = $1", [gone[0]]);
      const fresh: string[] = [];
      for (let i = 0; i < 30; i++) fresh.push(await addNote(1000 + i, texts[Math.floor(r() * texts.length)]));
      await reindex(fresh);
      const noBlob = ids.filter(() => r() < 0.02);
      await pool.query("UPDATE note_index SET search_score_enc = NULL WHERE doc_id = ANY($1::text[])", [noBlob]);
      const all = [...ids, ...fresh];
      await check(all, scopedOf(all), "after changes");

      // An add-on segment for the changes, then the same answers.
      expect(await refreshSearchColumns(crypto, pool, { force: true })).toBe("delta");
      await check(all, scopedOf(all), "after add-on");

      // Half the notes of the vault deleted: segments lose more than their
      // spare and the search widens.
      for (const id of all.filter(() => r() < 0.5)) await pool.query("UPDATE notes SET deleted_at = now() WHERE id = $1", [id]);
      await check(all, scopedOf(all), "half deleted");

      // A full rebuild over all of it.
      await buildSearchColumns(crypto);
      await check(all, scopedOf(all), "rebuilt");
    }, 300_000);
  }

  it("purged notes leave the index: same answers, and a big delete leads to a rebuild", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 400; i++) ids.push(await addNote(i, WORDS.slice(i % 9, (i % 9) + 4).join(" ")));
    await reindex(ids);
    await buildSearchColumns(crypto);
    const gone = ids.filter((_, i) => i % 5 < 2); // 40 %
    await pool.query("UPDATE notes SET deleted_at = now() WHERE id = ANY($1::text[])", [gone]);
    await purgeNoteIndex(gone);
    const left = async () =>
      (await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM search_col_docs WHERE vault_id = $1 AND kind = 'note'", [vaultId])).rows[0].n;
    expect(await left()).toBe(ids.length - gone.length);
    await check(ids, ids.filter((_, i) => i % 3 === 0), "after purge");
    // More than a quarter of the entries are dead now: the next look rebuilds.
    expect(await refreshSearchColumns(crypto, pool)).toBe("built");
    expect(await left()).toBe(ids.length - gone.length);
    await check(ids, ids.filter((_, i) => i % 3 === 0), "rebuilt after purge");
  }, 120_000);

  it("widens when the best entries of a segment are gone", async () => {
    setColumnSegDocsForTests(1000);
    const ids: string[] = [];
    for (let i = 0; i < 400; i++) ids.push(await addNote(i, i < 120 ? `plan plan revenue ${i % 3 === 0 ? "plan" : ""}` : `budget ${WORDS[i % WORDS.length]}`));
    await reindex(ids);
    await buildSearchColumns(crypto);
    // The 90 best matches go: the one segment's kept candidates are mostly gone.
    for (const id of ids.slice(0, 90)) await pool.query("UPDATE notes SET deleted_at = now() WHERE id = $1", [id]);
    for (const k of [10, 40]) {
      const st = newSearchStats();
      const got = await searchNoteIndex({ vaultId, query: "plan revenue", k, readableDocIds: [], includeFiles: false, vaultWideReader: true, everyLiveDoc: true, crypto, stats: st });
      const want = await reference(vaultId, crypto, "plan revenue", k, null);
      expect(got.map((h) => [h.docId, h.score])).toEqual(want.map((h) => [h.docId, h.score]));
      expect(st.columnSegments).toBe(1);
    }
  }, 120_000);

  it("a damaged part falls back to scoring rows, with the same answers", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 320; i++) ids.push(await addNote(i, WORDS.slice(i % 7, (i % 7) + 5).join(" ")));
    await reindex(ids);
    await buildSearchColumns(crypto);
    await pool.query("UPDATE search_col_parts SET body_enc = $2 WHERE vault_id = $1", [vaultId, randomBytes(80)]);
    await check(ids, ids.slice(0, 100), "damaged", false);
  }, 120_000);

  it("refresh: small vaults are left alone, a new key generation rebuilds, quiet vaults stay", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 50; i++) ids.push(await addNote(i, "plan " + i));
    await reindex(ids);
    expect(await refreshSearchColumns(crypto)).toBe("small");
    for (let i = 50; i < 320; i++) ids.push(await addNote(i, "plan " + i));
    await reindex(ids.slice(50));
    expect(await refreshSearchColumns(crypto)).toBe("built");
    expect(await refreshSearchColumns(crypto)).toBe("fresh");
    // A few changes wait; many make an add-on.
    await reindex(ids.slice(0, 3));
    expect(await refreshSearchColumns(crypto)).toBe("fresh");
    await reindex(ids.slice(0, 80));
    expect(await refreshSearchColumns(crypto)).toBe("delta");
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM search_pages WHERE vault_id = $1 AND kind = 'note'", [vaultId]);
    expect(rows[0].n).toBe(0);
    // Only posting blocks are stored, named by number.
    const { rows: names } = await pool.query<{ part: string }>("SELECT DISTINCT part FROM search_col_parts WHERE vault_id = $1", [vaultId]);
    expect(names.length).toBeGreaterThan(0);
    for (const { part } of names) expect(part).toMatch(/^p\d+$/);
  }, 120_000);
});
