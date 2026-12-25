// SPDX-License-Identifier: Apache-2.0
//
// Sign-in tokens are kept as hashes. Everything a sign-in does must work the
// same, and one made before this must keep working.
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { hashOldSessions, storedSessionToken } from "../src/auth/session-store.js";
import { pool } from "../src/db/pool.js";
import { testAppDeps } from "./helpers/app.js";
import { signUp } from "./helpers/auth.js";
import { resetDb } from "./helpers/db.js";

const app = createApp(testAppDeps());
const origin = "http://localhost:3010";
const call = (token: string, method: string, path: string, body?: unknown) =>
  app.request(`/api/auth/${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, origin, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const who = async (token: string) =>
  ((await (await call(token, "GET", "get-session")).json()) as { user?: { id: string }; session?: { token: string; activeOrganizationId?: string } } | null);
const stored = async () => (await pool.query<{ token: string }>("SELECT token FROM session")).rows.map((r) => r.token);
async function signIn(email: string): Promise<string> {
  const res = await app.request("/api/auth/sign-in/email", {
    method: "POST",
    headers: { "content-type": "application/json", origin },
    body: JSON.stringify({ email, password: "password12345" }),
  });
  return ((await res.json()) as { token: string }).token;
}
const settled = () => pool.query("UPDATE sign_ins SET needs_answer = false");
const plain = (t: string) => decodeURIComponent(t).split(".")[0]!;

describe("sign-in tokens at rest", () => {
  beforeEach(resetDb);
  afterAll(() => pool.end());

  it("stores no token, and a stored value is no token", async () => {
    const u = await signUp("hash@session.test");
    const token = plain(u.token);
    expect(await stored()).toEqual([storedSessionToken(token)]);
    expect((await who(token))?.user?.id).toBe(u.userId);
    expect((await who(token))?.session?.token).toBe(token);
    expect(await who((await stored())[0]!)).toBeNull();
  });

  it("a sign-in from before keeps working, before and after it is converted", async () => {
    const u = await signUp("old@session.test");
    const token = plain(u.token);
    await pool.query("UPDATE session SET token = $1", [token]);
    expect((await who(token))?.user?.id).toBe(u.userId);
    expect(await hashOldSessions()).toBe(1);
    expect(await hashOldSessions()).toBe(0);
    expect(await stored()).toEqual([storedSessionToken(token)]);
    expect((await who(token))?.user?.id).toBe(u.userId);
  });

  it("extends, changes the open vault, and signs out", async () => {
    const u = await signUp("life@session.test");
    const token = plain(u.token);
    // Due for its daily extension: updated through the same lookup.
    await pool.query(`UPDATE session SET "expiresAt" = now() + interval '1 day'`);
    await who(token);
    const left = await pool.query<{ d: number }>(`SELECT extract(epoch FROM "expiresAt" - now())::float8 / 86400 AS d FROM session`);
    expect(left.rows[0]!.d).toBeGreaterThan(2);
    expect((await call(token, "POST", "organization/create", { name: "V", slug: "v-hash" })).status).toBe(200);
    expect((await who(token))?.session?.activeOrganizationId).toBeTruthy();
    expect(await stored()).toEqual([storedSessionToken(token)]);
    expect((await call(token, "POST", "sign-out", {})).status).toBe(200);
    expect(await stored()).toEqual([]);
    expect(await who(token)).toBeNull();
  });

  it("the list of sign-ins hands out no tokens; ending one or all others works and keeps this one", async () => {
    const u = await signUp("many@session.test");
    const mine = plain(u.token);
    const [b, c] = [await signIn("many@session.test"), await signIn("many@session.test")];
    await new Promise((r) => setTimeout(r, 60));
    await settled();
    const list = (await (await call(mine, "GET", "list-sessions")).json()) as Array<{ token: string }>;
    expect(list).toHaveLength(3);
    for (const s of list) expect([mine, b, c]).not.toContain(s.token);
    expect((await call(mine, "POST", "revoke-session", { token: storedSessionToken(b) })).status).toBe(200);
    expect(await who(b)).toBeNull();
    expect((await who(c))?.user?.id).toBe(u.userId);
    expect((await call(mine, "POST", "revoke-other-sessions", {})).status).toBe(200);
    expect(await who(c)).toBeNull();
    expect((await who(mine))?.user?.id).toBe(u.userId);
  });

  it("nobody ends another person's sign-in by its stored form", async () => {
    const [a, b] = [await signUp("a@session.test"), await signUp("b@session.test")];
    await call(plain(a.token), "POST", "revoke-session", { token: storedSessionToken(plain(b.token)) });
    expect((await who(plain(b.token)))?.user?.id).toBe(b.userId);
  });
});
