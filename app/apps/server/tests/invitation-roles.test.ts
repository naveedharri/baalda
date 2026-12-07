import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { testAppDeps } from "./helpers/app.js";
import { authHeaders, createOrg, signUp, type TestUser } from "./helpers/auth.js";
import { pool, resetDb } from "./helpers/db.js";
import { seedMember } from "./helpers/seed.js";

// Better Auth's own invite route stays open (the desktop sends and re-sends
// invitations through it), so whatever role string reaches it must never
// produce anything but a plain member or admin.
const app = createApp(testAppDeps());
const post = (u: TestUser, path: string, body: unknown) =>
  app.request(path, { method: "POST", headers: authHeaders(u), body: JSON.stringify(body) });

async function roles(orgId: string): Promise<string[]> {
  const { rows } = await pool.query<{ role: string }>('SELECT role FROM member WHERE "organizationId" = $1 ORDER BY role', [orgId]);
  return rows.map((r) => r.role);
}

describe("invitation roles", () => {
  let owner: TestUser;
  let admin: TestUser;
  let orgId: string;

  beforeEach(async () => {
    await resetDb();
    owner = await signUp("owner@example.com");
    orgId = (await createOrg(owner, "Vault", "vault-roles")).id;
    admin = await signUp("admin@example.com");
    await seedMember(orgId, admin.userId, "admin");
  });

  it.each([
    ["admin, owner"],
    ["admin,owner"],
    ["member, owner"],
    [" owner"],
    ["owner "],
    ["owner"],
    [["admin", "owner"]],
    [["owner"]],
    ["admin,member"],
  ])("an admin cannot invite with role %j", async (role) => {
    const res = await post(admin, "/api/auth/organization/invite-member", { email: "alt@example.com", role, organizationId: orgId });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect((await pool.query("SELECT 1 FROM invitation WHERE email = 'alt@example.com'")).rows).toHaveLength(0);
  });

  it("an owner cannot invite another owner either", async () => {
    const res = await post(owner, "/api/auth/organization/invite-member", { email: "alt@example.com", role: "owner", organizationId: orgId });
    expect(res.status).toBe(400);
  });

  it.each([["member"], ["admin"]])("%s invitations still work end to end", async (role) => {
    const res = await post(admin, "/api/auth/organization/invite-member", { email: "new@example.com", role, organizationId: orgId });
    expect(res.status).toBe(200);
    const inv = (await res.json()) as { id: string };
    const invitee = await signUp("new@example.com");
    expect((await post(invitee, "/api/auth/organization/accept-invitation", { invitationId: inv.id })).status).toBe(200);
    expect(await roles(orgId)).toEqual(["admin", role, "owner"].sort());
  });

  it("an older invitation carrying an odd role cannot be accepted", async () => {
    await pool.query(
      `INSERT INTO invitation (id, "organizationId", email, role, status, "expiresAt", "inviterId", "createdAt")
       VALUES ('inv-odd', $1, 'alt@example.com', 'admin, owner', 'pending', now() + interval '1 day', $2, now())`,
      [orgId, admin.userId],
    );
    const alt = await signUp("alt@example.com");
    const res = await post(alt, "/api/auth/organization/accept-invitation", { invitationId: "inv-odd" });
    expect(res.status).toBe(400);
    expect(await roles(orgId)).toEqual(["admin", "owner"]);
  });
});
