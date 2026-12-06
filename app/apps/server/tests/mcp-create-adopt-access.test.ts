// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import { serve } from "@hono/node-server";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { pool } from "../src/db/pool.js";
import { createMcpToken } from "../src/mcp/tokens.js";
import { createAgent } from "../src/agents/service.js";
import { memoryDocWriter } from "./helpers/app.js";
import { resetDb } from "./helpers/db.js";
import { createOrg, signUp, type TestUser } from "./helpers/auth.js";
import { sealVault, seedDeny, seedFolder, seedMember, seedNote, seedUserVaultGrant, seedVault } from "./helpers/seed.js";

/**
 * MCP `create_note` / `create_folder` on a path an item already holds adopt
 * that item only when the caller can see it on its own, like HTTP
 * (`canAdoptDoc` / `canSeeFolder`, tests/adopt-hidden.test.ts). Edit access on
 * the parent folder is not enough: a group's No access or a per-person No
 * access hides one item inside a folder the caller edits. A refused adopt
 * names no id, and writes nothing; a note the caller can only view is adopted
 * but never written.
 */

const writer = memoryDocWriter();
const app = createApp({
  docWriter: writer,
  disconnectDoc: () => {},
  evictDoc: () => {},
  onRegistryChanged: () => {},
  onAclChanged: () => {},
});

let server: Server;
let baseUrl: string;
let rpcId = 0;

beforeAll(async () => {
  await new Promise<void>((resolve) => {
    server = serve({ fetch: app.fetch, port: 0 }, (info) => {
      baseUrl = `http://127.0.0.1:${info.port}`;
      resolve();
    }) as Server;
  });
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

async function call(token: string, name: string, args: Record<string, unknown>) {
  const response = await fetch(`${baseUrl}/api/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }),
  });
  const body = (await response.json()) as {
    result?: { structuredContent?: any; isError?: boolean; content?: Array<{ text: string }> };
  };
  return {
    isError: body.result?.isError ?? false,
    text: body.result?.content?.[0]?.text ?? "",
    data: body.result?.structuredContent,
    raw: JSON.stringify(body),
  };
}

async function groupWith(org: string, member: string): Promise<string> {
  const g = randomUUID();
  await pool.query("INSERT INTO access_groups (id, organization_id, name, auto_join) VALUES ($1, $2, $3, false)", [g, org, "G " + g.slice(0, 4)]);
  await pool.query("INSERT INTO access_group_members (group_id, organization_id, user_id) VALUES ($1, $2, $3)", [g, org, member]);
  return g;
}

async function groupRow(org: string, group: string, type: "folder" | "file", id: string, permission: "edit" | "view" | "denied") {
  await pool.query(
    `INSERT INTO shares (id, org_id, resource_type, resource_id, principal_type, principal_id, permission, access_revision)
     VALUES ($1, $2, $3, $4, 'group', $5, $6, 1)`,
    [randomUUID(), org, type, id, group, permission],
  );
}

describe("MCP create on a path an item already holds", () => {
  let owner: TestUser;
  let member: TestUser;
  let org: string;
  let vault: string;
  let team: string;
  let hiddenId: string;
  let deniedId: string;
  let viewId: string;
  let openId: string;
  let secretFolder: string;
  let token: string;
  let ownerToken: string;

  beforeEach(async () => {
    await resetDb();
    owner = await signUp("owner@mcp-adopt.test");
    member = await signUp("member@mcp-adopt.test");
    org = (await createOrg(owner, "MCP Adopt Co", "mcp-adopt-co")).id;
    await seedMember(org, member.userId, "member");
    vault = await seedVault(org);
    await sealVault(org);
    await seedUserVaultGrant(org, owner.userId, "edit");
    team = await seedFolder(vault, null, "Team", "Team", owner.userId);
    openId = await seedNote(vault, team, "Team/open.md", owner.userId);
    hiddenId = await seedNote(vault, team, "Team/salaries.md", owner.userId);
    deniedId = await seedNote(vault, team, "Team/reviews.md", owner.userId);
    viewId = await seedNote(vault, team, "Team/policy.md", owner.userId);
    secretFolder = await seedFolder(vault, team, "Secret", "Team/Secret", owner.userId);
    const g = await groupWith(org, member.userId);
    await groupRow(org, g, "folder", team, "edit");
    await groupRow(org, g, "file", hiddenId, "denied");
    await groupRow(org, g, "file", viewId, "view");
    await groupRow(org, g, "folder", secretFolder, "denied");
    await seedDeny(org, "file", deniedId, member.userId);
    token = (await createMcpToken({ userId: member.userId, organizationId: org }, "mcp-adopt-test")).token;
    ownerToken = (await createMcpToken({ userId: owner.userId, organizationId: org }, "mcp-adopt-owner")).token;
  });

  it("the member cannot read the hidden notes directly", async () => {
    expect((await call(token, "read_note", { vaultId: vault, docId: hiddenId })).isError).toBe(true);
    expect((await call(token, "read_note", { vaultId: vault, docId: deniedId })).isError).toBe(true);
  });

  for (const [label, path, id] of [
    ["a group's No access", "Team/salaries.md", () => hiddenId],
    ["their own No access", "Team/reviews.md", () => deniedId],
    ["a different spelling of the path", "team/SALARIES.md", () => hiddenId],
  ] as const) {
    it(`refuses a note hidden by ${label}: no id, nothing written`, async () => {
      const r = await call(token, "create_note", { vaultId: vault, relPath: path, content: "planted by member" });
      expect(r.isError).toBe(true);
      expect(r.raw).toContain("not_readable");
      expect(r.raw).not.toContain(id());
      expect(await writer.readContent(vault, id())).not.toContain("planted by member");
    });
  }

  it("adopts a note the member can only view, but never writes into it", async () => {
    const r = await call(token, "create_note", { vaultId: vault, relPath: "Team/policy.md", content: "planted by member" });
    expect(r.isError).toBe(false);
    expect(r.data?.docId).toBe(viewId);
    expect(r.data?.seeded).toBe(false);
    expect(await writer.readContent(vault, viewId)).not.toContain("planted by member");
  });

  it("still adopts, and fills, an empty note the member can edit", async () => {
    const r = await call(token, "create_note", { vaultId: vault, relPath: "Team/open.md", content: "hello" });
    expect(r.isError).toBe(false);
    expect(r.data?.docId).toBe(openId);
    expect(r.data?.seeded).toBe(true);
    expect(await writer.readContent(vault, openId)).toContain("hello");
  });

  it("still creates a note at a free path", async () => {
    const r = await call(token, "create_note", { vaultId: vault, relPath: "Team/new.md", content: "fresh" });
    expect(r.isError).toBe(false);
    expect(r.data?.adopted).toBe(false);
  });

  it("refuses a folder hidden from the member: no id", async () => {
    const r = await call(token, "create_folder", { vaultId: vault, name: "Secret", path: "Team/Secret" });
    expect(r.isError).toBe(true);
    expect(r.raw).toContain("not_readable");
    expect(r.raw).not.toContain(secretFolder);
  });

  it("still adopts a folder the member can see", async () => {
    const r = await call(token, "create_folder", { vaultId: vault, name: "Team", path: "Team" });
    // Team sits at the root of a sealed vault: the member cannot create there,
    // so this is refused for edit on the root, before any adopt.
    const sub = await seedFolder(vault, team, "Open", "Team/Open", owner.userId);
    const r2 = await call(token, "create_folder", { vaultId: vault, name: "Open", path: "Team/Open" });
    expect(r2.isError).toBe(false);
    expect(r2.data?.folderId).toBe(sub);
    expect(r2.data?.adopted).toBe(true);
    expect(r.raw).not.toContain("not_readable");
  });

  it("an agent account in the same group gets the same answers", async () => {
    const groupId = (await pool.query<{ group_id: string }>("SELECT group_id FROM access_group_members WHERE user_id = $1", [member.userId])).rows[0].group_id;
    const agent = await createAgent({ orgId: org, actorId: owner.userId, name: "Agent Test", groupIds: [groupId] });
    const agentToken = (await createMcpToken({ userId: agent.userId, organizationId: org }, "agent-adopt")).token;
    const hidden = await call(agentToken, "create_note", { vaultId: vault, relPath: "Team/salaries.md", content: "planted by agent" });
    expect(hidden.isError).toBe(true);
    expect(hidden.raw).not.toContain(hiddenId);
    expect(await writer.readContent(vault, hiddenId)).not.toContain("planted by agent");
    const view = await call(agentToken, "create_note", { vaultId: vault, relPath: "Team/policy.md", content: "planted by agent" });
    expect(view.data?.seeded).toBe(false);
    const folder = await call(agentToken, "create_folder", { vaultId: vault, name: "Secret", path: "Team/Secret" });
    expect(folder.isError).toBe(true);
    expect(folder.raw).not.toContain(secretFolder);
    const open = await call(agentToken, "create_note", { vaultId: vault, relPath: "Team/open.md" });
    expect(open.data?.docId).toBe(openId);
  });

  it("the owner still adopts everything", async () => {
    const n = await call(ownerToken, "create_note", { vaultId: vault, relPath: "Team/salaries.md" });
    expect(n.data?.docId).toBe(hiddenId);
    const f = await call(ownerToken, "create_folder", { vaultId: vault, name: "Secret", path: "Team/Secret" });
    expect(f.data?.folderId).toBe(secretFolder);
  });
});
