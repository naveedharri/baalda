import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { auth } from "../src/auth/auth.js";
import { createApp } from "../src/http/app.js";
import { testAppDeps } from "./helpers/app.js";
import { pool } from "../src/db/pool.js";
import { resetDb } from "./helpers/db.js";
import { authHeaders, bearerHeaders, createOrg, signUp, type TestUser, signUpConfirmed, confirmEmail } from "./helpers/auth.js";
import { __resetJoinCodeGuard, callerAddress, WRONG_PER_ACCOUNT } from "../src/members/join-code-guard.js";
import { __setMailerForTests, memoryOutbox } from "../src/email/mailer.js";
import { invitationRecipientThrottle, invitationSenderThrottle } from "../src/email/send-throttle.js";

/**
 * Invitations by email (issue #99): the invite email, the landing page it links
 * to, the preview/inbox endpoints the desktop uses, and parity between the two
 * ways into a vault — an invited person who arrives via the join code must end
 * up exactly where accepting the email would have put them.
 */
const app = createApp(testAppDeps());

async function invite(owner: TestUser, orgId: string, email: string, role: "member" | "admin" = "member") {
  return (await auth.api.createInvitation({
    headers: bearerHeaders(owner),
    body: { email, role, organizationId: orgId },
  })) as { id: string; email: string; role: string; expiresAt: string | Date };
}

/** What the desktop does right after invite-member: ask the server to email it. */
function send(user: TestUser, invitationId: string) {
  return app.request(`/api/invitations/${invitationId}/send`, {
    method: "POST",
    headers: authHeaders(user),
  });
}

async function joinCode(owner: TestUser): Promise<string> {
  const res = await app.request("/api/orgs/join-code", { headers: authHeaders(owner) });
  return ((await res.json()) as { code: string }).code;
}

function join(user: TestUser, code: string) {
  return app.request("/api/orgs/join", {
    method: "POST",
    headers: authHeaders(user),
    body: JSON.stringify({ code }),
  });
}

async function invitationRow(id: string) {
  const { rows } = await pool.query<{ status: string; role: string }>(
    `SELECT status, role FROM invitation WHERE id = $1`,
    [id],
  );
  return rows[0];
}

describe("invitation emails + landing page", () => {
  beforeEach(async () => {
    await resetDb();
    memoryOutbox.length = 0;
    invitationRecipientThrottle.clear();
    invitationSenderThrottle.clear();
  });
  afterAll(async () => {
    await pool.end();
  });

  it("the invite-many route keeps to the same mail limits", async () => {
    const owner = await signUp("owner@inv10.io");
    const org = await createOrg(owner, "Acme", "acme-inv10");
    const many = () =>
      app.request(`/api/orgs/${org.id}/invitations`, {
        method: "POST",
        headers: authHeaders(owner),
        body: JSON.stringify({ emails: ["flood@inv10.io"] }),
      });
    for (let i = 0; i < 3; i++) {
      const res = await many();
      expect(((await res.json()) as { results: Array<{ emailed: boolean }> }).results[0]!.emailed).toBe(true);
    }
    const fourth = (await (await many()).json()) as { results: Array<{ emailed: boolean; invitationId?: string }> };
    expect(fourth.results[0]!.emailed).toBe(false);
    expect(fourth.results[0]!.invitationId).toBeTruthy();
    expect(memoryOutbox.filter((m) => m.to === "flood@inv10.io")).toHaveLength(3);
  });

  it("emails the invitee a link to /invite/:id that bounces into the app", async () => {
    const owner = await signUp("owner@inv.io", "password12345", "Olive Owner");
    const org = await createOrg(owner, "Acme Notes", "acme-inv1");
    const inv = await invite(owner, org.id, "Teammate@Inv.io", "admin");
    // Creating the row sends nothing by itself (the only mail so far is the
    // owner's own sign-up confirmation); the explicit send reports.
    expect(memoryOutbox.filter((m) => m.to === "teammate@inv.io")).toHaveLength(0);
    const sent = await send(owner, inv.id);
    expect(sent.status).toBe(200);
    expect(await sent.json()).toEqual({ sent: true });

    const mail = memoryOutbox.find((m) => m.to === "teammate@inv.io");
    expect(mail).toBeDefined();
    expect(mail!.subject).toContain("Olive Owner");
    expect(mail!.subject).toContain("Acme Notes");
    expect(mail!.text).toContain(`/invite/${inv.id}`);
    expect(mail!.text).toContain("as an admin");

    const res = await app.request(`/invite/${inv.id}`, { headers: { host: "notes.example.com" } });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Acme Notes");
    expect(html).toContain("teammate@inv.io");
    expect(html).toContain(
      `baalda://invite/${inv.id}?server=${encodeURIComponent("http://notes.example.com")}`,
    );
  });

  it("landing page explains a used, withdrawn or expired invitation instead of deep-linking", async () => {
    const owner = await signUp("owner@inv2.io");
    const org = await createOrg(owner, "Acme", "acme-inv2");

    const used = await invite(owner, org.id, "a@inv2.io");
    await pool.query(`UPDATE invitation SET status = 'accepted' WHERE id = $1`, [used.id]);
    const r1 = await app.request(`/invite/${used.id}`);
    expect(r1.status).toBe(410);
    expect(await r1.text()).toContain("already accepted");

    const expired = await invite(owner, org.id, "b@inv2.io");
    await pool.query(`UPDATE invitation SET "expiresAt" = now() - interval '1 hour' WHERE id = $1`, [expired.id]);
    const r2 = await app.request(`/invite/${expired.id}`);
    expect(r2.status).toBe(410);
    const expiredHtml = await r2.text();
    expect(expiredHtml).toContain("expired");
    expect(expiredHtml).not.toContain("baalda://");

    expect((await app.request("/invite/does-not-exist")).status).toBe(404);
    expect((await app.request("/invite/%3Cscript%3E")).status).toBe(400);
  });

  it("preview is public and reports the live state; inbox lists the session's pending invites", async () => {
    const owner = await signUp("owner@inv3.io", "password12345", "Olive");
    const org = await createOrg(owner, "Acme", "acme-inv3");
    const inv = await invite(owner, org.id, "tee@inv3.io");

    const preview = await app.request(`/api/invitations/${inv.id}/preview`);
    expect(preview.status).toBe(200);
    expect(await preview.json()).toMatchObject({
      id: inv.id,
      email: "tee@inv3.io",
      role: "member",
      status: "pending",
      organizationId: org.id,
      organizationName: "Acme",
      inviterName: "Olive",
    });
    expect((await app.request("/api/invitations/nope/preview")).status).toBe(404);

    // Anyone can sign up with any address: until it is confirmed the inbox is
    // empty, and the invitation reaches them only through the emailed link.
    const tee = await signUp("Tee@inv3.io");
    expect(await (await app.request("/api/invitations/mine", { headers: authHeaders(tee) })).json()).toEqual([]);
    await confirmEmail(tee);

    const mine = await app.request("/api/invitations/mine", { headers: authHeaders(tee) });
    expect(mine.status).toBe(200);
    const list = (await mine.json()) as Array<{ id: string; organizationName: string }>;
    expect(list.map((i) => i.id)).toEqual([inv.id]);
    expect(list[0].organizationName).toBe("Acme");

    // Someone else sees nothing; anonymous is refused.
    const other = await signUp("other@inv3.io");
    expect(await (await app.request("/api/invitations/mine", { headers: authHeaders(other) })).json()).toEqual([]);
    expect((await app.request("/api/invitations/mine")).status).toBe(401);
  });

  it("re-inviting a pending address replaces the invitation and re-sends", async () => {
    const owner = await signUp("owner@inv4.io");
    const org = await createOrg(owner, "Acme", "acme-inv4");
    const first = await invite(owner, org.id, "again@inv4.io");
    const second = await invite(owner, org.id, "again@inv4.io");
    expect(second.id).not.toBe(first.id);
    expect((await invitationRow(first.id)).status).toBe("canceled");
    expect((await invitationRow(second.id)).status).toBe("pending");
    // The replaced invitation can no longer be sent; the live one can.
    expect((await send(owner, first.id)).status).toBe(410);
    expect((await send(owner, second.id)).status).toBe(200);
    expect(memoryOutbox.filter((m) => m.to === "again@inv4.io")).toHaveLength(1);
  });

  it("one address gets a few invitation emails a day, however many invitations are made", async () => {
    const owner = await signUp("owner@inv9.io");
    const org = await createOrg(owner, "Acme", "acme-inv9");
    for (let i = 0; i < 3; i++) {
      const inv = await invite(owner, org.id, "flood@inv9.io");
      expect((await send(owner, inv.id)).status).toBe(200);
    }
    const inv = await invite(owner, org.id, "flood@inv9.io");
    const res = await send(owner, inv.id);
    expect(res.status).toBe(429);
    expect(await res.json()).toMatchObject({ error: "rate_limited" });
    expect(memoryOutbox.filter((m) => m.to === "flood@inv9.io")).toHaveLength(3);
    // Someone else is not held back by it.
    const other = await invite(owner, org.id, "other@inv9.io");
    expect((await send(owner, other.id)).status).toBe(200);
  });

  it("verification mail to one address stops after a few", async () => {
    await signUp("verify-me@inv9.io"); // the first, at sign-up
    for (let i = 0; i < 5; i++) {
      await app.request("/api/auth/send-verification-email", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "verify-me@inv9.io", callbackURL: "/email-verified" }),
      });
    }
    await new Promise((r) => setTimeout(r, 50)); // dispatchMail sends in the background
    expect(memoryOutbox.filter((m) => m.to === "verify-me@inv9.io").length).toBe(3);
  });

  it("send is owner/admin only and reports provider failures", async () => {
    const owner = await signUp("owner@inv8.io");
    const org = await createOrg(owner, "Acme", "acme-inv8");
    const inv = await invite(owner, org.id, "x@inv8.io");
    const stranger = await signUp("stranger@inv8.io");
    expect((await send(stranger, inv.id)).status).toBe(403);
    expect((await app.request(`/api/invitations/${inv.id}/send`, { method: "POST" })).status).toBe(401);
    expect((await send(owner, "does-not-exist")).status).toBe(404);

    __setMailerForTests({
      kind: "memory",
      async send() {
        throw new Error("connection refused");
      },
    });
    try {
      const res = await send(owner, inv.id);
      expect(res.status).toBe(502);
      const body = await res.json();
      expect(body).toMatchObject({ error: "send_failed" });
      expect(JSON.stringify(body)).not.toContain("connection refused");
    } finally {
      __setMailerForTests(null);
    }
  });

  it("join code consumes a pending invitation: same role, invitation marked accepted", async () => {
    const owner = await signUp("owner@inv5.io");
    const org = await createOrg(owner, "Acme", "acme-inv5");
    const inv = await invite(owner, org.id, "Ada@inv5.io", "admin");
    const code = await joinCode(owner);

    // Ada signs up with a differently-cased address and uses the code instead
    // of the email link.
    const ada = await signUpConfirmed("ada@INV5.io");
    const res = await join(ada, code);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ organizationId: org.id, alreadyMember: false, role: "admin" });

    const { rows } = await pool.query<{ role: string }>(
      `SELECT role FROM member WHERE "organizationId" = $1 AND "userId" = $2`,
      [org.id, ada.userId],
    );
    expect(rows[0].role).toBe("admin");
    expect((await invitationRow(inv.id)).status).toBe("accepted");

    // Nothing pending is left for her, and the admin's list agrees.
    const mine = await app.request("/api/invitations/mine", { headers: authHeaders(ada) });
    expect(await mine.json()).toEqual([]);
    const pending = (await auth.api.listInvitations({
      headers: bearerHeaders(owner),
      query: { organizationId: org.id },
    })) as Array<{ status: string }>;
    expect(pending.filter((i) => i.status === "pending")).toHaveLength(0);
  });

  it("an unconfirmed address that takes an invitee's name gets nothing of the invitation", async () => {
    const owner = await signUp("owner@inv7.io");
    const org = await createOrg(owner, "Acme", "acme-inv7");
    const inv = await invite(owner, org.id, "boss@inv7.io", "admin");
    const code = await joinCode(owner);

    // Someone who doesn't own boss@inv7.io signs up with it.
    const taker = await signUp("boss@inv7.io");
    expect(await (await app.request("/api/invitations/mine", { headers: authHeaders(taker) })).json()).toEqual([]);
    const res = await join(taker, code);
    expect(await res.json()).toMatchObject({ alreadyMember: false, role: "member" });
    expect((await invitationRow(inv.id)).status).toBe("pending");

    // Now a member: the vault's invitation list must not hand them the id.
    const listed = await app.request(`/api/auth/organization/list-invitations?organizationId=${org.id}`, { headers: authHeaders(taker) });
    expect(listed.status).toBe(403);
    expect(await listed.text()).not.toContain(inv.id);
    const full = await app.request(`/api/auth/organization/get-full-organization?organizationId=${org.id}`, { headers: authHeaders(taker) });
    const fullText = await full.text();
    expect(fullText).toContain(org.id);
    expect(fullText).not.toContain(inv.id);
    // The owner still sees it.
    const ownerList = await auth.api.listInvitations({ headers: bearerHeaders(owner), query: { organizationId: org.id } });
    expect(JSON.stringify(ownerList)).toContain(inv.id);
    // And with the id anyway, accepting it neither makes them admin nor
    // confirms an address they never proved.
    const accepted = await app.request("/api/auth/organization/accept-invitation", {
      method: "POST",
      headers: { ...authHeaders(taker), "content-type": "application/json" },
      body: JSON.stringify({ invitationId: inv.id }),
    });
    expect(accepted.status).toBe(400);
    const { rows } = await pool.query<{ role: string; v: boolean }>(
      `SELECT m.role, u."emailVerified" AS v FROM member m JOIN "user" u ON u.id = m."userId"
        WHERE m."organizationId" = $1 AND m."userId" = $2`,
      [org.id, taker.userId],
    );
    expect(rows[0]).toEqual({ role: "member", v: false });
  });

  it("accepting by the invite link leaves the address unconfirmed (anyone owning a vault holds its ids)", async () => {
    const owner = await signUp("owner@inv8.io");
    const org = await createOrg(owner, "Acme", "acme-inv8");
    const inv = await invite(owner, org.id, "new@inv8.io");
    const tee = await signUp("new@inv8.io");
    await auth.api.acceptInvitation({ headers: bearerHeaders(tee), body: { invitationId: inv.id } });
    const { rows } = await pool.query<{ v: boolean }>('SELECT "emailVerified" AS v FROM "user" WHERE id = $1', [tee.userId]);
    expect(rows[0].v).toBe(false);
    const { rows: m } = await pool.query('SELECT 1 FROM member WHERE "userId" = $1 AND "organizationId" = $2', [tee.userId, org.id]);
    expect(m).toHaveLength(1);
  });

  it("accepting an invitation to your own vault confirms nothing for other vaults' invitations", async () => {
    // Someone signs up with another person's address (unconfirmed), invites that
    // address to a vault they made themselves and accepts by id: the invitation
    // a real vault sent that address must still not reach them.
    const owner = await signUpConfirmed("owner@inv11.io");
    const realOrg = await createOrg(owner, "Real", "real-inv11");
    const realInv = await invite(owner, realOrg.id, "victim@inv11.io", "admin");
    const squatter = await signUp("victim@inv11.io");
    // A vault of their own, made with a second account they control.
    const helper = await signUpConfirmed("helper@inv11.io");
    const helperOrg = await createOrg(helper, "Helper", "helper-inv11");
    const helperInv = await invite(helper, helperOrg.id, "victim@inv11.io");
    await auth.api.acceptInvitation({ headers: bearerHeaders(squatter), body: { invitationId: helperInv.id } });
    const mine = (await (await app.request("/api/invitations/mine", { headers: authHeaders(squatter) })).json()) as Array<{ id: string }>;
    expect(mine.map((i) => i.id)).not.toContain(realInv.id);
    const res = await join(squatter, await joinCode(owner));
    expect(await res.json()).toMatchObject({ role: "member" });
  });

  it("a new join code stops the old one; members stay; only owners and admins may make one", async () => {
    __resetJoinCodeGuard();
    const owner = await signUp("owner@inv10.io");
    const org = await createOrg(owner, "Acme", "acme-inv10");
    const old = await joinCode(owner);
    const early = await signUp("early@inv10.io");
    expect((await join(early, old)).status).toBe(200);
    const rotate = (u: TestUser) => app.request(`/api/orgs/${org.id}/join-code/rotate`, { method: "POST", headers: authHeaders(u) });
    expect((await rotate(early)).status).toBe(403);
    const outsider = await signUp("out@inv10.io");
    expect((await rotate(outsider)).status).toBe(404);
    const res = await rotate(owner);
    expect(res.status).toBe(200);
    const fresh = ((await res.json()) as { code: string }).code;
    expect(fresh).toMatch(/^[A-HJ-NP-Z2-9]{8}$/);
    expect(fresh).not.toBe(old);
    expect(await joinCode(owner)).toBe(fresh);
    const late = await signUp("late@inv10.io");
    expect((await join(late, old)).status).toBe(404);
    expect((await join(late, fresh)).status).toBe(200);
    const { rows } = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM member WHERE "organizationId" = $1 AND "userId" = $2`,
      [org.id, early.userId],
    );
    expect(rows[0].n).toBe(1);
    __resetJoinCodeGuard();
  });

  it("wrong codes are limited per account; a right code then waits too", async () => {
    __resetJoinCodeGuard();
    try {
      const owner = await signUp("owner@inv9.io");
      const org = await createOrg(owner, "Acme", "acme-inv9");
      const code = await joinCode(owner);
      const guesser = await signUp("guess@inv9.io");
      for (let i = 0; i < WRONG_PER_ACCOUNT; i++) expect((await join(guesser, "ZZZZZZZ" + (i % 10))).status).toBe(404);
      const blocked = await join(guesser, code);
      expect(blocked.status).toBe(429);
      expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThan(0);
      // Someone else is not held back by it.
      const other = await signUp("other@inv9.io");
      expect(await (await join(other, code)).json()).toMatchObject({ organizationId: org.id, alreadyMember: false });
    } finally {
      __resetJoinCodeGuard();
    }
  });

  it("guesses sent all at once are limited the same, and a right code is not counted", async () => {
    __resetJoinCodeGuard();
    try {
      const owner = await signUp("owner@inv10.io");
      await createOrg(owner, "Acme", "acme-inv10");
      const code = await joinCode(owner);
      const guesser = await signUp("guess@inv10.io");
      const statuses = await Promise.all(
        Array.from({ length: 30 }, (_, i) => join(guesser, "YYYYYY" + String(i).padStart(2, "0")).then((r) => r.status)),
      );
      expect(statuses.filter((s) => s === 404)).toHaveLength(WRONG_PER_ACCOUNT);
      expect(statuses.filter((s) => s === 429)).toHaveLength(30 - WRONG_PER_ACCOUNT);
      // Right codes take their count back: a member joining by code many times
      // (already a member) never runs into the limit.
      __resetJoinCodeGuard();
      const member = await signUp("member@inv10.io");
      for (let i = 0; i < WRONG_PER_ACCOUNT + 2; i++) expect((await join(member, code)).status).toBe(200);
    } finally {
      __resetJoinCodeGuard();
    }
  });

  it("the address used for limits is the one the nearest proxy added, not what the caller wrote", () => {
    expect(callerAddress(new Headers({ "x-forwarded-for": "6.6.6.6, 203.0.113.9" }))).toBe("203.0.113.9");
    expect(callerAddress(new Headers({ "x-real-ip": "198.51.100.4", "x-forwarded-for": "6.6.6.6" }))).toBe("198.51.100.4");
    expect(callerAddress(new Headers())).toBeNull();
  });

  it("a removed member cannot come back through an invitation still pending for them", async () => {
    const owner = await signUp("owner@inv11.io");
    const org = await createOrg(owner, "Acme", "acme-inv11");
    const inv = await invite(owner, org.id, "bob@inv11.io", "admin");
    const code = await joinCode(owner);
    const bob = await signUp("bob@inv11.io"); // address not confirmed: the invitation stays pending
    expect((await join(bob, code)).status).toBe(200);
    const removed = await app.request(`/api/orgs/${org.id}/members/${bob.userId}`, {
      method: "DELETE",
      headers: authHeaders(owner),
    });
    expect(removed.status).toBe(200);
    const back = await app.request("/api/auth/organization/accept-invitation", {
      method: "POST",
      headers: authHeaders(bob),
      body: JSON.stringify({ invitationId: inv.id }),
    });
    expect(back.status).not.toBe(200);
    const { rowCount } = await pool.query(
      `SELECT 1 FROM member WHERE "organizationId" = $1 AND "userId" = $2`,
      [org.id, bob.userId],
    );
    expect(rowCount).toBe(0);
  });

  it("join code without an invitation still yields a plain member", async () => {
    const owner = await signUp("owner@inv6.io");
    await createOrg(owner, "Acme", "acme-inv6");
    const code = await joinCode(owner);
    const walkIn = await signUp("walkin@inv6.io");
    const res = await join(walkIn, code);
    expect(await res.json()).toMatchObject({ alreadyMember: false, role: "member" });
  });

  it("accepting by email still works and lands the same way", async () => {
    const owner = await signUp("owner@inv7.io");
    const org = await createOrg(owner, "Acme", "acme-inv7");
    const inv = await invite(owner, org.id, "eve@inv7.io", "admin");
    const eve = await signUp("eve@inv7.io");
    const accepted = (await auth.api.acceptInvitation({
      headers: bearerHeaders(eve),
      body: { invitationId: inv.id },
    })) as { member?: { role: string } };
    expect(accepted.member?.role).toBe("admin");
    expect((await invitationRow(inv.id)).status).toBe("accepted");

    // The recipient check that the desktop maps to a friendly message.
    const inv2 = await invite(owner, org.id, "someone-else@inv7.io");
    const imposter = await signUp("imposter@inv7.io");
    await expect(
      auth.api.acceptInvitation({ headers: bearerHeaders(imposter), body: { invitationId: inv2.id } }),
    ).rejects.toMatchObject({ message: expect.stringMatching(/not the recipient/i) });
  });
});
