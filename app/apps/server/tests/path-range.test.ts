// SPDX-License-Identifier: Apache-2.0
//
// "Everything inside this folder" and "every path starting with this" are asked as a
// range of the path index instead of a LIKE over the whole vault. On names chosen to
// break it, they must pick exactly what plain string code picks, and nothing next door.
import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { pool } from "../src/db/pool.js";
import { listNotes, type ListedNote, type McpContext } from "../src/mcp/service.js";
import { subtreeAllEditable } from "../src/permissions/http-gates.js";
import { deleteFolderCascade, folderItemIds, insidePath, rewriteDescendantPaths } from "../src/registry/tree-ops.js";
import { memoryDocWriter } from "./helpers/app.js";
import { resetDb } from "./helpers/db.js";
import { seedFile, seedFolder, seedMember, seedNote, seedOrg, seedShare, seedUser, seedUserVaultGrant, seedVault } from "./helpers/seed.js";

const NAMES = ["Plans", "Plans0", "Plans 2", "Plans.x", "Plan", "Plans-", "100%_done", "100x_done", "a\\b", "Ärger", "😀 fun", "\u{10FFFF}", "zz/Plans"];
const byBytes = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));

let org: string, vault: string, owner: string, member: string;
let folders: Map<string, string>;
let notes: Map<string, { path: string; deleted: boolean; folder: string }>;
let files: Map<string, { path: string; folder: string }>;

beforeEach(async () => {
  await resetDb();
  org = await seedOrg("P", `path-${randomUUID().slice(0, 6)}`);
  vault = await seedVault(org);
  owner = await seedUser("owner@path.test");
  member = await seedUser("member@path.test");
  await seedMember(org, owner, "owner");
  await seedMember(org, member, "member");
  await seedUserVaultGrant(org, owner, "edit");
  folders = new Map([["zz", await seedFolder(vault, null, "zz", "zz")]]);
  notes = new Map();
  files = new Map();
  for (const name of NAMES) {
    const parent = name.startsWith("zz/") ? folders.get("zz")! : null;
    folders.set(name, await seedFolder(vault, parent, name.replace("zz/", ""), name));
    folders.set(`${name}/In`, await seedFolder(vault, folders.get(name)!, "In", `${name}/In`));
    for (const f of [name, `${name}/In`]) {
      for (const n of ["B.md", "a.md", "é.md"]) {
        notes.set(await seedNote(vault, folders.get(f)!, `${f}/${n}`), { path: `${f}/${n}`, deleted: false, folder: f });
      }
      const gone = await seedNote(vault, folders.get(f)!, `${f}/gone.md`);
      await pool.query("UPDATE notes SET deleted_at = now() WHERE id = $1", [gone]);
      notes.set(gone, { path: `${f}/gone.md`, deleted: true, folder: f });
      files.set(await seedFile(vault, folders.get(f)!, `${f}/p.pdf`), { path: `${f}/p.pdf`, folder: f });
    }
    // Rows whose folder id and path disagree: each belongs by one of the two.
    notes.set(await seedNote(vault, folders.get(name)!, `stray-${name.replace("/", "-")}.md`), { path: "", deleted: false, folder: name });
    notes.set(await seedNote(vault, null, `${name}/unfiled.md`), { path: `${name}/unfiled.md`, deleted: false, folder: "" });
  }
});

afterAll(async () => {
  await pool.end();
});

const within = (path: string, folder: string) => path.startsWith(`${folder}/`);
const ctx = (userId: string): McpContext =>
  ({
    auth: { userId, organizationId: org },
    docWriter: memoryDocWriter() as never,
    disconnectDoc: () => {},
    announceRegistryChange: () => {},
  }) as unknown as McpContext;

describe("one folder, by its range of paths", () => {
  it("a moved folder takes exactly its own items along, deleted ones too", async () => {
    for (const name of NAMES) {
      const before = (await pool.query<{ id: string; p: string }>("SELECT id, rel_path AS p FROM notes UNION ALL SELECT id, path FROM files UNION ALL SELECT id, path FROM folders")).rows;
      await rewriteDescendantPaths(pool, vault, name, "Moved/There");
      const after = (await pool.query<{ id: string; p: string }>("SELECT id, rel_path AS p FROM notes UNION ALL SELECT id, path FROM files UNION ALL SELECT id, path FROM folders")).rows;
      const want = before.map((r) => ({ id: r.id, p: within(r.p, name) ? `Moved/There${r.p.slice(name.length)}` : r.p }));
      const sort = (l: { id: string; p: string }[]) => l.sort((a, b) => byBytes(a.id, b.id));
      expect(sort(after)).toEqual(sort(want));
      await rewriteDescendantPaths(pool, vault, "Moved/There", name);
    }
  });

  it("a deleted folder takes exactly its own items along", async () => {
    for (const name of ["Plans", "100%_done", "a\\b", "😀 fun", "\u{10FFFF}"]) {
      const out = await deleteFolderCascade(pool, folders.get(name)!, owner);
      const inside = (i: { path: string; folder: string }) => within(i.path, name) || i.folder === name || i.folder === `${name}/In`;
      expect(out.deletedNoteIds.sort()).toEqual([...notes].filter(([, n]) => !n.deleted && inside(n)).map(([id]) => id).sort());
      expect(out.deletedFileIds.sort()).toEqual([...files].filter(([, f]) => inside(f)).map(([id]) => id).sort());
    }
  });

  it("one item someone may only read keeps the folder from being deleted by them", async () => {
    await seedShare(org, "folder", folders.get("Plans")!, member, "edit");
    // Filed at the root: it belongs to the folder by its path alone.
    expect(await subtreeAllEditable(pool, member, folders.get("Plans")!)).toBe(false);
    await pool.query("DELETE FROM notes WHERE rel_path = 'Plans/unfiled.md'");
    expect(await subtreeAllEditable(pool, member, folders.get("Plans")!)).toBe(true);
    expect(await subtreeAllEditable(pool, member, folders.get("Plans0")!)).toBe(false);
  });

  it("asks for the facts about many items together", async () => {
    let asked = 0;
    const counting = { query: (...a: Parameters<typeof pool.query>) => (asked++, pool.query(...a)) } as unknown as typeof pool;
    expect(await subtreeAllEditable(counting, owner, folders.get("Plans")!)).toBe(true);
    const few = asked;
    for (let i = 0; i < 60; i++) await seedNote(vault, folders.get("Plans")!, `Plans/n${i}.md`);
    asked = 0;
    expect(await subtreeAllEditable(counting, owner, folders.get("Plans")!)).toBe(true);
    expect(asked).toBe(few);
  });

  it("is found through the path index", async () => {
    const client = await pool.connect();
    try {
      // Enough rows for the choice of index to matter, until the ROLLBACK.
      await client.query("BEGIN");
      await client.query(
        `INSERT INTO notes (id, vault_id, title, rel_path, doc_id)
         SELECT 'n' || i, $1, 't', 'D' || i % 100 || '/n' || i, 'n' || i FROM generate_series(1, 5000) i`,
        [vault],
      );
      await client.query(
        "INSERT INTO files (id, vault_id, path) SELECT 'f' || i, $1, 'D' || i % 100 || '/f' || i FROM generate_series(1, 5000) i",
        [vault],
      );
      await client.query("ANALYZE notes, files");
      const plan = async (sql: string) =>
        (await client.query<{ "QUERY PLAN": string }>(`EXPLAIN ${sql}`)).rows.map((r) => r["QUERY PLAN"]).join("\n");
      expect(await plan(`SELECT id FROM notes WHERE vault_id = '${vault}' AND deleted_at IS NULL AND ${insidePath("rel_path", "'P'")}`)).toMatch(
        /notes_vault_relpath_c_idx[\s\S]*Index Cond:[^\n]*rel_path[^\n]*>= 'P\/'[^\n]*< 'P0'/,
      );
      const items = await plan(`WITH subtree AS (SELECT 'f'::text AS id) ${folderItemIds("files", `'${vault}'`, "'P'")}`);
      expect(items.match(/files_vault_path_c_idx/g)?.length).toBe(2);
      expect(items).toContain("files_folder_idx");
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });
});

describe("list_notes by the start of the path", () => {
  const live = () =>
    pool.query<{ p: string }>("SELECT rel_path AS p FROM notes WHERE deleted_at IS NULL").then((r) => r.rows.map((x) => x.p));

  it("gives what plain string code gives, whole and in pages", async () => {
    const all = await live();
    const prefixes = [undefined, "P", "Plans", "Plans/", "Plans/In/", "100%_", "a\\", "Ä", "😀", "\u{10FFFF}", "\uD7FF", "zz/P", "nothing"];
    for (const pathPrefix of prefixes) {
      const want = all.filter((p) => p.startsWith(pathPrefix ?? "")).sort(byBytes);
      const whole = (await listNotes(ctx(owner), vault, undefined, { pathPrefix })) as ListedNote[];
      expect(whole.map((n) => n.relPath), String(pathPrefix)).toEqual(want);
      const paged: string[] = [];
      let cursor: string | undefined;
      do {
        const page = (await listNotes(ctx(owner), vault, undefined, { pathPrefix, limit: 7, cursor })) as { results: ListedNote[]; nextCursor: string | null };
        paged.push(...page.results.map((n) => n.relPath));
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
      expect(paged, String(pathPrefix)).toEqual(want);
    }
  });

  it("a listing begun before pages were in byte order still ends complete", async () => {
    const { rows } = await pool.query<{ id: string; p: string }>("SELECT id, rel_path AS p FROM notes WHERE deleted_at IS NULL ORDER BY rel_path, id");
    const at = rows[9]!;
    let cursor: string | undefined = Buffer.from(JSON.stringify([at.p, at.id])).toString("base64url");
    const rest: string[] = [];
    do {
      const page = (await listNotes(ctx(owner), vault, undefined, { limit: 7, cursor })) as { results: ListedNote[]; nextCursor: string | null };
      rest.push(...page.results.map((n) => n.relPath));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(rest).toEqual(rows.slice(10).map((r) => r.p));
  });
});
