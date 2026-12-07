import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/http/app.js";
import { config } from "../src/config.js";
import { pool } from "../src/db/pool.js";
import { testAppDeps } from "./helpers/app.js";
import { resetDb } from "./helpers/db.js";
import { authHeaders, createOrg, signUp } from "./helpers/auth.js";

/**
 * The people limit holds when several people join at the same moment: each
 * join used to pass the check before any of them was inserted.
 */
const app = createApp(testAppDeps());
const mutable = config as unknown as { billingModel: "vault" | "team" };
const originalModel = mutable.billingModel;

async function members(orgId: string): Promise<number> {
  const { rows } = await pool.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM member WHERE "organizationId" = $1`,
    [orgId],
  );
  return rows[0]!.n;
}

describe("people limit under concurrent joins (team model, Free)", () => {
  beforeEach(async () => {
    await resetDb();
    mutable.billingModel = "team";
    vi.stubEnv("POLAR_ACCESS_TOKEN", "test-token");
    vi.stubEnv("BAALDA_DEPLOYMENT", "cloud");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    mutable.billingModel = originalModel;
  });
  afterAll(() => {
    mutable.billingModel = originalModel;
  });

  it("join codes: of six people at once, only one takes the last place", async () => {
    const owner = await signUp("owner@race.io");
    const org = await createOrg(owner, "Race", "race-join");
    const { code } = (await (await app.request("/api/orgs/join-code", { headers: authHeaders(owner) })).json()) as {
      code: string;
    };
    const joiners = await Promise.all(Array.from({ length: 6 }, (_, i) => signUp(`j${i}@race.io`)));
    const statuses = await Promise.all(
      joiners.map((j) =>
        app
          .request("/api/orgs/join", {
            method: "POST",
            headers: { ...authHeaders(j), "content-type": "application/json" },
            body: JSON.stringify({ code }),
          })
          .then((r) => r.status),
      ),
    );
    expect(statuses.filter((s) => s === 200)).toHaveLength(1);
    expect(statuses.filter((s) => s === 402)).toHaveLength(5);
    expect(await members(org.id)).toBe(2);
  });

  it("invitations: of three accepted at once, only one gets in; the others stay pending", async () => {
    const owner = await signUp("owner2@race.io");
    const org = await createOrg(owner, "Race2", "race-accept");
    const guests = await Promise.all(Array.from({ length: 3 }, (_, i) => signUp(`g${i}@race.io`)));
    // Written straight in (made before a limit changed, say): the accept is the gate.
    for (const [i, g] of guests.entries()) {
      await pool.query(
        `INSERT INTO invitation (id, "organizationId", email, role, status, "expiresAt", "inviterId")
         VALUES ($1, $2, $3, 'member', 'pending', now() + interval '1 day', $4)`,
        [`race-inv${i}`, org.id, `g${i}@race.io`, owner.userId],
      );
      void g;
    }
    const statuses = await Promise.all(
      guests.map((g, i) =>
        app
          .request("/api/auth/organization/accept-invitation", {
            method: "POST",
            headers: { ...authHeaders(g), "content-type": "application/json" },
            body: JSON.stringify({ invitationId: `race-inv${i}` }),
          })
          .then((r) => r.status),
      ),
    );
    expect(statuses.filter((s) => s === 200)).toHaveLength(1);
    expect(await members(org.id)).toBe(2);
    const { rows } = await pool.query<{ status: string }>(
      `SELECT status FROM invitation WHERE "organizationId" = $1 ORDER BY status`,
      [org.id],
    );
    expect(rows.map((r) => r.status)).toEqual(["accepted", "pending", "pending"]);
  });
});
