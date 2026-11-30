import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { pool } from "../src/db/pool.js";
import { resetDb } from "./helpers/db.js";
import { authHeaders, createOrg, signUp, type TestUser } from "./helpers/auth.js";
import { recordingAppDeps } from "./helpers/app.js";
import { seedFolder, seedMember, seedNote, seedVault, seedVaultGrant } from "./helpers/seed.js";

/** Two folders trading names (`mv A t && mv B A && mv t B` on a desktop). */

const rec = recordingAppDeps();
const app = createApp(rec.deps);
const req = (user: TestUser, method: string, path: string, body?: unknown) =>
  app.fetch(new Request(`http://local${path}`, { method, headers: authHeaders(user), body: body === undefined ? undefined : JSON.stringify(body) }));
const notePath = async (id: string) => (await pool.query("SELECT rel_path, folder_id FROM notes WHERE id = $1", [id])).rows[0];
const folderRow = async (id: string) => (await pool.query("SELECT path, name, parent_id FROM folders WHERE id = $1", [id])).rows[0];

describe("POST /api/folders/swap", () => {
  let owner: TestUser;
  let member: TestUser;
  let org: string;
  let vault: string;
  beforeEach(async () => {
    await resetDb();
    rec.reset();
    owner = await signUp(`owner+${randomUUID().slice(0, 6)}@swap.test`);
    org = (await createOrg(owner, "Swap", `swap-${randomUUID().slice(0, 6)}`)).id;
    member = await signUp(`member+${randomUUID().slice(0, 6)}@swap.test`);
    await seedMember(org, member.userId, "member");
    vault = await seedVault(org);
    await seedVaultGrant(org, "edit");
  });
  afterAll(async () => { await pool.end(); });

  it("swaps two folders' places: each keeps its id, its notes, files and subfolders, same names included", async () => {
    const p = await seedFolder(vault, null, "Projects", "Projects", owner.userId);
    const a = await seedFolder(vault, p, "Alpha", "Projects/Alpha", owner.userId);
    const b = await seedFolder(vault, null, "Beta", "Beta", owner.userId);
    const aSub = await seedFolder(vault, a, "Sub", "Projects/Alpha/Sub", owner.userId);
    const aReadme = await seedNote(vault, a, "Projects/Alpha/readme.md", owner.userId);
    const aDeep = await seedNote(vault, aSub, "Projects/Alpha/Sub/deep.md", owner.userId);
    const bReadme = await seedNote(vault, b, "Beta/readme.md", owner.userId);
    const file = randomUUID();
    await pool.query("INSERT INTO files (id, vault_id, folder_id, path, created_by) VALUES ($1, $2, $3, $4, $5)", [file, vault, b, "Beta/pic.png", owner.userId]);

    const res = await req(owner, "POST", "/api/folders/swap", { a, b });
    expect(res.status).toBe(200);
    expect(await folderRow(a)).toEqual({ path: "Beta", name: "Beta", parent_id: null });
    expect(await folderRow(b)).toEqual({ path: "Projects/Alpha", name: "Alpha", parent_id: p });
    expect((await folderRow(aSub)).path).toBe("Beta/Sub");
    expect(await notePath(aReadme)).toEqual({ rel_path: "Beta/readme.md", folder_id: a });
    expect(await notePath(aDeep)).toEqual({ rel_path: "Beta/Sub/deep.md", folder_id: aSub });
    expect(await notePath(bReadme)).toEqual({ rel_path: "Projects/Alpha/readme.md", folder_id: b });
    expect((await pool.query("SELECT path FROM files WHERE id = $1", [file])).rows[0].path).toBe("Projects/Alpha/pic.png");
    expect((await pool.query("SELECT count(*)::int AS n FROM folders WHERE path LIKE '%.swap-%'")).rows[0].n).toBe(0);
  });

  it("a member who did not make both folders is refused, and nothing moves", async () => {
    const a = await seedFolder(vault, null, "A", "A", member.userId);
    const b = await seedFolder(vault, null, "B", "B", owner.userId);
    const res = await req(member, "POST", "/api/folders/swap", { a, b });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { code: string }).code).toBe("rename_not_creator");
    expect((await folderRow(a)).path).toBe("A");
    expect((await folderRow(b)).path).toBe("B");
  });

  it("refuses a folder and one inside it, and the same folder twice", async () => {
    const a = await seedFolder(vault, null, "A", "A", owner.userId);
    const sub = await seedFolder(vault, a, "Sub", "A/Sub", owner.userId);
    expect((await req(owner, "POST", "/api/folders/swap", { a, b: sub })).status).toBe(400);
    expect((await req(owner, "POST", "/api/folders/swap", { a, b: a })).status).toBe(400);
    expect((await folderRow(sub)).path).toBe("A/Sub");
  });

  it("is advertised in /health", async () => {
    const res = await app.fetch(new Request("http://local/health"));
    expect(((await res.json()) as { features: string[] }).features).toContain("folder-swap");
  });
  it("a ring of three: each folder takes the next one's place in one step", async () => {
    const a = await seedFolder(vault, null, "A", "A", owner.userId);
    const b = await seedFolder(vault, null, "B", "B", owner.userId);
    const cc = await seedFolder(vault, null, "C", "C", owner.userId);
    const na = await seedNote(vault, a, "A/readme.md", owner.userId);
    const nb = await seedNote(vault, b, "B/readme.md", owner.userId);
    const nc = await seedNote(vault, cc, "C/readme.md", owner.userId);
    const res = await req(owner, "POST", "/api/folders/swap", { cycle: [a, b, cc] });
    expect(res.status).toBe(200);
    expect((await folderRow(a)).path).toBe("B");
    expect((await folderRow(b)).path).toBe("C");
    expect((await folderRow(cc)).path).toBe("A");
    expect(await notePath(na)).toEqual({ rel_path: "B/readme.md", folder_id: a });
    expect(await notePath(nb)).toEqual({ rel_path: "C/readme.md", folder_id: b });
    expect(await notePath(nc)).toEqual({ rel_path: "A/readme.md", folder_id: cc });
    const bad = await req(owner, "POST", "/api/folders/swap", { cycle: [a, a, b] });
    expect(bad.status).toBe(400);
  });
});
