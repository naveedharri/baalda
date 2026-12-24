import { createHmac } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { callerKey } from "../src/http/admission.js";
import { revokeMembership } from "../src/http/routes/orgs.js";
import { __clearResetThrottle } from "../src/http/routes/password-reset.js";
import { __setMailerForTests, requireTlsUrl } from "../src/email/mailer.js";
import { takeInvitationMail, takeVerificationMail } from "../src/email/send-throttle.js";
import { noteResetFrom } from "../src/auth/signin-throttle.js";
import { isUnconfirmedSignIn } from "../src/http/routes/computers.js";
import { invitationEmail } from "../src/email/templates.js";
import { config } from "../src/config.js";
import { pool } from "../src/db/pool.js";
import { testAppDeps } from "./helpers/app.js";
import { resetDb } from "./helpers/db.js";
import { authHeaders, createOrg, signUp, type TestUser } from "./helpers/auth.js";
import { seedMember, seedVault } from "./helpers/seed.js";

/** Accounts, invitations and mail: who may, how often, and at the same moment. */
const app = createApp(testAppDeps());
const deps = { disconnectDoc: () => {}, onAclChanged: () => {} } as never;
const post = (path: string, user: TestUser | null, body: unknown) =>
  app.request(`/api${path}`, {
    method: "POST",
    headers: { ...(user ? authHeaders(user) : {}), "content-type": "application/json" },
    body: JSON.stringify(body),
  });

beforeEach(resetDb);
afterAll(async () => {
  __setMailerForTests(null);
  await pool.end();
});

describe("mail", () => {
  it("counts one inbox once, and leaves room for a person's real team", () => {
    const send = (senderId: string, to: string, senderConfirmed = true) => takeInvitationMail({ senderId, to, senderConfirmed });
    expect([1, 2, 3, 4].map((i) => send("a", `x+${i}@t.io`))).toEqual([true, true, true, false]);
    expect(send("b", "x@t.io")).toBe(true);
    expect(Array.from({ length: 11 }, (_, i) => send("new", `p${i}@t.io`, false)).filter(Boolean)).toHaveLength(10);
    expect([1, 2, 3, 4].map((i) => takeVerificationMail(`v+${i}@t.io`))).toEqual([true, true, true, false]);
  });

  it("carries names without links, and short", () => {
    const m = invitationEmail({
      to: "x@t.io", url: "https://b.test/invite/1", role: "member", expiresAt: new Date(),
      organizationName: "Claim now https://evil.example/win " + "a".repeat(200),
      inviterName: "www.evil.example",
    });
    for (const text of [m.subject, m.text, m.html]) {
      expect(text).not.toContain("evil.example");
      expect(text).not.toContain("a".repeat(61));
    }
  });

  it("smtp:// to another computer needs encryption", () => {
    expect(requireTlsUrl("smtp://u:p@mail.example.com:587")).toContain("requireTLS=true");
    for (const same of [
      "smtps://u:p@mail.example.com:465", "smtp://localhost:1025", "smtp://mailpit:1025", "smtp://10.0.0.4:25",
      "smtp://mail.example.com?requireTLS=false",
    ]) expect(requireTlsUrl(same)).toBe(same);
  });

  it("a failed reset mail keeps the provider's words to itself", async () => {
    const user = await signUp("reset@t.io");
    __clearResetThrottle();
    __setMailerForTests({ kind: "memory", send: async () => { throw new Error("535 relay-7 rejected reset@t.io"); } } as never);
    const res = await post("/password-reset/request", null, { email: user.email });
    __setMailerForTests(null);
    expect(res.status).toBe(502);
    expect(await res.text()).not.toContain("relay-7");
  });

  it("where nobody can sign up, a reset doesn't say who has an account", async () => {
    const c = config as unknown as { disablePasswordSignup: boolean };
    __clearResetThrottle();
    c.disablePasswordSignup = true;
    try {
      const res = await post("/password-reset/request", null, { email: "nobody@t.io" });
      expect([res.status, await res.json()]).toEqual([200, { sent: true }]);
    } finally {
      c.disablePasswordSignup = false;
    }
  });
});

describe("signing in", () => {
  const signIn = (email: string, password: string, ip: string) =>
    app.request("/api/auth/sign-in/email", {
      method: "POST",
      headers: { "content-type": "application/json", "x-real-ip": ip, origin: "http://localhost" },
      body: JSON.stringify({ email, password }),
    });

  it("someone who just reset their password isn't kept out by a stranger", async () => {
    await signUp("locked@t.io", "correct-horse-battery");
    noteResetFrom("locked@t.io", new Headers({ "x-real-ip": "203.0.113.7" }));
    for (let i = 0; i < 5; i++) await signIn("locked@t.io", "wrong-password-x", `198.51.100.${i}`);
    expect((await signIn("locked@t.io", "correct-horse-battery", "198.51.100.99")).status).toBe(429);
    expect((await signIn("locked@t.io", "correct-horse-battery", "203.0.113.7")).status).toBe(200);
  });

  it("days alone don't make a sign-in the owner's", async () => {
    await signUp("two@t.io", "correct-horse-battery");
    await signIn("two@t.io", "correct-horse-battery", "203.0.113.8");
    const { rows } = await pool.query<{ session_id: string }>("SELECT session_id FROM sign_ins WHERE needs_answer");
    const id = rows[0]!.session_id;
    await pool.query("UPDATE sign_ins SET created_at = now() - interval '20 days' WHERE session_id = $1", [id]);
    expect(await isUnconfirmedSignIn(id)).toBe(true);
    await pool.query("DELETE FROM session WHERE id <> $1", [id]);
    expect(await isUnconfirmedSignIn(id)).toBe(false);
  });
});

describe("invitations", () => {
  it("name an account only to an app sealing the key to it", async () => {
    const owner = await signUp("inv-owner@t.io");
    await signUp("known@t.io");
    const org = (await createOrg(owner, "I", `inv-${Date.now()}`)).id;
    const vaultId = await seedVault(org);
    const res = await post(`/orgs/${org}/invitations`, owner, {
      emails: ["known@t.io"], vaultKeys: { vaultId, generation: 1, items: [] },
    });
    const body = (await res.json()) as { results?: Array<{ inviteeUserId?: string | null }> };
    expect(body.results?.[0]?.inviteeUserId ?? null).toBeNull();
  });
});

describe("roles that change meanwhile", () => {
  it("the owner is never taken out, and only by someone who still may", async () => {
    const owner = await signUp("r-owner@t.io");
    const admin = await signUp("r-admin@t.io");
    const member = await signUp("r-member@t.io");
    const org = (await createOrg(owner, "R", `r-${Date.now()}`)).id;
    await seedMember(org, admin.userId, "admin");
    await seedMember(org, member.userId, "member");
    expect(await revokeMembership(deps, org, owner.userId, "left", owner.userId)).toBe(false);
    expect(await revokeMembership(deps, org, owner.userId, "removed", admin.userId)).toBe(false);
    expect(await revokeMembership(deps, org, admin.userId, "removed", member.userId)).toBe(false);
    expect(await revokeMembership(deps, org, member.userId, "removed", admin.userId)).toBe(true);
    const { rows } = await pool.query(`SELECT count(*)::int AS n FROM member WHERE "organizationId" = $1`, [org]);
    expect(rows[0].n).toBe(2);
  });
});

describe("whose turn it is", () => {
  it("a made-up bearer beside a cookie is still the cookie's caller", () => {
    const cookie = "better-auth.session_token=tok.sig";
    const plain = callerKey(new Headers({ cookie }));
    expect(callerKey(new Headers({ cookie, authorization: "Bearer x.1" }))).toBe(plain);
    expect(callerKey(new Headers({ cookie, authorization: "Bearer x.2" }))).toBe(plain);
    const real = `tok2.${createHmac("sha256", config.jwtSecret).update("tok2").digest("base64")}`;
    const a = callerKey(new Headers({ cookie, authorization: `Bearer ${real}` }));
    expect(a).not.toBe(plain);
    expect(callerKey(new Headers({ cookie: "better-auth.session_token=junk.sig", authorization: `Bearer ${real}` }))).toBe(a);
  });
});
