// SPDX-License-Identifier: Apache-2.0
//
// New sign-in notice and "Your computers" (http/routes/computers.ts). Pinned:
// the server notes every sign-in when the session is made (no app needed), a
// sign-in while another is live asks the older ones and sends one email (at
// most three an hour), only an older sign-in may answer "Yes, it's me", "No,
// sign it out" ends exactly that session and closes the account's sockets,
// and a sign-in is never refused because of any of this.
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

describe("new sign-in notice", () => {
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

  it("the first sign-in is quiet; a second one asks the first and sends one email", async () => {
    const first = await signUp("pat@signins.test");
    await flush();
    expect(mails).toHaveLength(0);
    expect((await list(first)).every((c) => !c.needsAnswer)).toBe(true);

    const mac = await signIn("pat@signins.test", "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15");
    expect(mac.status).toBe(200);
    await flush();
    expect(mails).toHaveLength(1);
    expect(mails[0]!.to).toBe("pat@signins.test");
    const seen = await list(first);
    const fresh = seen.find((c) => !c.thisComputer)!;
    expect(fresh).toMatchObject({ name: "a Mac", needsAnswer: true });
    // The new sign-in is never asked about itself, and may not dismiss it.
    expect((await list(mac)).some((c) => c.needsAnswer)).toBe(false);
    const own = (await list(mac)).find((c) => c.thisComputer)!;
    expect((await answer(mac, own.id, true)).status).toBe(409);
    const other = (await list(mac)).find((c) => !c.thisComputer)!;
    expect((await answer(mac, other.id, true)).status).toBe(403);
    // The older one answers yes: the question goes.
    expect((await answer(first, fresh.id, true)).status).toBe(200);
    expect((await list(first)).some((c) => c.needsAnswer)).toBe(false);
  });

  it("No, sign it out ends exactly that sign-in and closes the account's connections", async () => {
    const first = await signUp("sam@signins.test");
    const stranger = await signIn("sam@signins.test", "curl/8.0");
    await flush();
    const target = (await list(first)).find((c) => !c.thisComputer)!;
    expect(target.name).toBe("a computer or app");
    expect((await answer(first, target.id, false)).status).toBe(200);
    expect((await app.request("/api/me/computers", { headers: authHeaders(stranger) })).status).toBe(401);
    expect((await list(first)).map((c) => c.thisComputer)).toEqual([true]);
    expect(closed).toEqual([first.userId]);
  });

  it("names only the caller's own sign-in", async () => {
    const first = await signUp("ana@signins.test");
    const second = await signIn("ana@signins.test", "x");
    await flush();
    const res = await app.request("/api/me/computers/seen", {
      method: "POST",
      headers: { ...authHeaders(second), "content-type": "application/json" },
      body: JSON.stringify({ name: "Ana's laptop", platform: "macos" }),
    });
    expect(res.status).toBe(200);
    // A sign-in can't name itself ("Ana's MacBook" would invite "It was me"):
    // the label comes from the platform only.
    const names = (await list(first)).map((c) => (c.thisComputer ? "me" : c.name));
    expect(names.sort()).toEqual(["a Mac", "me"]);
  });

  it("a new sign-in nobody answered can't sign out the older ones; they can sign it out", async () => {
    const owner = await signUp("ola@signins.test");
    const stranger = await signIn("ola@signins.test", "curl/8.0");
    await flush();
    const ownerId = (await list(stranger)).find((c) => !c.thisComputer)!.id;
    const del = await app.request(`/api/me/computers/${ownerId}`, { method: "DELETE", headers: authHeaders(stranger) });
    expect(del.status).toBe(403);
    expect((await answer(stranger, ownerId, false)).status).toBe(403);
    for (const path of ["/api/auth/revoke-other-sessions", "/api/auth/revoke-sessions"]) {
      const r = await app.request(path, {
        method: "POST",
        headers: { ...authHeaders(stranger), "content-type": "application/json", origin: "http://localhost:3010" },
        body: "{}",
      });
      expect(r.status).toBe(403);
    }
    const pw = await app.request("/api/auth/change-password", {
      method: "POST",
      headers: { ...authHeaders(stranger), "content-type": "application/json", origin: "http://localhost:3010" },
      body: JSON.stringify({ currentPassword: "password12345", newPassword: "password99999", revokeOtherSessions: true }),
    });
    expect(pw.status).toBe(403);
    // The owner is still signed in, and can sign the stranger out.
    expect((await app.request("/api/me/computers", { headers: authHeaders(owner) })).status).toBe(200);
    const strangerId = (await list(owner)).find((c) => !c.thisComputer)!.id;
    expect((await answer(owner, strangerId, false)).status).toBe(200);
    expect((await app.request("/api/me/computers", { headers: authHeaders(stranger) })).status).toBe(401);
  });

  it("a sign-in left unused for a long time does not make the next one look new", async () => {
    const pat = await signUp("ida@signins.test");
    await flush();
    await pool.query(`UPDATE session SET "updatedAt" = now() - interval '40 days' WHERE "userId" = $1`, [pat.userId]);
    const again = await signIn("ida@signins.test", "x");
    await flush();
    expect(mails).toHaveLength(0);
    const r = await pool.query("SELECT needs_answer FROM sign_ins s JOIN session x ON x.id = s.session_id WHERE x.token = $1", [again.token]);
    expect(r.rows[0]?.needs_answer ?? false).toBe(false);
  });

  it("at most three emails an hour, and sign-ins never fail", async () => {
    await signUp("lee@signins.test");
    for (let i = 0; i < 6; i++) expect((await signIn("lee@signins.test", "x")).status).toBe(200);
    await flush();
    expect(mails).toHaveLength(3);
  });

  it("a sign-in still works when recording it fails", async () => {
    await signUp("kim@signins.test");
    await pool.query("ALTER TABLE sign_ins RENAME TO sign_ins_gone");
    try {
      expect((await signIn("kim@signins.test", "x")).status).toBe(200);
    } finally {
      await pool.query("ALTER TABLE sign_ins_gone RENAME TO sign_ins");
    }
  });
});
