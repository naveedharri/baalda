import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

// Every request to Polar names the API version it was written for, so Polar's
// default moving (2027-01 drops subscription fields we read) changes nothing.
// No database: fetch is stubbed.

type Mod = typeof import("../src/billing/polar.js");
let mod: Mod;

beforeAll(async () => {
  process.env.POLAR_ACCESS_TOKEN = "test-polar-access-token";
  vi.resetModules();
  mod = await import("../src/billing/polar.js");
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const SESSION = {
  id: "cs_1",
  token: "polar_cst_x",
  expires_at: "2026-10-08T12:00:00Z",
  return_url: null,
  customer_portal_url: "https://polar.test/portal/team",
  customer_id: "5e1847b0-2c73-44d1-9a0a-4b5d753fbccb",
  customer: {
    id: "5e1847b0-2c73-44d1-9a0a-4b5d753fbccb",
    created_at: "2026-10-08T10:00:00Z",
    modified_at: null,
    metadata: {},
    email_verified: true,
    type: "team",
    name: null,
    billing_address: null,
    tax_id: null,
    organization_id: "org_1",
    deleted_at: null,
    avatar_url: "https://polar.test/avatar.png",
  },
  created_at: "2026-10-08T11:00:00Z",
  modified_at: null,
};

const MEMBER_REQUIRED = {
  error: "PolarRequestValidationError",
  detail: [{ type: "value_error", loc: ["body", "member_id"], msg: "member_id is required for team customers.", input: null }],
};

describe("Polar API version", () => {
  it("is sent on SDK calls and on our own raw calls", async () => {
    const seen: Array<{ what: string; version: string | null }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: Request | string | URL, init?: RequestInit) => {
        const req = input instanceof Request ? input : new Request(String(input), init);
        const url = new URL(req.url);
        seen.push({ what: `${req.method} ${url.pathname}`, version: req.headers.get("polar-version") });
        if (req.method === "GET" && url.pathname === "/v1/members/") {
          return json(200, { items: [{ id: "mem_owner", role: "owner" }] });
        }
        if (req.method === "GET" && url.pathname === "/v1/subscriptions/") {
          return json(200, { items: [{ id: "sub_1", checkout_id: "co_1" }] });
        }
        if (req.method === "PATCH") return json(200, {});
        const body = JSON.parse(await req.text()) as Record<string, unknown>;
        return body.member_id ? json(201, SESSION) : json(422, MEMBER_REQUIRED);
      }),
    );
    const provider = new mod.PolarBillingProvider();
    await provider.getPortalUrl({ customerId: SESSION.customer_id }); // SDK, raw GET, SDK
    expect(await provider.subscriptionIdForCheckout(SESSION.customer_id, "co_1")).toBe("sub_1");
    await provider.setSubscriptionOrg("sub_1", "org_1", "user_1"); // raw PATCH

    const kinds = new Set(seen.map((s) => s.what));
    expect(kinds).toEqual(
      new Set(["POST /v1/customer-sessions/", "GET /v1/members/", "GET /v1/subscriptions/", "PATCH /v1/subscriptions/sub_1"]),
    );
    expect(seen.length).toBeGreaterThanOrEqual(5);
    for (const s of seen) expect(s, s.what).toMatchObject({ version: "2026-10" });
  });
});
