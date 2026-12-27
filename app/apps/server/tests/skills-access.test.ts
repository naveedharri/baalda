import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/http/app.js";
import { pool } from "../src/db/pool.js";
import { resetDb } from "./helpers/db.js";
import { testAppDeps } from "./helpers/app.js";
import { authHeaders, signUp, type TestUser } from "./helpers/auth.js";
import { seedMember, seedOrg, seedVault } from "./helpers/seed.js";
import { setSkillsChangedPublisher } from "../src/sync/member-events.js";
import { createMcpToken } from "../src/mcp/tokens.js";

/** Who gets a team skill (migration 062): the Everyone row and per-person rows. */
const app = createApp(testAppDeps());

const b64 = (s: string) => Buffer.from(s).toString("base64");
const skillMd = (name: string) => `---\nname: ${name}\ndescription: Use it.\n---\n\n# ${name}\n`;

function req(user: TestUser, method: string, path: string, body?: unknown) {
  return app.request(`/api${path}`, {
    method,
    headers: authHeaders(user),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
async function json<T = any>(res: Response | Promise<Response>): Promise<{ status: number; body: T }> {
  const r = await res;
  return { status: r.status, body: (await r.json()) as T };
}

let owner: TestUser;
let admin: TestUser;
let sara: TestUser;
let ali: TestUser;
let orgId: string;
let published = 0;

/** A published skill, Required for everyone (today's default). */
async function publishedSkill(name: string): Promise<string> {
  const created = await json(req(admin, "POST", `/orgs/${orgId}/skills`, { name, files: [{ path: "SKILL.md", contentBase64: b64(skillMd(name)) }] }));
  const id = created.body.id as string;
  await json(req(admin, "PATCH", `/orgs/${orgId}/skills/${id}`, { delivery: "required" }));
  const draft = (await json(req(admin, "GET", `/orgs/${orgId}/skills/${id}/draft`))).body;
  await json(req(admin, "POST", `/orgs/${orgId}/skills/${id}/publish`, { baseRevision: draft.revision }));
  return id;
}
const setAccess = (id: string, body: unknown, as: TestUser = admin) => json(req(as, "PUT", `/orgs/${orgId}/skills/${id}/access`, body));
async function manifestFor(user: TestUser) {
  const m = (await json(req(user, "GET", "/skills/manifest"))).body;
  return (m.orgs.find((o: any) => o.orgId === orgId)?.skills ?? []) as Array<{ skillId: string; delivery: string }>;
}
const listFor = async (user: TestUser) => (await json(req(user, "GET", `/orgs/${orgId}/skills`))).body.skills as any[];

describe("skill access", () => {
  beforeEach(async () => {
    await resetDb();
    published = 0;
    setSkillsChangedPublisher(() => {
      published++;
    });
    owner = await signUp("owner@skill-access.test");
    admin = await signUp("admin@skill-access.test");
    sara = await signUp("sara@skill-access.test");
    ali = await signUp("ali@skill-access.test");
    orgId = await seedOrg("Access Team", "access-team");
    await seedMember(orgId, owner.userId, "owner");
    await seedMember(orgId, admin.userId, "admin");
    await seedMember(orgId, sara.userId, "member");
    await seedMember(orgId, ali.userId, "member");
    await seedVault(orgId);
  });
  afterEach(() => setSkillsChangedPublisher(null));
  afterAll(async () => {
    await pool.end();
  });

  it("a version's file list is read once; a new version and lost access still show at once", async () => {
    const id = await publishedSkill("kept-list");
    let reads = 0;
    const real = pool.query.bind(pool);
    const spy = vi.spyOn(pool, "query").mockImplementation(((...a: unknown[]) => {
      if (typeof a[0] === "string" && a[0].includes("FROM skill_version_files")) reads++;
      return (real as (...x: unknown[]) => unknown)(...a);
    }) as never);
    try {
      const first = await manifestFor(sara);
      expect(first).toMatchObject([{ skillId: id, version: 1, files: [{ path: "SKILL.md" }] }]);
      expect(await manifestFor(sara)).toEqual(first);
      expect(await manifestFor(owner)).toMatchObject([{ files: [{ path: "SKILL.md" }] }]);
      expect(reads).toBe(1);

      // A second version is another id: its own files, read once.
      const draft = (await json(req(admin, "GET", `/orgs/${orgId}/skills/${id}/draft`))).body;
      const put = await json(
        req(admin, "PATCH", `/orgs/${orgId}/skills/${id}/draft`, {
          upsert: [{ path: "extra.md", contentBase64: b64("more") }],
          baseRevision: draft.revision,
        }),
      );
      const pub = await json(req(admin, "POST", `/orgs/${orgId}/skills/${id}/publish`, { baseRevision: put.body.revision }));
      expect(pub.status).toBeLessThan(300);
      expect(await manifestFor(sara)).toMatchObject([{ version: 2, files: [{ path: "SKILL.md" }, { path: "extra.md" }] }]);
      expect(await manifestFor(sara)).toHaveLength(1);
      expect(reads).toBe(2);

      await setAccess(id, { everyone: "none" });
      expect(await manifestFor(sara)).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  it("a new skill reaches everyone, and says so", async () => {
    const id = await publishedSkill("for-all");
    const access = await json(req(admin, "GET", `/orgs/${orgId}/skills/${id}/access`));
    expect(access.body.everyone).toBe("required");
    expect(access.body.people.every((p: any) => p.level === "required" && !p.own)).toBe(true);
    const card = (await listFor(sara)).find((s) => s.id === id);
    expect(card.myAccess).toBe("required");
    expect(card.everyone).toBeNull();
    expect(card.sharedWith).toMatchObject({ everyone: true, count: 4, total: 4 });
    expect((await manifestFor(sara)).map((s) => s.skillId)).toEqual([id]);
  });

  it("Everyone: No access plus one person hides it from everyone else, name included", async () => {
    const id = await publishedSkill("sales-prep");
    const before = published;
    const out = await setAccess(id, { everyone: "none", people: [{ userId: sara.userId, level: "required" }] });
    expect(out.status).toBe(200);
    expect(published).toBeGreaterThan(before);

    // Sara gets it, at her own level.
    expect(await manifestFor(sara)).toEqual([expect.objectContaining({ skillId: id, delivery: "required" })]);
    const mine = (await listFor(sara)).find((s) => s.id === id);
    expect(mine).toMatchObject({ myAccess: "required", delivery: "required" });
    expect(mine.sharedWith).toMatchObject({ everyone: false, count: 1 });

    // Ali can't see it anywhere: list, page, versions, manifest.
    expect((await listFor(ali)).some((s) => s.id === id)).toBe(false);
    expect((await json(req(ali, "GET", `/orgs/${orgId}/skills/${id}`))).status).toBe(404);
    expect((await json(req(ali, "GET", `/orgs/${orgId}/skills/${id}/versions/1`))).status).toBe(404);
    expect(await manifestFor(ali)).toEqual([]);

    // Admins still see it to manage it, but it doesn't install for them.
    const adminCard = (await listFor(admin)).find((s) => s.id === id);
    expect(adminCard).toMatchObject({ myAccess: "none", everyone: "none" });
    expect(await manifestFor(admin)).toEqual([]);
  });

  it("a person's row beats the Everyone row in both directions, and resets", async () => {
    const id = await publishedSkill("finance");
    await setAccess(id, { people: [{ userId: ali.userId, level: "none" }, { userId: sara.userId, level: "optional" }] });
    expect(await manifestFor(ali)).toEqual([]);
    expect(await manifestFor(sara)).toEqual([expect.objectContaining({ delivery: "optional" })]);
    expect(await manifestFor(owner)).toEqual([expect.objectContaining({ delivery: "required" })]);

    const access = (await setAccess(id, { people: [{ userId: ali.userId, level: null }] })).body;
    const row = access.people.find((p: any) => p.userId === ali.userId);
    expect(row).toMatchObject({ level: "required", own: false });
    expect(await manifestFor(ali)).toEqual([expect.objectContaining({ delivery: "required" })]);
  });

  it("Everyone back to Optional reopens it and sets the delivery", async () => {
    const id = await publishedSkill("reopen");
    await setAccess(id, { everyone: "none" });
    expect(await manifestFor(sara)).toEqual([]);
    await setAccess(id, { everyone: "optional" });
    expect(await manifestFor(sara)).toEqual([expect.objectContaining({ delivery: "optional" })]);
  });

  it("only owners and admins change access, only for members", async () => {
    const id = await publishedSkill("guarded");
    expect((await setAccess(id, { everyone: "none" }, sara)).status).toBe(403);
    expect((await json(req(sara, "GET", `/orgs/${orgId}/skills/${id}/access`))).status).toBe(403);
    const outsider = await signUp("outsider@skill-access.test");
    expect((await setAccess(id, { people: [{ userId: outsider.userId, level: "required" }] })).status).toBe(400);
    expect((await setAccess(id, { everyone: "maybe" })).status).toBe(400);
  });

  it("a person's own level goes with their membership, and does not wait for them to come back", async () => {
    const id = await publishedSkill("theirs");
    await setAccess(id, { everyone: "none", people: [{ userId: ali.userId, level: "required" }, { userId: sara.userId, level: "optional" }] });
    expect((await req(owner, "DELETE", `/orgs/${orgId}/members/${ali.userId}`)).status).toBe(200);
    const { rows } = await pool.query("SELECT user_id FROM skill_member_access WHERE skill_id = $1", [id]);
    expect(rows.map((r) => r.user_id)).toEqual([sara.userId]);
    await seedMember(orgId, ali.userId, "member");
    expect(await manifestFor(ali)).toEqual([]);
  });

  it("an agent still being set up is in no skill's list of people", async () => {
    const id = await publishedSkill("listed");
    await pool.query("INSERT INTO agent_accounts (user_id, organization_id, draft_since) VALUES ($1, $2, now())", [ali.userId, orgId]);
    const access = (await json(req(admin, "GET", `/orgs/${orgId}/skills/${id}/access`))).body;
    expect(JSON.stringify(access)).not.toContain(ali.userId);
    await pool.query("UPDATE agent_accounts SET draft_since = NULL WHERE user_id = $1", [ali.userId]);
    expect(JSON.stringify((await json(req(admin, "GET", `/orgs/${orgId}/skills/${id}/access`))).body)).toContain(ali.userId);
  });

  it("a person's Skills tab lists their level per skill", async () => {
    const shown = await publishedSkill("shown");
    const hidden = await publishedSkill("hidden");
    await setAccess(hidden, { people: [{ userId: sara.userId, level: "none" }] });

    const asAdmin = (await json(req(admin, "GET", `/orgs/${orgId}/members/${sara.userId}/skills`))).body.skills;
    expect(asAdmin.map((s: any) => [s.name, s.level, s.own])).toEqual([
      ["hidden", "none", true],
      ["shown", "required", false],
    ]);
    // Her own view leaves out what's hidden from her; nobody else's is open to her.
    const asSelf = (await json(req(sara, "GET", `/orgs/${orgId}/members/${sara.userId}/skills`))).body.skills;
    expect(asSelf.map((s: any) => s.skillId)).toEqual([shown]);
    expect((await json(req(sara, "GET", `/orgs/${orgId}/members/${ali.userId}/skills`))).status).toBe(403);
  });

  it("MCP leaves out a skill hidden from the token's person", async () => {
    const id = await publishedSkill("mcp-hidden");
    await setAccess(id, { people: [{ userId: ali.userId, level: "none" }] });
    const token = (await createMcpToken({ userId: ali.userId, organizationId: orgId }, "t")).token;
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const res = await app.fetch(
        new Request("http://local/api/mcp", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
        }),
      );
      return ((await res.json()) as any).result;
    };
    expect((await call("list_skills")).structuredContent.skills).toEqual([]);
    expect((await call("get_skill", { name: "mcp-hidden" })).isError).toBe(true);
  });

  it("access groups add a skill level for their members; a person's own row still wins", async () => {
    const id = await publishedSkill("group-skill");
    const made = await json(req(admin, "POST", `/orgs/${orgId}/groups`, { name: "Sales", memberIds: [sara.userId] }));
    expect(made.status).toBe(201);
    const groupId = made.body.id as string;
    await setAccess(id, { everyone: "none" });
    expect((await manifestFor(sara)).map((s) => s.skillId)).toEqual([]);

    const out = await setAccess(id, { groups: [{ groupId, level: "optional" }] });
    expect(out.status).toBe(200);
    expect(out.body.groups).toEqual([{ groupId, name: "Sales", color: null, level: "optional" }]);
    expect(out.body.people.find((p: any) => p.userId === sara.userId).level).toBe("optional");
    expect(out.body.people.find((p: any) => p.userId === ali.userId).level).toBe("none");
    expect(await manifestFor(sara)).toMatchObject([{ skillId: id, delivery: "optional" }]);
    expect(await manifestFor(ali)).toEqual([]);
    const card = (await listFor(sara)).find((s) => s.id === id);
    expect(card.myAccess).toBe("optional");
    const owners = (await listFor(admin)).find((s) => s.id === id);
    expect(owners.sharedWith).toMatchObject({ count: 1, total: 4 });

    // Higher of Everyone and the group.
    await setAccess(id, { everyone: "optional", groups: [{ groupId, level: "required" }] });
    expect(await manifestFor(sara)).toMatchObject([{ skillId: id, delivery: "required" }]);
    expect(await manifestFor(ali)).toMatchObject([{ skillId: id, delivery: "optional" }]);

    // A person's own row beats the group either way.
    await setAccess(id, { people: [{ userId: sara.userId, level: "none" }] });
    expect(await manifestFor(sara)).toEqual([]);
    await setAccess(id, { people: [{ userId: sara.userId, level: null }] });

    // Leaving the group takes it away and tells desktops.
    await setAccess(id, { everyone: "none" });
    const before = published;
    const removed = await json(req(admin, "DELETE", `/orgs/${orgId}/groups/${groupId}/members/${sara.userId}`));
    expect(removed.body.removed).toBe(true);
    expect(published).toBeGreaterThan(before);
    expect(await manifestFor(sara)).toEqual([]);

    // Plain members cannot manage groups.
    const refused = await json(req(sara, "POST", `/orgs/${orgId}/groups`, { name: "Mine" }));
    expect(refused.status).toBe(403);
  });
});
