// SPDX-License-Identifier: Apache-2.0
import { randomBytes, randomUUID } from "node:crypto";
import * as Y from "yjs";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pool } from "../src/db/pool.js";
import { createApp } from "../src/http/app.js";
import { appendUpdate } from "../src/yjs/persistence.js";
import { indexDoc, newSearchStats, onlyMatches, searchNoteIndex, type NoteSearchHit } from "../src/index/indexer.js";
import { searchScope } from "../src/index/search-scope.js";
import { embed } from "../src/index/embedder.js";
import { searchTokenSet } from "../src/index/search-tokens.js";
import { sealBlobScoreRow, sealBlobTextRow } from "../src/index/sealed-index.js";
import { buildSearchColumns, setColumnSegDocsForTests } from "../src/index/search-columns.js";
import { folderPathOf, itemIdsInFolder } from "../src/registry/tree-ops.js";
import { createMcpToken } from "../src/mcp/tokens.js";
import { makeVkCheck } from "../src/crypto/vk-check.js";
import { vaultKeyCache } from "../src/crypto/key-cache.js";
import type { DocCrypto } from "../src/crypto/doc-crypto.js";
import { resetDb } from "./helpers/db.js";
import { testAppDeps } from "./helpers/app.js";
import { signUp, type TestUser } from "./helpers/auth.js";
import {
  sealVault,
  seedBlob,
  seedBlobText,
  seedFile,
  seedFolder,
  seedMember,
  seedNote,
  seedOrg,
  seedShare,
  seedUser,
  seedUserVaultGrant,
  seedVault,
} from "./helpers/seed.js";

/**
 * Search inside one folder (#477). The rule, whatever serves the search: the
 * whole search's results, in their order and with their scores, keeping only the
 * ones inside the folder, THEN cut to k. And what a person can't read stays out,
 * with one answer for a hidden folder and one that isn't there.
 */

const app = createApp(testAppDeps());

const nfc = (s: string) => s.normalize("NFC");
const nfd = (s: string) => s.normalize("NFD");
/** The comparison every path uses, spelled out here rather than taken from src. */
const key = (p: string) => nfc(p).toLowerCase();

const WORDS = (
  "quarterly revenue plan planning northern region hiring engineers designer recipe lemon cake poppy seeds " +
  "forecast churn analysis roadmap launch pricing customers onboarding retention budget marketing sales travel"
).split(" ");
const QUERIES = ["revenue plan", "plan", "lemon cake", "zzz nothing", "travel", "q3 xlsx", "customers budget sales"];

/** Neighbours that share a beginning, nested twins, wildcards, accents, an emoji. */
const FOLDERS = [
  "Travel",
  "Travel/Japan",
  "Travel/Japan/Food",
  "Travel 2024",
  "Travel0",
  "Travel-old",
  "Travelogue",
  "Team",
  "Team/Travel",
  "50%_off",
  "50ab off",
  nfd("Données"),
  nfd("Données") + "/" + nfc("Été"),
  "🏝 Trips",
  "Empty",
];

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

async function makeFolders(vaultId: string): Promise<Map<string, string>> {
  const ids = new Map<string, string>();
  for (const path of FOLDERS) {
    const cut = path.lastIndexOf("/");
    ids.set(path, await seedFolder(vaultId, cut < 0 ? null : ids.get(path.slice(0, cut))!, path.slice(cut + 1), path));
  }
  return ids;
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

describe("a folder search is the whole search, inside the folder, then cut to k", () => {
  it.each([
    [3, true],
    [17, true],
    [29, true],
    [4, false],
    [18, false],
  ])("over a generated vault (seed %i, keyed %s)", async (seed, keyed) => {
    vi.stubEnv("BAALDA_VAULT_KEYS", "on");
    setColumnSegDocsForTests(40);
    const r = rng(seed);
    const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)];
    const text = (n: number) => Array.from({ length: n }, () => pick(WORDS)).join(" ");
    const org = await seedOrg("F", `folder-${seed}-${Date.now()}`);
    const vaultId = await seedVault(org);
    let crypto: DocCrypto | undefined;
    if (keyed) {
      const vk = randomBytes(32);
      await pool.query("UPDATE vaults SET vk_check = $2, key_generation = 1 WHERE id = $1", [vaultId, makeVkCheck(vk, vaultId)]);
      crypto = { vaultId, key: vk, generation: 1 };
    }
    const release = crypto ? vaultKeyCache.acquire(vaultId, crypto.key, 1) : () => {};
    const folders = await makeFolders(vaultId);
    const places = FOLDERS.filter((f) => f !== "Empty");

    const notes: string[] = [];
    for (let i = 0; i < 110; i++) {
      const at = r() < 0.08 ? null : pick(places);
      notes.push(await putNote(vaultId, at && folders.get(at)!, at ? `${at}/n${i}.md` : `n${i}.md`, text(3 + Math.floor(r() * 20)), crypto));
    }
    const files: string[] = [];
    for (let i = 0; i < 45; i++) {
      const at = i % 5 === 0 ? null : pick(places);
      // Every fifth is a drop a note embeds: under attachments/, with no doc.
      const rel = at ? `${at}/q3 ${i}.xlsx` : `attachments/plan ${i}.pdf`;
      const docId = at ? await seedFile(vaultId, folders.get(at)!, rel) : null;
      if (docId) files.push(docId);
      const blobId = await seedBlob(vaultId, org, rel, { docId });
      const body = `${text(4 + Math.floor(r() * 16))}`;
      if (crypto) {
        const row = { body, vector: embed(body), tokens: searchTokenSet(body) };
        await pool.query(
          `INSERT INTO blob_text (blob_id, vault_id, doc_id, chars, content, source, search_enc, search_score_enc)
           VALUES ($1, $2, $3, $4, '', 'client', $5, $6)`,
          [blobId, vaultId, docId, body.length, sealBlobTextRow(crypto, blobId, row), sealBlobScoreRow(crypto, blobId, { vector: row.vector, tokens: row.tokens })],
        );
      } else await seedBlobText(blobId, vaultId, docId, body);
    }
    if (crypto) {
      await buildSearchColumns(crypto, pool, "note");
      await buildSearchColumns(crypto, pool, "file");
    }
    // After the build: edits, deletions, and items moved to another folder. A
    // moved file keeps its upload path on the blob; only its files row moves.
    for (const id of notes) {
      const roll = r();
      if (roll < 0.12) {
        await appendUpdate(id, updateWith(" " + text(5)), pool, 1000, crypto);
        await indexDoc(id);
      } else if (roll < 0.22) await pool.query("UPDATE notes SET deleted_at = now() WHERE id = $1", [id]);
      else if (roll < 0.32) {
        const to = pick(places);
        await pool.query("UPDATE notes SET folder_id = $2, rel_path = $3 WHERE id = $1", [id, folders.get(to), `${to}/moved ${id}.md`]);
      }
    }
    for (const id of files) {
      const roll = r();
      if (roll < 0.1) await pool.query("DELETE FROM files WHERE id = $1", [id]);
      else if (roll < 0.35) {
        const to = pick(places);
        await pool.query("UPDATE files SET folder_id = $2, path = $3 WHERE id = $1", [id, folders.get(to), `${to}/moved ${id}.xlsx`]);
      }
    }
    release();

    // An owner who reads everything, and a member who reads some places only.
    await sealVault(org);
    const owner = await seedUser(`owner-${randomUUID()}@folder.test`);
    await seedMember(org, owner, "owner");
    await seedUserVaultGrant(org, owner, "edit");
    const member = await seedUser(`member-${randomUUID()}@folder.test`);
    await seedMember(org, member, "member");
    for (const f of ["Travel/Japan", "Travel 2024", "Team", nfd("Données")]) await seedShare(org, "folder", folders.get(f)!, member, "view");
    for (const id of notes.slice(0, 12)) await seedShare(org, "file", id, member, "view");

    const run = async (user: string, query: string, k: number, folder?: string, includeFiles = true) => {
      const stats = newSearchStats();
      const hits = onlyMatches(
        await searchNoteIndex({ vaultId, query, k, ...(await searchScope(user, vaultId, folder)), includeFiles, crypto, stats }),
      );
      return { hits, stats };
    };
    let inFolder = 0;
    let cut = 0;
    let usedColumns = false;
    for (const user of [owner, member]) {
      for (const query of QUERIES) {
        for (const includeFiles of [true, false]) {
          const whole = (await run(user, query, 5000, undefined, includeFiles)).hits;
          for (const folder of [...FOLDERS, "attachments", "No such folder"]) {
            const inside = whole.filter((h: NoteSearchHit) => h.docId !== null && key(h.relPath).startsWith(`${key(folder)}/`));
            for (const k of [2, 100]) {
              const got = await run(user, query, k, folder, includeFiles);
              expect(got.hits, `${user === owner ? "owner" : "member"} "${query}" in "${folder}" k=${k} files=${includeFiles}`).toEqual(inside.slice(0, k));
              inFolder += got.hits.length;
              if (inside.length > k) cut++;
              if ((got.stats.columnSegments ?? 0) > 0) usedColumns = true;
            }
          }
        }
      }
      // However the folder is written.
      for (const [folder, others] of [
        ["Travel/Japan", ["travel/JAPAN", "/Travel/Japan/", "Travel//Japan"]],
        [nfd("Données"), [nfc("Données"), nfc("DONNÉES"), nfd("données") + "/"]],
      ] as const) {
        const want = (await run(user, "plan", 100, folder)).hits;
        for (const other of others) expect((await run(user, "plan", 100, other)).hits, other).toEqual(want);
      }
      for (const none of ["", "/", "///"]) expect((await run(user, "plan", 100, none)).hits).toEqual((await run(user, "plan", 100)).hits);
    }
    // The checks above had something to check, on the path they are meant for.
    expect(inFolder).toBeGreaterThan(200);
    expect(cut).toBeGreaterThan(20);
    expect(usedColumns).toBe(keyed);
  }, 300_000);
});

describe("over HTTP and the AI tool", () => {
  let org: string;
  let vaultId: string;
  let owner: TestUser;
  let member: TestUser;
  let travel: string;

  beforeEach(async () => {
    owner = await signUp(`owner-${randomUUID()}@folder.test`);
    member = await signUp(`member-${randomUUID()}@folder.test`);
    org = await seedOrg("F", `folder-http-${randomUUID()}`);
    vaultId = await seedVault(org);
    await seedMember(org, owner.userId, "owner");
    await seedMember(org, member.userId, "member");
    await sealVault(org);
    await seedUserVaultGrant(org, owner.userId, "edit");
    travel = await seedFolder(vaultId, null, "Travel", "Travel");
    await seedShare(org, "folder", travel, member.userId, "view");
  });

  async function http(who: TestUser, params: Record<string, string> | string) {
    const qs = typeof params === "string" ? params : new URLSearchParams(params).toString();
    const res = await app.fetch(new Request(`http://local/api/vaults/${vaultId}/search?${qs}`, { headers: { authorization: `Bearer ${who.token}` } }));
    return { status: res.status, body: await res.text() };
  }
  const paths = (body: string) => (JSON.parse(body) as { results: NoteSearchHit[] }).results.map((h) => h.relPath).sort();

  async function tool(who: TestUser, name: string, args: Record<string, unknown>) {
    const { token } = await createMcpToken({ userId: who.userId, organizationId: org }, "test");
    const res = await app.fetch(
      new Request("http://local/api/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { vaultId, ...args } } }),
      }),
    );
    const { result } = (await res.json()) as { result: { isError?: boolean; content: Array<{ text: string }>; structuredContent?: { results?: NoteSearchHit[]; code?: string } } };
    return { isError: result.isError ?? false, text: result.content[0].text, code: result.structuredContent?.code, hits: result.structuredContent?.results ?? [] };
  }

  it("finds a folder's weak matches that a hundred stronger ones elsewhere push out", async () => {
    const other = await seedFolder(vaultId, null, "Work", "Work");
    for (let i = 0; i < 105; i++) await putNote(vaultId, other, `Work/${i}.md`, "booking");
    const long = Array.from({ length: 400 }, (_, i) => `word${i}`).join(" ");
    await putNote(vaultId, travel, "Travel/Trip.md", `${long} booking`);
    const pdf = await seedFile(vaultId, travel, "Travel/Ticket.pdf");
    await seedBlobText(await seedBlob(vaultId, org, "Travel/Ticket.pdf", { docId: pdf }), vaultId, pdf, `${long} booking`);

    const without = await http(owner, { q: "booking", k: "100" });
    expect(paths(without.body)).toHaveLength(100);
    expect(paths(without.body).filter((p) => p.startsWith("Travel/"))).toEqual([]);
    const inside = await http(owner, { q: "booking", k: "100", folder: "Travel" });
    expect(inside.status).toBe(200);
    expect(paths(inside.body)).toEqual(["Travel/Ticket.pdf", "Travel/Trip.md"]);

    expect((await tool(owner, "search_notes", { query: "booking", k: 50 })).hits.filter((h) => h.relPath.startsWith("Travel/"))).toEqual([]);
    const asTool = await tool(owner, "search_notes", { query: "booking", folder: "travel/" });
    expect(asTool.hits.map((h) => h.relPath).sort()).toEqual(["Travel/Ticket.pdf", "Travel/Trip.md"]);
    expect((await tool(owner, "search_notes", { query: "booking", folder: "Travel", includeFiles: false })).hits.map((h) => h.relPath)).toEqual(["Travel/Trip.md"]);
  });

  it("answers a hidden folder exactly like one that isn't there", async () => {
    const secret = await seedFolder(vaultId, null, "Board", "Board");
    await putNote(vaultId, secret, "Board/deal.md", "acquisition severance");
    await putNote(vaultId, travel, "Travel/a.md", "acquisition of tickets");
    expect(paths((await http(owner, { q: "severance", folder: "Board" })).body)).toEqual(["Board/deal.md"]);

    const madeUp = await http(member, { q: "acquisition severance", folder: "Nowhere" });
    expect(madeUp).toEqual({ status: 200, body: JSON.stringify({ results: [], nextCursor: null }) });
    for (const folder of ["Board", "board", "/Board/", "Board/deal.md"]) expect(await http(member, { q: "acquisition severance", folder })).toEqual(madeUp);

    const toolMadeUp = await tool(member, "search_notes", { query: "severance", folder: "Nowhere" });
    expect(toolMadeUp).toMatchObject({ isError: true, code: "not_found" });
    expect(await tool(member, "search_notes", { query: "severance", folder: "Board" })).toEqual(toolMadeUp);
    // A folder they can see, with nothing that matches, is an ordinary empty answer.
    expect(await tool(member, "search_notes", { query: "zebracorn", folder: "Travel" })).toMatchObject({ isError: false, hits: [] });
  });

  it("only what a person may read inside a folder they see part of", async () => {
    const team = await seedFolder(vaultId, null, "Team", "Team");
    const shared = await putNote(vaultId, team, "Team/shared.md", "roadmap");
    await putNote(vaultId, team, "Team/private.md", "roadmap roadmap");
    await seedShare(org, "file", shared, member.userId, "view");
    expect(paths((await http(member, { q: "roadmap", folder: "Team" })).body)).toEqual(["Team/shared.md"]);
    expect((await tool(member, "search_notes", { query: "roadmap", folder: "Team" })).hits.map((h) => h.docId)).toEqual([shared]);
  });

  it("odd folder names are answered, never a server error", async () => {
    await putNote(vaultId, travel, "Travel/a.md", "tickets");
    for (const raw of ["%00", "Travel%00", "%ff", "..", "../Travel", "Travel/../Travel", "%25", "Travel_", "x".repeat(5000), "%F0%9F"]) {
      const res = await http(owner, `q=tickets&folder=${raw}`);
      expect([raw.slice(0, 20), res.status, res.body]).toEqual([raw.slice(0, 20), 200, JSON.stringify({ results: [], nextCursor: null })]);
    }
    for (const folder of ["a\u0000b", "a\ud800b", "..", "x".repeat(5000)]) {
      expect(await tool(owner, "search_notes", { query: "tickets", folder })).toMatchObject({ isError: true, code: "not_found" });
    }
    expect(await tool(owner, "search_notes", { query: "tickets", folder: 7 })).toMatchObject({ isError: true, code: "invalid_argument" });
    expect((await tool(owner, "search_notes", { query: "tickets", folder: "" })).hits).toHaveLength(1);
    expect((await tool(owner, "search_notes", { query: "tickets", folder: null })).hits).toHaveLength(1);
  });

  it("extra slashes in a folder's name make no difference, in search and in the file listing", async () => {
    const file = await seedFile(vaultId, travel, "Travel/map.pdf");
    await seedBlob(vaultId, org, "Travel/map.pdf", { docId: file });
    const folder = "/".repeat(300_000) + "Travel" + "/".repeat(300_000) + "x";
    const started = Date.now();
    expect(folderPathOf(folder)).toBe("Travel/x");
    expect((await tool(owner, "search_notes", { query: "map", folder })).isError).toBe(true);
    expect((await tool(owner, "list_attachments", { folder })).hits).toEqual([]);
    expect(Date.now() - started).toBeLessThan(5000);
    for (const spelled of ["Travel", "travel/", "/Travel//"]) {
      expect((await tool(owner, "list_attachments", { folder: spelled })).hits.map((h) => h.relPath)).toEqual(["Travel/map.pdf"]);
    }
  });

  it("the server says it can", async () => {
    const health = (await (await app.request("/health")).json()) as { features: string[] };
    expect(health.features).toContain("search-folder");
  });

  it("a folder's ids are those of its live notes and files, by where they are now", async () => {
    const deep = await seedFolder(vaultId, travel, "Japan", "Travel/Japan");
    const a = await seedNote(vaultId, travel, "Travel/a.md");
    const b = await seedNote(vaultId, deep, "Travel/Japan/b.md");
    const f = await seedFile(vaultId, deep, "Travel/Japan/f.pdf");
    const gone = await seedNote(vaultId, travel, "Travel/gone.md");
    await pool.query("UPDATE notes SET deleted_at = now() WHERE id = $1", [gone]);
    await seedNote(vaultId, null, "Travel.md");
    expect((await itemIdsInFolder(pool, vaultId, "TRAVEL")).sort()).toEqual([a, b, f].sort());
    expect((await itemIdsInFolder(pool, vaultId, "Travel/Japan")).sort()).toEqual([b, f].sort());
  });
});
