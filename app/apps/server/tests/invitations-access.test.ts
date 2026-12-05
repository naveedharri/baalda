import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { auth } from "../src/auth/auth.js";
import { createApp } from "../src/http/app.js";
import { testAppDeps } from "./helpers/app.js";
import { pool } from "../src/db/pool.js";
import { resetDb } from "./helpers/db.js";
import { authHeaders, bearerHeaders, createOrg, signUp, type TestUser, signUpConfirmed } from "./helpers/auth.js";
import { seedMember } from "./helpers/seed.js";
import { memoryOutbox } from "../src/email/mailer.js";

/**
 * POST /api/orgs/:orgId/invitations and the access it carries: remembered in
 * `invitation_access`, applied as a per-user vault row when the invitee joins
 * (join code or Better Auth accept).
 */
const app = createApp(testAppDeps());

type InviteResponse = {
  results: Array<{ email: string; invitationId?: string; emailed: boolean; error?: string }>;
};

function inviteMany(user: TestUser, orgId: string, body: unknown) {
  return app.request(`/api/orgs/${orgId}/invitations`, {
    method: "POST",
    headers: authHeaders(user),
    body: JSON.stringify(body),
  });
}

async function joinByCode(owner: TestUser, joiner: TestUser) {
  const code = ((await (await app.request("/api/orgs/join-code", { headers: authHeaders(owner) })).json()) as {
    code: string;
  }).code;
  return app.request("/api/orgs/join", {
    method: "POST",
    headers: authHeaders(joiner),
    body: JSON.stringify({ code }),
  });
}

async function personalVaultRows(orgId: string, userId: string) {
  const { rows } = await pool.query<{ permission: string }>(
    `SELECT permission FROM shares
      WHERE resource_type = 'vault' AND resource_id = $1 AND principal_type = 'user' AND principal_id = $2`,
    [orgId, userId],
  );
  return rows.map((r) => r.permission);
}

async function accessRowCount(invitationId: string) {
  const { rows } = await pool.query(`SELECT 1 FROM invitation_access WHERE invitation_id = $1`, [invitationId]);
  return rows.length;
}

describe("invitations with access", () => {
  let owner: TestUser;
  let orgId: string;
  beforeEach(async () => {
    await resetDb();
    memoryOutbox.length = 0;
    owner = await signUpConfirmed("owner@inv-access.test");
    orgId = (await createOrg(owner, "Inv", `inv-${Date.now()}`)).id;
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });
  afterAll(async () => {
    await pool.end();
  });

  it("creates deduped invitations, remembers access and emails each", async () => {
    const res = await inviteMany(owner, orgId, {
      emails: ["A@inv-access.test", "a@inv-access.test ", "b@inv-access.test"],
      role: "member",
      access: "readonly",
    });
    expect(res.status).toBe(200);
    const { results } = (await res.json()) as InviteResponse;
    expect(results.map((r) => r.email)).toEqual(["a@inv-access.test", "b@inv-access.test"]);
    for (const r of results) {
      expect(r.error).toBeUndefined();
      expect(r.emailed).toBe(true);
      expect(await accessRowCount(r.invitationId!)).toBe(1);
    }
    const invited = memoryOutbox.filter((m) =>
      ["a@inv-access.test", "b@inv-access.test"].includes(String((m as { to?: unknown }).to)),
    );
    expect(invited.length).toBe(2);
  });

  it("validates the body and gates on owner/admin", async () => {
    // The seat-cap leg needs billing on; enable it here rather than rely on a local .env.
    vi.stubEnv("POLAR_ACCESS_TOKEN", "test-polar-access-token");
    expect((await inviteMany(owner, orgId, { emails: [], role: "member", access: null })).status).toBe(400);
    expect((await inviteMany(owner, orgId, { emails: ["nope"], role: "member", access: null })).status).toBe(400);
    expect((await inviteMany(owner, orgId, { emails: ["x@y.zz"], role: "owner", access: null })).status).toBe(400);
    expect((await inviteMany(owner, orgId, { emails: ["x@y.zz"], role: "member", access: "all" })).status).toBe(400);
    const tooMany = Array.from({ length: 51 }, (_, i) => `p${i}@inv-access.test`);
    expect((await inviteMany(owner, orgId, { emails: tooMany, role: "member", access: null })).status).toBe(400);

    const admin = await signUpConfirmed("admin@inv-access.test");
    await seedMember(orgId, admin.userId, "admin");
    const ok = await inviteMany(admin, orgId, { emails: ["x@y.zz"], role: "admin", access: null });
    expect(ok.status).toBe(200);

    const member = await signUpConfirmed("member@inv-access.test");
    await seedMember(orgId, member.userId, "member");
    expect((await inviteMany(member, orgId, { emails: ["z@y.zz"], role: "member", access: null })).status).toBe(403);

    // Free seat cap (billing stubbed on above): owner + admin + member + the pending
    // invite fill it, so every address fails ⇒ top-level 402 the desktop's
    // classifyLimitError understands, with per-email detail.
    const full = await inviteMany(owner, orgId, { emails: ["q@y.zz", "r@y.zz"], role: "member", access: null });
    expect(full.status).toBe(402);
    const body = (await full.json()) as InviteResponse & { error: string };
    expect(body.error).toBe("member_limit_reached");
    expect(body.results.every((r) => r.error === "member_limit_reached")).toBe(true);
  });

  it("join-code acceptance applies the invite's access as a per-user vault row", async () => {
    const invitee = await signUpConfirmed("private@inv-access.test");
    const { results } = (await (
      await inviteMany(owner, orgId, { emails: [invitee.email], role: "member", access: "private" })
    ).json()) as InviteResponse;
    const id = results[0].invitationId!;

    expect((await joinByCode(owner, invitee)).status).toBe(200);
    expect(await personalVaultRows(orgId, invitee.userId)).toEqual(["denied"]);
    expect(await accessRowCount(id)).toBe(0); // consumed
  });

  it("readonly maps to the vault-level view row", async () => {
    const invitee = await signUpConfirmed("ro@inv-access.test");
    await inviteMany(owner, orgId, { emails: [invitee.email], role: "member", access: "readonly" });
    expect((await joinByCode(owner, invitee)).status).toBe(200);
    expect(await personalVaultRows(orgId, invitee.userId)).toEqual(["view"]);
  });

  it("no access chosen ⇒ nothing applied", async () => {
    const invitee = await signUpConfirmed("plain@inv-access.test");
    await inviteMany(owner, orgId, { emails: [invitee.email], role: "member", access: null });
    expect((await joinByCode(owner, invitee)).status).toBe(200);
    expect(await personalVaultRows(orgId, invitee.userId)).toEqual([]);
  });

  it("an invited level is not lifted by groups that take every new member", async () => {
    // A Can edit group on the whole vault that takes new members automatically.
    const gid = "g-auto-" + Date.now();
    await pool.query("INSERT INTO access_groups (id, organization_id, name, auto_join) VALUES ($1, $2, 'Everyone', true)", [gid, orgId]);
    await pool.query(
      `INSERT INTO shares (id, org_id, resource_type, resource_id, principal_type, principal_id, permission)
       VALUES ($1, $2, 'vault', $2, 'group', $3, 'edit')`,
      ["s-" + gid, orgId, gid],
    );
    const groupsOf = async (userId: string) =>
      (await pool.query("SELECT group_id FROM access_group_members WHERE organization_id = $1 AND user_id = $2", [orgId, userId])).rows.map((r) => r.group_id);

    for (const [access, row] of [["readonly", "view"], ["private", "denied"], ["open", "edit"]] as const) {
      const invitee = await signUpConfirmed(`lvl-${access}@inv-access.test`);
      await inviteMany(owner, orgId, { emails: [invitee.email], role: "member", access });
      expect((await joinByCode(owner, invitee)).status).toBe(200);
      expect(await personalVaultRows(orgId, invitee.userId)).toEqual([row]);
      expect(await groupsOf(invitee.userId), access).toEqual([]);
    }
    // Better Auth accept: same.
    const viaAccept = await signUpConfirmed("lvl-accept@inv-access.test");
    const { results } = (await (
      await inviteMany(owner, orgId, { emails: [viaAccept.email], role: "member", access: "readonly" })
    ).json()) as InviteResponse;
    await auth.api.acceptInvitation({ headers: bearerHeaders(viaAccept), body: { invitationId: results[0].invitationId! } });
    expect(await groupsOf(viaAccept.userId)).toEqual([]);
    // No level on the invite: the group still takes them.
    const plain = await signUpConfirmed("lvl-plain@inv-access.test");
    await inviteMany(owner, orgId, { emails: [plain.email], role: "member", access: null });
    expect((await joinByCode(owner, plain)).status).toBe(200);
    expect(await groupsOf(plain.userId)).toEqual([gid]);
  });

  it("an admin invite that names no level starts at Can edit everything (older apps, the API)", async () => {
    const viaAccept = await signUpConfirmed("admin-accept@inv-access.test");
    const { results } = (await (
      await inviteMany(owner, orgId, { emails: [viaAccept.email], role: "admin" })
    ).json()) as InviteResponse;
    await auth.api.acceptInvitation({ headers: bearerHeaders(viaAccept), body: { invitationId: results[0].invitationId! } });
    expect(await personalVaultRows(orgId, viaAccept.userId)).toEqual(["edit"]);

    const viaCode = await signUpConfirmed("admin-code@inv-access.test");
    await inviteMany(owner, orgId, { emails: [viaCode.email], role: "admin" });
    expect((await joinByCode(owner, viaCode)).status).toBe(200);
    expect(await personalVaultRows(orgId, viaCode.userId)).toEqual(["edit"]);

    // A level the invite did choose is kept as it is.
    const chose = await signUpConfirmed("admin-view@inv-access.test");
    await inviteMany(owner, orgId, { emails: [chose.email], role: "admin", access: "readonly" });
    expect((await joinByCode(owner, chose)).status).toBe(200);
    expect(await personalVaultRows(orgId, chose.userId)).toEqual(["view"]);

    // A plain member invited with nothing still gets nothing of their own.
    const plain = await signUpConfirmed("member-none@inv-access.test");
    await inviteMany(owner, orgId, { emails: [plain.email], role: "member" });
    expect((await joinByCode(owner, plain)).status).toBe(200);
    expect(await personalVaultRows(orgId, plain.userId)).toEqual([]);
  });

  it("Better Auth accept applies the invite's access too", async () => {
    const invitee = await signUpConfirmed("accept@inv-access.test");
    const { results } = (await (
      await inviteMany(owner, orgId, { emails: [invitee.email], role: "member", access: "open" })
    ).json()) as InviteResponse;
    await auth.api.acceptInvitation({
      headers: bearerHeaders(invitee),
      body: { invitationId: results[0].invitationId! },
    });
    expect(await personalVaultRows(orgId, invitee.userId)).toEqual(["edit"]);
    expect(await accessRowCount(results[0].invitationId!)).toBe(0);
  });
});
