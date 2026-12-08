// SPDX-License-Identifier: Apache-2.0
import { randomBytes } from "node:crypto";
import * as Y from "yjs";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pool } from "../src/db/pool.js";
import { appendUpdate } from "../src/yjs/persistence.js";
import { indexDoc, searchNoteIndex, TopK } from "../src/index/indexer.js";
import { cosineSimilarity, embed, tokenize } from "../src/index/embedder.js";
import { keywordMatchCount } from "../src/index/search-tokens.js";
import { openScoreRow } from "../src/index/sealed-index.js";
import { buildSearchPages, PAGE_ROWS, resetSearchPageChecks } from "../src/index/search-pages.js";
import { makeVkCheck } from "../src/crypto/vk-check.js";
import { vaultKeyCache } from "../src/crypto/key-cache.js";
import type { DocCrypto } from "../src/crypto/doc-crypto.js";
import { resetDb } from "./helpers/db.js";
import { seedNote, seedOrg, seedVault } from "./helpers/seed.js";

/**
 * Search walks pages one at a time and keeps only each query's best k. The
 * plain definition it must equal: every live indexed candidate scored from its
 * own sealed score row, `cos(embed(q), v) + 0.1 * matched / |q tokens|`,
 * stable-sorted by score over the database's doc_id order, first k.
 */

const WORDS = (
  "quarterly revenue plan planning northern region hiring engineers designer recipe lemon cake poppy seeds " +
  "forecast churn analysis roadmap launch pricing customers onboarding retention budget marketing sales"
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

const QUERIES = ["revenue plan", "plan", "lemon cake poppy", "", "zzz nothing", "customers onboarding retention budget"];

async function reference(vaultId: string, crypto: DocCrypto, query: string, k: number, readable: string[] | null) {
  const { rows } = await pool.query<{ doc_id: string; enc: Buffer }>(
    `SELECT ni.doc_id, ni.search_score_enc AS enc
       FROM note_index ni JOIN notes n ON n.id = ni.doc_id AND n.deleted_at IS NULL
      WHERE ni.vault_id = $1 AND ($2::text[] IS NULL OR ni.doc_id = ANY($2::text[]))
      ORDER BY ni.doc_id`,
    [vaultId, readable],
  );
  const text = query.slice(0, 1000);
  const qVec = embed(text);
  const qTokens = Array.from(new Set(tokenize(text))).slice(0, 64);
  const scored = rows.map((r) => {
    const s = openScoreRow(crypto, r.doc_id, r.enc);
    const matched = qTokens.length > 0 ? keywordMatchCount(qTokens, s.tokens!) : 0;
    return { docId: r.doc_id, score: cosineSimilarity(qVec, s.vector!) + (qTokens.length > 0 ? 0.1 * (matched / qTokens.length) : 0) };
  });
  return scored.sort((a, b) => b.score - a.score).slice(0, k);
}

describe("streamed search", () => {
  let vaultId: string;
  let crypto: DocCrypto;

  beforeEach(async () => {
    vi.stubEnv("BAALDA_VAULT_KEYS", "on");
    await resetDb();
    vaultKeyCache.clear();
    resetSearchPageChecks();
    const orgId = await seedOrg("S", `stream-${Date.now()}`);
    vaultId = await seedVault(orgId);
    const key = randomBytes(32);
    await pool.query("UPDATE vaults SET vk_check = $2, key_generation = 1 WHERE id = $1", [vaultId, makeVkCheck(key, vaultId)]);
    crypto = { vaultId, key, generation: 1 };
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vaultKeyCache.clear();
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

  for (const seed of [2, 11, 47]) {
    it(`equals the plain definition across pages, stale rows, ties and a bad page (seed ${seed})`, async () => {
      const r = rng(seed);
      const ids: string[] = [];
      // Few distinct texts: many exact ties.
      const texts = Array.from({ length: 40 }, () => Array.from({ length: 6 + Math.floor(r() * 10) }, () => WORDS[Math.floor(r() * WORDS.length)]).join(" "));
      const n = PAGE_ROWS * 2 + 300;
      for (let i = 0; i < n; i++) ids.push(await addNote(i, texts[Math.floor(r() * texts.length)]));
      await reindex(ids);
      expect(await buildSearchPages(crypto, "note")).toBe(3);

      // After the pages: edits (stale page rows), deletes, new unpaged notes.
      const edited = ids.filter(() => r() < 0.03);
      for (const id of edited) await appendUpdate(id, updateWith(" " + WORDS[Math.floor(r() * WORDS.length)]), pool, 1000, crypto);
      await reindex(edited);
      for (const id of ids.filter(() => r() < 0.02)) await pool.query("UPDATE notes SET deleted_at = now() WHERE id = $1", [id]);
      const fresh: string[] = [];
      for (let i = 0; i < 25; i++) fresh.push(await addNote(n + i, texts[Math.floor(r() * texts.length)]));
      await reindex(fresh);
      const all = [...ids, ...fresh];
      const scoped = all.filter(() => r() < 0.4);

      const check = async () => {
        for (const query of QUERIES) {
          for (const k of [1, 10, 50]) {
            const whole = await searchNoteIndex({ vaultId, query, k, readableDocIds: all, includeFiles: false, vaultWideReader: true, everyLiveDoc: true, crypto });
            const want = await reference(vaultId, crypto, query, k, null);
            expect(whole.map((h) => [h.docId, h.score])).toEqual(want.map((h) => [h.docId, h.score]));
            const part = await searchNoteIndex({ vaultId, query, k, readableDocIds: scoped, includeFiles: false, crypto });
            const wantPart = await reference(vaultId, crypto, query, k, scoped);
            expect(part.map((h) => [h.docId, h.score])).toEqual(wantPart.map((h) => [h.docId, h.score]));
          }
        }
      };
      await check();
      // A page that does not open: its rows are scored from their own rows.
      await pool.query("UPDATE search_pages SET page_enc = $3 WHERE vault_id = $1 AND page_no = $2", [vaultId, 1, randomBytes(64)]);
      await check();
    }, 120_000);
  }

  it("TopK is the first k of a stable descending sort", () => {
    const r = rng(5);
    for (let t = 0; t < 300; t++) {
      const k = Math.floor(r() * 12);
      const xs = Array.from({ length: Math.floor(r() * 60) }, (_, pos) => ({ docId: "d" + pos, score: Math.floor(r() * 6) / 3, pos }));
      const top = new TopK(k);
      for (const x of [...xs].sort(() => r() - 0.5)) top.offer(x.docId, x.score, x.pos);
      const want = [...xs].sort((a, b) => b.score - a.score).slice(0, k);
      expect(top.list().map((x) => x.docId)).toEqual(want.map((x) => x.docId));
    }
  });
});
