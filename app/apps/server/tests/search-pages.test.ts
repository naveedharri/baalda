// SPDX-License-Identifier: Apache-2.0
import { randomBytes, randomUUID } from "node:crypto";
import * as Y from "yjs";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pool } from "../src/db/pool.js";
import { createApp } from "../src/http/app.js";
import { appendUpdate } from "../src/yjs/persistence.js";
import { indexDoc, newSearchStats, onlyMatches, searchNoteIndex, type NoteSearchHit } from "../src/index/indexer.js";
import { InvalidSearchCursor, searchPage } from "../src/index/search-pages.js";
import { searchScope } from "../src/index/search-scope.js";
import { searchTokenSet } from "../src/index/search-tokens.js";
import { sealBlobScoreRow, sealBlobTextRow } from "../src/index/sealed-index.js";
import { buildSearchColumns, setColumnSegDocsForTests } from "../src/index/search-columns.js";
import { createMcpToken } from "../src/mcp/tokens.js";
import { makeVkCheck } from "../src/crypto/vk-check.js";
import { vaultKeyCache } from "../src/crypto/key-cache.js";
import type { DocCrypto } from "../src/crypto/doc-crypto.js";
import { resetDb } from "./helpers/db.js";
import { testAppDeps } from "./helpers/app.js";
import { signUp, type TestUser } from "./helpers/auth.js";
import { sealVault, seedBlob, seedBlobText, seedFile, seedFolder, seedMember, seedNote, seedOrg, seedShare, seedUser, seedUserVaultGrant, seedVault } from "./helpers/seed.js";

/**
 * Search a page at a time (#481). The rule: the pages, put together, are the
 * whole search, in its order and with its scores, whatever serves it. Few words
 * and short notes, so most scores are shared by many items: a page almost always
 * ends inside a group of equal ones.
 */

const app = createApp(testAppDeps());
const WORDS = "plan planning lemon cake travel budget".split(" ");
const QUERIES = ["plan", "lemon cake", "an", "travel budget plan", "zzz nothing", "q3 pdf"];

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
async function putNote(vaultId: string, folderId: string | null, path: string, body: string, crypto?: DocCrypto): Promise<string> {
  const id = await seedNote(vaultId, folderId, path);
  await appendUpdate(id, updateWith(body), pool, 1000, crypto);
  await indexDoc(id);
  return id;
}

beforeEach(async () => {
  await resetDb();
  vaultKeyCache.clear();
});
afterEach(() => {
  setColumnSegDocsForTests(null);
  vi.unstubAllEnvs();
  vaultKeyCache.clear();
});
afterAll(async () => {
  await pool.end();
});

describe("the pages put together are the whole search", () => {
  it.each([
    [5, true],
    [11, true],
    [23, true],
    [6, false],
    [12, false],
  ])("over a generated vault (seed %i, keyed %s)", async (seed, keyed) => {
    vi.stubEnv("BAALDA_VAULT_KEYS", "on");
    setColumnSegDocsForTests(25);
    const r = rng(seed);
    const text = (n: number) => Array.from({ length: n }, () => WORDS[Math.floor(r() * WORDS.length)]).join(" ");
    const org = await seedOrg("P", `pages-${seed}-${Date.now()}`);
    const vaultId = await seedVault(org);
    let crypto: DocCrypto | undefined;
    if (keyed) {
      const vk = randomBytes(32);
      await pool.query("UPDATE vaults SET vk_check = $2, key_generation = 1 WHERE id = $1", [vaultId, makeVkCheck(vk, vaultId)]);
      crypto = { vaultId, key: vk, generation: 1 };
    }
    const release = crypto ? vaultKeyCache.acquire(vaultId, crypto.key, 1) : () => {};
    const folder = await seedFolder(vaultId, null, "Team", "Team");
    const notes: string[] = [];
    for (let i = 0; i < 110; i++) {
      const inside = r() < 0.5;
      notes.push(await putNote(vaultId, inside ? folder : null, `${inside ? "Team/" : ""}n${i}.md`, text(1 + Math.floor(r() * 4)), crypto));
    }
    for (let i = 0; i < 50; i++) {
      const drop = i % 5 === 0;
      const rel = drop ? `attachments/plan ${i}.pdf` : `Team/q3 ${i}.pdf`;
      const docId = drop ? null : await seedFile(vaultId, folder, rel);
      const blobId = await seedBlob(vaultId, org, rel, { docId });
      const body = text(1 + Math.floor(r() * 3));
      if (crypto) {
        const tokens = searchTokenSet(body);
        await pool.query(
          `INSERT INTO blob_text (blob_id, vault_id, doc_id, chars, content, source, search_enc, search_score_enc)
           VALUES ($1, $2, $3, $4, '', 'client', $5, $6)`,
          [blobId, vaultId, docId, body.length, sealBlobTextRow(crypto, blobId, { body, vector: [], tokens }), sealBlobScoreRow(crypto, blobId, { vector: [], tokens })],
        );
      } else await seedBlobText(blobId, vaultId, docId, body);
    }
    if (crypto) {
      await buildSearchColumns(crypto, pool, "note");
      await buildSearchColumns(crypto, pool, "file");
    }
    // After the build: some are scored from their own rows, some are gone.
    for (const id of notes) {
      const roll = r();
      if (roll < 0.15) {
        await appendUpdate(id, updateWith(" " + text(1)), pool, 1000, crypto);
        await indexDoc(id);
      } else if (roll < 0.25) await pool.query("UPDATE notes SET deleted_at = now() WHERE id = $1", [id]);
    }
    release();
    await sealVault(org);
    const owner = await seedUser(`owner-${randomUUID()}@pages.test`);
    await seedMember(org, owner, "owner");
    await seedUserVaultGrant(org, owner, "edit");
    const member = await seedUser(`member-${randomUUID()}@pages.test`);
    await seedMember(org, member, "member");
    await seedShare(org, "folder", folder, member, "view");

    let pages = 0;
    let insideTie = 0;
    let usedColumns = false;
    for (const user of [owner, member]) {
      for (const query of QUERIES) {
        for (const includeFiles of [true, false]) {
          for (const inFolder of [undefined, "Team"]) {
            const scope = await searchScope(user, vaultId, inFolder);
            const whole = onlyMatches(await searchNoteIndex({ vaultId, query, k: 5000, ...scope, includeFiles, crypto }));
            for (const k of [1, 7, 40]) {
              // One at a time over everything is slow and says no more.
              const want = k === 1 ? whole.slice(0, 25) : whole;
              const got: NoteSearchHit[] = [];
              let cursor: string | null = null;
              do {
                const stats = newSearchStats();
                const p = await searchPage({ vaultId, query, k, scope, folder: inFolder, includeFiles, cursor, crypto, stats });
                expect(p.results.length).toBeLessThanOrEqual(k);
                got.push(...p.results);
                if (p.nextCursor && whole[got.length]?.score === whole[got.length - 1]?.score) insideTie++;
                // Never a cursor to an empty page.
                expect(p.nextCursor === null).toBe(got.length >= whole.length);
                cursor = p.nextCursor;
                pages++;
                if ((stats.columnSegments ?? 0) > 0) usedColumns = true;
              } while (cursor !== null && got.length < want.length);
              expect(got.slice(0, want.length), `"${query}" k=${k} files=${includeFiles} folder=${inFolder}`).toEqual(want);
            }
          }
        }
      }
    }
    expect(pages).toBeGreaterThan(300);
    expect(insideTie).toBeGreaterThan(100);
    expect(usedColumns).toBe(keyed);
  }, 300_000);
});

describe("over HTTP and the AI tool", () => {
  let org: string;
  let vaultId: string;
  let owner: TestUser;

  beforeEach(async () => {
    owner = await signUp(`owner-${randomUUID()}@pages.test`);
    org = await seedOrg("P", `pages-http-${randomUUID()}`);
    vaultId = await seedVault(org);
    await seedMember(org, owner.userId, "owner");
    await seedUserVaultGrant(org, owner.userId, "edit");
    for (let i = 0; i < 7; i++) await putNote(vaultId, null, `n${i}.md`, i < 5 ? "booking" : "other");
  });

  type Page = { results: NoteSearchHit[]; nextCursor: string | null; code?: string };
  async function http(params: Record<string, string>) {
    const res = await app.fetch(
      new Request(`http://local/api/vaults/${vaultId}/search?${new URLSearchParams(params)}`, { headers: { authorization: `Bearer ${owner.token}` } }),
    );
    return { status: res.status, body: (await res.json()) as Page };
  }
  async function tool(args: Record<string, unknown>) {
    const { token } = await createMcpToken({ userId: owner.userId, organizationId: org }, "test");
    const res = await app.fetch(
      new Request("http://local/api/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "search_notes", arguments: { vaultId, ...args } } }),
      }),
    );
    const { result } = (await res.json()) as { result: { isError?: boolean; content: Array<{ text: string }>; structuredContent?: Page } };
    return { isError: result.isError ?? false, text: result.content[0].text, page: result.structuredContent };
  }

  it("follows nextCursor to the end, without a repeat", async () => {
    const whole = (await http({ q: "booking" })).body;
    expect(whole.results).toHaveLength(5);
    expect(whole.nextCursor).toBeNull();
    const a = (await http({ q: "booking", k: "2" })).body;
    const b = (await http({ q: "booking", k: "2", cursor: a.nextCursor! })).body;
    const c = (await http({ q: "booking", k: "2", cursor: b.nextCursor! })).body;
    expect([...a.results, ...b.results, ...c.results]).toEqual(whole.results);
    expect(c.nextCursor).toBeNull();

    const t1 = await tool({ query: "booking", limit: 3 });
    const t2 = await tool({ query: "booking", limit: 3, cursor: t1.page!.nextCursor! });
    expect([...t1.page!.results, ...t2.page!.results]).toEqual(whole.results);
    expect(t2.page!.nextCursor).toBeNull();
  });

  it("the tool without the new options answers a bare list, as before", async () => {
    const plain = await tool({ query: "booking", k: 3 });
    expect(Array.isArray(JSON.parse(plain.text))).toBe(true);
    expect(JSON.parse(plain.text)).toHaveLength(3);
  });

  it("losing access between two pages: the second shows none of it", async () => {
    const a = (await http({ q: "booking", k: "2" })).body;
    const left = (await http({ q: "booking" })).body.results.slice(2);
    await pool.query("UPDATE notes SET deleted_at = now() WHERE id = $1", [left[0].docId]);
    const b = (await http({ q: "booking", k: "5", cursor: a.nextCursor! })).body;
    expect(b.results).toEqual(left.slice(1));
    // The place itself may go too: it is a place, not a thing to be found.
    await pool.query("UPDATE notes SET deleted_at = now() WHERE id = $1", [a.results[1].docId]);
    expect((await http({ q: "booking", k: "5", cursor: a.nextCursor! })).body.results).toEqual(left.slice(1));
  });

  it("refuses a broken cursor, and one of another search", async () => {
    const { nextCursor } = (await http({ q: "booking", k: "2" })).body;
    const enc = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
    const [mark, score, kind, id] = JSON.parse(Buffer.from(nextCursor!, "base64url").toString()) as [string, number, string, string];
    for (const cursor of ["x", "%00", enc(null), enc([]), enc([mark, "1", kind, id]), enc([mark, 0, kind, id]), enc([mark, score, "drop", id]), enc([mark, score, kind, "a\0b"]), enc([mark, score, kind, 7])]) {
      const res = await http({ q: "booking", cursor });
      expect([cursor, res.status, res.body.code]).toEqual([cursor, 400, "invalid_cursor"]);
    }
    expect((await http({ q: "other", cursor: nextCursor! })).status).toBe(400);
    expect((await http({ q: "booking", folder: "Team", cursor: nextCursor! })).status).toBe(400);
    expect(await tool({ query: "booking", cursor: "x" })).toMatchObject({ isError: true, page: { code: "invalid_argument" } });
    expect(() => {
      throw new InvalidSearchCursor();
    }).toThrow(/nextCursor/);
  });

  it("the server says it can", async () => {
    const health = (await (await app.request("/health")).json()) as { features: string[] };
    expect(health.features).toContain("search-pages");
  });
});
