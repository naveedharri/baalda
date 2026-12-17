// SPDX-License-Identifier: Apache-2.0
//
// MCP tokens can be copied again: the token is kept sealed with a vault key
// the server holds, and handed back only to the person it belongs to (an
// agent's: the vault's owners and admins). Where the server holds no key,
// nothing is kept and the token stays shown-once.
import { randomBytes } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { createApp } from "../src/http/app.js";
import { pool } from "../src/db/pool.js";
import { createDocWriter } from "../src/mcp/doc-writer.js";
import { appendUpdate } from "../src/yjs/persistence.js";
import { makeVkCheck } from "../src/crypto/vk-check.js";
import { vaultKeyCache } from "../src/crypto/key-cache.js";
import { pendingKeyCache } from "../src/crypto/conversion.js";
import { masterKeyFingerprint, setMasterKeyForTests } from "../src/crypto/master-key.js";
import { depositServerKey, resetServerKeysForTests } from "../src/crypto/server-keys.js";
import { CLIENT_VERSION_HEADER, VAULT_KEYS_MIN_DESKTOP } from "../src/http/client-version.js";
import { resetMcpBadTokens } from "../src/http/routes/mcp.js";
import { testAppDeps } from "./helpers/app.js";
import { resetDb } from "./helpers/db.js";
import { authHeaders, createOrg, signUp, type TestUser } from "./helpers/auth.js";
import { seedMember, seedNote, seedVault } from "./helpers/seed.js";

const app = createApp(testAppDeps({ docWriter: createDocWriter({ hocuspocus: { documents: new Map() } } as never) }));

function api(user: TestUser, method: string, path: string, body?: unknown) {
  return app.request(`/api${path}`, {
    method,
    headers: { ...authHeaders(user), "content-type": "application/json", [CLIENT_VERSION_HEADER]: VAULT_KEYS_MIN_DESKTOP },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
let rpcId = 0;
async function readNote(token: string, docId: string) {
  const res = await app.request("/api/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name: "read_note", arguments: { docId } } }),
  });
  const body = (await res.json()) as { result?: { isError?: boolean; structuredContent?: any } };
  return { isError: body.result?.isError ?? false, content: body.result?.structuredContent?.content };
}
function noApps() {
  vaultKeyCache.clear();
  pendingKeyCache.clear();
}

let owner: TestUser;
let admin: TestUser;
let member: TestUser;
let orgId: string;
let vaultId: string;
let docId: string;

async function setup(opts: { keyed: boolean; serverHolds: boolean }) {
  owner = await signUp(`owner-${randomBytes(3).toString("hex")}@copy.test`);
  admin = await signUp(`admin-${randomBytes(3).toString("hex")}@copy.test`);
  member = await signUp(`member-${randomBytes(3).toString("hex")}@copy.test`);
  orgId = (await createOrg(owner, "Copy", `copy-${Date.now()}-${randomBytes(2).toString("hex")}`)).id;
  await seedMember(orgId, admin.userId, "admin");
  await seedMember(orgId, member.userId, "member");
  vaultId = await seedVault(orgId);
  docId = await seedNote(vaultId, null, "a.md", owner.userId);
  const d = new Y.Doc();
  d.getText("content").insert(0, "hello");
  if (opts.keyed) {
    const vk = randomBytes(32);
    await pool.query("UPDATE vaults SET vk_check = $2, key_generation = 1 WHERE id = $1", [vaultId, makeVkCheck(vk, vaultId)]);
    await appendUpdate(docId, Y.encodeStateAsUpdate(d), pool, undefined, { vaultId, key: vk, generation: 1 });
    if (opts.serverHolds) await depositServerKey(vaultId, vk, 1, pool);
  } else {
    await appendUpdate(docId, Y.encodeStateAsUpdate(d), pool);
  }
  d.destroy();
  noApps();
}

async function mint(user: TestUser, name = "Claude") {
  const res = await api(user, "POST", "/mcp/tokens", { name });
  return { status: res.status, body: (await res.json()) as any };
}

describe("copying an MCP token again", () => {
  beforeEach(async () => {
    vi.stubEnv("BAALDA_VAULT_KEYS", "on");
    await resetDb();
    resetMcpBadTokens();
    resetServerKeysForTests();
    const master = randomBytes(32);
    setMasterKeyForTests(master);
    await pool.query(
      `INSERT INTO server_secret_fingerprints (name, fingerprint) VALUES ('vault_master_key', $1)
       ON CONFLICT (name) DO UPDATE SET fingerprint = EXCLUDED.fingerprint`,
      [masterKeyFingerprint(master)],
    );
  });
  afterEach(() => setMasterKeyForTests(null));
  afterAll(async () => {
    vi.unstubAllEnvs();
    await pool.end();
  });

  it("gives your own token back to you, and only you, kept sealed", async () => {
    await setup({ keyed: true, serverHolds: true });
    const made = await mint(owner);
    expect(made.status).toBe(201);
    expect(made.body.copyable).toBe(true);
    const listed = (await (await api(owner, "GET", "/mcp/tokens")).json()) as any;
    expect(listed.tokens ?? listed).toEqual(expect.arrayContaining([expect.objectContaining({ id: made.body.id, copyable: true })]));

    noApps();
    const again = await api(owner, "GET", `/mcp/tokens/${made.body.id}/secret`);
    expect(again.status).toBe(200);
    expect(again.headers.get("cache-control")).toContain("no-store");
    expect(again.headers.get("etag")).toBeNull();
    const { token } = (await again.json()) as { token: string };
    expect(token).toBe(made.body.token);
    // The copy still works.
    noApps();
    expect(await readNote(token, docId)).toEqual({ isError: false, content: "hello" });

    // The stored row never holds the token readable.
    const { rows } = await pool.query("SELECT secret_enc FROM mcp_tokens WHERE id = $1", [made.body.id]);
    expect(rows[0].secret_enc).toBeInstanceOf(Buffer);
    expect(rows[0].secret_enc.includes(Buffer.from(made.body.token))).toBe(false);

    // Another member, even an admin, can't read it.
    expect((await api(admin, "GET", `/mcp/tokens/${made.body.id}/secret`)).status).toBe(404);
    expect((await api(member, "GET", `/mcp/tokens/${made.body.id}/secret`)).status).toBe(404);

    // Revoked: gone with the token.
    expect((await api(owner, "DELETE", `/mcp/tokens/${made.body.id}`)).status).toBe(200);
    expect((await api(owner, "GET", `/mcp/tokens/${made.body.id}/secret`)).status).toBe(404);
  });

  it("someone who left the vault can't read their old token", async () => {
    await setup({ keyed: true, serverHolds: true });
    const made = await mint(member);
    expect(made.body.copyable).toBe(true);
    await pool.query(`DELETE FROM member WHERE "organizationId" = $1 AND "userId" = $2`, [orgId, member.userId]);
    expect((await api(member, "GET", `/mcp/tokens/${made.body.id}/secret`)).status).toBe(404);
  });

  it("an agent's token: owners and admins can copy it, plain members can't", async () => {
    await setup({ keyed: true, serverHolds: true });
    const agent = ((await (await api(owner, "POST", `/orgs/${orgId}/agents`, { name: "Robot", access: "view" })).json()) as any).agent;
    const keyRes = await api(admin, "POST", `/orgs/${orgId}/agents/${agent.userId}/keys`, { name: "Robot token" });
    const key = (await keyRes.json()) as any;
    expect(keyRes.status, JSON.stringify({ agent, key })).toBe(201);
    expect(key.copyable).toBe(true);
    const keys = (await (await api(owner, "GET", `/orgs/${orgId}/agents/${agent.userId}/keys`)).json()) as any;
    expect(keys.keys[0]).toMatchObject({ id: key.id, copyable: true });

    for (const who of [owner, admin]) {
      const res = await api(who, "GET", `/orgs/${orgId}/agents/${agent.userId}/keys/${key.id}/secret`);
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toContain("no-store");
      expect(((await res.json()) as any).token).toBe(key.token);
    }
    expect((await api(member, "GET", `/orgs/${orgId}/agents/${agent.userId}/keys/${key.id}/secret`)).status).toBe(403);
    // A key id that isn't this agent's is not found, never someone else's token.
    const mine = await mint(owner);
    expect((await api(owner, "GET", `/orgs/${orgId}/agents/${agent.userId}/keys/${mine.body.id}/secret`)).status).toBe(404);
    // The agent removed: its keys and their copies go.
    expect((await api(owner, "DELETE", `/orgs/${orgId}/agents/${agent.userId}`)).status).toBe(200);
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM mcp_tokens WHERE id = $1", [key.id]);
    expect(rows[0].n).toBe(0);
  });

  it("with no key on the server nothing is kept, and the token says so", async () => {
    await setup({ keyed: false, serverHolds: false });
    const made = await mint(owner);
    expect(made.status).toBe(201);
    expect(made.body.copyable).toBe(false);
    const res = await api(owner, "GET", `/mcp/tokens/${made.body.id}/secret`);
    expect(res.status).toBe(409);
    expect(((await res.json()) as any).code).toBe("not_kept");
    const { rows } = await pool.query("SELECT secret_enc FROM mcp_tokens WHERE id = $1", [made.body.id]);
    expect(rows[0].secret_enc).toBeNull();
  });

  it("a token made before tokens were kept can't be copied", async () => {
    await setup({ keyed: true, serverHolds: true });
    const made = await mint(owner);
    await pool.query("UPDATE mcp_tokens SET secret_enc = NULL, secret_vault_id = NULL WHERE id = $1", [made.body.id]);
    const listed = (await (await api(owner, "GET", "/mcp/tokens")).json()) as any;
    expect((listed.tokens ?? listed).find((t: any) => t.id === made.body.id).copyable).toBe(false);
    expect((await api(owner, "GET", `/mcp/tokens/${made.body.id}/secret`)).status).toBe(409);
  });

  it("the server says it can do this", async () => {
    const health = (await (await app.request("/health")).json()) as { features: string[] };
    expect(health.features).toContain("token-copy");
  });
});
