// SPDX-License-Identifier: Apache-2.0
//
// Agent accounts (#435): a vault member that is not a person. Owners and
// admins create it, give it access like anyone, and make MCP keys for it. It
// never signs in, never gets mail, never manages anything, and never takes a
// seat: Free includes one on top of the 2 people, Team up to a hidden ceiling.
import { randomBytes, randomUUID } from "node:crypto";
import type { Server } from "@hocuspocus/server";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/http/app.js";
import { pool } from "../src/db/pool.js";
import { config } from "../src/config.js";
import { auth } from "../src/auth/auth.js";
import { createDocWriter } from "../src/mcp/doc-writer.js";
import type { SyncContext } from "../src/sync/hocuspocus.js";
import { resetMcpBadTokens } from "../src/http/routes/mcp.js";
import { memoryOutbox, sendMail } from "../src/email/mailer.js";
import { __clearResetThrottle } from "../src/http/routes/password-reset.js";
import { ensureAccountForOrg } from "../src/billing/accounts.js";
import { resolveAccountPlan } from "../src/billing/plan.js";
import { seatCount } from "../src/billing/entitlements.js";
import { agentEmail } from "../src/agents/address.js";
import { makeVkCheck } from "../src/crypto/vk-check.js";
import { vaultKeyCache } from "../src/crypto/key-cache.js";
import { pendingKeyCache } from "../src/crypto/conversion.js";
import { CLIENT_VERSION_HEADER, VAULT_KEYS_MIN_DESKTOP } from "../src/http/client-version.js";
import { testAppDeps } from "./helpers/app.js";
import { resetDb } from "./helpers/db.js";
import { authHeaders, createOrg, signUp, type TestUser } from "./helpers/auth.js";
import { markEncryptionRequested, sealVault, seedFolder, seedMember, seedNote, seedVault } from "./helpers/seed.js";

const server = { hocuspocus: { documents: new Map() } } as unknown as Server<SyncContext>;
const app = createApp(testAppDeps({ docWriter: createDocWriter(server) }));
const mutable = config as unknown as { billingModel: "vault" | "team" };
const originalModel = mutable.billingModel;
const b64 = (b: Buffer) => b.toString("base64");

function api(user: TestUser, method: string, path: string, body?: unknown, vk?: Buffer) {
  return app.request(`/api${path}`, {
    method,
    headers: {
      ...authHeaders(user),
      [CLIENT_VERSION_HEADER]: VAULT_KEYS_MIN_DESKTOP,
      ...(vk ? { "x-baalda-vk": b64(vk) } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

let rpcId = 0;
async function tool(token: string, name: string, args: Record<string, unknown> = {}) {
  const res = await app.request("/api/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }),
  });
  if (res.status !== 200) return { status: res.status, isError: true, data: undefined as any, text: "" };
  const body = (await res.json()) as {
    result?: { isError?: boolean; structuredContent?: any; content?: Array<{ text: string }> };
  };
  return {
    status: res.status,
    isError: body.result?.isError ?? false,
    data: body.result?.structuredContent,
    text: body.result?.content?.[0]?.text ?? "",
  };
}

let owner: TestUser;
let admin: TestUser;
let member: TestUser;
let org: string;
let vault: string;
let folders: { open: string; other: string };
let notes: { open: string; other: string; root: string };

async function makeAgent(by: TestUser, body: Record<string, unknown>) {
  const res = await api(by, "POST", `/orgs/${org}/agents`, body);
  return { status: res.status, body: (await res.json()) as any };
}
async function makeKey(by: TestUser, agentId: string, vk?: Buffer) {
  const res = await api(by, "POST", `/orgs/${org}/agents/${agentId}/keys`, { name: "VPS" }, vk);
  return { status: res.status, body: (await res.json()) as any };
}

async function baseSetup() {
  await resetDb();
  resetMcpBadTokens();
  owner = await signUp(`owner-${randomBytes(3).toString("hex")}@agents.test`);
  admin = await signUp(`admin-${randomBytes(3).toString("hex")}@agents.test`);
  member = await signUp(`member-${randomBytes(3).toString("hex")}@agents.test`);
  org = (await createOrg(owner, "Agents", `agents-${Date.now()}-${randomBytes(2).toString("hex")}`)).id;
  await seedMember(org, admin.userId, "admin");
  await seedMember(org, member.userId, "member");
  vault = await seedVault(org);
  await sealVault(org); // Only what's shared, like every new vault
  const open = await seedFolder(vault, null, "Open", "Open", owner.userId);
  const other = await seedFolder(vault, null, "Other", "Other", owner.userId);
  folders = { open, other };
  notes = {
    open: await seedNote(vault, open, "Open/a.md", owner.userId),
    other: await seedNote(vault, other, "Other/b.md", owner.userId),
    root: await seedNote(vault, null, "root.md", owner.userId),
  };
}

afterAll(async () => {
  mutable.billingModel = originalModel;
  await pool.end();
});

describe("agent accounts: who, access, keys, removal", () => {
  beforeEach(baseSetup);

  it("owners and admins create agents; members can't; the roster labels them and shows no address", async () => {
    const byOwner = await makeAgent(owner, { name: "Research agent" });
    expect(byOwner.status).toBe(201);
    expect(byOwner.body.agent.name).toBe("Research agent");
    expect((await makeAgent(admin, { name: "Content agent" })).status).toBe(201);
    const refused = await makeAgent(member, { name: "Mine" });
    expect(refused.status).toBe(403);
    expect(refused.body.code).toBe("agent_manager_required");
    expect((await makeAgent(owner, { name: "  " })).status).toBe(400);
    expect((await makeAgent(owner, { name: "x".repeat(61) })).status).toBe(400);

    const list = (await (await api(admin, "GET", `/orgs/${org}/agents`)).json()) as any;
    expect(list.agents.map((a: any) => a.name)).toEqual(["Content agent", "Research agent"]);
    expect((await api(member, "GET", `/orgs/${org}/agents`)).status).toBe(403);

    const overview = (await (await api(owner, "GET", `/orgs/${org}/members/overview`)).json()) as any;
    const agentRow = overview.members.find((m: any) => m.userId === byOwner.body.agent.userId);
    expect(agentRow).toMatchObject({ agent: true, email: "", role: "member", name: "Research agent" });
    expect(overview.members.filter((m: any) => m.agent)).toHaveLength(2);
    // Plain members see agents in the read-only roster, without an address too.
    const plain = (await (await api(member, "GET", `/orgs/${org}/members/overview`)).json()) as any;
    expect(plain.members.find((m: any) => m.agent).email).toBe("");
  });

  it("an agent starts with exactly the access chosen: no auto-join group, no join default", async () => {
    const made = await api(owner, "POST", `/orgs/${org}/groups`, { name: "Everyone", autoJoin: true });
    expect(made.status).toBe(201);
    const group = ((await made.json()) as { id: string }).id;
    await pool.query("UPDATE access_groups SET auto_join = true WHERE id = $1", [group]);
    await pool.query(
      `INSERT INTO shares (id, org_id, resource_type, resource_id, principal_type, principal_id, permission)
       VALUES ($1, $2, 'vault', $2, 'group', $3, 'edit')`,
      [randomUUID(), org, group],
    );
    // A person added the same way joins the auto-join group (the control).
    const person = await signUp("person@agents.test");
    await seedMember(org, person.userId, "member");
    const joined = await pool.query("SELECT 1 FROM access_group_members WHERE user_id = $1", [person.userId]);
    expect(joined.rowCount).toBe(1);

    const agent = (await makeAgent(owner, { name: "Quiet" })).body.agent.userId as string;
    const inGroups = await pool.query("SELECT 1 FROM access_group_members WHERE user_id = $1", [agent]);
    expect(inGroups.rowCount).toBe(0);
    const key = (await makeKey(owner, agent)).body.token as string;
    const listed = await tool(key, "list_notes", { vaultId: vault });
    expect(listed.isError, listed.text).toBe(false);
    expect(JSON.stringify(listed.data)).not.toContain("Open/a.md");
    expect((await tool(key, "read_note", { docId: notes.open })).isError).toBe(true);
  });

  it("Can view everything reads but can't write; Can edit everything writes, and what it creates is its own", async () => {
    const viewer = (await makeAgent(owner, { name: "Reader", access: "view" })).body.agent.userId as string;
    const vKey = (await makeKey(owner, viewer)).body.token as string;
    expect((await tool(vKey, "read_note", { docId: notes.other })).isError).toBe(false);
    expect((await tool(vKey, "update_note", { docId: notes.other, content: "nope" })).isError).toBe(true);
    expect((await tool(vKey, "create_note", { vaultId: vault, relPath: "Open/new.md", content: "x" })).isError).toBe(true);

    const editor = (await makeAgent(owner, { name: "Writer", access: "edit" })).body.agent.userId as string;
    const eKey = (await makeKey(admin, editor)).body.token as string;
    expect((await tool(eKey, "update_note", { docId: notes.other, content: "edited by agent" })).isError).toBe(false);
    expect((await tool(eKey, "read_note", { docId: notes.other })).data.content).toBe("edited by agent");
    const created = await tool(eKey, "create_note", { vaultId: vault, relPath: "Open/agent.md", content: "hello" });
    expect(created.isError, created.text).toBe(false);
    const { rows } = await pool.query("SELECT created_by FROM notes WHERE rel_path = 'Open/agent.md'");
    expect(rows[0].created_by).toBe(editor);
    // The creator rule holds for agents: it may delete its own note, not the owner's.
    const delOwn = await tool(eKey, "delete_note", { docId: (await pool.query("SELECT id FROM notes WHERE rel_path = 'Open/agent.md'")).rows[0].id });
    expect(delOwn.isError, delOwn.text).toBe(false);
    const delOther = await tool(eKey, "delete_note", { docId: notes.other });
    expect(delOther.isError).toBe(true);
    // Owner/admin-only tools stay closed.
    expect((await tool(eKey, "list_access_audit", { vaultId: vault })).isError).toBe(true);
  });

  it("groups give an agent folder access like a person; level and groups together are refused", async () => {
    const made = await api(owner, "POST", `/orgs/${org}/groups`, { name: "Content" });
    const group = ((await made.json()) as { id: string }).id;
    await pool.query(
      `INSERT INTO shares (id, org_id, resource_type, resource_id, principal_type, principal_id, permission)
       VALUES ($1, $2, 'folder', $3, 'group', $4, 'edit')`,
      [randomUUID(), org, folders.open, group],
    );
    expect((await makeAgent(owner, { name: "Both", access: "view", groupIds: [group] })).body.code).toBe("access_or_groups");
    expect((await makeAgent(owner, { name: "Ghost", groupIds: ["no-such-group"] })).status).toBe(404);
    const agent = (await makeAgent(owner, { name: "Content agent", groupIds: [group] })).body.agent.userId as string;
    const key = (await makeKey(owner, agent)).body.token as string;
    expect((await tool(key, "update_note", { docId: notes.open, content: "in the content folder" })).isError).toBe(false);
    expect((await tool(key, "read_note", { docId: notes.other })).isError).toBe(true);
    expect((await tool(key, "update_note", { docId: notes.other, content: "x" })).isError).toBe(true);
    // Taking it out of the group takes the access away on the next call.
    expect((await api(owner, "DELETE", `/orgs/${org}/groups/${group}/members/${agent}`)).status).toBe(200);
    expect((await tool(key, "read_note", { docId: notes.open })).isError).toBe(true);
  });

  it("an agent is always a plain member", async () => {
    const agent = (await makeAgent(owner, { name: "A" })).body.agent.userId as string;
    const res = await api(owner, "PATCH", `/orgs/${org}/members/${agent}`, { role: "admin" });
    expect(res.status).toBe(409);
    expect(((await res.json()) as any).error).toBe("agent_role_fixed");
    const { rows } = await pool.query(`SELECT role FROM member WHERE "userId" = $1`, [agent]);
    expect(rows[0].role).toBe("member");
  });

  it("an agent being set up (Add agent window open) is seen by nobody, gets no keys, and only finishing adds it", async () => {
    const made = await api(owner, "POST", `/orgs/${org}/groups`, { name: "Writers" });
    const group = ((await made.json()) as { id: string }).id;
    const draft = await makeAgent(owner, { name: "Agent Brown", draft: true, groupIds: [group] });
    expect(draft.status).toBe(201);
    const id = draft.body.agent.userId as string;
    const seenBy = async (who: TestUser) => {
      const overview = JSON.stringify(await (await api(who, "GET", `/orgs/${org}/members/overview`)).json());
      const groups = JSON.stringify(await (await api(who, "GET", `/orgs/${org}/groups`)).json());
      return overview.includes(id) || groups.includes(id);
    };
    expect(await seenBy(admin)).toBe(false);
    expect(await seenBy(member)).toBe(false);
    const listed = (await (await api(admin, "GET", `/orgs/${org}/agents`)).json()) as any;
    expect(listed.agents.some((a: any) => a.userId === id)).toBe(false);
    const key = await makeKey(owner, id);
    expect(key.status).toBe(409);
    expect(key.body.code).toBe("agent_not_finished");
    // Its board can still be written while it is being set up.
    const bulk = await api(owner, "POST", `/orgs/${org}/access/bulk`, {
      resources: [{ resourceType: "vault", resourceId: org }], audience: { type: "users", userIds: [id] }, mode: "readonly",
    });
    expect(bulk.status).toBeLessThan(300);

    const done = await api(owner, "POST", `/orgs/${org}/agents/${id}/finish`, {});
    expect(done.status).toBe(200);
    expect(await seenBy(admin)).toBe(true);
    expect((await makeKey(owner, id)).status).toBe(201);
    const after = (await (await api(admin, "GET", `/orgs/${org}/agents`)).json()) as any;
    expect(after.agents.some((a: any) => a.userId === id)).toBe(true);
  });

  it("cancelling an agent being set up leaves no trace; one left over an hour is cleared by the next add", async () => {
    const a = await makeAgent(owner, { name: "Agent Echo", draft: true });
    const idA = a.body.agent.userId as string;
    expect((await api(owner, "DELETE", `/orgs/${org}/agents/${idA}`)).status).toBe(200);
    expect((await pool.query('SELECT 1 FROM "user" WHERE id = $1', [idA])).rowCount).toBe(0);
    expect((await pool.query("SELECT 1 FROM agent_accounts WHERE user_id = $1", [idA])).rowCount).toBe(0);

    const b = await makeAgent(owner, { name: "Agent Nova", draft: true });
    const idB = b.body.agent.userId as string;
    await pool.query("UPDATE agent_accounts SET draft_since = now() - interval '2 hours' WHERE user_id = $1", [idB]);
    const fresh = await makeAgent(owner, { name: "Agent Sage", draft: true });
    expect(fresh.status).toBe(201);
    expect((await pool.query('SELECT 1 FROM "user" WHERE id = $1', [idB])).rowCount).toBe(0);
    expect((await pool.query('SELECT 1 FROM member WHERE "userId" = $1', [idB])).rowCount).toBe(0);
    // A finished agent is never cleared that way.
    const kept = await makeAgent(owner, { name: "Agent Fox" });
    await pool.query("UPDATE agent_accounts SET created_at = now() - interval '2 hours' WHERE user_id = $1", [kept.body.agent.userId]);
    await makeAgent(admin, { name: "Agent Kiwi", draft: true });
    expect((await pool.query('SELECT 1 FROM member WHERE "userId" = $1', [kept.body.agent.userId])).rowCount).toBe(1);
  });

  it("keys: listed, made, revoked; only owners/admins; another vault's agent is unknown", async () => {
    const agent = (await makeAgent(owner, { name: "K" })).body.agent.userId as string;
    const k1 = await makeKey(owner, agent);
    expect(k1.status).toBe(201);
    expect(k1.body.token).toMatch(/^mcp_/);
    expect((await makeKey(member, agent)).status).toBe(403);
    const keys = (await (await api(admin, "GET", `/orgs/${org}/agents/${agent}/keys`)).json()) as any;
    expect(keys.keys).toHaveLength(1);
    expect(JSON.stringify(keys)).not.toContain(k1.body.token);
    expect((await tool(k1.body.token, "list_vaults")).isError).toBe(false);
    expect((await api(owner, "DELETE", `/orgs/${org}/agents/${agent}/keys/${k1.body.id}`)).status).toBe(200);
    expect((await tool(k1.body.token, "list_vaults")).status).toBe(401);
    // The agent's keys don't show among the owner's own.
    const own = (await (await api(owner, "GET", "/mcp/tokens")).json()) as any;
    expect(own.tokens).toHaveLength(0);
    // An agent of another vault answers 404 here.
    const other = await createOrg(owner, "Other", `other-${Date.now()}`);
    const foreign = await api(owner, "POST", `/orgs/${other.id}/agents`, { name: "F" });
    const fId = ((await foreign.json()) as any).agent.userId as string;
    expect((await api(owner, "GET", `/orgs/${org}/agents/${fId}/keys`)).status).toBe(404);
  });

  it("removing an agent stops its keys at once, by the agent route or the member route", async () => {
    const a = (await makeAgent(owner, { name: "Gone", access: "edit" })).body.agent.userId as string;
    const ka = (await makeKey(owner, a)).body.token as string;
    expect((await tool(ka, "read_note", { docId: notes.root })).isError).toBe(false);
    expect((await api(admin, "DELETE", `/orgs/${org}/agents/${a}`)).status).toBe(200);
    expect((await tool(ka, "read_note", { docId: notes.root })).status).toBe(401);
    expect((await pool.query("SELECT 1 FROM mcp_tokens WHERE user_id = $1", [a])).rowCount).toBe(0);
    expect((await pool.query("SELECT 1 FROM shares WHERE principal_id = $1", [a])).rowCount).toBe(0);
    expect((await pool.query("SELECT removed_at FROM agent_accounts WHERE user_id = $1", [a])).rows[0].removed_at).not.toBeNull();
    // History still names it.
    expect((await pool.query('SELECT name FROM "user" WHERE id = $1', [a])).rows[0].name).toBe("Gone");
    expect((await api(owner, "GET", `/orgs/${org}/agents/${a}/keys`)).status).toBe(404);

    // An older desktop removes it as a member: its keys go too.
    const b = (await makeAgent(owner, { name: "Old way" })).body.agent.userId as string;
    await makeKey(owner, b);
    expect((await api(owner, "DELETE", `/orgs/${org}/members/${b}`)).status).toBe(200);
    expect((await pool.query("SELECT 1 FROM mcp_tokens WHERE user_id = $1", [b])).rowCount).toBe(0);
    expect((await pool.query("SELECT removed_at FROM agent_accounts WHERE user_id = $1", [b])).rows[0].removed_at).not.toBeNull();
  });

  it("deleting the vault retires its agents", async () => {
    const a = (await makeAgent(owner, { name: "V" })).body.agent.userId as string;
    const k = (await makeKey(owner, a)).body.token as string;
    expect((await api(owner, "DELETE", `/orgs/${org}`, { confirmName: "Agents" })).status).toBeLessThan(300);
    expect((await tool(k, "list_vaults")).status).toBe(401);
    expect((await pool.query("SELECT removed_at FROM agent_accounts WHERE user_id = $1", [a])).rows[0].removed_at).not.toBeNull();
  });

  it("an agent never signs in, gets no reset link, and no mail goes to its address", async () => {
    const a = (await makeAgent(owner, { name: "Silent" })).body.agent.userId as string;
    const email = agentEmail(a);
    // No password: email sign-in fails.
    const signIn = await app.request("/api/auth/sign-in/email", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, password: "anything-at-all-123" }),
    });
    expect(signIn.status).toBeGreaterThanOrEqual(400);
    // Any other road to a session is refused by the session hook.
    const ctx = await auth.$context;
    await expect(ctx.internalAdapter.createSession(a)).rejects.toBeTruthy();
    expect((await pool.query('SELECT 1 FROM session WHERE "userId" = $1', [a])).rowCount).toBe(0);
    // Password reset answers as for an unknown address and sends nothing.
    __clearResetThrottle();
    memoryOutbox.length = 0;
    const reset = await app.request("/api/password-reset/request", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email }),
    });
    expect(reset.status).toBe(404);
    // The mailer drops any `.invalid` address, whoever sends.
    await sendMail({ to: email, subject: "x", text: "x", html: "x" } as never);
    expect(memoryOutbox.filter((m) => m.to === email)).toHaveLength(0);
    // Nobody can invite that address.
    const invite = await api(owner, "POST", `/orgs/${org}/invitations`, { emails: [email] });
    expect(invite.status).toBe(400);
  });
});

describe("agent accounts: seats", () => {
  beforeEach(async () => {
    await baseSetup();
    process.env.POLAR_ACCESS_TOKEN = "test-polar-access-token";
    process.env.BAALDA_DEPLOYMENT = "cloud";
    mutable.billingModel = "team";
    // Free account: owner + one member (the admin row is dropped to stay at 2).
    await pool.query(`DELETE FROM member WHERE "userId" = $1`, [admin.userId]);
    await ensureAccountForOrg(pool, org);
  });
  afterEach(() => {
    delete process.env.POLAR_ACCESS_TOKEN;
    delete process.env.BAALDA_DEPLOYMENT;
    mutable.billingModel = originalModel;
  });

  it("Free: one agent on top of the 2 people, never in a person's place", async () => {
    const before = await resolveAccountPlan(pool, { orgId: org });
    expect(before.plan).toBe("free");
    expect(before.seatsUsed).toBe(2);
    expect((await makeAgent(owner, { name: "One" })).status).toBe(201);
    const after = await resolveAccountPlan(pool, { orgId: org });
    expect(after.seatsUsed).toBe(2);
    expect(after.agentsUsed).toBe(1);
    expect(after.lapsed).toBe(false);
    const second = await makeAgent(owner, { name: "Two" });
    expect(second.status).toBe(402);
    expect(second.body.code).toBe("agent_limit_reached");
    // Removing the agent frees the place.
    const id = (await (await api(owner, "GET", `/orgs/${org}/agents`)).json() as any).agents[0].userId;
    expect((await api(owner, "DELETE", `/orgs/${org}/agents/${id}`)).status).toBe(200);
    expect((await makeAgent(owner, { name: "Two" })).status).toBe(201);
  });

  it("Free: an agent being set up holds no seat; finishing checks it, so two windows can't both take it", async () => {
    const a = await makeAgent(owner, { name: "Agent Brown", draft: true });
    const b = await makeAgent(owner, { name: "Agent Juniper", draft: true });
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    const mid = await resolveAccountPlan(pool, { orgId: org });
    expect(mid.agentsUsed).toBe(0);
    expect(mid.seatsUsed).toBe(2);
    expect((await api(owner, "POST", `/orgs/${org}/agents/${a.body.agent.userId}/finish`, {})).status).toBe(200);
    const late = await api(owner, "POST", `/orgs/${org}/agents/${b.body.agent.userId}/finish`, {});
    expect(late.status).toBe(402);
    expect(((await late.json()) as any).code).toBe("agent_limit_reached");
    // Still unfinished and out of sight, so closing the window removes it.
    const ov = JSON.stringify(await (await api(owner, "GET", `/orgs/${org}/members/overview`)).json());
    expect(ov).not.toContain(b.body.agent.userId);
    expect((await api(owner, "DELETE", `/orgs/${org}/agents/${b.body.agent.userId}`)).status).toBe(200);
    // And a new one is refused at the first step.
    const third = await makeAgent(owner, { name: "Agent Nova", draft: true });
    expect(third.status).toBe(402);
    const after = await resolveAccountPlan(pool, { orgId: org });
    expect(after.agentsUsed).toBe(1);
    expect(after.seatsUsed).toBe(2);
  });

  it("finishing: twice is fine, only owners/admins, never a removed agent; at most 10 being set up at once", async () => {
    const a = await makeAgent(owner, { name: "Agent Brown", draft: true });
    const id = a.body.agent.userId as string;
    expect((await api(member, "POST", `/orgs/${org}/agents/${id}/finish`, {})).status).toBe(403);
    expect((await api(owner, "POST", `/orgs/${org}/agents/${id}/finish`, {})).status).toBe(200);
    expect((await api(owner, "POST", `/orgs/${org}/agents/${id}/finish`, {})).status).toBe(200);
    expect((await api(owner, "DELETE", `/orgs/${org}/agents/${id}`)).status).toBe(200);
    expect((await api(owner, "POST", `/orgs/${org}/agents/${id}/finish`, {})).status).toBe(404);
    // A finished agent removed keeps its user row (history names it).
    expect((await pool.query('SELECT 1 FROM "user" WHERE id = $1', [id])).rowCount).toBe(1);

    for (let i = 0; i < 10; i++) expect((await makeAgent(owner, { name: `Draft ${i}`, draft: true })).status).toBe(201);
    const eleventh = await makeAgent(owner, { name: "Draft 10", draft: true });
    expect(eleventh.status).toBe(409);
    expect(eleventh.body.code).toBe("too_many_drafts");
  });

  it("Free: two windows finishing at the same moment get exactly one agent", async () => {
    for (let round = 0; round < 5; round++) {
      const a = await makeAgent(owner, { name: `A${round}`, draft: true });
      const b = await makeAgent(owner, { name: `B${round}`, draft: true });
      const [ra, rb] = await Promise.all([
        api(owner, "POST", `/orgs/${org}/agents/${a.body.agent.userId}/finish`, {}),
        api(owner, "POST", `/orgs/${org}/agents/${b.body.agent.userId}/finish`, {}),
      ]);
      expect([ra.status, rb.status].sort()).toEqual([200, 402]);
      expect((await resolveAccountPlan(pool, { orgId: org })).agentsUsed).toBe(1);
      // Clean for the next round: remove both.
      for (const id of [a.body.agent.userId, b.body.agent.userId]) await api(owner, "DELETE", `/orgs/${org}/agents/${id}`);
    }
  });

  it("the members list older screens read leaves out an agent being set up, until it is finished", async () => {
    const list = async () => {
      const res = await app.request(`/api/auth/organization/list-members?organizationId=${org}`, { headers: authHeaders(owner) });
      return { status: res.status, body: (await res.json()) as any };
    };
    const before = await list();
    expect(before.status).toBe(200);
    const d = await makeAgent(owner, { name: "Agent Brown", draft: true });
    const id = d.body.agent.userId as string;
    const during = await list();
    expect(JSON.stringify(during.body)).not.toContain(id);
    expect(during.body.members.length).toBe(before.body.members.length);
    if (typeof before.body.total === "number") expect(during.body.total).toBe(before.body.total);
    await api(owner, "POST", `/orgs/${org}/agents/${id}/finish`, {});
    const after = await list();
    expect(after.body.members.some((m: any) => m.userId === id)).toBe(true);
    if (typeof before.body.total === "number") expect(after.body.total).toBe(before.body.total + 1);
  });

  it("cancelling after its board, groups and group raise marks were set leaves nothing behind", async () => {
    const folder = await seedFolder(vault, null, "Plans", "Plans");
    const made = await api(owner, "POST", `/orgs/${org}/groups`, { name: "Writers" });
    const group = ((await made.json()) as { id: string }).id;
    const d = await makeAgent(owner, { name: "Agent Echo", draft: true, groupIds: [group] });
    const id = d.body.agent.userId as string;
    const bulk = await api(owner, "POST", `/orgs/${org}/access/bulk`, {
      resources: [{ resourceType: "folder", resourceId: folder }],
      audience: { type: "users", userIds: [id] }, mode: "open",
    });
    expect(bulk.status).toBeLessThan(300);
    expect((await pool.query("SELECT 1 FROM shares WHERE principal_id = $1 AND resource_id = $2", [id, folder])).rowCount).toBe(1);
    await pool.query(
      `INSERT INTO access_group_raises (group_id, user_id, organization_id, resource_type, resource_id)
       VALUES ($1, $2, $3, 'vault', $3)`,
      [group, id, org],
    );
    expect((await pool.query(`SELECT 1 FROM access_audit WHERE after_state->>'principalId' = $1 OR after_state->>'userId' = $1`, [id])).rowCount).toBeGreaterThan(0);
    expect((await api(owner, "DELETE", `/orgs/${org}/agents/${id}`)).status).toBe(200);
    const activity = JSON.stringify(await (await api(owner, "GET", `/orgs/${org}/groups/${group}/activity`)).json());
    expect(activity).not.toContain(id);
    for (const [sql, args] of [
      ['SELECT 1 FROM "user" WHERE id = $1', [id]],
      ['SELECT 1 FROM member WHERE "userId" = $1', [id]],
      ["SELECT 1 FROM agent_accounts WHERE user_id = $1", [id]],
      ["SELECT 1 FROM shares WHERE principal_type = 'user' AND principal_id = $1", [id]],
      ["SELECT 1 FROM access_group_members WHERE user_id = $1", [id]],
      ["SELECT 1 FROM access_group_raises WHERE user_id = $1", [id]],
      [`SELECT 1 FROM access_audit WHERE $1 IN (before_state->>'userId', after_state->>'userId', before_state->>'principalId', after_state->>'principalId')`, [id]],
    ] as const) {
      expect((await pool.query(sql, args as unknown as string[])).rowCount, sql).toBe(0);
    }
  });

  it("Team and the older per-vault plan: an agent takes no seat, set up or finished, and blocks no invite", async () => {
    const account = (await pool.query("SELECT billing_account_id FROM billing_account_orgs WHERE organization_id = $1", [org])).rows[0].billing_account_id;
    await pool.query(
      `INSERT INTO subscriptions (organization_id, billing_account_id, provider, provider_customer_id,
         provider_subscription_id, plan, status, current_period_end, cancel_at_period_end,
         interval, amount, currency, seats, list_amount)
       VALUES ($1, $2, 'polar', 'cus_drafts', 'sub_drafts', 'team', 'active', now() + interval '30 days', false,
         'month', 3000, 'usd', 3, 3000)`,
      [org, account],
    );
    const before = await resolveAccountPlan(pool, { orgId: org });
    const d = await makeAgent(owner, { name: "Agent Sage", draft: true });
    expect(d.status).toBe(201);
    const mid = await resolveAccountPlan(pool, { orgId: org });
    expect(mid.seatsUsed).toBe(before.seatsUsed);
    const usage = (await (await api(owner, "GET", "/billing/account/usage")).json()) as any;
    expect(JSON.stringify(usage)).not.toContain(d.body.agent.userId);
    // The older per-vault plan counts members; one being set up is not one.
    expect((await seatCount(org)).members).toBe(before.seatsUsed);
    // The last seat goes to an invite; the agent still finishes (no seat).
    const invite = await api(owner, "POST", `/orgs/${org}/invitations`, { emails: ["third@agents.test"] });
    expect(invite.status).toBeLessThan(300);
    const done = await api(owner, "POST", `/orgs/${org}/agents/${d.body.agent.userId}/finish`, {});
    expect(done.status).toBe(200);
    const afterFinish = await resolveAccountPlan(pool, { orgId: org });
    expect(afterFinish.seatsUsed).toBe(before.seatsUsed);
    expect(afterFinish.agentsUsed).toBe(1);
  });

  it("Team: agents take no seat; a full account still refuses invites but not agents", async () => {
    const account = (await pool.query("SELECT billing_account_id FROM billing_account_orgs WHERE organization_id = $1", [org])).rows[0].billing_account_id;
    await pool.query(
      `INSERT INTO subscriptions (organization_id, billing_account_id, provider, provider_customer_id,
         provider_subscription_id, plan, status, current_period_end, cancel_at_period_end,
         interval, amount, currency, seats, list_amount)
       VALUES ($1, $2, 'polar', 'cus_agents', 'sub_agents', 'team', 'active', now() + interval '30 days', false,
         'month', 3000, 'usd', 3, 3000)`,
      [org, account],
    );
    const third = await signUp("third-person@agents.test");
    await seedMember(org, third.userId, "member");
    const plan = await resolveAccountPlan(pool, { orgId: org });
    expect(plan.plan).toBe("team");
    expect(plan.seatsUsed).toBe(3); // every seat is a person's
    for (let i = 0; i < 4; i++) expect((await makeAgent(owner, { name: `Helper ${i}` })).status).toBe(201);
    const after = await resolveAccountPlan(pool, { orgId: org });
    expect(after.seatsUsed).toBe(3);
    expect(after.agentsUsed).toBe(4);
    expect(after.lapsed).toBe(false);
    const invite = await api(owner, "POST", `/orgs/${org}/invitations`, { emails: ["newperson@agents.test"] });
    expect(invite.status).toBe(402);
  });

  it("Team: the hidden ceiling (TEAM_MAX_AGENTS) refuses without naming a number, finishing included", async () => {
    const account = (await pool.query("SELECT billing_account_id FROM billing_account_orgs WHERE organization_id = $1", [org])).rows[0].billing_account_id;
    await pool.query(
      `INSERT INTO subscriptions (organization_id, billing_account_id, provider, provider_customer_id,
         provider_subscription_id, plan, status, current_period_end, cancel_at_period_end,
         interval, amount, currency, seats, list_amount)
       VALUES ($1, $2, 'polar', 'cus_cap', 'sub_cap', 'team', 'active', now() + interval '30 days', false,
         'month', 3000, 'usd', 3, 3000)`,
      [org, account],
    );
    expect(config.teamMaxAgents).toBe(20); // the default
    const cfg = config as unknown as { teamMaxAgents: number };
    cfg.teamMaxAgents = 2;
    try {
      expect((await makeAgent(owner, { name: "One" })).status).toBe(201);
      const draft = await makeAgent(owner, { name: "Two", draft: true });
      expect(draft.status).toBe(201);
      expect((await makeAgent(owner, { name: "Three" })).status).toBe(201);
      // An unfinished one isn't counted, so the cap is checked when it finishes.
      const late = await api(owner, "POST", `/orgs/${org}/agents/${draft.body.agent.userId}/finish`, {});
      expect(late.status).toBe(409);
      const lateBody = (await late.json()) as any;
      expect(lateBody.code).toBe("too_many_agents");
      const over = await makeAgent(owner, { name: "Four" });
      expect(over.status).toBe(409);
      expect(over.body.code).toBe("too_many_agents");
      for (const b of [lateBody, over.body]) {
        expect(JSON.stringify(b)).not.toMatch(/\d/); // the ceiling is never named
        expect(JSON.stringify(b)).not.toMatch(/seat|upgrade/i);
      }
      cfg.teamMaxAgents = 3;
      expect((await makeAgent(owner, { name: "Raised" })).status).toBe(201);
    } finally {
      cfg.teamMaxAgents = 20;
    }
  });

  it("a lapsed account can't add agents; a self-hosted server has no cap", async () => {
    // Lapsed: a Free account past its people with a subscription on record.
    const account = (await pool.query("SELECT billing_account_id FROM billing_account_orgs WHERE organization_id = $1", [org])).rows[0].billing_account_id;
    await pool.query(
      `INSERT INTO subscriptions (organization_id, billing_account_id, provider, provider_customer_id,
         provider_subscription_id, plan, status, current_period_end, cancel_at_period_end, interval, amount, currency, seats)
       VALUES ($1, $2, 'polar', 'cus_l', 'sub_l', 'team', 'canceled', now() - interval '1 day', false, 'month', 0, 'usd', 3)`,
      [org, account],
    );
    const extra = await signUp("extra@agents.test");
    await seedMember(org, extra.userId, "member");
    expect((await resolveAccountPlan(pool, { orgId: org })).lapsed).toBe(true);
    expect((await makeAgent(owner, { name: "Late" })).body.code).toBe("account_read_only");

    process.env.BAALDA_DEPLOYMENT = "self-hosted";
    for (let i = 0; i < 4; i++) expect((await makeAgent(owner, { name: `Self ${i}` })).status).toBe(201);
  });
});

describe("agent accounts: keyed vaults", () => {
  beforeEach(async () => {
    vi.stubEnv("BAALDA_VAULT_KEYS", "on");
    await baseSetup();
    vaultKeyCache.clear();
    pendingKeyCache.clear();
  });
  afterEach(() => vi.unstubAllEnvs());

  it("an agent key carries the vault key from the admin's app and works with no app open", async () => {
    await markEncryptionRequested(vault, owner.userId);
    const vk = randomBytes(32);
    const init = await api(owner, "POST", `/vaults/${vault}/keys/init`, {
      vkCheck: b64(makeVkCheck(vk, vault)),
      generation: 1,
      sealedVkForSelf: b64(randomBytes(80)),
    }, vk);
    expect(init.status).toBe(201);
    const agent = (await makeAgent(owner, { name: "Keyed", access: "edit" })).body.agent.userId as string;

    const refused = await makeKey(owner, agent);
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe("key_required");
    expect((await pool.query("SELECT 1 FROM mcp_tokens WHERE user_id = $1", [agent])).rowCount).toBe(0);

    const made = await makeKey(admin, agent, vk);
    expect(made.status).toBe(201);
    vaultKeyCache.clear();
    pendingKeyCache.clear();
    const upd = await tool(made.body.token, "update_note", { docId: notes.root, content: "sealed by an agent" });
    expect(upd.isError, upd.text).toBe(false);
    expect((await tool(made.body.token, "read_note", { docId: notes.root })).data.content).toBe("sealed by an agent");
    const { rows } = await pool.query(
      "SELECT count(*) FILTER (WHERE update IS NOT NULL)::int AS plain FROM doc_updates WHERE doc_id = $1",
      [notes.root],
    );
    expect(rows[0].plain).toBe(0);
    // The agent has no account key, so it never shows as waiting for the vault key.
    const reqs = (await (await api(owner, "GET", `/vaults/${vault}/keys/requests`, undefined, vk)).json()) as any;
    expect(JSON.stringify(reqs)).not.toContain(agent);
  });
});
