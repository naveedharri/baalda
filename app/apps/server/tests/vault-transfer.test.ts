// Giving a vault to another member (#452).
import { randomBytes } from "node:crypto";
import type { Server } from "@hocuspocus/server";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { pool } from "../src/db/pool.js";
import { config } from "../src/config.js";
import { createDocWriter } from "../src/mcp/doc-writer.js";
import type { SyncContext } from "../src/sync/hocuspocus.js";
import { ensureAccountForOrg, ensureAccountForUser } from "../src/billing/accounts.js";
import { resolveAccountPlan } from "../src/billing/plan.js";
import { effectivePermission } from "../src/permissions/resolver.js";
import { CLIENT_VERSION_HEADER, VAULT_KEYS_MIN_DESKTOP } from "../src/http/client-version.js";
import { testAppDeps } from "./helpers/app.js";
import { resetDb } from "./helpers/db.js";
import { authHeaders, createOrg, signUp, type TestUser } from "./helpers/auth.js";
import { sealVault, seedMember, seedNote, seedVault } from "./helpers/seed.js";

const server = { hocuspocus: { documents: new Map() } } as unknown as Server<SyncContext>;
const app = createApp(testAppDeps({ docWriter: createDocWriter(server) }));
const mutable = config as unknown as { billingModel: "vault" | "team" };
const originalModel = mutable.billingModel;

function api(user: TestUser, method: string, path: string, body?: unknown) {
  return app.request(`/api${path}`, {
    method,
    headers: { ...authHeaders(user), [CLIENT_VERSION_HEADER]: VAULT_KEYS_MIN_DESKTOP },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
async function call(user: TestUser, method: string, path: string, body?: unknown) {
  const res = await api(user, method, path, body);
  return { status: res.status, body: (await res.json()) as any };
}
const roleOf = async (org: string, userId: string) =>
  (await pool.query<{ role: string }>(`SELECT role FROM member WHERE "organizationId" = $1 AND "userId" = $2`, [org, userId])).rows[0]?.role ?? null;
const ownLevel = async (org: string, userId: string) =>
  (await pool.query<{ permission: string }>(
    `SELECT permission FROM shares WHERE resource_type = 'vault' AND resource_id = $1 AND principal_type = 'user' AND principal_id = $2`,
    [org, userId],
  )).rows[0]?.permission ?? null;

let owner: TestUser;
let admin: TestUser;
let member: TestUser;
let stranger: TestUser;
let org: string;
let vault: string;
let note: string;

async function setup() {
  await resetDb();
  const tag = randomBytes(3).toString("hex");
  owner = await signUp(`owner-${tag}@transfer.test`);
  admin = await signUp(`admin-${tag}@transfer.test`);
  member = await signUp(`member-${tag}@transfer.test`);
  stranger = await signUp(`stranger-${tag}@transfer.test`);
  org = (await createOrg(owner, "Team", `team-${tag}`)).id;
  await seedMember(org, admin.userId, "admin");
  await seedMember(org, member.userId, "member");
  vault = await seedVault(org);
  await sealVault(org);
  note = await seedNote(vault, null, "a.md", owner.userId);
}

beforeEach(setup);
afterAll(async () => {
  mutable.billingModel = originalModel;
  await pool.end();
});

describe("offering a vault", () => {
  it("only the owner can offer, and only to a person who is a member", async () => {
    expect((await call(admin, "POST", `/orgs/${org}/transfer`, { toUserId: member.userId })).status).toBe(403);
    expect((await call(member, "POST", `/orgs/${org}/transfer`, { toUserId: admin.userId })).status).toBe(403);
    expect((await call(owner, "POST", `/orgs/${org}/transfer`, { toUserId: stranger.userId })).body.code).toBe("not_a_member");
    expect((await call(owner, "POST", `/orgs/${org}/transfer`, { toUserId: owner.userId })).body.code).toBe("transfer_to_self");
    const agent = await call(owner, "POST", `/orgs/${org}/agents`, { name: "Helper" });
    expect(agent.status).toBe(201);
    const agentId = agent.body.agent.userId as string;
    expect(typeof agentId).toBe("string");
    const refused = await call(owner, "POST", `/orgs/${org}/transfer`, { toUserId: agentId });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe("agent_cannot_own");
  });

  it("an offer changes nothing until it is accepted, and both sides can see it", async () => {
    const made = await call(owner, "POST", `/orgs/${org}/transfer`, { toUserId: member.userId });
    expect(made.status).toBe(200);
    expect(made.body.offer.toUserId).toBe(member.userId);
    expect(await roleOf(org, owner.userId)).toBe("owner");
    expect(await roleOf(org, member.userId)).toBe("member");
    expect((await call(owner, "GET", `/orgs/${org}/transfer`)).body.offer.toUserId).toBe(member.userId);
    const mine = await call(member, "GET", "/me/vault-transfers");
    expect(mine.body.offers).toHaveLength(1);
    expect(mine.body.offers[0].orgId).toBe(org);
    expect((await call(admin, "GET", "/me/vault-transfers")).body.offers).toHaveLength(0);
  });

  it("a new offer replaces the old one", async () => {
    await call(owner, "POST", `/orgs/${org}/transfer`, { toUserId: member.userId });
    await call(owner, "POST", `/orgs/${org}/transfer`, { toUserId: admin.userId });
    expect((await call(member, "GET", "/me/vault-transfers")).body.offers).toHaveLength(0);
    expect((await call(admin, "GET", "/me/vault-transfers")).body.offers).toHaveLength(1);
    expect((await call(member, "POST", `/orgs/${org}/transfer/accept`)).body.code).toBe("no_offer");
  });
});

describe("ending an offer", () => {
  it("the member declines or the owner cancels; nobody else can", async () => {
    await call(owner, "POST", `/orgs/${org}/transfer`, { toUserId: member.userId });
    expect((await call(admin, "DELETE", `/orgs/${org}/transfer`)).status).toBe(403);
    expect((await call(member, "DELETE", `/orgs/${org}/transfer`)).body).toEqual({ ended: true, by: "receiver" });
    expect((await call(member, "GET", "/me/vault-transfers")).body.offers).toHaveLength(0);
    await call(owner, "POST", `/orgs/${org}/transfer`, { toUserId: member.userId });
    expect((await call(owner, "DELETE", `/orgs/${org}/transfer`)).body).toEqual({ ended: true, by: "owner" });
    expect((await call(member, "POST", `/orgs/${org}/transfer/accept`)).body.code).toBe("no_offer");
  });

  it("an expired offer, or one whose member left, can't be accepted", async () => {
    await call(owner, "POST", `/orgs/${org}/transfer`, { toUserId: member.userId });
    await pool.query(`UPDATE vault_transfers SET expires_at = now() - interval '1 second'`);
    expect((await call(member, "POST", `/orgs/${org}/transfer/accept`)).body.code).toBe("no_offer");
    expect((await call(member, "GET", "/me/vault-transfers")).body.offers).toHaveLength(0);

    await call(owner, "POST", `/orgs/${org}/transfer`, { toUserId: member.userId });
    expect((await call(member, "POST", `/orgs/${org}/leave`)).status).toBe(200);
    expect((await call(owner, "GET", `/orgs/${org}/transfer`)).body.offer).toBeNull();
  });
});

describe("accepting", () => {
  it("swaps the two roles and nothing else", async () => {
    await call(owner, "POST", `/orgs/${org}/transfer`, { toUserId: member.userId });
    expect((await call(admin, "POST", `/orgs/${org}/transfer/accept`)).body.code).toBe("no_offer");
    const res = await call(member, "POST", `/orgs/${org}/transfer/accept`);
    expect(res.status).toBe(200);
    expect(await roleOf(org, member.userId)).toBe("owner");
    expect(await roleOf(org, owner.userId)).toBe("admin");
    expect(await roleOf(org, admin.userId)).toBe("admin");
    expect(await ownLevel(org, member.userId)).toBe("edit");
    expect(await ownLevel(org, owner.userId)).toBe("edit");
    expect(await effectivePermission(member.userId, note)).toBe("edit");
    expect(await effectivePermission(owner.userId, note)).toBe("edit");
    expect((await pool.query("SELECT 1 FROM vault_transfers")).rowCount).toBe(0);
    // The new owner can now do owner things; the previous owner can't.
    expect((await call(member, "POST", `/orgs/${org}/transfer`, { toUserId: owner.userId })).status).toBe(200);
    expect((await call(owner, "POST", `/orgs/${org}/transfer`, { toUserId: admin.userId })).status).toBe(403);
    expect((await call(member, "POST", `/orgs/${org}/leave`)).status).toBe(409);
  });

  it("the previous owner can leave once it is no longer theirs", async () => {
    await call(owner, "POST", `/orgs/${org}/transfer`, { toUserId: admin.userId });
    await call(admin, "POST", `/orgs/${org}/transfer/accept`);
    expect((await call(owner, "POST", `/orgs/${org}/leave`)).status).toBe(200);
    expect(await roleOf(org, admin.userId)).toBe("owner");
  });
});

describe("with billing (managed service, Team model)", () => {
  beforeEach(async () => {
    process.env.POLAR_ACCESS_TOKEN = "test-polar-access-token";
    process.env.BAALDA_DEPLOYMENT = "cloud";
    mutable.billingModel = "team";
    // Two people, so the vault fits a Free account's people limit.
    await pool.query(`DELETE FROM member WHERE "userId" = $1`, [admin.userId]);
    await ensureAccountForOrg(pool, org);
  });
  afterEach(() => {
    delete process.env.POLAR_ACCESS_TOKEN;
    delete process.env.BAALDA_DEPLOYMENT;
    mutable.billingModel = originalModel;
  });

  it("moves the vault to the new owner's account", async () => {
    const before = await ensureAccountForOrg(pool, org);
    await call(owner, "POST", `/orgs/${org}/transfer`, { toUserId: member.userId });
    const res = await call(member, "POST", `/orgs/${org}/transfer/accept`);
    expect(res.status).toBe(200);
    const theirs = await ensureAccountForUser(pool, member.userId);
    expect(await ensureAccountForOrg(pool, org)).toBe(theirs);
    expect(theirs).not.toBe(before);
  });

  it("a receiver on Plus takes the vault only when its notes fit the account's", async () => {
    const cfg = config as unknown as Record<string, unknown>;
    const saved = { notes: cfg.plusNotes, m: cfg.polarProductPlusMonthlyId, y: cfg.polarProductPlusYearlyId };
    Object.assign(cfg, { plusNotes: 1, polarProductPlusMonthlyId: "prod_plus_m", polarProductPlusYearlyId: "prod_plus_y" });
    try {
      const theirs = await ensureAccountForUser(pool, member.userId);
      await pool.query(
        `INSERT INTO subscriptions (organization_id, billing_account_id, provider, provider_customer_id,
           provider_subscription_id, plan, status, current_period_end, cancel_at_period_end,
           interval, amount, currency, seats, list_amount)
         VALUES (NULL, $1, 'polar', 'cus_plus', 'sub_plus_taker', 'plus', 'active', now() + interval '30 days', false,
                 'month', 800, 'usd', NULL, 800)`,
        [theirs],
      );
      await seedNote(vault, null, "b.md", owner.userId);
      expect((await call(owner, "POST", `/orgs/${org}/transfer`, { toUserId: member.userId })).status).toBe(200);
      const res = await call(member, "POST", `/orgs/${org}/transfer/accept`);
      expect(res.status).toBe(402);
      expect(res.body.code).toBe("note_limit_reached");
      expect(await roleOf(org, owner.userId)).toBe("owner");
      cfg.plusNotes = 10;
      expect((await call(member, "POST", `/orgs/${org}/transfer/accept`)).status).toBe(200);
    } finally {
      Object.assign(cfg, { plusNotes: saved.notes, polarProductPlusMonthlyId: saved.m, polarProductPlusYearlyId: saved.y });
    }
  });

  const subscribe = async (account: string, tag: string) =>
    pool.query(
      `INSERT INTO subscriptions (organization_id, billing_account_id, provider, provider_customer_id,
         provider_subscription_id, plan, status, current_period_end, cancel_at_period_end,
         interval, amount, currency, seats, list_amount)
       VALUES (NULL, $1, 'polar', $2, $3, 'team', 'active', now() + interval '30 days', false,
         'month', 3000, 'usd', 3, 3000)`,
      [account, `cus_${tag}`, `sub_${tag}`],
    );

  it("a vault on Team can't be offered to someone on Free", async () => {
    await subscribe(await ensureAccountForOrg(pool, org), "giver");
    const res = await call(owner, "POST", `/orgs/${org}/transfer`, { toUserId: member.userId });
    expect(res.status).toBe(402);
    expect(res.body.code).toBe("team_plan_required");
    expect((await call(member, "GET", "/me/vault-transfers")).body.offers).toHaveLength(0);
  });

  it("a vault on Team goes to someone on Team; the giver keeps their own subscription", async () => {
    const giverAccount = await ensureAccountForOrg(pool, org);
    await subscribe(giverAccount, "giver");
    const theirAccount = await ensureAccountForUser(pool, member.userId);
    await subscribe(theirAccount, "taker");
    expect((await call(owner, "POST", `/orgs/${org}/transfer`, { toUserId: member.userId })).status).toBe(200);
    const res = await call(member, "POST", `/orgs/${org}/transfer/accept`);
    expect(res.status).toBe(200);
    expect(await ensureAccountForOrg(pool, org)).toBe(theirAccount);
    expect((await resolveAccountPlan(pool, { orgId: org })).plan).toBe("team");
    const sub = (await pool.query("SELECT billing_account_id, status FROM subscriptions WHERE provider_subscription_id = 'sub_giver'")).rows[0];
    expect(sub).toEqual({ billing_account_id: giverAccount, status: "active" });
  });

  it("a teammate with no plan of their own (on the owner's seats) needs their own Team first", async () => {
    await subscribe(await ensureAccountForOrg(pool, org), "giver");
    // The member is in a Team vault, but owns no account on Team.
    const res = await call(owner, "POST", `/orgs/${org}/transfer`, { toUserId: member.userId });
    expect(res.status).toBe(402);
    expect(res.body.code).toBe("team_plan_required");
    expect(res.body.message).toMatch(/Ask them to upgrade to Team first/);
  });

  it("someone who left Team after the offer can't accept it, and nothing changes", async () => {
    const giverAccount = await ensureAccountForOrg(pool, org);
    await subscribe(giverAccount, "giver");
    await subscribe(await ensureAccountForUser(pool, member.userId), "taker");
    expect((await call(owner, "POST", `/orgs/${org}/transfer`, { toUserId: member.userId })).status).toBe(200);
    await pool.query("UPDATE subscriptions SET status = 'canceled', current_period_end = now() - interval '1 day' WHERE provider_subscription_id = 'sub_taker'");
    const res = await call(member, "POST", `/orgs/${org}/transfer/accept`);
    expect(res.status).toBe(402);
    expect(res.body.code).toBe("team_plan_required");
    expect(await roleOf(org, owner.userId)).toBe("owner");
    expect(await ensureAccountForOrg(pool, org)).toBe(giverAccount);
    // The offer stays open for after they upgrade again.
    expect((await call(member, "GET", "/me/vault-transfers")).body.offers).toHaveLength(1);
  });

  it("refuses when the receiver's Free account already has its synced vault, and changes nothing", async () => {
    const own = (await createOrg(member, "Mine", `mine-${randomBytes(3).toString("hex")}`)).id;
    await seedVault(own);
    await ensureAccountForOrg(pool, own);
    await call(owner, "POST", `/orgs/${org}/transfer`, { toUserId: member.userId });
    const res = await call(member, "POST", `/orgs/${org}/transfer/accept`);
    expect(res.status).toBe(402);
    expect(res.body.code).toBe("vault_limit_reached");
    expect(await roleOf(org, owner.userId)).toBe("owner");
    expect(await roleOf(org, member.userId)).toBe("member");
    // The offer stays open for after an upgrade.
    expect((await call(member, "GET", "/me/vault-transfers")).body.offers).toHaveLength(1);
  });

  it("refuses when the vault has more people than the receiver's Free plan allows", async () => {
    const extra = await signUp(`extra-${randomBytes(3).toString("hex")}@transfer.test`);
    await seedMember(org, extra.userId, "member");
    await call(owner, "POST", `/orgs/${org}/transfer`, { toUserId: member.userId });
    const res = await call(member, "POST", `/orgs/${org}/transfer/accept`);
    expect(res.status).toBe(402);
    expect(res.body.code).toBe("member_limit_reached");
    expect(await roleOf(org, owner.userId)).toBe("owner");
  });
});
