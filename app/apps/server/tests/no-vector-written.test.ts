// SPDX-License-Identifier: Apache-2.0
//
// Search ranks by the words (index/search-score.ts) and stopped reading the
// 256-number vectors on 2026-12-09. Since 2026-12-10 they are no longer worked
// out or stored either: a new or re-indexed row carries an empty list. Pinned
// here: the row holds no vector, and a search answers exactly what it answers
// for the same rows carrying the old vectors.
import { randomBytes } from "node:crypto";
import * as Y from "yjs";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pool } from "../src/db/pool.js";
import { appendUpdate } from "../src/yjs/persistence.js";
import { indexDoc, searchNoteIndex } from "../src/index/indexer.js";
import { embed } from "../src/index/embedder.js";
import { backfillVault } from "../src/crypto/backfill.js";
import { makeVkCheck } from "../src/crypto/vk-check.js";
import { openScoreRow, openSearchRow, sealScoreRow, sealSearchRow } from "../src/index/sealed-index.js";
import { vaultKeyCache } from "../src/crypto/key-cache.js";
import type { DocCrypto } from "../src/crypto/doc-crypto.js";
import { resetDb } from "./helpers/db.js";
import { seedNote, seedOrg, seedVault } from "./helpers/seed.js";

const WORDS = ["revenue", "plan", "hiring", "lemon", "cake", "forecast", "churn", "region", "designer", "budget", "launch", "notes"];
const QUERIES = ["revenue plan", "lemon", "hiring designer budget", "plan", "zzz", "fore"];

/** Deterministic notes: a few words each, drawn by a small seeded generator. */
function corpusOf(seed: number, n: number): Record<string, string> {
  let s = seed >>> 0;
  const next = () => (s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32;
  const out: Record<string, string> = {};
  for (let i = 0; i < n; i++) {
    const len = 3 + Math.floor(next() * 12);
    out[`n${i}.md`] = Array.from({ length: len }, () => WORDS[Math.floor(next() * WORDS.length)]).join(" ");
  }
  return out;
}

function updateWith(text: string): Uint8Array {
  const d = new Y.Doc();
  d.getText("content").insert(0, text);
  const u = Y.encodeStateAsUpdate(d);
  d.destroy();
  return u;
}

async function seedCorpus(seed: number, keyed: boolean) {
  const orgId = await seedOrg(`NV${seed}${keyed}`, `nv-${seed}-${keyed}-${Date.now()}`);
  const vaultId = await seedVault(orgId);
  const key = randomBytes(32);
  let crypto: DocCrypto | undefined;
  if (keyed) {
    await pool.query("UPDATE vaults SET vk_check = $2, key_generation = 1 WHERE id = $1", [vaultId, makeVkCheck(key, vaultId)]);
    crypto = { vaultId, key, generation: 1 };
  }
  const texts = new Map<string, string>();
  for (const [path, text] of Object.entries(corpusOf(seed, 24))) {
    const docId = await seedNote(vaultId, null, path);
    texts.set(docId, text);
    await appendUpdate(docId, updateWith(text), pool, 1000, crypto);
  }
  return { vaultId, key, crypto, texts };
}

describe("no search vector is written any more", () => {
  beforeEach(async () => {
    vi.stubEnv("BAALDA_VAULT_KEYS", "on");
    await resetDb();
    vaultKeyCache.clear();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vaultKeyCache.clear();
  });
  afterAll(async () => {
    await pool.end();
  });

  for (const seed of [1, 7, 42]) {
    it(`unkeyed vault, seed ${seed}: the row holds an empty list and search answers as with the old vectors`, async () => {
      const c = await seedCorpus(seed, false);
      const ids = [...c.texts.keys()];
      for (const id of ids) expect(await indexDoc(id, pool)).toBe(true);
      const { rows } = await pool.query<{ doc_id: string; vector: number[]; title: string }>(
        "SELECT doc_id, vector, title FROM note_index WHERE vault_id = $1",
        [c.vaultId],
      );
      expect(rows).toHaveLength(ids.length);
      for (const r of rows) expect(r.vector).toEqual([]);

      const search = (q: string) => searchNoteIndex({ vaultId: c.vaultId, query: q, k: 10, readableDocIds: ids, db: pool });
      const now = await Promise.all(QUERIES.map(search));
      expect(now[0].length).toBeGreaterThan(0);
      // The same rows as every row written before this change holds them.
      for (const r of rows) {
        await pool.query("UPDATE note_index SET vector = $2::jsonb WHERE doc_id = $1", [
          r.doc_id,
          JSON.stringify(embed(`${r.title ?? ""}\n${c.texts.get(r.doc_id)}`)),
        ]);
      }
      expect(await Promise.all(QUERIES.map(search))).toEqual(now);
    });

    it(`keyed vault, seed ${seed}: both sealed parts hold an empty list and search answers as with the old vectors`, async () => {
      const c = await seedCorpus(seed, true);
      const crypto = c.crypto!;
      const ids = [...c.texts.keys()];
      const release = vaultKeyCache.acquire(c.vaultId, c.key, 1);
      for (const id of ids) expect(await indexDoc(id)).toBe(true);
      release();
      const { rows } = await pool.query<{ doc_id: string; title: string; search_enc: Buffer; search_score_enc: Buffer }>(
        "SELECT doc_id, title, search_enc, search_score_enc FROM note_index WHERE vault_id = $1",
        [c.vaultId],
      );
      expect(rows).toHaveLength(ids.length);
      for (const r of rows) {
        const full = openSearchRow(crypto, r.doc_id, r.search_enc);
        expect(full.vector).toEqual([]);
        expect(full.body).toBe(c.texts.get(r.doc_id));
        expect(openScoreRow(crypto, r.doc_id, r.search_score_enc).vector).toEqual([]);
      }

      const search = (q: string) => searchNoteIndex({ vaultId: c.vaultId, query: q, k: 10, readableDocIds: ids, crypto, db: pool });
      const now = await Promise.all(QUERIES.map(search));
      expect(now[0].length).toBeGreaterThan(0);

      // The vault's upkeep reads these rows too (score blob checks): it must
      // find nothing wrong with an empty list, and change no answer.
      await pool.query("INSERT INTO vault_crypto_state (vault_id, phase, generation) VALUES ($1, 'keyed', 1) ON CONFLICT DO NOTHING", [c.vaultId]);
      const hold = vaultKeyCache.acquire(c.vaultId, c.key, 1);
      expect(await backfillVault(c.vaultId, { throttleMs: 0 })).toBe("complete");
      hold();
      expect(await Promise.all(QUERIES.map(search))).toEqual(now);

      // The same rows as every row sealed before this change holds them.
      for (const r of rows) {
        const full = openSearchRow(crypto, r.doc_id, r.search_enc);
        const vector = embed(`${r.title ?? ""}\n${full.body}`);
        await pool.query("UPDATE note_index SET search_enc = $2, search_score_enc = $3 WHERE doc_id = $1", [
          r.doc_id,
          sealSearchRow(crypto, r.doc_id, { body: full.body, vector, tokens: full.tokens }),
          sealScoreRow(crypto, r.doc_id, { vector, tokens: full.tokens }),
        ]);
      }
      expect(await Promise.all(QUERIES.map(search))).toEqual(now);
    });
  }
});
