// SPDX-License-Identifier: Apache-2.0
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { pool } from "../src/db/pool.js";
import { testAppDeps } from "./helpers/app.js";
import { resetDb } from "./helpers/db.js";
import { authHeaders, signUp, type TestUser } from "./helpers/auth.js";

const app = createApp(testAppDeps());
const call = (method: "GET" | "PUT", user: TestUser | null) =>
  app.request("/api/me/onboarding", { method, headers: user ? authHeaders(user) : {} });
const seen = async (user: TestUser) => ((await (await call("GET", user)).json()) as { seen: boolean }).seen;

describe("first-vault onboarding, shown once per account", () => {
  beforeEach(async () => {
    await resetDb();
    await pool.query("DELETE FROM onboarding_seen");
  });
  afterAll(async () => {
    await pool.query("DELETE FROM onboarding_seen");
    await pool.end();
  });

  it("needs a session", async () => {
    expect((await call("GET", null)).status).toBe(401);
    expect((await call("PUT", null)).status).toBe(401);
  });

  it("a new account has not seen it; marked once, it stays marked, for that account only", async () => {
    const a = await signUp("a@onboarding.test");
    const b = await signUp("b@onboarding.test");
    expect(await seen(a)).toBe(false);
    expect((await call("PUT", a)).status).toBe(200);
    expect((await call("PUT", a)).status).toBe(200);
    expect(await seen(a)).toBe(true);
    expect(await seen(b)).toBe(false);
    expect((await pool.query("SELECT 1 FROM onboarding_seen WHERE user_id = $1", [a.userId])).rowCount).toBe(1);
  });

  it("goes with the account", async () => {
    const a = await signUp("c@onboarding.test");
    await call("PUT", a);
    await pool.query('DELETE FROM "user" WHERE id = $1', [a.userId]);
    expect((await pool.query("SELECT 1 FROM onboarding_seen WHERE user_id = $1", [a.userId])).rowCount).toBe(0);
  });
});
