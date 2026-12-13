// SPDX-License-Identifier: Apache-2.0
//
// A sign-in nobody has confirmed can't confirm another: two of a stranger's
// sign-ins must not vouch for each other and then sign out the older computers.
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { pool } from "../src/db/pool.js";
import { __setMailerForTests } from "../src/email/mailer.js";
import { resetSignInMailForTests, setSignedOutPublisher } from "../src/http/routes/computers.js";
import { testAppDeps } from "./helpers/app.js";
import { resetDb } from "./helpers/db.js";
import { authHeaders, signUp, type TestUser } from "./helpers/auth.js";

const app = createApp(testAppDeps());
const mails: Array<{ to: string; subject: string }> = [];
const closed: string[] = [];

async function signIn(email: string, ua: string): Promise<TestUser & { status: number }> {
  const res = await app.request("/api/auth/sign-in/email", {
    method: "POST",
    headers: { "content-type": "application/json", "user-agent": ua, origin: "http://localhost:3010" },
    body: JSON.stringify({ email, password: "password12345" }),
  });
  const token = res.headers.get("set-auth-token") ?? ((await res.clone().json().catch(() => ({}))) as { token?: string }).token ?? "";
  const me = await pool.query<{ id: string }>('SELECT id FROM "user" WHERE email = $1', [email]);
  return { status: res.status, token, userId: me.rows[0]?.id ?? "", email } as TestUser & { status: number };
}
const list = async (u: TestUser) =>
  ((await (await app.request("/api/me/computers", { headers: authHeaders(u) })).json()) as {
    computers: Array<{ id: string; name: string; thisComputer: boolean; needsAnswer: boolean }>;
  }).computers;
const answer = (u: TestUser, id: string, mine: boolean) =>
  app.request(`/api/me/computers/${id}/answer`, {
    method: "POST",
    headers: { ...authHeaders(u), "content-type": "application/json" },
    body: JSON.stringify({ mine }),
  });
const flush = () => new Promise((r) => setTimeout(r, 50));

describe("confirming a new sign-in", () => {
  beforeEach(async () => {
    await resetDb();
    mails.length = 0;
    closed.length = 0;
    resetSignInMailForTests();
    // Only the new sign-in emails (sign-up sends its own confirmation mail).
    __setMailerForTests({
      send: async (m: { to: string; subject: string }) => void (m.subject.startsWith("New sign-in") && mails.push(m)),
    } as never);
    setSignedOutPublisher((userId) => void closed.push(userId));
  });
  afterEach(() => {
    __setMailerForTests(null);
    setSignedOutPublisher(null);
  });
  afterAll(async () => {
    await pool.end();
  });
  it("refuses a confirmation from a sign-in that is not confirmed itself", async () => {
    const owner = await signUp("byp@signins.test");
    await flush();
    const s1 = await signIn("byp@signins.test", "curl/8.0");
    await flush(); await new Promise(r=>setTimeout(r,20));
    const s2 = await signIn("byp@signins.test", "curl/8.1");
    await flush();
    const ownerId = (await list(owner)).find(c=>c.thisComputer)!.id;
    const mine1 = (await list(s1)).find(c=>c.thisComputer)!.id;
    const s2id = (await list(s1)).find(c=>!c.thisComputer && c.id!==ownerId)!.id;
    // s2 (unconfirmed) alone is refused
    expect((await app.request("/api/me/computers/"+ownerId, { method: "DELETE", headers: authHeaders(s2) })).status).toBe(403);
    // s1 (itself unconfirmed) says "It was me" about s2
    const r = await answer(s1, s2id, true);
    expect(r.status).toBe(403);
    // ...and isn't asked in the first place, while the owner is.
    expect((await list(s1)).some((c) => c.needsAnswer)).toBe(false);
    expect((await list(owner)).filter((c) => c.needsAnswer).length).toBeGreaterThan(0);
    // So s2 is still unconfirmed and still can't sign the owner out.
    const del = await app.request("/api/me/computers/"+ownerId, { method: "DELETE", headers: authHeaders(s2) });
    expect(del.status).toBe(403);
    expect((await list(owner)).some((c) => c.thisComputer)).toBe(true);
  });
});
