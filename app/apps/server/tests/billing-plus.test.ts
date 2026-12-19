import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { testAppDeps } from "./helpers/app.js";
import { makeFakeProvider, makeSnapshot } from "./helpers/billing-provider.js";
import { config } from "../src/config.js";
import { pool } from "../src/db/pool.js";
import { resetDb } from "./helpers/db.js";
import { createOrg, signUp, type TestUser } from "./helpers/auth.js";
import { ensureAccountForOrg, ensureAccountForUser } from "../src/billing/accounts.js";
import { seatRefusalBody, checkInviteSeat, resolveAccountPlan } from "../src/billing/plan.js";
import { accountStorageLimitBytes, accountStorageUsed, storageLimitBytes } from "../src/billing/entitlements.js";
import { plusTooSmallFor, stateFromSnapshot } from "../src/http/routes/billing.js";

/**
 * The Plus plan (decided 2026-12-18): one price for the account, up to its
 * people, more vaults and room, attachments counted across the account. Every
 * limit comes from the server's settings. Scratch DB only.
 */

const fakeProvider = makeFakeProvider();
const app = createApp(testAppDeps({ billingProvider: fakeProvider }));
type Mutable = Record<string, unknown>;
const cfg = config as unknown as Mutable;
const KEYS = [
  "billingModel", "polarProductPlusMonthlyId", "polarProductPlusYearlyId", "polarProductTeamMonthlyId",
  "polarProductTeamYearlyId", "plusPeople", "plusSyncedVaults", "plusAgents", "plusStorageMb",
  "plusNotes", "freePeople", "freeSyncedVaults", "freeAgents",
];
const saved: Mutable = Object.fromEntries(KEYS.map((k) => [k, cfg[k]]));

function req(method: string, path: string, opts: { token?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = {};
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  return app.fetch(
    new Request(`http://local${path}`, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) }),
  );
}

let n = 0;
async function vault(owner: TestUser): Promise<string> {
  const token = process.env.POLAR_ACCESS_TOKEN;
  process.env.POLAR_ACCESS_TOKEN = "";
  const org = await createOrg(owner, `Vault ${++n}`, `plus-${n}-${Date.now()}`).finally(() => {
    process.env.POLAR_ACCESS_TOKEN = token;
  });
  await ensureAccountForOrg(pool, org.id);
  return org.id;
}
async function addMember(orgId: string, user: TestUser) {
  await pool.query(
    `INSERT INTO member (id, "organizationId", "userId", role, "createdAt") VALUES ($1, $2, $3, 'member', now())`,
    [`mem_${++n}`, orgId, user.userId],
  );
}
async function subscribe(accountId: string, orgId: string, plan: "plus" | "team", seats: number | null, interval = "month") {
  const subId = `sub_plus_${++n}`;
  await pool.query(
    `INSERT INTO subscriptions (organization_id, billing_account_id, provider, provider_customer_id,
       provider_subscription_id, plan, status, current_period_end, cancel_at_period_end,
       interval, amount, currency, seats, list_amount)
     VALUES ($1, $2, 'polar', 'cus_plus', $3, $4, 'active', now() + interval '30 days', false, $5, 800, 'usd', $6, 800)`,
    [orgId, accountId, subId, plan, interval, seats],
  );
  return subId;
}
async function blob(orgId: string, size: number) {
  const { rows } = await pool.query<{ id: string }>(`SELECT id FROM vaults WHERE organization_id = $1 LIMIT 1`, [orgId]);
  let vaultId = rows[0]?.id;
  if (!vaultId) {
    vaultId = `vault_${++n}`;
    await pool.query(`INSERT INTO vaults (id, organization_id, name) VALUES ($1, $2, 'v')`, [vaultId, orgId]);
  }
  await pool.query(
    `INSERT INTO blobs (id, vault_id, sha256, size, mime, status, rel_path)
     VALUES ($1, $2, $3, $4, 'application/octet-stream', 'pending', $5)`,
    [`blob_${++n}`, vaultId, `sha${n}`.padEnd(64, "0"), size, `attachments/f${n}.bin`],
  );
}

describe("Plus plan", () => {
  beforeEach(async () => {
    await resetDb();
    fakeProvider.reset();
    process.env.POLAR_ACCESS_TOKEN = "test-polar-access-token";
    process.env.BAALDA_DEPLOYMENT = "cloud";
    Object.assign(cfg, {
      billingModel: "team",
      polarProductPlusMonthlyId: "prod_plus_m",
      polarProductPlusYearlyId: "prod_plus_y",
      polarProductTeamMonthlyId: "prod_team_m",
      polarProductTeamYearlyId: "prod_team_y",
    });
  });
  afterEach(() => {
    delete process.env.POLAR_ACCESS_TOKEN;
    delete process.env.BAALDA_DEPLOYMENT;
    Object.assign(cfg, saved);
  });
  afterAll(async () => {
    Object.assign(cfg, saved);
    await pool.end();
  });

  it("config offers Plus only when its products are set, with limits from the settings", async () => {
    Object.assign(cfg, { plusPeople: 4, plusSyncedVaults: 5, plusAgents: 6, plusStorageMb: 2048, plusNotes: 0, freePeople: 3, freeSyncedVaults: 2, freeAgents: 2 });
    const body = await (await req("GET", "/api/billing/config")).json();
    expect(body.plus).toEqual({
      currency: "usd",
      prices: [{ interval: "month", amount: config.plusPriceMonthlyCents }, { interval: "year", amount: config.plusPriceYearlyCents }],
      people: 4, syncedVaults: 5, storageMb: 2048, notes: null, agents: 6,
    });
    expect(body.free).toMatchObject({ people: 3, syncedVaults: 2, agents: 2 });
    expect(body.freeLimits).toMatchObject({ vaultsPerUser: 2, membersPerVault: 3 });
    cfg.polarProductPlusYearlyId = undefined;
    const off = await (await req("GET", "/api/billing/config")).json();
    expect(off.plus).toBeUndefined();
  });

  it("a Plus subscription resolves to Plus with the settings' limits; complimentary Team wins", async () => {
    const owner = await signUp("plus-owner@b.com");
    const org = await vault(owner);
    const accountId = (await ensureAccountForUser(pool, owner.userId))!;
    await subscribe(accountId, org, "plus", null);
    let plan = await resolveAccountPlan(pool, { accountId });
    expect(plan.plan).toBe("plus");
    expect(plan.seatsPurchased).toBeNull();
    // Defaults (2026-12-18): unlimited vaults, 100,000 notes, 10 GB and 10 agents across the account.
    expect(plan.limits).toEqual({
      people: 2, vaults: null, storageBytes: null, accountStorageBytes: 10240 * 1024 * 1024,
      accountNotes: 100000, notesPerVault: null, fileSync: true, agents: 10,
    });
    Object.assign(cfg, { plusPeople: 5, plusSyncedVaults: 7, plusAgents: 9, plusStorageMb: 100, plusNotes: 4000 });
    plan = await resolveAccountPlan(pool, { accountId });
    expect(plan.limits).toMatchObject({ people: 5, vaults: 7, agents: 9, accountStorageBytes: 100 * 1024 * 1024, accountNotes: 4000, notesPerVault: null });
    cfg.plusNotes = 0;
    expect((await resolveAccountPlan(pool, { accountId })).limits.accountNotes).toBeNull();

    await pool.query(`UPDATE billing_accounts SET plan_override = 'team' WHERE id = $1`, [accountId]);
    plan = await resolveAccountPlan(pool, { accountId });
    expect(plan.plan).toBe("team");
    expect(plan.limits.people).toBeNull();
  });

  it("Free limits follow the settings; an account's own recorded limit still wins", async () => {
    const owner = await signUp("free-owner@b.com");
    await vault(owner);
    const accountId = (await ensureAccountForUser(pool, owner.userId))!;
    Object.assign(cfg, { freePeople: 4, freeSyncedVaults: 2, freeAgents: 3 });
    let plan = await resolveAccountPlan(pool, { accountId });
    expect(plan.limits).toMatchObject({ people: 4, vaults: 2, agents: 3, accountStorageBytes: null });
    await pool.query(`UPDATE billing_accounts SET free_people_limit = 6 WHERE id = $1`, [accountId]);
    plan = await resolveAccountPlan(pool, { accountId });
    expect(plan.limits.people).toBe(6);
  });

  it("Plus refuses a third person with member_limit_reached (the app then offers Team)", async () => {
    const owner = await signUp("plus-o2@b.com");
    const friend = await signUp("plus-f2@b.com");
    const org = await vault(owner);
    await addMember(org, friend);
    const accountId = (await ensureAccountForUser(pool, owner.userId))!;
    await subscribe(accountId, org, "plus", null);
    expect(await checkInviteSeat(pool, org, "third@b.com")).toEqual({ code: "member_limit_reached", limit: 2, scope: "account", plan: "plus" });
    // The refusal the app reads says which plan, so it says Plus, not Free.
    expect(seatRefusalBody((await checkInviteSeat(pool, org, "third@b.com"))!)).toMatchObject({ error: "member_limit_reached", limit: 2, plan: "plus" });
  });

  it("checkout buys the Plus product with no seats; an account past Plus is told to take Team", async () => {
    const owner = await signUp("plus-o3@b.com");
    const org = await vault(owner);
    const res = await req("POST", "/api/billing/account/checkout", { token: owner.token, body: { plan: "plus", interval: "year" } });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ plan: "plus" });
    expect(body.seats).toBeUndefined();
    expect(fakeProvider.lastCheckout).toMatchObject({ product: "plus", interval: "year" });

    for (const who of ["a", "b"]) await addMember(org, await signUp(`plus-m-${who}@b.com`));
    const refused = await req("POST", "/api/billing/account/checkout", { token: owner.token, body: { plan: "plus" } });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ code: "plus_too_small", reason: "people", limit: 2 });

    cfg.polarProductPlusMonthlyId = undefined;
    const off = await req("POST", "/api/billing/account/checkout", { token: owner.token, body: { plan: "plus" } });
    expect(off.status).toBe(400);
  });

  it("plusTooSmallFor: never sells Plus to an account it would leave with less", () => {
    const base = { seatsUsed: 1, seatsReserved: 0, vaultsAttached: 1, agentsUsed: 0 };
    expect(plusTooSmallFor(base)).toBeNull();
    expect(plusTooSmallFor({ ...base, seatsUsed: 2, seatsReserved: 1 })).toMatchObject({ reason: "people" });
    // Unlimited vaults by default; a set limit is checked.
    expect(plusTooSmallFor({ ...base, vaultsAttached: 40 })).toBeNull();
    cfg.plusSyncedVaults = 3;
    expect(plusTooSmallFor({ ...base, vaultsAttached: 4 })).toMatchObject({ reason: "vaults", limit: 3 });
    expect(plusTooSmallFor({ ...base, agentsUsed: 10 })).toBeNull();
    expect(plusTooSmallFor({ ...base, agentsUsed: 11 })).toMatchObject({ reason: "agents", limit: 10 });
    // A vault that kept a larger allowance from before the Free limits.
    expect(plusTooSmallFor(base, { notes: 100000 })).toBeNull();
    expect(plusTooSmallFor(base, { notes: 100001 })).toMatchObject({ reason: "notes", limit: 100000 });
    expect(plusTooSmallFor(base, { storageBytes: 10240 * 1024 * 1024 + 1 })).toMatchObject({ reason: "storage" });
    cfg.plusNotes = 0;
    expect(plusTooSmallFor(base, { notes: 5_000_000 })).toBeNull();
  });

  it("a Plus subscription is stored as plus by its product; anything else stays Team", () => {
    expect(stateFromSnapshot("o", makeSnapshot({ productId: "prod_plus_y" })).plan).toBe("plus");
    expect(stateFromSnapshot("o", makeSnapshot({ productId: "prod_team_m", seats: 3 })).plan).toBe("pro");
    expect(stateFromSnapshot("o", makeSnapshot({ productId: null })).plan).toBe("pro");
  });

  it("account read on Plus: not legacy, no seats to change; seat routes answer on_plus", async () => {
    const owner = await signUp("plus-o4@b.com");
    const org = await vault(owner);
    const accountId = (await ensureAccountForUser(pool, owner.userId))!;
    await subscribe(accountId, org, "plus", null);
    const mine = await (await req("GET", "/api/billing/account", { token: owner.token })).json();
    expect(mine).toMatchObject({ plan: "plus", legacyPlan: false, limits: { people: 2, vaults: null, accountStorageBytes: 10240 * 1024 * 1024, accountNotes: 100000 } });
    expect(mine.legacyCharges).toBeUndefined();
    const patch = await req("PATCH", "/api/billing/account/seats", { token: owner.token, body: { seats: 3 } });
    expect(patch.status).toBe(409);
    expect(await patch.json()).toMatchObject({ code: "on_plus" });
    expect(fakeProvider.seatUpdates).toHaveLength(0);
    const preview = await (await req("GET", "/api/billing/account/seats/preview?seats=3", { token: owner.token })).json();
    expect(preview).toMatchObject({ estimated: true, newSeats: 3, perSeat: config.teamPriceMonthlyCents, interval: "month" });
  });

  it("switch to Team moves the SAME subscription: product then seats, both billed now", async () => {
    const owner = await signUp("plus-o5@b.com");
    const org = await vault(owner);
    await addMember(org, await signUp("plus-f5@b.com"));
    const accountId = (await ensureAccountForUser(pool, owner.userId))!;
    const subId = await subscribe(accountId, org, "plus", null, "year");
    fakeProvider.snapshot = makeSnapshot({ interval: "year", seats: null });
    const res = await req("POST", "/api/billing/account/switch-to-team", { token: owner.token, body: { seats: 4 } });
    expect(res.status).toBe(200);
    expect(fakeProvider.productChanges).toEqual([{ id: subId, productId: "prod_team_y", proration: "invoice", discountId: undefined }]);
    expect(fakeProvider.seatUpdates).toEqual([{ id: subId, seats: 4, proration: "invoice" }]);
    expect(fakeProvider.lastCheckout).toBeNull();
    const body = await res.json();
    expect(body).toMatchObject({ plan: "team", seats: { purchased: 4 } });
    const { rows } = await pool.query(`SELECT count(*)::int AS c FROM subscriptions WHERE billing_account_id = $1`, [accountId]);
    expect(rows[0].c).toBe(1);

    // Already on Team: nothing more to switch.
    const again = await req("POST", "/api/billing/account/switch-to-team", { token: owner.token, body: {} });
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ code: "not_on_plus" });
  });

  it("switch never goes below the Team minimum or the people already there; a failed product change charges nothing", async () => {
    const owner = await signUp("plus-o6@b.com");
    const org = await vault(owner);
    const accountId = (await ensureAccountForUser(pool, owner.userId))!;
    const subId = await subscribe(accountId, org, "plus", null);
    fakeProvider.failProduct = new Error("polar down");
    const failed = await req("POST", "/api/billing/account/switch-to-team", { token: owner.token, body: { seats: 1 } });
    expect(failed.status).toBe(502);
    expect(fakeProvider.seatUpdates).toHaveLength(0);
    expect((await resolveAccountPlan(pool, { accountId })).plan).toBe("plus");
    fakeProvider.failProduct = null;
    const ok = await req("POST", "/api/billing/account/switch-to-team", { token: owner.token, body: { seats: 1 } });
    expect(ok.status).toBe(200);
    expect(fakeProvider.seatUpdates).toEqual([{ id: subId, seats: config.teamMinSeats, proration: "invoice" }]);
  });

  it("Plus counts attachments across every vault of the account; per vault there is no limit", async () => {
    Object.assign(cfg, { plusSyncedVaults: 3, plusStorageMb: 1 });
    const owner = await signUp("plus-o7@b.com");
    const a = await vault(owner);
    const b = await vault(owner);
    const accountId = (await ensureAccountForUser(pool, owner.userId))!;
    await subscribe(accountId, a, "plus", null);
    await blob(a, 400_000);
    await blob(b, 500_000);
    expect(await storageLimitBytes(a)).toBeNull();
    expect(await accountStorageLimitBytes(a)).toBe(1024 * 1024);
    expect(await accountStorageUsed(a)).toBe(900_000);
    expect(await accountStorageUsed(b)).toBe(900_000);
  });
  it("Plus counts notes across every vault of the account, under one account lock", async () => {
    cfg.plusNotes = 5;
    const owner = await signUp("plus-o8@b.com");
    const a = await vault(owner);
    const b = await vault(owner);
    const accountId = (await ensureAccountForUser(pool, owner.userId))!;
    await subscribe(accountId, a, "plus", null);
    const vaultOf = async (org: string) => {
      const { rows } = await pool.query<{ id: string }>(`SELECT id FROM vaults WHERE organization_id = $1 LIMIT 1`, [org]);
      if (rows[0]) return rows[0].id;
      const id = `vault_${++n}`;
      await pool.query(`INSERT INTO vaults (id, organization_id, name) VALUES ($1, $2, 'v')`, [id, org]);
      return id;
    };
    const va = await vaultOf(a);
    const vb = await vaultOf(b);
    for (const [v, k] of [[va, 2], [vb, 2]] as const) {
      for (let i = 0; i < k; i++) {
        const id = `note_${++n}`;
        await pool.query(`INSERT INTO notes (id, doc_id, vault_id, rel_path) VALUES ($1, $1, $2, $3)`, [id, v, `n${n}.md`]);
      }
    }
    const { withNoteQuota } = await import("../src/billing/note-quota.js");
    expect(await withNoteQuota(va, pool, async (_db, remaining, cap) => ({ remaining, cap }))).toEqual({ remaining: 1, cap: 5 });
    expect(await withNoteQuota(vb, pool, async (_db, remaining, cap) => ({ remaining, cap }))).toEqual({ remaining: 1, cap: 5 });
    // Unlimited when the setting is 0.
    cfg.plusNotes = 0;
    expect(await withNoteQuota(va, pool, async (_db, remaining) => remaining)).toBeNull();
  });

  it("a seat update that fails after the switch says so honestly, and the account never reads as an old plan", async () => {
    const owner = await signUp("plus-o9@b.com");
    const org = await vault(owner);
    const accountId = (await ensureAccountForUser(pool, owner.userId))!;
    await subscribe(accountId, org, "plus", null);
    // The product change answers before seats are on it; the seat call fails.
    fakeProvider.snapshot = makeSnapshot({ seats: null });
    fakeProvider.failSeats = new Error("polar down");
    const res = await req("POST", "/api/billing/account/switch-to-team", { token: owner.token, body: { seats: 5 } });
    expect(res.status).toBe(502);
    const body = (await res.json()) as { code: string; message: string };
    expect(body.code).toBe("seats_after_switch_failed");
    expect(body.message).not.toContain("Nothing was charged");
    const plan = await resolveAccountPlan(pool, { accountId });
    expect(plan.plan).toBe("team");
    // Seats recorded (the floor), never NULL: a NULL row reads as a legacy plan with no limit on people.
    const { rows } = await pool.query<{ seats: number | null }>(`SELECT seats FROM subscriptions WHERE billing_account_id = $1`, [accountId]);
    expect(rows[0].seats).toBe(config.teamMinSeats);
    expect(plan.limits.people).toBe(config.teamMinSeats);
  });

  it("a vault taken into a Plus account must fit its account-wide notes and attachments", async () => {
    const { checkAccountTotals, TransferError } = await import("../src/members/vault-transfer.js");
    cfg.plusNotes = 3;
    Object.assign(cfg, { plusSyncedVaults: 0, plusStorageMb: 1 });
    const owner = await signUp("plus-o10@b.com");
    const mine = await vault(owner);
    const accountId = (await ensureAccountForUser(pool, owner.userId))!;
    await subscribe(accountId, mine, "plus", null);
    const giver = await signUp("plus-g10@b.com");
    const theirs = await vault(giver);
    const vaultOf = async (org: string) => {
      const { rows } = await pool.query<{ id: string }>(`SELECT id FROM vaults WHERE organization_id = $1 LIMIT 1`, [org]);
      if (rows[0]) return rows[0].id;
      const id = `vault_${++n}`;
      await pool.query(`INSERT INTO vaults (id, organization_id, name) VALUES ($1, $2, 'v')`, [id, org]);
      return id;
    };
    const addNotes = async (org: string, k: number) => {
      const v = await vaultOf(org);
      for (let i = 0; i < k; i++) {
        const id = `note_${++n}`;
        await pool.query(`INSERT INTO notes (id, doc_id, vault_id, rel_path) VALUES ($1, $1, $2, $3)`, [id, v, `n${n}.md`]);
      }
    };
    await addNotes(mine, 2);
    await addNotes(theirs, 1);
    const plan = await resolveAccountPlan(pool, { accountId });
    await expect(checkAccountTotals(pool, plan, accountId, theirs)).resolves.toBeUndefined();
    await addNotes(theirs, 1);
    await expect(checkAccountTotals(pool, plan, accountId, theirs)).rejects.toMatchObject({ code: "note_limit_reached" });
    // Accepting an offered vault says "then accept"; moving one onto the account
    // has nothing to accept and says so.
    await expect(checkAccountTotals(pool, plan, accountId, theirs)).rejects.toMatchObject({ message: expect.stringMatching(/Upgrade to Team, then accept\.$/) });
    const moved = await checkAccountTotals(pool, plan, accountId, theirs, "move").catch((e) => e);
    expect(moved.message).toMatch(/Upgrade to Team first\.$/);
    expect(moved.message).not.toMatch(/accept/);
    const { readFileSync } = await import("node:fs");
    expect(readFileSync(new URL("../src/http/routes/billing.ts", import.meta.url), "utf8")).toContain(
      'await checkAccountTotals(pool, dest, toAccountId, orgId, "move");',
    );
    cfg.plusNotes = 0;
    await blob(theirs, 2 * 1024 * 1024);
    const err = await checkAccountTotals(pool, await resolveAccountPlan(pool, { accountId }), accountId, theirs).catch((e) => e);
    expect(err).toBeInstanceOf(TransferError);
    expect(err).toMatchObject({ code: "storage_limit_reached" });
  });

  it("moving a vault onto a Plus account checks the account's notes, and says Plus, not Free", async () => {
    Object.assign(cfg, { plusSyncedVaults: 0, plusNotes: 1 });
    const a = await signUp("plus-mv-a@b.com");
    const b = await signUp("plus-mv-b@b.com");
    const org = await vault(a);
    await pool.query(
      `INSERT INTO member (id, "organizationId", "userId", role, "createdAt") VALUES ($1, $2, $3, 'owner', now())`,
      [`mem_${++n}`, org, b.userId],
    );
    const accountB = (await ensureAccountForUser(pool, b.userId))!;
    const mine = await vault(b);
    await subscribe(accountB, mine, "plus", null);
    const { rows } = await pool.query<{ id: string }>(`SELECT id FROM vaults WHERE organization_id = $1 LIMIT 1`, [org]);
    let v = rows[0]?.id;
    if (!v) {
      v = `vault_${++n}`;
      await pool.query(`INSERT INTO vaults (id, organization_id, name) VALUES ($1, $2, 'v')`, [v, org]);
    }
    for (let i = 0; i < 2; i++) {
      const id = `note_${++n}`;
      await pool.query(`INSERT INTO notes (id, doc_id, vault_id, rel_path) VALUES ($1, $1, $2, $3)`, [id, v, `n${n}.md`]);
    }
    const res = await req("POST", `/api/billing/orgs/${org}/move`, { token: b.token, body: { toAccountId: accountB } });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "note_limit_reached" });
    cfg.plusNotes = 0;
    cfg.plusSyncedVaults = 1;
    const full = await req("POST", `/api/billing/orgs/${org}/move`, { token: b.token, body: { toAccountId: accountB } });
    expect(full.status).toBe(409);
    const body = (await full.json()) as { code: string; message: string };
    expect(body.code).toBe("vault_limit_reached");
    expect(body.message).toMatch(/Plus/);
    expect(body.message).not.toMatch(/Free/);
  });
});
