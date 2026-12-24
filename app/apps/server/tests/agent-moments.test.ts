import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { pool } from "../src/db/pool.js";
import { createMcpToken } from "../src/mcp/tokens.js";
import { handleMcpToken, revokeUserOAuthGrants } from "../src/mcp/oauth-token-endpoint.js";
import { TokenBuckets, toolCallCost } from "../src/mcp/rate-limit.js";
import { effectivePermission } from "../src/permissions/resolver.js";
import { createKickFanout, type LocalKicks } from "../src/sync/kicks.js";
import { testAppDeps } from "./helpers/app.js";
import { resetDb } from "./helpers/db.js";
import { sealVault, seedBlob, seedFolder, seedMember, seedNote, seedOrg, seedShare, seedUser, seedVault } from "./helpers/seed.js";

/** AI tools and connectors: what they are told, and what ends when it should. */
const app = createApp(testAppDeps());
let owner: string;
let member: string;
let org: string;
let vault: string;
beforeEach(async () => {
  await resetDb();
  owner = await seedUser(`owner-${randomUUID()}@am.io`);
  member = await seedUser(`member-${randomUUID()}@am.io`);
  org = await seedOrg("AM", `am-${randomUUID()}`);
  await seedMember(org, owner, "owner");
  await seedMember(org, member, "member");
  vault = await seedVault(org);
});
afterAll(async () => {
  await pool.end();
});

async function asMember() {
  const { token } = await createMcpToken({ userId: member, organizationId: org }, "t");
  return async (name: string, args: unknown) => {
    const res = await app.request("/api/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    const { result } = (await res.json()) as { result: { isError?: boolean; content: { text: string }[] } };
    return { error: result.isError === true, text: result.content[0]!.text };
  };
}

describe("what a hidden thing answers", () => {
  it("is what a missing one answers", async () => {
    await sealVault(org);
    const open = await seedFolder(vault, null, "Open", "Open", owner);
    await seedShare(org, "folder", open, member, "edit");
    const secret = await seedFolder(vault, null, "Layoffs", "Layoffs", owner);
    await seedBlob(vault, org, "Layoffs/list.pdf", {});
    const tool = await asMember();
    const same = async (name: string, hidden: object, missing: object, swap: [string, string]) => {
      const [a, b] = [await tool(name, hidden), await tool(name, missing)];
      expect(a.error).toBe(true);
      expect(a.text.replaceAll(...swap)).toBe(b.text);
      return a.text;
    };
    await same("create_note", { vaultId: vault, relPath: "Layoffs/x.md" }, { vaultId: vault, relPath: "Nothing/x.md" }, ["Layoffs", "Nothing"]);
    await same("create_folder", { vaultId: vault, name: "x", path: "Layoffs/x" }, { vaultId: vault, name: "x", path: "Nothing/x" }, ["Layoffs", "Nothing"]);
    const named = await same("create_note", { vaultId: vault, relPath: "Open/x.md", folderId: secret }, { vaultId: vault, relPath: "Open/x.md", folderId: "nope" }, ["", ""]);
    expect(named).not.toContain("Layoffs");
    await same("read_attachment_text", { vaultId: vault, relPath: "Layoffs/list.pdf" }, { vaultId: vault, relPath: "Nothing/list.pdf" }, ["Layoffs", "Nothing"]);
    expect((await tool("create_note", { vaultId: vault, relPath: "Open/x.md" })).error).toBe(false);
  });
});

describe("a connector being answered while the person ends all of them", () => {
  it("gets nothing", async () => {
    await pool.query(`INSERT INTO "oauthApplication" (id, name, "clientId", "redirectUrls", type) VALUES ('c', 'C', 'c', 'https://x', 'public')`);
    const row = (id: string, a: string, r: string) =>
      pool.query(
        `INSERT INTO "oauthAccessToken" (id, "accessToken", "refreshToken", "accessTokenExpiresAt", "refreshTokenExpiresAt", "clientId", "userId", scopes)
         VALUES ($1, $2, $3, now() + interval '1 hour', now() + interval '7 days', 'c', $4, 'openid')`,
        [id, a, r, owner],
      );
    await row("old", "access-old", "refresh-old");
    const ask = () =>
      new Request("http://x/api/auth/mcp/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "grant_type=refresh_token&client_id=c&refresh_token=refresh-old",
      });
    const res = await handleMcpToken(ask(), async () => {
      await revokeUserOAuthGrants(pool, owner);
      await row("new", "access-new", "refresh-new");
      return Response.json({ access_token: "access-new", refresh_token: "refresh-new" });
    }, pool);
    expect(res.status).toBe(400);
    expect((await pool.query(`SELECT 1 FROM "oauthAccessToken" WHERE "userId" = $1`, [owner])).rows).toEqual([]);
  });
});

it("a listing costs what it reads", () => {
  expect(toolCallCost("list_notes", { pathPrefix: "" })).toBe(toolCallCost("list_notes", {}));
  const buckets = new TokenBuckets({ perMinute: 60, burst: 10 } as never);
  expect(buckets.take("k", 1, 0).ok).toBe(true);
  buckets.charge("k", 100, 0);
  expect(buckets.take("k", 1, 5_000).ok).toBe(false);
  expect(buckets.take("k", 1, 60_000).ok).toBe(true);
});

it("a whole vault's note sockets close on every server", async () => {
  const handlers: Array<(p: Uint8Array) => void> = [];
  const pubsub = { subscribe: async (_: string, h: never) => void handlers.push(h), publish: async (_: string, p: Uint8Array) => handlers.forEach((h) => h(p)) } as never;
  const closed: string[] = [];
  const local = (name: string): LocalKicks => ({ doc() {}, async evict() {}, user() {}, vault: (v) => void closed.push(`${name}:${v}`) });
  const one = await createKickFanout(pubsub, local("one"));
  await createKickFanout(pubsub, local("two"));
  one.vault("v");
  expect(closed).toEqual(["one:v", "two:v"]);
});

describe("ids and history", () => {
  it("a deleted file's id is nobody else's", async () => {
    await pool.query("INSERT INTO file_tombstones (id, vault_id, path) VALUES ('gone', $1, 'a.pdf')", [vault]);
    const other = await seedVault(await seedOrg("Other", `o-${randomUUID()}`));
    await expect(seedNote(other, null, "x.md", member, "gone")).rejects.toThrow(/doc_id_conflict/);
    await seedNote(vault, null, "x.md", member, "gone");
  });

  it("of two things with one id, the first decides", async () => {
    await sealVault(org);
    const mine = await seedOrg("Mine", `m-${randomUUID()}`);
    await seedMember(mine, member, "owner");
    const foreign = await seedVault(mine);
    await pool.query("INSERT INTO files (id, vault_id, path, created_at) VALUES ('twice', $1, 'a.pdf', now() - interval '1 day')", [vault]);
    await pool.query("ALTER TABLE notes DISABLE TRIGGER notes_doc_id_one_kind");
    try {
      await seedNote(foreign, null, "x.md", member, "twice");
    } finally {
      await pool.query("ALTER TABLE notes ENABLE TRIGGER notes_doc_id_one_kind");
    }
    expect(await effectivePermission(member, "twice")).toBe("none");
  });

  it("letting a group raise someone is in the access history", async () => {
    await pool.query("INSERT INTO access_groups (id, organization_id, name) VALUES ('g', $1, 'G')", [org]);
    await pool.query("INSERT INTO access_group_members (group_id, user_id, organization_id) VALUES ('g', $1, $2)", [member, org]);
    await pool.query(
      "INSERT INTO access_group_raises (group_id, user_id, organization_id, resource_type, resource_id, created_by) VALUES ('g', $1, $2, 'vault', $2, $3)",
      [member, org, owner],
    );
    await pool.query("DELETE FROM access_group_members WHERE group_id = 'g'");
    const { rows } = await pool.query("SELECT action, actor_user_id FROM access_audit WHERE entity_type = 'access_group_raises' ORDER BY id");
    expect(rows).toEqual([{ action: "insert", actor_user_id: owner }, { action: "delete", actor_user_id: null }]);
  });
});
