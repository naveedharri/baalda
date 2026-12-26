// SPDX-License-Identifier: Apache-2.0
//
// One search after another on the same vault does not read the same vocabularies from
// the database again; a rewritten one is read, and never answered from the old copy.
import { randomBytes } from "node:crypto";
import * as Y from "yjs";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeVkCheck } from "../src/crypto/vk-check.js";
import { vaultKeyCache } from "../src/crypto/key-cache.js";
import type { DocCrypto } from "../src/crypto/doc-crypto.js";
import { pool } from "../src/db/pool.js";
import { indexDoc } from "../src/index/indexer.js";
import { buildSearchColumns, columnSearch, setColumnSegDocsForTests, type ColumnStats } from "../src/index/search-columns.js";
import { SealedHeads, SEALED_HEADS_IDLE_MS } from "../src/index/sealed-heads.js";
import { appendUpdate } from "../src/yjs/persistence.js";
import { resetDb } from "./helpers/db.js";
import { seedNote, seedOrg, seedVault } from "./helpers/seed.js";

afterAll(async () => {
  await pool.end();
});

describe("kept vocabularies", () => {
  let crypto: DocCrypto;
  let ids: string[];
  beforeEach(async () => {
    vi.stubEnv("BAALDA_VAULT_KEYS", "on");
    await resetDb();
    vaultKeyCache.clear();
    setColumnSegDocsForTests(10);
    const vaultId = await seedVault(await seedOrg("H", `heads-${Date.now()}`));
    crypto = { vaultId, key: randomBytes(32), generation: 1 };
    await pool.query("UPDATE vaults SET vk_check = $2, key_generation = 1 WHERE id = $1", [vaultId, makeVkCheck(crypto.key, vaultId)]);
    ids = [];
    for (let i = 0; i < 30; i++) ids.push(await note(`n${i}.md`, `common word${i}`));
    await buildSearchColumns(crypto);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vaultKeyCache.clear();
    setColumnSegDocsForTests(null);
  });

  async function note(path: string, text: string): Promise<string> {
    const id = await seedNote(crypto.vaultId, null, path);
    await write(id, text);
    return id;
  }
  async function write(id: string, text: string) {
    const d = new Y.Doc();
    d.getText("content").insert(0, text);
    await appendUpdate(id, Y.encodeStateAsUpdate(d), pool, 1000, crypto);
    const release = vaultKeyCache.acquire(crypto.vaultId, crypto.key, 1);
    await indexDoc(id).finally(release);
  }
  async function search(word: string, readable: Set<string> | null = null, c = crypto) {
    const stats: ColumnStats = { segments: 0, parts: 0, own: 0, checked: 0, widened: 0 };
    const hits = await columnSearch({ db: pool, crypto: c, queries: [{ qTokens: [word], k: 50 }], readable, scoreOwn: async () => {}, stats });
    return { hits: hits?.[0]?.filter((h) => h.score > 0).map((h) => h.docId) ?? null, read: stats.headsRead ?? 0 };
  }

  it("are read once, for a reader of everything and of a part alike", async () => {
    const first = await search("common");
    expect(first.read).toBe(3);
    expect(first.hits?.sort()).toEqual([...ids].sort());
    expect(await search("word7")).toEqual({ hits: [ids[7]], read: 0 });
    const some = new Set(ids.slice(0, 5));
    const part = await search("common", some);
    expect(part.read).toBe(0);
    expect(part.hits?.sort()).toEqual([...some].sort());
  });

  it("are read again once the index was rebuilt", async () => {
    await search("common");
    const added = await note("new.md", "freshword common");
    await buildSearchColumns(crypto);
    const after = await search("freshword");
    expect(after.read).toBeGreaterThan(0);
    expect(after.hits).toEqual([added]);
  });

  it("open for nobody without the vault's key", async () => {
    await search("common");
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await search("common", null, { ...crypto, key: randomBytes(32) })).hits).toBeNull();
    err.mockRestore();
  });
});

describe("SealedHeads", () => {
  const seg = (n: number) => ({ docs: 1, ids: "", head: Buffer.alloc(n) });

  it("never holds more than its bound, and lets the longest unused go first", () => {
    let t = 0;
    const h = new SealedHeads(100, () => t);
    h.put("a", "1", seg(40), 0);
    t = 1;
    h.put("b", "1", seg(40), 1);
    t = 2;
    expect(h.get("a", "1")).not.toBeNull();
    t = 3;
    h.put("c", "1", seg(40), 3);
    expect([h.get("a", "1") !== null, h.get("b", "1") !== null, h.get("c", "1") !== null, h.size]).toEqual([true, false, true, 80]);
    h.put("d", "1", seg(101), 4);
    expect(h.size).toBe(80);
  });

  it("a vault that does not fit keeps what it has instead of pushing it out", () => {
    let t = 0;
    const h = new SealedHeads(100, () => ++t);
    const searchAll = () => {
      const from = t;
      let hits = 0;
      for (let i = 0; i < 10; i++) {
        if (h.get(`s${i}`, "1")) hits++;
        else h.put(`s${i}`, "1", seg(30), from);
      }
      return hits;
    };
    expect(searchAll()).toBe(0);
    expect(searchAll()).toBe(3);
    expect(searchAll()).toBe(3);
    expect(h.size).toBe(90);
  });

  it("another version of a segment is not the one that was kept", () => {
    const h = new SealedHeads(100);
    h.put("a", "1", seg(10), 0);
    expect(h.get("a", "2")).toBeNull();
    expect(h.size).toBe(0);
  });

  it("lets go of what nobody uses any more", () => {
    let t = 0;
    const h = new SealedHeads(100, () => t);
    h.put("a", "1", seg(10), 0);
    t = SEALED_HEADS_IDLE_MS;
    h.dropIdle();
    expect(h.size).toBe(0);
  });
});
