// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from "node:fs";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/http/app.js";
import { pool } from "../src/db/pool.js";
import { FOR_WHOM_IDS, HEARD_FROM_IDS } from "../src/http/routes/signup-answers.js";
import { testAppDeps } from "./helpers/app.js";
import { resetDb } from "./helpers/db.js";
import { authHeaders, signUp, type TestUser } from "./helpers/auth.js";

const app = createApp(testAppDeps());
const ADMIN = "s".repeat(40);

const put = (user: TestUser | null, body: unknown) =>
  app.request("/api/me/signup-answers", {
    method: "PUT",
    headers: { ...(user ? authHeaders(user) : {}), "content-type": "application/json" },
    body: JSON.stringify(body),
  });
const totals = (token: string | null = ADMIN, since?: string) =>
  app.request(`/api/admin/signup-answers${since ? `?since=${encodeURIComponent(since)}` : ""}`, {
    headers: token ? { "x-baalda-admin-token": token } : {},
  });

describe("sign-up answers", () => {
  beforeEach(async () => {
    vi.stubEnv("BAALDA_ADMIN_TOKEN", ADMIN);
    await resetDb();
    await pool.query("DELETE FROM signup_answers");
  });
  afterEach(() => vi.unstubAllEnvs());
  afterAll(async () => {
    await pool.query("DELETE FROM signup_answers");
    await pool.end();
  });

  it("needs a session and refuses answers it does not know", async () => {
    expect((await put(null, { heard: "google", forWhom: "me" })).status).toBe(401);
    const u = await signUp("a@signup.test");
    expect((await put(u, { heard: "tiktok", forWhom: "me" })).status).toBe(400);
    expect((await put(u, { heard: "google", forWhom: "everyone" })).status).toBe(400);
    expect((await put(u, { heard: 3 })).status).toBe(400);
    expect((await put(u, { heard: "google", skipped: "yes" })).status).toBe(400);
    expect((await pool.query("SELECT 1 FROM signup_answers")).rowCount).toBe(0);
  });

  it("keeps one row per account, the first answer", async () => {
    const u = await signUp("b@signup.test");
    expect((await put(u, { heard: "youtube", forWhom: "team" })).status).toBe(200);
    expect((await put(u, { heard: "google", forWhom: "me" })).status).toBe(200);
    const { rows } = await pool.query("SELECT heard, for_whom, skipped FROM signup_answers WHERE user_id = $1", [u.userId]);
    expect(rows).toEqual([{ heard: "youtube", for_whom: "team", skipped: false }]);
  });

  it("a skip stores no answers, even if some were sent", async () => {
    const u = await signUp("c@signup.test");
    expect((await put(u, { heard: "youtube", forWhom: "team", skipped: true })).status).toBe(200);
    const { rows } = await pool.query("SELECT heard, for_whom, skipped FROM signup_answers WHERE user_id = $1", [u.userId]);
    expect(rows).toEqual([{ heard: null, for_whom: null, skipped: true }]);
  });

  it("goes with the account", async () => {
    const u = await signUp("d@signup.test");
    await put(u, { heard: "x", forWhom: null });
    await pool.query('DELETE FROM "user" WHERE id = $1', [u.userId]);
    expect((await pool.query("SELECT 1 FROM signup_answers WHERE user_id = $1", [u.userId])).rowCount).toBe(0);
  });

  it("the operator sees totals only, and only with the token", async () => {
    expect((await totals(null)).status).toBe(404);
    expect((await totals("w".repeat(40))).status).toBe(404);
    const people = await Promise.all(["e1", "e2", "e3", "e4"].map((n) => signUp(`${n}@signup.test`)));
    await put(people[0], { heard: "youtube", forWhom: "team" });
    await put(people[1], { heard: "youtube", forWhom: null });
    await put(people[2], { heard: null, forWhom: "me" });
    await put(people[3], { skipped: true });
    const res = await totals();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({
      answered: 3,
      skipped: 1,
      heard: { youtube: 2, none: 1 },
      heardOther: [],
      forWhom: { team: 1, none: 1, me: 1 },
    });
    expect(JSON.stringify(body)).not.toContain("signup.test");
    expect(JSON.stringify(body)).not.toContain(people[0].userId);
    const later = await (await totals(ADMIN, new Date(Date.now() + 60_000).toISOString())).json();
    expect(later).toEqual({ answered: 0, skipped: 0, heard: {}, heardOther: [], forWhom: {} });
    expect((await totals(ADMIN, "not a date")).status).toBe(400);
  });

  it("keeps their own words only beside Other, cleaned and cut to the cap", async () => {
    const [a, b, c2, d, e] = await Promise.all(["o1", "o2", "o3", "o4", "o5"].map((n) => signUp(`${n}@signup.test`)));
    await put(a, { heard: "other", heardOther: "  A   podcast\u0000\n " });
    await put(b, { heard: "other", heardOther: "a podcast" });
    await put(c2, { heard: "google", heardOther: "ignored beside Google" });
    await put(d, { heard: "other", heardOther: "x".repeat(500) });
    expect((await put(e, { heard: "other", heardOther: 42 })).status).toBe(400);
    const row = async (u: TestUser) =>
      (await pool.query("SELECT heard_other FROM signup_answers WHERE user_id = $1", [u.userId])).rows[0]?.heard_other;
    expect(await row(a)).toBe("A podcast");
    expect(await row(c2)).toBeNull();
    expect((await row(d)).length).toBe(200);
    const body = await (await totals()).json();
    expect(body.heard).toEqual({ other: 3, google: 1 });
    expect(body.heardOther[0]).toEqual({ text: expect.stringMatching(/^a podcast$/i), count: 2 });
    expect(body.heardOther).toHaveLength(2);
    expect(JSON.stringify(body)).not.toContain(a.userId);
  });

  it("knows exactly the answers the app offers", () => {
    const src = readFileSync(new URL("../../desktop/src/lib/signupQuestions.ts", import.meta.url), "utf8");
    const ids = (name: string) =>
      [...(src.split(`export const ${name} = [`)[1] ?? "").split("] as const")[0].matchAll(/id: "([^"]+)"/g)].map((m) => m[1]);
    expect(ids("HEARD_FROM")).toEqual([...HEARD_FROM_IDS]);
    expect(ids("FOR_WHOM")).toEqual([...FOR_WHOM_IDS]);
  });
});
