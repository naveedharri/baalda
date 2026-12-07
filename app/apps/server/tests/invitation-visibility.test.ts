import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { testAppDeps } from "./helpers/app.js";
import { authHeaders, createOrg, signUp, type TestUser } from "./helpers/auth.js";
import { resetDb } from "./helpers/db.js";
import { seedMember } from "./helpers/seed.js";

// An invitation id is what the invite link carries: whoever holds it can
// accept with a fresh account under that address. Only owners and admins may
// see pending invitations, on every route that lists them.
const app = createApp(testAppDeps());
const call = (u: TestUser, method: string, path: string, body?: unknown) =>
  app.request(path, { method, headers: authHeaders(u), body: body === undefined ? undefined : JSON.stringify(body) });

describe("pending invitations are visible to owners and admins only", () => {
  let owner: TestUser;
  let admin: TestUser;
  let member: TestUser;
  let orgId: string;
  let invitationId: string;

  beforeEach(async () => {
    await resetDb();
    owner = await signUp("owner@example.com");
    orgId = (await createOrg(owner, "Vault", "vault-inv")).id;
    admin = await signUp("admin@example.com");
    member = await signUp("member@example.com");
    await seedMember(orgId, admin.userId, "admin");
    await seedMember(orgId, member.userId, "member");
    const group = await call(owner, "POST", `/api/orgs/${orgId}/groups`, { name: "Writers", memberIds: [] });
    const gtext = await group.clone().text();
    expect(group.status, gtext).toBe(201);
    const gj = (await group.json()) as { id?: string; group?: { id: string } };
    const groupId = (gj.group?.id ?? gj.id)!;
    expect(groupId, gtext).toBeTruthy();
    const inv = await call(owner, "POST", `/api/orgs/${orgId}/invitations`, { emails: ["newhire@example.com"], role: "admin", groupIds: [groupId] });
    const itext = await inv.clone().text();
    expect(inv.status, itext).toBe(200);
    const out = (await inv.json()) as { results: Array<{ invitationId?: string }> };
    invitationId = out.results[0]?.invitationId as string;
    expect(invitationId, itext).toBeTruthy();
  });

  const seen = async (u: TestUser): Promise<string> =>
    (await (await call(u, "GET", `/api/orgs/${orgId}/members/overview`)).text()) +
    (await (await call(u, "GET", `/api/orgs/${orgId}/groups`)).text());

  it("a plain member sees neither the id nor the address", async () => {
    const text = await seen(member);
    expect(text).not.toContain(invitationId);
    expect(text).not.toContain("newhire@example.com");
    const overview = (await (await call(member, "GET", `/api/orgs/${orgId}/members/overview`)).json()) as { invitations: unknown[]; members: unknown[] };
    expect(overview.invitations).toEqual([]);
    expect(overview.members).toHaveLength(3);
    const groups = (await (await call(member, "GET", `/api/orgs/${orgId}/groups`)).json()) as { groups: Array<{ invited: unknown[] }> };
    expect(groups.groups[0].invited).toEqual([]);
  });

  it.each([["owner"], ["admin"]])("the %s still sees the invitation on both routes", async (who) => {
    const u = who === "owner" ? owner : admin;
    const overview = (await (await call(u, "GET", `/api/orgs/${orgId}/members/overview`)).json()) as { invitations: Array<{ id: string; email: string }> };
    expect(overview.invitations.map((i) => i.id)).toEqual([invitationId]);
    const groups = (await (await call(u, "GET", `/api/orgs/${orgId}/groups`)).json()) as { groups: Array<{ invited: Array<{ invitationId: string }> }> };
    expect(groups.groups[0].invited.map((i) => i.invitationId)).toEqual([invitationId]);
  });
});
