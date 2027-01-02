// SPDX-License-Identifier: Apache-2.0
//
// One AI app connected to several vaults (#479). Each call acts in ONE of them,
// settled before a tool runs (mcp/scope.ts). A vault the person is in but did
// not give the app answers exactly like one that doesn't exist: there the
// person's own access would let every call through, so only the grant stops it.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/http/app.js";
import { pool } from "../src/db/pool.js";
import { rewrapOnIssue, resolveGrantKeys } from "../src/mcp/oauth-grant-keys.js";
import { setVaultBindings } from "../src/mcp/oauth.js";
import { resetMcpRateLimit, mcpBuckets, mcpSkillBuckets } from "../src/mcp/rate-limit.js";
import { TOOLS } from "../src/mcp/tools.js";
import { makeVkCheck } from "../src/crypto/vk-check.js";
import { wrapVk } from "../src/crypto/token-wrap.js";
import { createSkill, publishSkill, writeDraft } from "../src/skills/store.js";
import { decodeSkillFiles } from "../src/skills/validate.js";
import { memoryDocWriter, testAppDeps } from "./helpers/app.js";
import { authHeaders, createOrg, signUp, type TestUser } from "./helpers/auth.js";
import { resetDb } from "./helpers/db.js";
import { seedBlob, seedFile, seedFolder, seedMember, seedNote, seedShare, seedUserVaultGrant, seedVault } from "./helpers/seed.js";

const docWriter = memoryDocWriter();
const app = createApp(testAppDeps({ docWriter }));
const REDIRECT = "https://connector.example/cb";
const hex = () => randomBytes(4).toString("hex");

type Vault = { org: string; vault: string; folder: string; note: string; file: string; blob: string; group: string };
let me: TestUser;
let a: Vault;
let b: Vault;
let c: Vault;
let client = "";
let access = "";

async function makeVault(owner: TestUser, name: string): Promise<Vault> {
  const org = (await createOrg(owner, name, `${name.toLowerCase()}-${hex()}`)).id;
  const vault = await seedVault(org, name);
  await seedUserVaultGrant(org, owner.userId, "edit");
  const folder = await seedFolder(vault, null, "Plans", "Plans", owner.userId);
  const note = await seedNote(vault, folder, "Plans/one.md", owner.userId);
  docWriter.store.set(note, `text of ${name}`);
  const file = await seedFile(vault, folder, "Plans/pic.png");
  const blob = await seedBlob(vault, org, "Plans/pic.png", { docId: file });
  const group = randomUUID();
  await pool.query("INSERT INTO access_groups (id, organization_id, name) VALUES ($1, $2, $3)", [group, org, `${name} people`]);
  return { org, vault, folder, note, file, blob, group };
}

async function connect(user: TestUser, orgs: string[]): Promise<{ client: string; access: string; grant: string }> {
  const id = "client-" + hex();
  const token = "access" + randomBytes(16).toString("hex");
  await pool.query(`INSERT INTO "oauthApplication" (id, name, "clientId", "redirectUrls", type) VALUES ($1, 'Any AI', $1, 'https://x', 'public')`, [id]);
  await pool.query(
    `INSERT INTO "oauthAccessToken" (id, "accessToken", "refreshToken", "accessTokenExpiresAt", "refreshTokenExpiresAt", "clientId", "userId", scopes)
     VALUES ($1, $2, $2 || 'r', now() + interval '1 hour', now() + interval '7 days', $3, $4, 'openid')`,
    ["g-" + id, token, id, user.userId],
  );
  if (orgs.length) await setVaultBindings(id, user.userId, orgs);
  return { client: id, access: token, grant: "g-" + id };
}

async function rpc(token: string, method: string, params: unknown) {
  const res = await app.request("/api/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return { status: res.status, body: (await res.json()) as any };
}
async function tool(name: string, args: Record<string, unknown> = {}, token = access) {
  const { status, body } = await rpc(token, "tools/call", { name, arguments: args });
  const text: string = body.result?.content?.[0]?.text ?? JSON.stringify(body);
  return { status, isError: status !== 200 || !!body.result?.isError, code: body.result?.structuredContent?.code as string | undefined, text, data: body.result?.structuredContent };
}

beforeEach(async () => {
  await resetDb();
  resetMcpRateLimit();
  mcpBuckets.configure({ perMinute: 1e6, burst: 1e6 });
  mcpSkillBuckets.configure({ perMinute: 1e6, burst: 1e6 });
  docWriter.store.clear();
  docWriter.writes.length = 0;
  me = await signUp(`me-${hex()}@ok.test`);
  a = await makeVault(me, "Alpha");
  b = await makeVault(me, "Beta");
  c = await makeVault(me, "Gamma");
  ({ client, access } = await connect(me, [a.org, b.org]));
});
afterAll(async () => {
  await pool.end();
});

describe("each call acts in one of the connection's vaults", () => {
  it("lists them all, and says who it is in each", async () => {
    expect((await tool("list_vaults")).data.results).toEqual([
      { vaultId: a.vault, name: "Alpha", vault: "Alpha" },
      { vaultId: b.vault, name: "Beta", vault: "Beta" },
    ]);
    const who = (await tool("whoami")).data;
    expect(who).toMatchObject({ userId: me.userId, vaults: [{ orgId: a.org, name: "Alpha", role: "owner" }, { orgId: b.org, name: "Beta", role: "owner" }] });
    expect((await tool("whoami", { vaultId: b.vault })).data).toMatchObject({ vault: { orgId: b.org } });
    expect((await tool("list_vaults", { vaultId: b.vault })).data.results).toEqual([{ vaultId: b.vault, name: "Beta" }]);
  });

  it("an item says which vault by itself; a vault goes by id, its own id or its name", async () => {
    expect((await tool("read_note", { docId: a.note })).data.content).toBe("text of Alpha");
    expect((await tool("read_note", { docId: b.note })).data.content).toBe("text of Beta");
    for (const vaultId of [b.vault, b.org, "beta"]) {
      expect((await tool("list_notes", { vaultId })).data.results.map((n: any) => n.docId), vaultId).toEqual([b.note]);
    }
    const made = await tool("create_note", { vaultId: b.vault, relPath: "Plans/new.md", content: "hi" });
    expect(made.isError, made.text).toBe(false);
    expect((await pool.query("SELECT vault_id FROM notes WHERE rel_path = 'Plans/new.md'")).rows).toEqual([{ vault_id: b.vault }]);
    // The folder settles it when the vault was left out.
    expect((await tool("list_notes", { folderId: b.folder })).data.results).toHaveLength(2);
    expect((await tool("delete_note", { docId: b.note })).isError).toBe(false);
    expect((await tool("delete_note", { docId: b.note })).data).toMatchObject({ alreadyDeleted: true });
  });

  it("never guesses: with nothing to go by, the choices are named", async () => {
    for (const [name, args] of [["list_notes", {}], ["search_notes", { query: "x" }], ["create_note", { relPath: "x.md" }], ["list_groups", {}], ["manage_group", { action: "create", name: "New" }], ["list_skills", {}], ["list_access_audit", {}]] as const) {
      const r = await tool(name, args);
      expect(r.code, `${name}: ${r.text}`).toBe("vault_required");
      expect(r.text).toContain(a.vault);
      expect(r.text).toContain(b.vault);
      expect(r.text).not.toContain(c.vault);
    }
    await pool.query("UPDATE vaults SET name = 'Same' WHERE id = ANY ($1)", [[a.vault, b.vault]]);
    expect((await tool("list_notes", { vaultId: "same" })).code).toBe("vault_required");
    expect((await tool("list_notes", { vaultId: 7 })).code).toBe("invalid_argument");
    expect((await tool("list_groups", { vaultId: b.vault })).text).toContain("Beta people");
  });

  it("a file's text is read in the vault that is named", async () => {
    await pool.query("INSERT INTO blob_text (blob_id, vault_id, content, chars, source) VALUES ($1, $2, 'words of Beta', 13, 'client')", [b.blob, b.vault]);
    for (const by of [{ blobId: b.blob }, { relPath: "Plans/pic.png" }]) {
      expect((await tool("read_attachment_text", { vaultId: b.vault, ...by })).text).toContain("words of Beta");
      expect((await tool("read_attachment_text", by)).code).toBe("vault_required");
    }
    expect((await tool("read_attachment_text", { vaultId: a.vault, blobId: b.blob })).code).toBe("not_found");
  });

  it("an item of one vault is never reached through another", async () => {
    expect((await tool("move_note", { docId: a.note, folderId: b.folder })).isError).toBe(true);
    expect((await pool.query("SELECT folder_id FROM notes WHERE id = $1", [a.note])).rows).toEqual([{ folder_id: a.folder }]);
    expect((await tool("list_notes", { vaultId: a.vault, folderId: b.folder })).text).not.toContain(b.note);
    expect((await tool("list_resource_access", { vaultId: a.vault, resourceType: "file", resourceId: b.note })).code).toBe("not_found");
  });

  it("each vault keeps its own access", async () => {
    const guest = await signUp(`guest-${hex()}@ok.test`);
    await seedMember(a.org, guest.userId, "member");
    await seedMember(b.org, guest.userId, "member");
    await seedShare(b.org, "folder", b.folder, guest.userId, "view");
    const g = await connect(guest, [a.org, b.org]);
    expect((await tool("read_note", { docId: b.note }, g.access)).isError).toBe(false);
    expect((await tool("update_note", { docId: b.note, content: "x" }, g.access)).isError).toBe(true);
    const hidden = await tool("read_note", { docId: a.note }, g.access);
    expect(hidden.isError).toBe(true);
    expect((await tool("list_notes", { vaultId: a.vault }, g.access)).data.results).toEqual([]);
  });
});

describe("a vault the app was not given", () => {
  it("answers every tool exactly like a vault that doesn't exist", async () => {
    const wrong: string[] = [];
    let calls = 0;
    const state = async () =>
      JSON.stringify([
        (await pool.query(
          `SELECT (SELECT json_agg(n ORDER BY n.id) FROM notes n WHERE vault_id = $1) n, (SELECT json_agg(f ORDER BY f.id) FROM folders f WHERE vault_id = $1) f,
                  (SELECT json_agg(x ORDER BY x.id) FROM files x WHERE vault_id = $1) x, (SELECT json_agg(g ORDER BY g.id) FROM access_groups g WHERE organization_id = $2) g,
                  (SELECT json_agg(s ORDER BY s.id) FROM shares s WHERE org_id = $2) s`,
          [c.vault, c.org],
        )).rows,
        docWriter.store.get(c.note),
      ]);
    const before = await state();
    const none: Vault = { org: randomUUID(), vault: randomUUID(), folder: randomUUID(), note: randomUUID(), file: randomUUID(), blob: randomUUID(), group: randomUUID() };
    const argsFor = (t: (typeof TOOLS)[number], v: Vault, vaultId: string | undefined, item: string) => {
      const out: Record<string, unknown> = {};
      for (const k of Object.keys((t.inputSchema as { properties?: object }).properties ?? {})) {
        if (k === "vaultId") { if (vaultId) out[k] = vaultId; }
        else if (k === "docId") out[k] = item === "file" ? v.file : v.note;
        else if (k === "fileId") out[k] = v.file;
        else if (k === "blobId" || k === "attachmentId") out[k] = v.blob;
        else if (k === "folderId" || k === "parentId") out[k] = v.folder;
        else if (k === "groupId") out[k] = v.group;
        else if (k === "resourceId") out[k] = item === "folder" ? v.folder : v.note;
        else if (k === "resourceType") out[k] = item === "folder" ? "folder" : "file";
        else if (k === "resources") out[k] = [{ resourceType: item === "vault" ? "vault" : "folder", resourceId: item === "vault" ? v.org : v.folder }];
        else if (k === "audience") out[k] = { type: "group", groupId: v.group };
        else if (k === "mode") out[k] = "readonly";
        else if (k === "action") out[k] = "rename";
        else if (k === "edits") out[k] = [{ type: "replace", find: "text", replace: "taken" }];
        else if (k === "userId") out[k] = me.userId;
        else if (k === "userIds") out[k] = [me.userId];
        else if (k === "path" || k === "relPath") out[k] = "Plans/pic.png";
        else if (["content", "text", "name", "query"].includes(k)) out[k] = "taken";
        else if (k === "recursive") out[k] = true;
      }
      return out;
    };
    const plain = (text: string, v: Vault) => Object.entries(v).reduce((t, [k, id]) => t.replaceAll(id, `<${k}>`), text);
    for (const t of TOOLS) {
      const takesVault = "vaultId" in ((t.inputSchema as { properties?: object }).properties ?? {});
      for (const item of ["note", "file", "folder", "vault"]) {
        for (const where of ["its own", "one of ours", "left out"]) {
          const ask = async (v: Vault) => {
            const vaultId = where === "its own" ? v.vault : where === "one of ours" ? a.vault : undefined;
            const r = await tool(t.name, argsFor(t, v, vaultId, item));
            calls++;
            return { r, seen: plain(r.text, v) };
          };
          // Creating in one of ours succeeds: that is ours to do.
          if (where === "one of ours" && /^create_/.test(t.name)) continue;
          const real = await ask(c);
          const missing = await ask(none);
          const label = `${t.name} (${item}, vault ${where})`;
          if (real.seen !== missing.seen) wrong.push(`${label}: ${real.seen.slice(0, 200)} | ${missing.seen.slice(0, 200)}`);
          if (/Gamma|internal error/i.test(real.r.text)) wrong.push(`${label} says ${real.r.text.slice(0, 200)}`);
          if (takesVault && where === "its own" && !real.r.isError) wrong.push(`${label} was answered`);
        }
      }
    }
    expect([...new Set(wrong)]).toEqual([]);
    expect(await state()).toBe(before);
    expect(docWriter.writes.filter((w) => w.vaultId === c.vault)).toEqual([]);
    expect(calls).toBeGreaterThan(300);
    // The walk proves nothing for a tool that refuses its arguments before it
    // looks: in a vault of ours each one gets past that.
    const unread: string[] = [];
    for (const t of TOOLS) {
      const codes = [];
      for (const item of ["note", "file", "folder", "vault"]) codes.push((await tool(t.name, argsFor(t, b, b.vault, item))).code);
      if (codes.every((c) => c === "invalid_argument")) unread.push(t.name);
    }
    expect(unread).toEqual([]);
    // The control: the same person, given Gamma, reaches it.
    await setVaultBindings(client, me.userId, [a.org, c.org]);
    expect((await tool("read_note", { docId: c.note })).data.content).toBe("text of Gamma");
    expect((await tool("read_note", { docId: b.note })).code).toBe("not_found");
  }, 120_000);
});

describe("when a vault goes", () => {
  it("leaving one ends the connection to that one only", async () => {
    await pool.query('DELETE FROM member WHERE "organizationId" = $1 AND "userId" = $2', [a.org, me.userId]);
    expect((await tool("read_note", { docId: a.note })).code).toBe("not_found");
    expect((await tool("read_note", { docId: b.note })).isError).toBe(false);
    // One vault left: calls need not name it.
    expect((await tool("list_notes")).data.results.map((n: any) => n.docId)).toEqual([b.note]);
    // Gone from both: refused, and never moved on to the person's other vault.
    await pool.query('DELETE FROM member WHERE "organizationId" = $1 AND "userId" = $2', [b.org, me.userId]);
    expect((await tool("list_notes")).status).toBe(401);
  });

  it("a deleted one too, and the last one ends the connection", async () => {
    await pool.query("DELETE FROM organization WHERE id = $1", [a.org]);
    expect((await tool("read_note", { docId: b.note })).isError).toBe(false);
    await pool.query("DELETE FROM organization WHERE id = $1", [b.org]);
    expect((await tool("list_notes")).status).toBe(401);
    expect((await pool.query('SELECT 1 FROM "oauthAccessToken"')).rowCount).toBe(0);
  });
});

describe("choosing the vaults", () => {
  async function register() {
    const reg = await app.request("/api/auth/mcp/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "Any AI", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }),
    });
    return ((await reg.json()) as { client_id: string }).client_id;
  }
  async function askConsent(clientId: string) {
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const res = await app.request(
      `/api/auth/mcp/authorize?response_type=code&client_id=${clientId}&redirect_uri=${encodeURIComponent(REDIRECT)}` +
        `&code_challenge=${challenge}&code_challenge_method=S256&state=s&scope=openid%20offline_access&prompt=consent`,
      { headers: authHeaders(me) },
    );
    const loc = new URL(res.headers.get("location")!, "http://local");
    const html = await (await app.request(loc.pathname + loc.search, { headers: authHeaders(me) })).text();
    return { verifier, html, code: loc.searchParams.get("consent_code")! };
  }
  const answer = (clientId: string, code: string, orgs: string[]) =>
    app.request("/oauth/consent", {
      method: "POST",
      headers: { authorization: `Bearer ${me.token}`, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams([["consent_code", code], ["client_id", clientId], ["decision", "allow"], ...orgs.map((o) => ["organization_id", o])]).toString(),
    });
  const ticked = (html: string) => [...html.matchAll(/type="checkbox" name="organization_id" value="([^"]+)" checked/g)].map((m) => m[1]);

  it("ticks several, works in each, and connecting again changes the choice", async () => {
    const id = await register();
    const first = await askConsent(id);
    expect(first.html.match(/type="checkbox" name="organization_id"/g)).toHaveLength(3);
    expect(ticked(first.html)).toHaveLength(1);
    const done = await answer(id, first.code, [a.org, c.org]);
    const back = new URL(done.headers.get("location")!);
    expect(back.origin + back.pathname).toBe(REDIRECT);
    const token = (await (
      await app.request("/api/auth/mcp/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "authorization_code", code: back.searchParams.get("code")!, client_id: id, redirect_uri: REDIRECT, code_verifier: first.verifier }).toString(),
      })
    ).json()) as { access_token: string };
    expect((await tool("list_vaults", {}, token.access_token)).data.results.map((v: any) => v.name)).toEqual(["Alpha", "Gamma"]);

    const again = await askConsent(id);
    expect(ticked(again.html).sort()).toEqual([a.org, c.org].sort());
    expect((await answer(id, again.code, [b.org])).status).toBe(302);
    expect((await tool("list_vaults", {}, token.access_token)).data.results.map((v: any) => v.name)).toEqual(["Beta"]);
  });

  it("refuses none, and any vault the person isn't in", async () => {
    const id = await register();
    const { code } = await askConsent(id);
    const other = await signUp(`other-${hex()}@ok.test`);
    const theirs = await makeVault(other, "Theirs");
    for (const orgs of [[], [theirs.org], [a.org, theirs.org]]) expect((await answer(id, code, orgs)).status).toBe(400);
    expect((await pool.query("SELECT 1 FROM mcp_oauth_vault WHERE client_id = $1", [id])).rowCount).toBe(0);
  });
});

describe("what goes with a connection", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("a refresh keeps the key of every vault", async () => {
    vi.stubEnv("BAALDA_VAULT_KEYS", "on");
    const g = await connect(me, [a.org, b.org]);
    const keys = new Map<string, Buffer>();
    for (const v of [a, b]) {
      const vk = randomBytes(32);
      keys.set(v.vault, vk);
      await pool.query("UPDATE vaults SET vk_check = $2, key_generation = 1 WHERE id = $1", [v.vault, makeVkCheck(vk, v.vault)]);
      await pool.query("INSERT INTO oauth_grant_keys (grant_id, vault_id, generation, kind, wrapped_vk) VALUES ($1, $2, 1, 'refresh', $3)", [
        g.grant, v.vault, wrapVk(g.access + "r", "oauth-refresh", "oauth_grant_keys", v.vault, `${g.grant}:refresh`, vk, 1),
      ]);
    }
    await pool.query(
      `INSERT INTO "oauthAccessToken" (id, "accessToken", "refreshToken", "accessTokenExpiresAt", "refreshTokenExpiresAt", "clientId", "userId", scopes)
       VALUES ('next', 'na', 'nr', now() + interval '1 hour', now() + interval '7 days', $1, $2, 'openid')`,
      [g.client, me.userId],
    );
    await rewrapOnIssue({ grantId: "next", accessToken: "na", refreshToken: "nr", previous: { grantId: g.grant, refreshToken: g.access + "r", refreshHashHex: createHash("sha256").update(g.access + "r").digest("hex") } } as never);
    const held = await resolveGrantKeys("na", { id: "next", refreshHashHex: createHash("sha256").update("nr").digest("hex") }, [a.org, b.org]);
    expect([...held.keys()].sort()).toEqual([a.vault, b.vault].sort());
    for (const [vault, vk] of keys) expect(held.get(vault)!.key.equals(vk)).toBe(true);
  });

  it("skills of every vault load; one name in two is the first vault's, and the tools reach both", async () => {
    const skill = async (org: string, name: string, words: string) => {
      const s = await createSkill(org, me.userId, name, undefined);
      const files = decodeSkillFiles([{ path: "SKILL.md", contentBase64: Buffer.from(`---\nname: ${name}\ndescription: ${words}\n---\n\n# ${words}\n`).toString("base64") }]);
      const rev = (await writeDraft(org, s.id, me.userId, s.draftRevision, { kind: "replace", files })).revision;
      await publishSkill(org, s.id, me.userId, rev, "");
    };
    await skill(a.org, "notes", "From Alpha");
    await skill(b.org, "notes", "From Beta");
    await skill(b.org, "only-beta", "Beta alone");
    await skill(c.org, "only-gamma", "Not given");
    const listed = (await rpc(access, "skills/list", {})).body.result.skills.map((s: any) => [s.frontmatter.name, s.frontmatter.description]);
    expect(listed).toEqual([["notes", "From Alpha"], ["only-beta", "Beta alone"]]);
    expect((await rpc(access, "resources/read", { uri: "skill://notes/SKILL.md" })).body.result.contents[0].text).toContain("From Alpha");
    expect((await rpc(access, "resources/read", { uri: "skill://only-beta/SKILL.md" })).body.result.contents[0].text).toContain("Beta alone");
    expect((await rpc(access, "skills/get", { uri: "skill://only-gamma/SKILL.md" })).body.error.code).toBe(-32602);
    expect((await tool("get_skill", { vaultId: b.vault, name: "notes" })).text).toContain("From Beta");
  });
});
