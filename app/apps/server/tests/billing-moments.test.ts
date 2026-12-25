import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { testAppDeps } from "./helpers/app.js";
import { makeFakeProvider } from "./helpers/billing-provider.js";
import { config } from "../src/config.js";
import { pool } from "../src/db/pool.js";
import { resetDb } from "./helpers/db.js";
import { createOrg, signUp, type TestUser } from "./helpers/auth.js";
import { ensureAccountForOrg, ensureAccountForUser } from "../src/billing/accounts.js";
import { applySubscriptionState, type SubscriptionState } from "../src/billing/store.js";
import { acceptOffer, endOffer, offerVault } from "../src/members/vault-transfer.js";

/** Billing answers that depend on who asks, and on two things happening at once. */
const app = createApp(testAppDeps({ billingProvider: makeFakeProvider() }));
const mutable = config as unknown as { billingModel: "vault" | "team" };
const originalModel = mutable.billingModel;

function req(method: string, path: string, token: string, body?: unknown) {
  return app.fetch(
    new Request(`http://local${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );
}

let n = 0;
async function vault(owner: TestUser): Promise<string> {
  process.env.POLAR_ACCESS_TOKEN = "";
  const org = await createOrg(owner, `Vault ${++n}`, `bm-${n}-${Date.now()}`).finally(() => {
    process.env.POLAR_ACCESS_TOKEN = "test-token";
  });
  await ensureAccountForOrg(pool, org.id);
  return org.id;
}
async function addMember(orgId: string, user: TestUser, role = "member") {
  await pool.query(
    `INSERT INTO member (id, "organizationId", "userId", role, "createdAt") VALUES ($1, $2, $3, $4, now())`,
    [`mem_bm_${++n}`, orgId, user.userId, role],
  );
}
const state = (over: Partial<SubscriptionState>): SubscriptionState => ({
  organizationId: null,
  providerCustomerId: "cus_bm",
  providerSubscriptionId: "sub_bm",
  plan: "pro",
  status: "active",
  currentPeriodEnd: new Date(Date.now() + 20 * 86400_000),
  cancelAtPeriodEnd: false,
  eventTs: new Date(),
  interval: "month",
  amount: 3000,
  currency: "usd",
  seats: 3,
  listAmount: 3000,
  ...over,
}) as SubscriptionState;

beforeEach(async () => {
  await resetDb();
  process.env.POLAR_ACCESS_TOKEN = "test-token";
  process.env.BAALDA_DEPLOYMENT = "cloud";
  mutable.billingModel = "team";
});
afterEach(() => {
  delete process.env.POLAR_ACCESS_TOKEN;
  delete process.env.BAALDA_DEPLOYMENT;
  mutable.billingModel = originalModel;
});
afterAll(async () => {
  await pool.end();
});

describe("what a member sees of the owner's plan", () => {
  it("lists only the vaults they are in, and no price", async () => {
    const owner = await signUp("bm-owner@b.com");
    const member = await signUp("bm-member@b.com");
    const shared = await vault(owner);
    const other = await vault(owner);
    await addMember(shared, member);
    await applySubscriptionState(pool, state({ organizationId: shared, accountId: (await ensureAccountForUser(pool, owner.userId))! }));

    const usage = await (await req("GET", `/api/billing/account/usage?orgId=${shared}`, member.token)).json();
    expect(usage.vaults.map((v: { orgId: string }) => v.orgId)).toEqual([shared]);
    expect(usage.totals.vaults).toBe(1);
    const account = await (await req("GET", `/api/billing/account?orgId=${shared}`, member.token)).json();
    expect(JSON.stringify(account)).not.toContain(other);
    const one = await (await req("GET", `/api/billing/orgs/${shared}`, member.token)).json();
    expect(one.amount).toBeNull();
    const mine = await (await req("GET", "/api/billing/mine", member.token)).json();
    expect(mine.vaults.find((v: { orgId: string }) => v.orgId === shared).amount).toBeNull();

    const own = await (await req("GET", "/api/billing/account/usage", owner.token)).json();
    expect(own.vaults).toHaveLength(2);
    expect((await (await req("GET", `/api/billing/orgs/${shared}`, owner.token)).json()).amount).toBe(3000);
  });
});

describe("a second subscription naming the same vault", () => {
  it("leaves the running one as it is", async () => {
    const owner = await signUp("bm-two@b.com");
    const buyer = await signUp("bm-buyer@b.com");
    const org = await vault(owner);
    const account = (await ensureAccountForUser(pool, owner.userId))!;
    const buyers = (await ensureAccountForUser(pool, buyer.userId))!;
    await applySubscriptionState(pool, state({ organizationId: org, accountId: account, providerSubscriptionId: "sub_first" }));
    await applySubscriptionState(pool, state({ organizationId: org, accountId: buyers, providerSubscriptionId: "sub_second", eventTs: new Date(Date.now() + 1000) }));
    const { rows } = await pool.query(
      "SELECT provider_subscription_id AS id, billing_account_id AS account FROM subscriptions ORDER BY 1",
    );
    expect(rows).toEqual([
      { id: "sub_first", account },
      { id: "sub_second", account: buyers },
    ]);
  });
});

describe("two things at once", () => {
  it("creates sent together keep one vault on Free", async () => {
    const owner = await signUp("bm-race@b.com");
    const made = await Promise.allSettled(
      Array.from({ length: 4 }, (_, i) => createOrg(owner, `R${i}`, `bm-race-${i}-${Date.now()}`)),
    );
    const { rows } = await pool.query(`SELECT count(*)::int AS n FROM member WHERE "userId" = $1`, [owner.userId]);
    expect(rows[0].n).toBe(1);
    expect(made.filter((m) => m.status === "fulfilled")).toHaveLength(1);
  });

  it("an offer is either taken or ended, never both", async () => {
    for (let i = 0; i < 6; i++) {
      const owner = await signUp(`bm-give${i}@b.com`);
      const taker = await signUp(`bm-take${i}@b.com`);
      const org = await vault(owner);
      await addMember(org, taker);
      await offerVault({ orgId: org, ownerId: owner.userId, toUserId: taker.userId });
      const [taken, ended] = await Promise.allSettled([
        acceptOffer({ orgId: org, userId: taker.userId }),
        endOffer({ orgId: org, userId: owner.userId }),
      ]);
      const didEnd = ended.status === "fulfilled" && ended.value !== null;
      expect(taken.status === "fulfilled").not.toBe(didEnd);
    }
  });
});

describe("moving a vault to another account", () => {
  it("counts the people it brings", async () => {
    const a = await signUp("bm-mva@b.com");
    const b = await signUp("bm-mvb@b.com");
    const c = await signUp("bm-mvc@b.com");
    const org = await vault(a);
    await addMember(org, b, "owner");
    await addMember(org, c);
    const to = (await ensureAccountForUser(pool, b.userId))!;
    const res = await req("POST", `/api/billing/orgs/${org}/move`, b.token, { toAccountId: to });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("member_limit_reached");
  });
});
