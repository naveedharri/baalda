// Sync with a token (#435): a vault-A token never reaches vault B, whichever
// route and whichever id carries B: the route's own vault, or an id inside a
// request for vault A. The person owns both, so membership alone would let it.
import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { createApp } from "../src/http/app.js";
import { pool } from "../src/db/pool.js";
import { resetDb } from "./helpers/db.js";
import { recordingAppDeps } from "./helpers/app.js";
import { seedBlob, seedFile, seedFolder, seedMember, seedNote, seedOrg, seedUser, seedVault } from "./helpers/seed.js";
import { createMcpToken } from "../src/mcp/tokens.js";
import { TOKEN_ROUTES, paramsOf } from "../src/http/token-sync.js";

const app = createApp(recordingAppDeps().deps);

async function send(token: string, method: string, path: string, body?: unknown) {
  const headers: Record<string, string> = { authorization: `Bearer ${token}` };
  if (body !== undefined) headers["content-type"] = "application/json";
  const sep = path.includes("?") ? "&" : "?";
  const res = await app.fetch(
    new Request(`http://local${path}${sep}clientVersion=0.1.126`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );
  const json = method === "HEAD" ? null : ((await res.json().catch(() => null)) as Record<string, unknown> | null);
  return { status: res.status, json };
}

function stateOf(text: string): string {
  const d = new Y.Doc();
  d.getText("content").insert(0, text);
  return Buffer.from(Y.encodeStateAsUpdate(d)).toString("base64");
}

let orgA: string, orgB: string, vaultA: string, vaultB: string, person: string, tokenA: string;
let folderA: string, noteA: string;
let folderB: string, folderB2: string, noteB: string, fileB: string, blobB: string;
beforeEach(async () => {
  await resetDb();
  person = await seedUser("both@token.test");
  orgA = await seedOrg("A", `a-${Date.now()}`);
  orgB = await seedOrg("B", `b-${Date.now()}`);
  await seedMember(orgA, person, "owner");
  await seedMember(orgB, person, "owner");
  vaultA = await seedVault(orgA);
  vaultB = await seedVault(orgB);
  folderA = await seedFolder(vaultA, null, "FA", "FA", person);
  noteA = await seedNote(vaultA, folderA, "FA/a.md", person);
  folderB = await seedFolder(vaultB, null, "FB", "FB", person);
  folderB2 = await seedFolder(vaultB, null, "FB2", "FB2", person);
  noteB = await seedNote(vaultB, folderB, "FB/b.md", person);
  fileB = await seedFile(vaultB, folderB, "FB/pic.png");
  blobB = await seedBlob(vaultB, orgB, "FB/pic.png", { docId: fileB });
  tokenA = (await createMcpToken({ userId: person, organizationId: orgA }, "cli")).token;
});
afterAll(async () => {
  await pool.end();
});

/** Everything about vault B a request could change. */
async function snapB(): Promise<string> {
  const q = async (sql: string) => JSON.stringify((await pool.query(sql, [vaultB])).rows);
  return [
    await q("SELECT id, vault_id, folder_id, rel_path, title, deleted_at, purge_after, confirmed_empty_at FROM notes WHERE vault_id = $1 ORDER BY id"),
    await q("SELECT id, vault_id, parent_id, name, path FROM folders WHERE vault_id = $1 ORDER BY id"),
    await q("SELECT id, vault_id, folder_id, path FROM files WHERE vault_id = $1 ORDER BY id"),
    await q("SELECT id, vault_id, doc_id, rel_path, status FROM blobs WHERE vault_id = $1 ORDER BY id"),
    await q("SELECT count(*)::int AS n FROM doc_updates WHERE doc_id IN (SELECT id FROM notes WHERE vault_id = $1)"),
    await q("SELECT count(*)::int AS n FROM blob_text WHERE blob_id IN (SELECT id FROM blobs WHERE vault_id = $1)"),
    // Nothing of B's moved into A either.
    JSON.stringify((await pool.query("SELECT id FROM notes WHERE vault_id = $1 AND id = ANY($2)", [vaultA, [noteB, fileB]])).rows),
  ].join("\n");
}

describe("every listed route, pointed at vault B", () => {
  it("answers token_wrong_vault", async () => {
    const wrong: string[] = [];
    for (const [key, rule] of Object.entries(TOKEN_ROUTES)) {
      if (rule.kind === "own") continue;
      const [method, pattern] = key.split(" ") as [string, string];
      const rowId = (t: string) => ({ note: noteB, folder: folderB, file: fileB, blob: blobB, doc: noteB })[t]!;
      const fill: Record<string, string> = {};
      for (const name of Object.keys(paramsOf(pattern, pattern))) fill[name] = randomUUID();
      let query = "";
      let body: Record<string, unknown> | undefined = method === "GET" || method === "HEAD" ? undefined : {};
      switch (rule.kind) {
        case "vault":
          if (rule.from === "path") fill[rule.key] = vaultB;
          else if (rule.from === "query") query = `?${rule.key}=${vaultB}`;
          else body = { [rule.key]: vaultB };
          break;
        case "org":
          fill[rule.key] = orgB;
          break;
        case "bodyOrg":
          body = { [rule.key]: orgB, name: "x" };
          break;
        case "bodyOrgs":
          body = { [rule.key]: [orgB] };
          break;
        case "row":
          if (rule.from === "path") fill[rule.key] = rowId(rule.table);
          else body = { [rule.key]: rowId(rule.table) };
          break;
        case "folderSwap":
          body = { a: folderB, b: folderB2 };
          break;
      }
      const path = pattern.replace(/:([A-Za-z]+)/g, (_, n: string) => encodeURIComponent(fill[n]!)) + query;
      const before = await snapB();
      const r = await send(tokenA, method, path, body);
      if (r.status !== 403 || (method !== "HEAD" && r.json?.error !== "token_wrong_vault")) {
        wrong.push(`${key} → ${r.status} ${String(r.json?.error ?? "")}`);
      }
      if ((await snapB()) !== before) wrong.push(`${key} changed vault B`);
    }
    expect(wrong).toEqual([]);
  });
});

describe("a vault-B id inside a request for vault A", () => {
  const cases: Array<[string, () => [string, string, unknown]]> = [
    ["create a note under B's id, with text", () => ["POST", "/api/notes", { vaultId: vaultA, relPath: "x.md", docId: noteB, state: stateOf("from A"), textSha256: createHash("sha256").update("from A").digest("hex") }]],
    ["create a note in B's folder", () => ["POST", "/api/notes", { vaultId: vaultA, relPath: "FB/y.md", folderId: folderB }]],
    ["batch-create under B's id, with text", () => ["POST", `/api/vaults/${vaultA}/notes/batch`, { items: [{ docId: noteB, relPath: "z.md", state: stateOf("from A") }] }]],
    ["push text into B's note", () => ["POST", `/api/vaults/${vaultA}/docs/batch`, { items: [{ docId: noteB, update: stateOf("from A") }] }]],
    ["delete B's note", () => ["POST", `/api/vaults/${vaultA}/notes/delete-batch`, { docIds: [noteB] }]],
    ["mark B's note empty", () => ["POST", `/api/vaults/${vaultA}/notes/confirm-empty`, { docIds: [noteB] }]],
    ["batch-create a file under B's id", () => ["POST", `/api/vaults/${vaultA}/files/batch`, { items: [{ fileId: fileB, relPath: "p.png", sha256: "a".repeat(64), size: 3, mime: "image/png" }] }]],
    ["register a file under B's id", () => ["POST", "/api/files", { vaultId: vaultA, path: "q.png", docId: fileB }]],
    ["register a file in B's folder", () => ["POST", "/api/files", { vaultId: vaultA, path: "FB/q.png", folderId: folderB }]],
    ["create a folder under B's folder", () => ["POST", "/api/folders", { vaultId: vaultA, name: "Sub", path: "FB/Sub", parentId: folderB }]],
    ["batch-create a folder", () => ["POST", `/api/vaults/${vaultA}/folders/batch`, { items: [{ path: "FB", name: "FB" }] }]],
    ["move A's note into B's folder", () => ["PATCH", `/api/notes/${noteA}`, { folderId: folderB, relPath: "FB/a.md" }]],
    ["move A's folder under B's folder", () => ["PATCH", `/api/folders/${folderA}`, { parentId: folderB, path: "FB/FA" }]],
    ["upload intent registering B's file", () => ["POST", `/api/vaults/${vaultA}/blobs/intent`, { sha256: "b".repeat(64), size: 3, mime: "image/png", register: { docId: fileB, relPath: "r.png" } }]],
    ["text for B's blob", () => ["PUT", `/api/vaults/${vaultA}/blobs/${blobB}/text`, { text: "hello", sha256: "c".repeat(64) }]],
  ];
  for (const [what, make] of cases) {
    it(what, async () => {
      const before = await snapB();
      const [method, path, body] = make();
      await send(tokenA, method, path, body);
      expect(await snapB()).toBe(before);
    });
  }

  it("bootstrap 'only' B's note hands back nothing of it", async () => {
    const r = await send(tokenA, "POST", `/api/vaults/${vaultA}/bootstrap`, { only: [noteB] });
    expect(r.status).toBeLessThan(500);
    expect(JSON.stringify(r.json ?? {})).not.toContain(noteB);
    const sid = (r.json?.sessionId ?? r.json?.id) as string | undefined;
    if (sid) {
      const page = await app.fetch(
        new Request(`http://local/api/vaults/${vaultA}/bootstrap/${sid}?cursor=0&clientVersion=0.1.126`, {
          headers: { authorization: `Bearer ${tokenA}` },
        }),
      );
      const bytes = Buffer.from(await page.arrayBuffer());
      expect(bytes.includes(Buffer.from(noteB))).toBe(false);
    }
  });

  it("an access check about B's note does not answer for it", async () => {
    const r = await send(tokenA, "POST", `/api/vaults/${vaultA}/access-check`, { docIds: [noteB] });
    expect(JSON.stringify(r.json ?? {})).not.toMatch(/"(edit|view)"/);
  });
});

describe("a file of vault B asked for by id", () => {
  it("never gets a socket token: /sync-token looks ids up among files too", async () => {
    const r = await send(tokenA, "POST", "/api/sync-token", { docId: fileB });
    expect(r.status).toBe(403);
    expect(r.json?.error).toBe("token_wrong_vault");
  });
});
