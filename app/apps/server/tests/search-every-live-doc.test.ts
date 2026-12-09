// SPDX-License-Identifier: Apache-2.0
import { randomBytes } from "node:crypto";
import * as Y from "yjs";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pool } from "../src/db/pool.js";
import { appendUpdate } from "../src/yjs/persistence.js";
import { indexDoc, searchNoteIndex } from "../src/index/indexer.js";
import { embed } from "../src/index/embedder.js";
import { searchTokenSet } from "../src/index/search-tokens.js";
import { sealBlobScoreRow, sealBlobTextRow } from "../src/index/sealed-index.js";
import { buildSearchColumns, setColumnSegDocsForTests } from "../src/index/search-columns.js";
import { makeVkCheck } from "../src/crypto/vk-check.js";
import { vaultKeyCache } from "../src/crypto/key-cache.js";
import type { DocCrypto } from "../src/crypto/doc-crypto.js";
import { resetDb } from "./helpers/db.js";
import { seedBlob, seedFile, seedNote, seedOrg, seedVault } from "./helpers/seed.js";

/**
 * A whole-vault reader's search filters rows by vault instead of sending its
 * whole readable list (2026-12 load test: 717k ids per query). The results
 * must be exactly those of the list: same hits, same order, same scores, over
 * generated vaults with deleted notes, files (one whose row is gone), drops,
 * a neighbouring vault, stale and fresh search pages, keyed and plain.
 */

const WORDS = (
  "quarterly revenue plan planning northern region hiring engineers designer recipe lemon cake poppy seeds " +
  "forecast churn analysis roadmap launch pricing customers onboarding retention budget marketing sales"
).split(" ");
const QUERIES = ["revenue plan", "plan", "lemon cake", "", "zzz nothing", "q3 xlsx", "customers budget sales"];

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

function updateWith(text: string): Uint8Array {
  const d = new Y.Doc();
  d.getText("content").insert(0, text);
  const u = Y.encodeStateAsUpdate(d);
  d.destroy();
  return u;
}

describe("search for whole-vault readers", () => {
  beforeEach(async () => {
    vi.stubEnv("BAALDA_VAULT_KEYS", "on");
    await resetDb();
    vaultKeyCache.clear();
    setColumnSegDocsForTests(40);
  });
  afterEach(() => {
    setColumnSegDocsForTests(null);
    vi.unstubAllEnvs();
    vaultKeyCache.clear();
  });
  afterAll(async () => {
    await pool.end();
  });

  it.each([
    [1, true],
    [5, true],
    [9, true],
    [2, false],
    [6, false],
  ])("the vault filter gives exactly the list's results (seed %i, keyed %s)", async (seed, keyed) => {
    const r = rng(seed);
    const text = (n: number) => Array.from({ length: n }, () => WORDS[Math.floor(r() * WORDS.length)]).join(" ");
    const orgId = await seedOrg("P", `every-${seed}-${Date.now()}`);
    const vaultId = await seedVault(orgId);
    const other = await seedVault(orgId);
    let crypto: DocCrypto | undefined;
    if (keyed) {
      const key = randomBytes(32);
      await pool.query("UPDATE vaults SET vk_check = $2, key_generation = 1 WHERE id = $1", [vaultId, makeVkCheck(key, vaultId)]);
      crypto = { vaultId, key, generation: 1 };
    }
    const release = crypto ? vaultKeyCache.acquire(vaultId, crypto.key, 1) : () => {};
    const notes: string[] = [];
    for (let i = 0; i < 40; i++) {
      const id = await seedNote(vaultId, null, `n${i}.md`);
      notes.push(id);
      await appendUpdate(id, updateWith(text(10 + Math.floor(r() * 20))), pool, 1000, crypto);
      await indexDoc(id);
    }
    // A neighbour with the same words: never a candidate.
    for (let i = 0; i < 10; i++) {
      const id = await seedNote(other, null, `o${i}.md`);
      await appendUpdate(id, updateWith(text(15)), pool, 1000);
      await indexDoc(id);
    }
    // Files: tree files (one whose files row then goes), and drops.
    const fileIds: string[] = [];
    for (let i = 0; i < 6; i++) {
      const rel = i < 4 ? `docs/q3-${i}.xlsx` : `attachments/plan-${i}.pdf`;
      const docId = i < 4 ? await seedFile(vaultId, null, rel) : null;
      if (docId) fileIds.push(docId);
      const blobId = await seedBlob(vaultId, orgId, rel, { docId });
      const body = `${text(20)} planning`;
      const row = { body, vector: embed(body), tokens: searchTokenSet(body) };
      if (crypto) {
        await pool.query(
          `INSERT INTO blob_text (blob_id, vault_id, doc_id, chars, content, source, search_enc, search_score_enc)
           VALUES ($1, $2, $3, $4, '', 'client', $5, $6)`,
          [blobId, vaultId, docId, body.length, sealBlobTextRow(crypto, blobId, row), sealBlobScoreRow(crypto, blobId, { vector: row.vector, tokens: row.tokens })],
        );
      } else {
        await pool.query(
          `INSERT INTO blob_text (blob_id, vault_id, doc_id, chars, content, vector, source, search_tokens)
           VALUES ($1, $2, $3, $4, $5, $6::jsonb, 'client', $7)`,
          [blobId, vaultId, docId, body.length, body, JSON.stringify(row.vector), row.tokens],
        );
      }
    }
    if (crypto) {
      await buildSearchColumns(crypto, pool, "note");
      await buildSearchColumns(crypto, pool, "file");
    }
    // After the build: edits (changed rows), deletions, a files row gone.
    for (const id of notes) {
      const roll = r();
      if (roll < 0.15) {
        await appendUpdate(id, updateWith(" " + text(5)), pool, 1000, crypto);
        await indexDoc(id);
      } else if (roll < 0.3) {
        await pool.query("UPDATE notes SET deleted_at = now() WHERE id = $1", [id]);
      }
    }
    await pool.query("DELETE FROM files WHERE id = $1", [fileIds[0]]);
    release();

    // A whole-vault reader's readable set: every live note and files row.
    const { rows } = await pool.query<{ id: string }>(
      "SELECT id FROM notes WHERE vault_id = $1 AND deleted_at IS NULL UNION ALL SELECT id FROM files WHERE vault_id = $1",
      [vaultId],
    );
    const readable = rows.map((x) => x.id);
    for (const query of QUERIES) {
      for (const includeFiles of [true, false]) {
        const base = { vaultId, query, k: 50, readableDocIds: readable, vaultWideReader: true, includeFiles, crypto };
        const listed = await searchNoteIndex(base);
        const filtered = await searchNoteIndex({ ...base, everyLiveDoc: true });
        expect(filtered).toEqual(listed);
      }
    }
  });
});
