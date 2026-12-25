import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { withKickSlot } from "../src/crypto/backfill.js";
import { createMcpToken, verifyMcpToken } from "../src/mcp/tokens.js";
import { deleteFolderAs } from "../src/registry/delete-folder.js";
import { revokeMembership } from "../src/http/routes/orgs.js";
import { pool } from "../src/db/pool.js";
import { testAppDeps } from "./helpers/app.js";
import { resetDb } from "./helpers/db.js";
import { authHeaders, createOrg, signUp, type TestUser } from "./helpers/auth.js";
import { sealVault, seedFolder, seedMember, seedNote, seedShare, seedUserVaultGrant, seedVault } from "./helpers/seed.js";

/** Folders, notes and tokens: what is kept, and what happens at the same moment. */
const app = createApp(testAppDeps());
const deps = { disconnectDoc: () => {}, onAclChanged: () => {} } as never;
const call = (method: string, path: string, user: TestUser, body?: unknown) =>
  app.request(`/api${path}`, {
    method,
    headers: { ...authHeaders(user), "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

let owner: TestUser;
let member: TestUser;
let org: string;
let vault: string;
beforeEach(async () => {
  await resetDb();
  owner = await signUp("owner@rm.io");
  member = await signUp("member@rm.io");
  org = (await createOrg(owner, "RM", `rm-${Date.now()}`)).id;
  vault = await seedVault(org);
  await seedMember(org, member.userId, "member");
  await seedUserVaultGrant(org, owner.userId, "edit");
  await seedUserVaultGrant(org, member.userId, "edit");
});
afterAll(async () => {
  await pool.end();
});

describe("folders", () => {
  it("renaming one named with an emoji keeps every name inside it", async () => {
    const top = await seedFolder(vault, null, "📁 Plans 😀", "📁 Plans 😀", owner.userId);
    const sub = await seedFolder(vault, top, "s", "📁 Plans 😀/s", owner.userId);
    const note = await seedNote(vault, sub, "📁 Plans 😀/s/x.md", owner.userId);
    expect((await call("PATCH", `/folders/${top}`, owner, { name: "Team" })).status).toBe(200);
    const { rows } = await pool.query("SELECT rel_path FROM notes WHERE id = $1", [note]);
    expect(rows[0].rel_path).toBe("Team/s/x.md");
  });

  it("a delete never takes what a teammate adds meanwhile", async () => {
    const folder = await seedFolder(vault, null, "Mine", "Mine", member.userId);
    const teammate = await pool.connect();
    await teammate.query("BEGIN");
    await teammate.query(
      "INSERT INTO notes (id, vault_id, folder_id, title, rel_path, doc_id, created_by) VALUES ('late', $1, $2, 't', 'Mine/late.md', 'late', $3)",
      [vault, folder, owner.userId],
    );
    const deleting = deleteFolderAs({ orgId: org, userId: member.userId, folderId: folder, onlyIfEmpty: false });
    await new Promise((r) => setTimeout(r, 200));
    await teammate.query("COMMIT");
    teammate.release();
    expect(await deleting).toEqual({ ok: false, code: "folder_has_others_items" });
    const { rows } = await pool.query("SELECT deleted_at FROM notes WHERE id = 'late'");
    expect(rows[0].deleted_at).toBeNull();
  });

  it("a pinned folder someone can't see isn't named to them", async () => {
    await pool.query("DELETE FROM shares WHERE principal_id = $1", [member.userId]);
    await sealVault(org);
    const open = await seedFolder(vault, null, "Open", "Open", owner.userId);
    await seedFolder(vault, null, "Hidden plans", "Hidden plans", owner.userId);
    await seedShare(org, "folder", open, member.userId, "view");
    const pinnedItems = [{ kind: "folder", path: "Open" }, { kind: "folder", path: "Hidden plans" }, { kind: "note", docId: "n1" }];
    expect((await call("PUT", `/orgs/${org}/appearance`, owner, { settings: { pinnedItems } })).status).toBe(200);
    const read = async (u: TestUser) =>
      ((await (await call("GET", `/orgs/${org}/appearance`, u)).json()) as { settings: { pinnedItems: unknown[] } }).settings.pinnedItems;
    expect(await read(owner)).toEqual(pinnedItems);
    expect(await read(member)).toEqual([pinnedItems[0], pinnedItems[2]]);
  });
});

describe("notes", () => {
  it("keeps titles short and refuses ids nothing can be sealed under", async () => {
    const make = (docId: string, relPath: string) =>
      call("POST", "/notes", owner, { vaultId: vault, relPath, docId, title: "t".repeat(50_000) });
    expect((await make("fine-id", "a.md")).status).toBe(201);
    const { rows } = await pool.query("SELECT length(title) AS n FROM notes WHERE id = 'fine-id'");
    expect(rows[0].n).toBe(1024);
    expect((await make("a|b", "b.md")).status).toBe(409);
    expect((await call("POST", "/files", owner, { vaultId: vault, path: "c.pdf", docId: "c|d" })).status).toBe(409);
  });
});

describe("tokens", () => {
  it("50 for one person in one vault, with a short name", async () => {
    const auth = { userId: member.userId, organizationId: org };
    for (let i = 0; i < 50; i++) await createMcpToken(auth, "n".repeat(500));
    await expect(createMcpToken(auth, "one more")).rejects.toMatchObject({ code: "too_many_tokens" });
    const { rows } = await pool.query("SELECT max(length(name)) AS n FROM mcp_tokens");
    expect(rows[0].n).toBe(80);
    await createMcpToken({ userId: owner.userId, organizationId: org }, "someone else's");
  });

  it("end with the membership, for good", async () => {
    const { token } = await createMcpToken({ userId: member.userId, organizationId: org }, "t");
    expect(await verifyMcpToken(token)).toBeTruthy();
    await revokeMembership(deps, org, member.userId, "removed", owner.userId);
    await seedMember(org, member.userId, "member");
    expect(await verifyMcpToken(token)).toBeNull();
  });
});

it("few keyed vaults are worked on at once, and all of them in the end", async () => {
  let now = 0;
  let most = 0;
  let done = 0;
  await Promise.all(
    Array.from({ length: 20 }, () =>
      withKickSlot(async () => {
        most = Math.max(most, ++now);
        await new Promise((r) => setTimeout(r, 5));
        now--;
        done++;
      }),
    ),
  );
  expect([most, done]).toEqual([4, 20]);
});
