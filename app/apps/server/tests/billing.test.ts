import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { Webhook } from "standardwebhooks";
import { createApp } from "../src/http/app.js";
import { PolarBillingProvider, verifyWebhookSignature } from "../src/billing/polar.js";
import {
  canAddMember,
  canCreateOrganization,
  canSyncAttachments,
  countOwnedUnsubscribedOrgs,
  getEntitlement,
  seatCount,
} from "../src/billing/entitlements.js";
import { testAppDeps } from "./helpers/app.js";
import { makeFakeProvider, makeSnapshot } from "./helpers/billing-provider.js";
import { config } from "../src/config.js";
import { pool } from "../src/db/pool.js";
import { resetDb } from "./helpers/db.js";
import { createOrg, signUp } from "./helpers/auth.js";
import { seedVault } from "./helpers/seed.js";

// The seat cap is a product decision that moves (3 → 10 on 2026-08-07, back to 3 on 2026-09-09, when free vaults were
// opened up to real teams). These suites assert that it is ENFORCED, so they
// read the configured value rather than restating it — a test that has to be
// edited every time the number changes tests the number, not the rule.
const SEAT_CAP = config.freeMaxMembers;

/** Fill an org to exactly `SEAT_CAP` seats. The owner is seat 1; pending
 *  invitations occupy the rest (they count against the cap, which is the point
 *  — a free vault can't invite its way past the limit). */
async function fillSeatsToCap(orgId: string, inviterId: string, tag: string) {
  const values = Array.from({ length: SEAT_CAP - 1 }, (_, i) => {
    const n = i + 1;
    return `('${tag}-inv${n}', $1, '${tag}${n}@x.com', 'member', 'pending', now() + interval '1 day', $2)`;
  }).join(",\n");
  if (!values) return;
  await pool.query(
    `INSERT INTO invitation (id, "organizationId", email, role, status, "expiresAt", "inviterId")
     VALUES ${values}`,
    [orgId, inviterId],
  );
}

const WEBHOOK_SECRET = "test-polar-webhook-secret";

// ── A controllable fake provider (no network). verifyAndNormalizeWebhook is
//    scripted per-test via `fakeProvider.nextEvent`. Real signature checking is
//    exercised separately with the actual PolarBillingProvider. It lives in
//    tests/helpers so billing-lifecycle.test.ts shares exactly this fake and
//    the two suites cannot drift. ─────────────────────────────────────────────
const fakeProvider = makeFakeProvider();
const app = createApp(testAppDeps({ billingProvider: fakeProvider }));
const realApp = createApp(testAppDeps({ billingProvider: new PolarBillingProvider() }));

function req(
  target: typeof app,
  method: string,
  path: string,
  opts: { token?: string; body?: unknown; headers?: Record<string, string> } = {},
) {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.body !== undefined && !headers["content-type"]) {
    headers["content-type"] = "application/json";
  }
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  return target.fetch(
    new Request(`http://local${path}`, {
      method,
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    }),
  );
}

// Real provider ids are unique (migration 052 indexes them), so the default is too.
let seededSubs = 0;

/** Directly seed a subscription row (as the webhook would). */
async function seedSubscription(
  orgId: string,
  status: string,
  extra: Partial<{ customerId: string; subId: string; periodEnd: Date }> = {},
) {
  await pool.query(
    `INSERT INTO subscriptions (organization_id, provider, provider_customer_id,
       provider_subscription_id, plan, status, current_period_end, cancel_at_period_end)
     VALUES ($1, 'polar', $2, $3, 'pro', $4, $5, false)
     ON CONFLICT (organization_id) DO UPDATE SET status = EXCLUDED.status`,
    [
      orgId,
      extra.customerId ?? "cus_test",
      extra.subId ?? `sub_${orgId}_${++seededSubs}`,
      status,
      extra.periodEnd ?? new Date(Date.now() + 30 * 86400_000),
    ],
  );
}

describe("billing", () => {
  beforeEach(async () => {
    await resetDb();
    fakeProvider.reset();
    process.env.POLAR_ACCESS_TOKEN = "test-polar-access-token"; // billing ON
  });
  afterEach(() => {
    delete process.env.POLAR_ACCESS_TOKEN;
  });
  afterAll(async () => {
    delete process.env.POLAR_ACCESS_TOKEN;
    await pool.end();
  });

  // ── config gating ─────────────────────────────────────────────────────────
  describe("GET /api/billing/config", () => {
    it("reports enabled=false with no other fields when billing is off", async () => {
      delete process.env.POLAR_ACCESS_TOKEN;
      const res = await req(app, "GET", "/api/billing/config");
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ enabled: false });
    });

    it("reports plans + free limits when billing is on", async () => {
      const res = await req(app, "GET", "/api/billing/config");
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        enabled: boolean;
        plans: Array<{ id: string; amount: number; interval: string }>;
        freeLimits: { vaultsPerUser: number; membersPerVault: number };
      };
      expect(body.enabled).toBe(true);
      expect(body.plans.map((p) => p.id)).toEqual(["pro-monthly", "pro-yearly"]);
      expect(body.plans.find((p) => p.id === "pro-monthly")!.amount).toBe(1000);
      expect(body.plans.find((p) => p.id === "pro-yearly")!.amount).toBe(9700);
      expect(body.freeLimits).toEqual({
        vaultsPerUser: config.freeMaxVaults,
        membersPerVault: SEAT_CAP,
        notesPerVault: 20000,
      });
    });

    it("all other billing routes 404 when billing is off", async () => {
      delete process.env.POLAR_ACCESS_TOKEN;
      const user = await signUp("off@billing.com");
      const org = await createOrg(user, "Off", "off-billing");
      expect((await req(app, "GET", `/api/billing/orgs/${org.id}`, { token: user.token })).status).toBe(404);
      expect((await req(app, "POST", "/api/billing/webhook", { body: {} })).status).toBe(404);
      expect((await req(app, "GET", "/api/billing/success")).status).toBe(404);
    });

    it("enforces no free-tier limits when billing is off (self-host = unlimited)", async () => {
      delete process.env.POLAR_ACCESS_TOKEN;
      const user = await signUp("unlimited@billing.com");
      // Create more than FREE_MAX_VAULTS (3) owned vaults — none should be blocked.
      await createOrg(user, "U1", "unl-w1");
      await createOrg(user, "U2", "unl-w2");
      await createOrg(user, "U3", "unl-w3");
      const fourth = await createOrg(user, "U4", "unl-w4");
      expect(fourth.id).toBeTruthy();
      expect((await canCreateOrganization(user.userId)).allowed).toBe(true);
      expect(await canSyncAttachments(fourth.id)).toBe(true);

      // Pending invitations that would matter under a cap — still unblocked here.
      await pool.query(
        `INSERT INTO invitation (id, "organizationId", email, role, status, "expiresAt", "inviterId")
         VALUES ('unl-inv1', $1, 'a@x.com', 'member', 'pending', now() + interval '1 day', $2),
                ('unl-inv2', $1, 'b@x.com', 'member', 'pending', now() + interval '1 day', $2),
                ('unl-inv3', $1, 'c@x.com', 'member', 'pending', now() + interval '1 day', $2)`,
        [fourth.id, user.userId],
      );
      expect((await canAddMember(fourth.id)).allowed).toBe(true);
    });
  });

  // ── entitlement counting rules ──────────────────────────────────────────────
  describe("entitlements", () => {
    it("countOwnedUnsubscribedOrgs excludes orgs with an active subscription", async () => {
      const user = await signUp("count@billing.com");
      // This counting test needs three free rows; model an account that retained
      // the previous three-vault allowance so creation itself is not the gate.
      await pool.query(
        `INSERT INTO account_entitlements (user_id, free_vault_limit, attachment_sync)
         VALUES ($1, 3, true)`,
        [user.userId],
      );
      const a = await createOrg(user, "A", "count-a");
      const b = await createOrg(user, "B", "count-b");
      await createOrg(user, "C", "count-c");
      expect(await countOwnedUnsubscribedOrgs(user.userId)).toBe(3);

      await seedSubscription(a.id, "active");
      expect(await countOwnedUnsubscribedOrgs(user.userId)).toBe(2);
      // past_due still counts as paid (grace) → excluded.
      await seedSubscription(b.id, "past_due");
      expect(await countOwnedUnsubscribedOrgs(user.userId)).toBe(1);
      // canceled counts as unsubscribed again.
      await seedSubscription(a.id, "canceled");
      expect(await countOwnedUnsubscribedOrgs(user.userId)).toBe(2);
    });

    it("canCreateOrganization blocks at the vault cap (unsubscribed only)", async () => {
      const user = await signUp("cap@billing.com");
      const orgs = [];
      for (let i = 1; i <= config.freeMaxVaults; i++) {
        orgs.push(await createOrg(user, `W${i}`, `cap-w${i}`));
      }
      expect((await canCreateOrganization(user.userId)).allowed).toBe(false);
      // Upgrading one paid frees a slot.
      await seedSubscription(orgs.at(-1)!.id, "active");
      expect((await canCreateOrganization(user.userId)).allowed).toBe(true);
    });

    it("grandfathers old accounts for vault count but still requires Pro for attachments", async () => {
      const user = await signUp("legacy@billing.com");
      const org = await createOrg(user, "Legacy", "legacy-entitlements");
      expect(await canSyncAttachments(org.id)).toBe(false);

      await pool.query(
        `INSERT INTO account_entitlements (user_id, free_vault_limit, attachment_sync)
         VALUES ($1, 3, true)`,
        [user.userId],
      );
      expect(await canSyncAttachments(org.id)).toBe(false);
      expect((await canCreateOrganization(user.userId)).limit).toBe(3);
    });

    it("an active or past-due Pro vault unlocks attachment sync for every member", async () => {
      const owner = await signUp("pro-owner@billing.com");
      const member = await signUp("pro-member@billing.com");
      const org = await createOrg(owner, "Pro files", "pro-files");
      await pool.query(
        `INSERT INTO member (id, "organizationId", "userId", role, "createdAt")
         VALUES ('pro-files-member', $1, $2, 'member', now())`,
        [org.id, member.userId],
      );
      expect(await canSyncAttachments(org.id)).toBe(false);
      await seedSubscription(org.id, "active");
      expect(await canSyncAttachments(org.id)).toBe(true);
      await seedSubscription(org.id, "past_due");
      expect(await canSyncAttachments(org.id)).toBe(true);
      await seedSubscription(org.id, "canceled");
      expect(await canSyncAttachments(org.id)).toBe(false);
    });

    it("seatCount / canAddMember count members + pending invitations", async () => {
      const owner = await signUp("seat@billing.com");
      const org = await createOrg(owner, "Seat", "seat-org");
      expect(await seatCount(org.id)).toEqual({ members: 1, pendingInvitations: 0 });

      await pool.query(
        `INSERT INTO invitation (id, "organizationId", email, role, status, "expiresAt", "inviterId")
         VALUES ('inv1', $1, 'a@x.com', 'member', 'pending', now() + interval '1 day', $2),
                ('inv2', $1, 'b@x.com', 'member', 'pending', now() + interval '1 day', $2)`,
        [org.id, owner.userId],
      );
      expect(await seatCount(org.id)).toEqual({ members: 1, pendingInvitations: 2 });
      // Two pending invitations are two seats, but they only BLOCK once the
      // total reaches the cap — which is the counting rule this test is about.
      expect((await canAddMember(org.id)).allowed).toBe(SEAT_CAP > 3);

      // Fill the rest of the seats: pending invitations count, so the cap bites
      // without a single extra person actually joining.
      await fillSeatsToCap(org.id, owner.userId, "seat");
      expect((await canAddMember(org.id)).allowed).toBe(false);

      // An active subscription lifts the cap entirely.
      await seedSubscription(org.id, "active");
      expect((await canAddMember(org.id)).allowed).toBe(true);
    });

    it("expired invitations do not count toward the seat cap", async () => {
      const owner = await signUp("expinv@billing.com");
      const org = await createOrg(owner, "Exp", "exp-org");
      await pool.query(
        `INSERT INTO invitation (id, "organizationId", email, role, status, "expiresAt", "inviterId")
         VALUES ('expired1', $1, 'old@x.com', 'member', 'pending', now() - interval '1 day', $2)`,
        [org.id, owner.userId],
      );
      expect((await seatCount(org.id)).pendingInvitations).toBe(0);
    });
  });

  // ── status endpoint ─────────────────────────────────────────────────────────
  describe("GET /api/billing/orgs/:orgId", () => {
    it("returns free/none for an unsubscribed vault with the seat cap", async () => {
      const owner = await signUp("st-free@billing.com");
      const org = await createOrg(owner, "F", "st-free");
      const res = await req(app, "GET", `/api/billing/orgs/${org.id}`, { token: owner.token });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        plan: "free",
        status: "none",
        currentPeriodEnd: null,
        cancelAtPeriodEnd: false,
        seats: { members: 1, pendingInvitations: 0, limit: SEAT_CAP },
      });
    });

    it("returns pro/active with unlimited (null) seat limit when subscribed", async () => {
      const owner = await signUp("st-pro@billing.com");
      const org = await createOrg(owner, "P", "st-pro");
      await seedSubscription(org.id, "active");
      const res = await req(app, "GET", `/api/billing/orgs/${org.id}`, { token: owner.token });
      const body = (await res.json()) as { plan: string; status: string; seats: { limit: number | null } };
      expect(body.plan).toBe("pro");
      expect(body.status).toBe("active");
      expect(body.seats.limit).toBeNull();
    });

    it("rejects a non-member (403) and anon (401)", async () => {
      const owner = await signUp("st-owner@billing.com");
      const org = await createOrg(owner, "O", "st-owner");
      const stranger = await signUp("st-stranger@billing.com");
      expect((await req(app, "GET", `/api/billing/orgs/${org.id}`, { token: stranger.token })).status).toBe(403);
      expect((await req(app, "GET", `/api/billing/orgs/${org.id}`)).status).toBe(401);
    });
  });

  // ── checkout + portal ───────────────────────────────────────────────────────
  describe("checkout + portal", () => {
    it("owner gets a checkout URL; the interval is forwarded", async () => {
      const owner = await signUp("co@billing.com");
      const org = await createOrg(owner, "Co", "co-org");
      const res = await req(app, "POST", `/api/billing/orgs/${org.id}/checkout`, {
        token: owner.token,
        body: { interval: "year" },
      });
      expect(res.status).toBe(200);
      expect((await res.json()) as { url: string }).toEqual({ url: "https://polar.test/checkout/year" });
      expect((fakeProvider.lastCheckout as { interval: string }).interval).toBe("year");
      // The success URL must carry Polar's checkout-id placeholder, or the
      // success page has nothing to confirm the payment with.
      expect((fakeProvider.lastCheckout as { successUrl: string }).successUrl).toBe(
        `${config.betterAuthUrl}/api/billing/success?checkout_id={CHECKOUT_ID}`,
      );
    });

    it("an allow-listed client scheme rides on the success URL and the checkout metadata", async () => {
      const owner = await signUp("co-scheme@billing.com");
      const org = await createOrg(owner, "CoScheme", "co-scheme-org");
      const res = await req(app, "POST", `/api/billing/orgs/${org.id}/checkout`, {
        token: owner.token,
        body: { interval: "month", client: { channel: "staging", scheme: "baalda-staging" } },
      });
      expect(res.status).toBe(200);
      expect(fakeProvider.lastCheckout).toMatchObject({
        successUrl: `${config.betterAuthUrl}/api/billing/success?checkout_id={CHECKOUT_ID}&app=baalda-staging`,
        clientScheme: "baalda-staging",
      });
    });

    it("an unknown client scheme is ignored", async () => {
      const owner = await signUp("co-evil@billing.com");
      const org = await createOrg(owner, "CoEvil", "co-evil-org");
      const res = await req(app, "POST", `/api/billing/orgs/${org.id}/checkout`, {
        token: owner.token,
        body: { interval: "month", client: { channel: "dev", scheme: "javascript" } },
      });
      expect(res.status).toBe(200);
      const last = fakeProvider.lastCheckout as { successUrl: string; clientScheme?: string };
      expect(last.successUrl).toBe(`${config.betterAuthUrl}/api/billing/success?checkout_id={CHECKOUT_ID}`);
      expect(last.clientScheme).toBeUndefined();
    });

    it("a plain member cannot start checkout (403)", async () => {
      const owner = await signUp("co-owner@billing.com");
      const org = await createOrg(owner, "Co2", "co-org2");
      const member = await signUp("co-member@billing.com");
      await pool.query(
        `INSERT INTO member (id, "organizationId", "userId", role, "createdAt")
         VALUES ('m-co', $1, $2, 'member', now())`,
        [org.id, member.userId],
      );
      const res = await req(app, "POST", `/api/billing/orgs/${org.id}/checkout`, {
        token: member.token,
        body: { interval: "month" },
      });
      expect(res.status).toBe(403);
    });

    it("refuses a second checkout while the vault already pays (409)", async () => {
      // One vault, one subscription: `subscriptions` is keyed by
      // organization_id, so a second paid checkout would bill twice and the
      // losing subscription would be invisible to us while Polar charged for
      // it. The refusal must land BEFORE the provider is asked, so there is no
      // checkout session for anyone to pay.
      const owner = await signUp("co-dup@billing.com");
      const org = await createOrg(owner, "Co3", "co-org3");

      for (const status of ["active", "past_due"]) {
        await seedSubscription(org.id, status, { subId: "sub_dup" });
        const res = await req(app, "POST", `/api/billing/orgs/${org.id}/checkout`, {
          token: owner.token,
          body: { interval: "month" },
        });
        expect(res.status).toBe(409);
        expect((await res.json()) as { error: string }).toEqual({
          error: "already_subscribed",
        });
        expect(fakeProvider.lastCheckout).toBeNull();
      }

      // A row that is no longer paying is not a blocker — re-subscribing after
      // a cancellation is the whole point of the Upgrade button still being there.
      await seedSubscription(org.id, "canceled", { subId: "sub_dup" });
      const again = await req(app, "POST", `/api/billing/orgs/${org.id}/checkout`, {
        token: owner.token,
        body: { interval: "month" },
      });
      expect(again.status).toBe(200);
      expect(fakeProvider.lastCheckout).not.toBeNull();
    });

    it("the portal opens only for the person the subscription belongs to", async () => {
      const owner = await signUp("pp@billing.com");
      const admin = await signUp("pp-admin@billing.com");
      const org = await createOrg(owner, "Pp", "pp-org");
      const member = (id: string, role: string) =>
        pool.query(
          `INSERT INTO member (id, "organizationId", "userId", role, "createdAt") VALUES ($1, $2, $3, $4, now())
           ON CONFLICT DO NOTHING`,
          [id, org.id, admin.userId, role],
        );
      await member("mem_pp", "admin");
      await seedSubscription(org.id, "active", { customerId: "cus_pp" });
      const portal = async (token: string) =>
        (await req(app, "POST", `/api/billing/orgs/${org.id}/portal`, { token })).status;
      expect(await portal(owner.token)).toBe(200);
      expect(await portal(admin.token)).toBe(403);
      // Given to someone else, the vault's old plan stays its payer's.
      await pool.query("UPDATE subscriptions SET owner_user_id = $2 WHERE organization_id = $1", [org.id, owner.userId]);
      await pool.query(`UPDATE member SET role = CASE WHEN "userId" = $2 THEN 'owner' ELSE 'admin' END WHERE "organizationId" = $1`, [org.id, admin.userId]);
      expect(await portal(admin.token)).toBe(403);
      expect(await portal(owner.token)).toBe(200);
    });

    it("portal returns a URL when a customer exists, 400 otherwise", async () => {
      const owner = await signUp("po@billing.com");
      const org = await createOrg(owner, "Po", "po-org");
      expect((await req(app, "POST", `/api/billing/orgs/${org.id}/portal`, { token: owner.token })).status).toBe(400);
      await seedSubscription(org.id, "active", { customerId: "cus_po" });
      const res = await req(app, "POST", `/api/billing/orgs/${org.id}/portal`, { token: owner.token });
      expect(res.status).toBe(200);
      expect((await res.json()) as { url: string }).toEqual({ url: "https://polar.test/portal/cus_po" });
    });
  });

  // ── success page: confirm by checkout id, bounce into the app ──────────────
  describe("success page", () => {
    it("asks the provider once per checkout on reloads, and only so often for made-up ids", async () => {
      const local = createApp(testAppDeps({ billingProvider: fakeProvider }));
      for (let i = 0; i < 3; i++) {
        expect((await req(local, "GET", "/api/billing/success?checkout_id=co_reload")).status).toBe(200);
      }
      expect(fakeProvider.checkoutsFetched.filter((id) => id === "co_reload")).toHaveLength(1);
      for (let i = 0; i < 100; i++) {
        expect((await req(local, "GET", `/api/billing/success?checkout_id=co_fake_${i}`)).status).toBe(200);
      }
      expect(fakeProvider.checkoutsFetched.length).toBeLessThanOrEqual(30);
    });

    it("confirms a succeeded checkout with the provider and grants Pro before any webhook", async () => {
      const owner = await signUp("succ@billing.com");
      const org = await createOrg(owner, "Succ", "succ-org");
      fakeProvider.checkouts.set("co_paid", {
        status: "succeeded",
        orgId: org.id,
        userId: owner.userId,
        providerSubscriptionId: "sub_paid",
        providerCustomerId: "cus_paid",
      });
      // The subscription's own state is what gets written — the checkout only
      // says which subscription to read.
      fakeProvider.getResults.set(
        "sub_paid",
        makeSnapshot({ providerSubscriptionId: "sub_paid", providerCustomerId: "cus_paid" }),
      );
      const res = await req(app, "GET", "/api/billing/success?checkout_id=co_paid");
      expect(res.status).toBe(200);
      const html = await res.text();
      // The hand-off names the vault so the app can refresh the right one.
      expect(html).toContain(`baalda://billing/upgraded?org=${encodeURIComponent(org.id)}`);
      // Vault mode keeps the per-vault Pro copy.
      expect(html).toContain("You&rsquo;re on Pro");
      expect(html).toContain("Your vault is now unlimited.");
      expect(fakeProvider.checkoutsFetched).toEqual(["co_paid"]);
      expect(fakeProvider.fetched).toEqual(["sub_paid"]);
      // The row exists and is active — this is what the app's polling sees.
      const billing = await req(app, "GET", `/api/billing/orgs/${org.id}`, { token: owner.token });
      const body = (await billing.json()) as { plan: string; status: string };
      expect(body.plan).toBe("pro");
      expect(body.status).toBe("active");
      const { rows } = await pool.query(
        "SELECT provider_subscription_id, provider_customer_id FROM subscriptions WHERE organization_id = $1",
        [org.id],
      );
      expect(rows[0].provider_subscription_id).toBe("sub_paid");
      expect(rows[0].provider_customer_id).toBe("cus_paid");
    });

    it("a checkout on a Team seat product says Team and names the seats", async () => {
      const mutable = config as { polarProductTeamMonthlyId?: string };
      const original = mutable.polarProductTeamMonthlyId;
      mutable.polarProductTeamMonthlyId = "prod_team_monthly_test";
      try {
        const owner = await signUp("succteam@billing.com");
        const org = await createOrg(owner, "SuccTeam", "succ-team-org");
        fakeProvider.checkouts.set("co_team", {
          status: "succeeded",
          orgId: org.id,
          userId: owner.userId,
          providerSubscriptionId: "sub_team",
          providerCustomerId: "cus_team",
        });
        fakeProvider.getResults.set(
          "sub_team",
          makeSnapshot({
            providerSubscriptionId: "sub_team",
            providerCustomerId: "cus_team",
            seats: 5,
            productId: "prod_team_monthly_test",
          }),
        );
        const res = await req(app, "GET", "/api/billing/success?checkout_id=co_team");
        expect(res.status).toBe(200);
        const html = await res.text();
        expect(html).toContain("You&rsquo;re on Team");
        expect(html).toContain(
          "Your team has 5 seats. Every vault on your account now syncs without limits.",
        );
        expect(html).toContain("your Team plan is already active");
        expect(html).not.toMatch(/\bPro\b/);
      } finally {
        mutable.polarProductTeamMonthlyId = original;
      }
    });

    it("team mode without a confirmed subscription falls back to a line without a count", async () => {
      const mutable = config as { billingModel: "vault" | "team" };
      const original = mutable.billingModel;
      mutable.billingModel = "team";
      try {
        const res = await req(app, "GET", "/api/billing/success?checkout_id=co_unknown");
        expect(res.status).toBe(200);
        const html = await res.text();
        expect(html).toContain("You&rsquo;re on Team");
        expect(html).toContain("Your vaults now sync without limits.");
        expect(html).not.toMatch(/\bPro\b/);
      } finally {
        mutable.billingModel = original;
      }
    });

    it("writes nothing for a checkout that has not succeeded", async () => {
      const owner = await signUp("open@billing.com");
      const org = await createOrg(owner, "Open", "open-org");
      fakeProvider.checkouts.set("co_open", {
        status: "confirmed",
        orgId: org.id,
        userId: owner.userId,
        providerSubscriptionId: null,
        providerCustomerId: null,
      });
      const res = await req(app, "GET", "/api/billing/success?checkout_id=co_open");
      expect(res.status).toBe(200);
      // Still hands back to the app, still names the vault it was for.
      expect(await res.text()).toContain(`baalda://billing/upgraded?org=${encodeURIComponent(org.id)}`);
      expect(fakeProvider.fetched).toEqual([]);
      const { rowCount } = await pool.query(
        "SELECT 1 FROM subscriptions WHERE organization_id = $1",
        [org.id],
      );
      expect(rowCount).toBe(0);
    });

    it("renders for an unknown, malformed or missing checkout id (never a dead end)", async () => {
      for (const path of [
        "/api/billing/success?checkout_id=co_nobody_knows",
        "/api/billing/success?checkout_id=%3Cscript%3E",
        "/api/billing/success",
      ]) {
        const res = await req(app, "GET", path);
        expect(res.status).toBe(200);
        const html = await res.text();
        expect(html).toContain('href="baalda://billing/upgraded"');
        expect(html).not.toContain("<script>alert");
      }
      // The malformed id was never sent to the provider.
      expect(fakeProvider.checkoutsFetched).toEqual(["co_nobody_knows"]);
    });

    it("hands back to the allow-listed app scheme, and to this deployment's otherwise", async () => {
      for (const scheme of ["baalda", "baalda-staging"]) {
        const html = await (await req(app, "GET", `/api/billing/success?app=${scheme}`)).text();
        expect(html).toContain(`href="${scheme}://billing/upgraded"`);
        expect(html).toContain(`location.href = "${scheme}://billing/upgraded"`);
      }
      for (const bad of ["javascript", "https", "baalda-evil", "%22%3E%3Cscript%3E"]) {
        const html = await (await req(app, "GET", `/api/billing/success?app=${bad}`)).text();
        expect(html).toContain(`href="${config.deepLinkScheme}://billing/upgraded"`);
        expect(html).not.toContain("javascript://");
        expect(html).not.toContain("<script>alert");
      }
    });

    it("a dev build gets no redirect and no button, only a switch-back line", async () => {
      const html = await (await req(app, "GET", "/api/billing/success?app=baalda-dev")).text();
      expect(html).toContain("You&rsquo;re on");
      expect(html).toContain("Switch back to Baalda &mdash; your plan is already active. You can close this tab.");
      expect(html).not.toContain("://billing/upgraded");
      expect(html).not.toContain("Open Baalda");
      expect(html).not.toContain("location.href");
      expect(html).not.toContain("Taking you back");
    });

    it("still renders when the provider is down", async () => {
      fakeProvider.failGet = new Error("polar is down");
      const res = await req(app, "GET", "/api/billing/success?checkout_id=co_whatever");
      expect(res.status).toBe(200);
      expect(await res.text()).toContain("baalda://billing/upgraded");
    });

    it("a checkout for a vault deleted in the meantime lands as a tombstone", async () => {
      const owner = await signUp("gone@billing.com");
      fakeProvider.checkouts.set("co_gone", {
        status: "succeeded",
        orgId: "org-that-was-deleted",
        userId: owner.userId,
        providerSubscriptionId: "sub_gone",
        providerCustomerId: "cus_gone",
      });
      const res = await req(app, "GET", "/api/billing/success?checkout_id=co_gone");
      expect(res.status).toBe(200);
      const { rows } = await pool.query(
        "SELECT deleted_at, owner_user_id, status FROM subscriptions WHERE organization_id = $1",
        ["org-that-was-deleted"],
      );
      expect(rows).toHaveLength(1);
      expect(rows[0].deleted_at).not.toBeNull();
      expect(rows[0].owner_user_id).toBe(owner.userId);
      expect(rows[0].status).toBe("active");
    });
  });

  // ── limit enforcement (402 + contract token) ───────────────────────────────
  describe("402 enforcement", () => {
    it("blob sync returns a stable Pro error until the vault is Pro", async () => {
      const user = await signUp("blob-plan@billing.com");
      const org = await createOrg(user, "Blob plan", "blob-plan");
      const vaultId = await seedVault(org.id);
      const list = () =>
        req(app, "GET", `/api/vaults/${vaultId}/blobs`, { token: user.token });

      const blocked = await list();
      expect(blocked.status).toBe(200);
      expect(await blocked.json()).toMatchObject({ blobs: [] });

      await pool.query(
        `INSERT INTO account_entitlements (user_id, free_vault_limit, attachment_sync)
         VALUES ($1, 3, true)`,
        [user.userId],
      );
      const stillBlocked = await list();
      expect(stillBlocked.status).toBe(200);
      expect(await stillBlocked.json()).toMatchObject({ blobs: [] });

      await pool.query("DELETE FROM account_entitlements WHERE user_id = $1", [user.userId]);
      await seedSubscription(org.id, "active");
      expect((await list()).status).toBe(200);
    });

    it("org create → 402 vault_limit_reached at the cap (via Better Auth)", async () => {
      const user = await signUp("oc@billing.com");
      for (let i = 1; i <= config.freeMaxVaults; i++) {
        await createOrg(user, `O${i}`, `oc-${i}`);
      }
      const res = await req(app, "POST", "/api/auth/organization/create", {
        token: user.token,
        body: { name: "Over cap", slug: "oc-over-cap" },
      });
      expect(res.status).toBe(402);
      const text = await res.text();
      expect(text).toContain("vault_limit_reached");
    });

    it("invite-member → 402 member_limit_reached at the cap (via Better Auth)", async () => {
      const owner = await signUp("im@billing.com");
      const org = await createOrg(owner, "Im", "im-org");
      await fillSeatsToCap(org.id, owner.userId, "im");
      const res = await req(app, "POST", "/api/auth/organization/invite-member", {
        token: owner.token,
        body: { email: "one-too-many@x.com", role: "member", organizationId: org.id },
      });
      expect(res.status).toBe(402);
      expect(await res.text()).toContain("member_limit_reached");
    });

    it("invite-member is allowed on the last free seat", async () => {
      // The cap must bite at cap+1, not cap — an off-by-one here would charge
      // people for a seat they were promised.
      const owner = await signUp("lastseat@billing.com");
      const org = await createOrg(owner, "Last", "last-seat-org");
      await fillSeatsToCap(org.id, owner.userId, "ls");
      await pool.query(`DELETE FROM invitation WHERE id = $1`, [`ls-inv${SEAT_CAP - 1}`]);
      const res = await req(app, "POST", "/api/auth/organization/invite-member", {
        token: owner.token,
        body: { email: "fits@x.com", role: "member", organizationId: org.id },
      });
      expect(res.status).toBe(200);
    });

    it("join-code redemption → 402 member_limit_reached at the cap", async () => {
      const owner = await signUp("jc@billing.com");
      const org = await createOrg(owner, "Jc", "jc-org");
      // Generate a join code.
      const codeRes = await req(app, "GET", "/api/orgs/join-code", { token: owner.token });
      const { code } = (await codeRes.json()) as { code: string };
      // Fill to the cap with the owner + pending invitations, so this stays a
      // test about the cap rather than a loop of sign-ups.
      await fillSeatsToCap(org.id, owner.userId, "jc");
      const late = await signUp("jc-late@billing.com");
      const res = await req(app, "POST", "/api/orgs/join", { token: late.token, body: { code } });
      expect(res.status).toBe(402);
      const body = (await res.json()) as { error: string; limit: number };
      expect(body.error).toBe("member_limit_reached");
      expect(body.limit).toBe(SEAT_CAP);
    });

    it("join-code redemption succeeds while a free seat remains", async () => {
      const owner = await signUp("jcok@billing.com");
      const org = await createOrg(owner, "JcOk", "jc-ok-org");
      const codeRes = await req(app, "GET", "/api/orgs/join-code", { token: owner.token });
      const { code } = (await codeRes.json()) as { code: string };
      await fillSeatsToCap(org.id, owner.userId, "jco");
      await pool.query(`DELETE FROM invitation WHERE id = $1`, [`jco-inv${SEAT_CAP - 1}`]);
      const joiner = await signUp("jcok-joiner@billing.com");
      const res = await req(app, "POST", "/api/orgs/join", { token: joiner.token, body: { code } });
      expect(res.status).toBe(200);
    });

    it("people joining at the same moment can't take more than the last free seat", async () => {
      const owner = await signUp("jcrace@billing.com");
      const org = await createOrg(owner, "JcRace", "jc-race-org");
      const codeRes = await req(app, "GET", "/api/orgs/join-code", { token: owner.token });
      const { code } = (await codeRes.json()) as { code: string };
      await fillSeatsToCap(org.id, owner.userId, "jcr");
      await pool.query(`DELETE FROM invitation WHERE id = $1`, [`jcr-inv${SEAT_CAP - 1}`]);
      const joiners = await Promise.all([0, 1, 2, 3].map((i) => signUp(`jcrace${i}@billing.com`)));
      const answers = await Promise.all(
        joiners.map((j) => req(app, "POST", "/api/orgs/join", { token: j.token, body: { code } })),
      );
      expect(answers.filter((r) => r.status === 200)).toHaveLength(1);
      expect(answers.filter((r) => r.status === 402)).toHaveLength(3);
    });

    it("a paid vault has no member cap on join-code redemption", async () => {
      const owner = await signUp("jcp@billing.com");
      const org = await createOrg(owner, "JcPaid", "jcp-org");
      await seedSubscription(org.id, "active");
      const codeRes = await req(app, "GET", "/api/orgs/join-code", { token: owner.token });
      const { code } = (await codeRes.json()) as { code: string };
      // Add several members past the free cap — all allowed.
      for (let i = 0; i < 5; i++) {
        const j = await signUp(`jcp${i}@billing.com`);
        const res = await req(app, "POST", "/api/orgs/join", { token: j.token, body: { code } });
        expect(res.status).toBe(200);
      }
    });
  });

  // ── webhook ─────────────────────────────────────────────────────────────────
  describe("POST /api/billing/webhook", () => {
    it("rejects a bad signature with 403 (real provider)", async () => {
      const res = await req(realApp, "POST", "/api/billing/webhook", {
        headers: {
          "content-type": "application/json",
          "webhook-id": "msg_1",
          "webhook-timestamp": String(Math.floor(Date.now() / 1000)),
          "webhook-signature": "v1,not-a-real-signature",
        },
        body: { type: "subscription.active", data: {} },
      });
      expect(res.status).toBe(403);
    });

    it("accepts a correctly-signed but irrelevant event with 202 (real provider)", async () => {
      // A valid signature over an event type we don't parse → SDK throws
      // internally → provider returns null → route answers 202.
      const payload = JSON.stringify({ type: "product.created", data: { id: "prod_x" } });
      const { headers } = signWebhook(payload);
      const res = await req(realApp, "POST", "/api/billing/webhook", {
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.parse(payload),
      });
      expect(res.status).toBe(202);
    });

    it("verifies BOTH Polar key derivations for a whsec_ secret (regression: 2026-09-08 prod 403s)", () => {
      // Polar signs new endpoints the Standard-Webhooks way (strip `whsec_`,
      // base64-decode) and old ones with base64(utf8(secret)). The SDK only
      // knew the latter, so every real delivery to a new endpoint was 403'd.
      const secret = "whsec_" + Buffer.from("0123456789abcdef0123456789abcdef").toString("base64");
      const payload = JSON.stringify({ type: "product.created", data: { id: "p" } });
      const at = new Date();
      const sign = (wh: Webhook, id: string) => ({
        "webhook-id": id,
        "webhook-timestamp": String(Math.floor(at.getTime() / 1000)),
        "webhook-signature": wh.sign(id, at, payload),
      });
      const standard = sign(new Webhook(secret), "msg_std");
      const legacy = sign(new Webhook(Buffer.from(secret, "utf-8").toString("base64")), "msg_legacy");
      expect(verifyWebhookSignature(payload, standard, secret)).toEqual(JSON.parse(payload));
      expect(verifyWebhookSignature(payload, legacy, secret)).toEqual(JSON.parse(payload));
      // Same headers, wrong secret → rejected under both derivations.
      const other = "whsec_" + Buffer.from("ffffffffffffffffffffffffffffffff").toString("base64");
      expect(() => verifyWebhookSignature(payload, standard, other)).toThrow(/signature/i);
      expect(() => verifyWebhookSignature(payload, legacy, other)).toThrow(/signature/i);
    });

    it("upgrades the vault from a signed, Polar-shaped (snake_case) subscription.active event (real provider)", async () => {
      const owner = await signUp("wire@billing.com");
      const org = await createOrg(owner, "Wire", "wire-org");
      const periodEnd = new Date(Date.now() + 30 * 86400_000).toISOString();
      // Trimmed to the fields we read; Polar sends many more, which must not matter.
      const payload = JSON.stringify({
        type: "subscription.active",
        timestamp: new Date().toISOString(),
        data: {
          id: "sub_wire",
          created_at: new Date().toISOString(),
          modified_at: null,
          status: "active",
          customer_id: "cus_wire",
          current_period_end: periodEnd,
          cancel_at_period_end: false,
          metadata: { organization_id: org.id, user_id: owner.userId },
        },
      });
      const { headers } = signWebhook(payload);
      const res = await req(realApp, "POST", "/api/billing/webhook", {
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.parse(payload),
      });
      expect(res.status).toBe(200);
      const ent = await getEntitlement(org.id);
      expect(ent.active).toBe(true);
      expect(ent.plan).toBe("pro");
      const { rows } = await pool.query(
        "SELECT provider_subscription_id, provider_customer_id, current_period_end FROM subscriptions WHERE organization_id = $1",
        [org.id],
      );
      expect(rows[0].provider_subscription_id).toBe("sub_wire");
      expect(rows[0].provider_customer_id).toBe("cus_wire");
      expect(new Date(rows[0].current_period_end).toISOString()).toBe(periodEnd);
    });

    it("upserts a subscription and is idempotent on replay (fake provider)", async () => {
      const owner = await signUp("wh@billing.com");
      const org = await createOrg(owner, "Wh", "wh-org");

      fakeProvider.nextEvent = {
        eventId: "evt_active_1",
        userId: owner.userId,
        interval: "month",
        amount: 1000,
        currency: "usd",
        occurredAt: new Date(),
        type: "subscription_active",
        organizationId: org.id,
        providerCustomerId: "cus_wh",
        providerSubscriptionId: "sub_wh",
        plan: "pro",
        status: "active",
        currentPeriodEnd: new Date(Date.now() + 30 * 86400_000),
        cancelAtPeriodEnd: false,
      };

      const first = await req(app, "POST", "/api/billing/webhook", { body: { any: "thing" } });
      expect(first.status).toBe(200);
      expect((await getEntitlement(org.id)).status).toBe("active");
      expect((await getEntitlement(org.id)).plan).toBe("pro");

      // Replay the SAME event id → ignored, no duplicate processing.
      const replay = await req(app, "POST", "/api/billing/webhook", { body: { any: "thing" } });
      expect(replay.status).toBe(200);
      const { rows } = await pool.query<{ c: string }>(
        "SELECT count(*)::int AS c FROM billing_events",
      );
      expect(Number(rows[0].c)).toBe(1);
    });

    it("transitions active → canceled on a revoke event (fake provider)", async () => {
      const owner = await signUp("wh2@billing.com");
      const org = await createOrg(owner, "Wh2", "wh2-org");

      fakeProvider.nextEvent = {
        eventId: "evt_active_2",
        userId: owner.userId,
        interval: "month",
        amount: 1000,
        currency: "usd",
        occurredAt: new Date(Date.now() - 60_000),
        type: "subscription_active",
        organizationId: org.id,
        providerCustomerId: "cus_wh2",
        providerSubscriptionId: "sub_wh2",
        plan: "pro",
        status: "active",
        currentPeriodEnd: new Date(Date.now() + 30 * 86400_000),
        cancelAtPeriodEnd: false,
      };
      await req(app, "POST", "/api/billing/webhook", { body: {} });
      expect((await getEntitlement(org.id)).active).toBe(true);

      fakeProvider.nextEvent = {
        eventId: "evt_revoked_2",
        userId: owner.userId,
        interval: "month",
        amount: 1000,
        currency: "usd",
        occurredAt: new Date(),
        type: "subscription_revoked",
        organizationId: org.id,
        providerCustomerId: "cus_wh2",
        providerSubscriptionId: "sub_wh2",
        plan: "pro",
        status: "canceled",
        currentPeriodEnd: null,
        cancelAtPeriodEnd: false,
      };
      await req(app, "POST", "/api/billing/webhook", { body: {} });
      const ent = await getEntitlement(org.id);
      expect(ent.status).toBe("canceled");
      expect(ent.plan).toBe("free");
      expect(ent.active).toBe(false);
    });

    it("a stale out-of-order event does not overwrite newer state (fake provider)", async () => {
      const owner = await signUp("wh3@billing.com");
      const org = await createOrg(owner, "Wh3", "wh3-org");

      const t0 = new Date(Date.now() - 120_000); // earlier "active"
      const t1 = new Date(Date.now() - 60_000); // later "revoked"

      // Newer event lands first: subscription revoked at t1.
      fakeProvider.nextEvent = {
        eventId: "evt_revoked_3",
        userId: owner.userId,
        interval: "month",
        amount: 1000,
        currency: "usd",
        occurredAt: t1,
        type: "subscription_revoked",
        organizationId: org.id,
        providerCustomerId: "cus_wh3",
        providerSubscriptionId: "sub_wh3",
        plan: "pro",
        status: "canceled",
        currentPeriodEnd: null,
        cancelAtPeriodEnd: false,
      };
      await req(app, "POST", "/api/billing/webhook", { body: {} });
      expect((await getEntitlement(org.id)).active).toBe(false);

      // A delayed redelivery of the EARLIER active event (t0 < t1, new id):
      // idempotency lets it through, but the ordering guard must drop the write
      // so the canceled org does NOT silently regain Pro.
      fakeProvider.nextEvent = {
        eventId: "evt_active_3_stale",
        userId: owner.userId,
        interval: "month",
        amount: 1000,
        currency: "usd",
        occurredAt: t0,
        type: "subscription_active",
        organizationId: org.id,
        providerCustomerId: "cus_wh3",
        providerSubscriptionId: "sub_wh3",
        plan: "pro",
        status: "active",
        currentPeriodEnd: new Date(Date.now() + 30 * 86400_000),
        cancelAtPeriodEnd: false,
      };
      const res = await req(app, "POST", "/api/billing/webhook", { body: {} });
      expect(res.status).toBe(200); // acknowledged (recorded as processed)
      const ent = await getEntitlement(org.id);
      expect(ent.active).toBe(false); // still canceled — stale event ignored
      expect(ent.plan).toBe("free");
    });
  });

  // ── org delete stops billing and leaves a tombstone (#109/#111) ────────────
  //    The old contract was the opposite of this: cancel best-effort, then let
  //    the FK cascade wipe the row. See tests/billing-lifecycle.test.ts for the
  //    provider-refuses, already-canceling and free-vault variants.
  it("DELETE /api/orgs/:orgId cancels at period end and keeps a tombstone", async () => {
    const owner = await signUp("del@billing.com");
    const org = await createOrg(owner, "Del", "del-org");
    await seedSubscription(org.id, "active", { subId: "sub_del" });
    const res = await req(app, "DELETE", `/api/orgs/${org.id}`, { token: owner.token });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      subscription: { cancelAtPeriodEnd: boolean } | null;
    };
    // Period end, not revoke: the owner already paid for this month.
    expect(fakeProvider.canceled).toEqual([{ id: "sub_del", mode: "period_end" }]);
    expect(body.subscription?.cancelAtPeriodEnd).toBe(true);
    // The row SURVIVES so the owner can still see, cancel or transfer it.
    const { rows } = await pool.query<{
      deleted_at: Date | null;
      owner_user_id: string | null;
      cancel_at_period_end: boolean;
    }>(
      `SELECT deleted_at, owner_user_id, cancel_at_period_end
         FROM subscriptions WHERE organization_id = $1`,
      [org.id],
    );
    expect(rows.length).toBe(1);
    expect(rows[0].deleted_at).not.toBeNull();
    expect(rows[0].owner_user_id).toBe(owner.userId);
    expect(rows[0].cancel_at_period_end).toBe(true);
    // And the vault itself really is gone.
    const { rows: orgRows } = await pool.query(
      "SELECT 1 FROM organization WHERE id = $1",
      [org.id],
    );
    expect(orgRows.length).toBe(0);
  });
});

/** Build valid Standard-Webhooks headers for a payload (mirrors validateEvent). */
function signWebhook(payload: string): { headers: Record<string, string> } {
  const base64Secret = Buffer.from(WEBHOOK_SECRET, "utf-8").toString("base64");
  const wh = new Webhook(base64Secret);
  const msgId = "msg_" + Math.random().toString(36).slice(2);
  const timestamp = new Date();
  const signature = wh.sign(msgId, timestamp, payload);
  return {
    headers: {
      "webhook-id": msgId,
      "webhook-timestamp": String(Math.floor(timestamp.getTime() / 1000)),
      "webhook-signature": signature,
    },
  };
}
