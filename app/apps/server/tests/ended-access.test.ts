// SPDX-License-Identifier: Apache-2.0
//
// What stops when someone's way in ends: a sign-in that wasn't the person's, a
// member taken out, an admin made a member, a vault that is gone.
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { createApp } from "../src/http/app.js";
import { pool } from "../src/db/pool.js";
import { __setMailerForTests } from "../src/email/mailer.js";
import { oauthStateBoundBefore } from "../src/auth/oauth-state-binding.js";
import { config } from "../src/config.js";
import { grantOrgs } from "../src/mcp/oauth-grant-keys.js";
import { verifyMcpToken } from "../src/mcp/tokens.js";
import { offerForVault } from "../src/members/vault-transfer.js";
import { testAppDeps } from "./helpers/app.js";
import { authHeaders, createOrg, signUp, type TestUser } from "./helpers/auth.js";
import { resetDb } from "./helpers/db.js";
import { seedMember, seedVault } from "./helpers/seed.js";

const app = createApp(testAppDeps());
const mails: Array<{ to: string; subject: string; text: string }> = [];
const flush = () => new Promise((r) => setTimeout(r, 60));

async function call(u: TestUser, method: string, path: string, body?: unknown) {
  const res = await app.request(`/api${path}`, {
    method,
    headers: { ...authHeaders(u), "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
}
async function signInAgain(email: string): Promise<TestUser> {
  const res = await app.request("/api/auth/sign-in/email", {
    method: "POST",
    headers: { "content-type": "application/json", origin: "http://localhost:3010" },
    body: JSON.stringify({ email, password: "password12345" }),
  });
  await flush();
  const me = await pool.query<{ id: string }>('SELECT id FROM "user" WHERE email = $1', [email]);
  return { token: res.headers.get("set-auth-token") ?? "", userId: me.rows[0]!.id, email } as TestUser;
}
const newest = async (u: TestUser) =>
  (await pool.query<{ id: string }>('SELECT id FROM session WHERE "userId" = $1 ORDER BY "createdAt" DESC LIMIT 1', [u.userId])).rows[0]!.id;
const live = async (token: string) => (await verifyMcpToken(token)) !== null;

let owner: TestUser;
let admin: TestUser;
let member: TestUser;
let org: string;

describe("what ends with someone's way in", () => {
  beforeEach(async () => {
    await resetDb();
    mails.length = 0;
    __setMailerForTests({ send: async (m: never) => void mails.push(m) } as never);
    const t = randomUUID().slice(0, 8);
    owner = await signUp(`o-${t}@ended.test`);
    admin = await signUp(`a-${t}@ended.test`);
    member = await signUp(`m-${t}@ended.test`);
    org = (await createOrg(owner, "Ended", `ended-${t}`)).id;
    await seedVault(org);
    await seedMember(org, admin.userId, "admin");
    await seedMember(org, member.userId, "member");
    await pool.query('UPDATE session SET "activeOrganizationId" = $1', [org]);
    await flush();
  });
  afterAll(async () => {
    __setMailerForTests(null);
    await pool.end();
  });

  it("signing out an unknown sign-in stops the tokens it made and the apps it connected, no others", async () => {
    const own = (await call(owner, "POST", "/mcp/tokens", { name: "mine" })).body.token as string;
    await pool.query(`INSERT INTO "oauthApplication" (id, name, "clientId", "redirectUrls", type) VALUES ('ap1','Old','c-old','x','web'), ('ap2','New','c-new','x','web')`);
    const connect = async (client: string) => {
      await pool.query("INSERT INTO mcp_oauth_vault (client_id, user_id, organization_id) VALUES ($1, $2, $3)", [client, owner.userId, org]);
      await pool.query(
        `INSERT INTO "oauthAccessToken" (id, "accessToken", "refreshToken", "accessTokenExpiresAt", "refreshTokenExpiresAt", "clientId", "userId", scopes)
         VALUES ($1, $1, $1 || 'r', now() + interval '1 hour', now() + interval '1 hour', $1, $2, '')`,
        [client, owner.userId],
      );
    };
    await connect("c-old");
    await pool.query("UPDATE mcp_oauth_vault SET updated_at = now() - interval '1 hour'");
    const stranger = await signInAgain(owner.email);
    const sid = await newest(owner);
    await pool.query('UPDATE session SET "activeOrganizationId" = $1', [org]);
    const theirs = (await call(stranger, "POST", "/mcp/tokens", { name: "x" })).body.token as string;
    await connect("c-new");
    expect([await live(own), await live(theirs)]).toEqual([true, true]);
    expect((await call(owner, "POST", `/me/computers/${sid}/answer`, { mine: false })).body).toEqual({ signedOut: true });
    expect([await live(own), await live(theirs)]).toEqual([true, false]);
    expect((await pool.query('SELECT id FROM "oauthAccessToken"')).rows).toEqual([{ id: "c-old" }]);
  });

  it("a confirmed computer signed out later leaves its tokens working", async () => {
    const second = await signInAgain(owner.email);
    const sid = await newest(owner);
    await pool.query('UPDATE session SET "activeOrganizationId" = $1', [org]);
    const token = (await call(second, "POST", "/mcp/tokens", { name: "x" })).body.token as string;
    await call(owner, "POST", `/me/computers/${sid}/answer`, { mine: true });
    await call(owner, "DELETE", `/me/computers/${sid}`);
    expect(await live(token)).toBe(true);
  });

  it("a new, unanswered sign-in can't add a password or give the vault away", async () => {
    const stranger = await signInAgain(owner.email);
    expect(await call(stranger, "POST", `/orgs/${org}/transfer`, { toUserId: member.userId })).toMatchObject({ status: 403, body: { code: "sign_in_not_confirmed" } });
    await pool.query("UPDATE account SET password = NULL WHERE \"userId\" = $1", [owner.userId]);
    expect(await call(stranger, "POST", "/me/password", { password: "another-password-1" })).toMatchObject({ status: 403, body: { code: "sign_in_not_confirmed" } });
    expect((await call(owner, "POST", "/me/password", { password: "another-password-1" })).status).toBe(201);
    expect((await call(owner, "POST", `/orgs/${org}/transfer`, { toUserId: member.userId })).status).toBe(200);
    await flush();
    const told = mails.filter((m) => m.to === owner.email).map((m) => m.subject).join("\n");
    expect(told).toContain("password was added");
    expect(told).toContain("You offered Ended");
  });

  it("an offer ends when the person leaves, and doesn't come back with them", async () => {
    await call(owner, "POST", `/orgs/${org}/transfer`, { toUserId: member.userId });
    expect((await call(owner, "DELETE", `/orgs/${org}/members/${member.userId}`)).status).toBe(200);
    await seedMember(org, member.userId, "member");
    expect(await offerForVault(org)).toBeNull();
    expect((await call(member, "POST", `/orgs/${org}/transfer/accept`)).status).not.toBe(200);
  });

  it("the join code changes when someone is taken out, not when they leave", async () => {
    await pool.query("INSERT INTO org_join_codes (organization_id, code) VALUES ($1, 'ABCD2345')", [org]);
    await call(admin, "POST", `/orgs/${org}/leave`);
    const code = async () => (await pool.query<{ code: string }>("SELECT code FROM org_join_codes WHERE organization_id = $1", [org])).rows[0]!.code;
    expect(await code()).toBe("ABCD2345");
    await call(owner, "DELETE", `/orgs/${org}/members/${member.userId}`);
    expect(await code()).not.toBe("ABCD2345");
    expect((await call(member, "POST", "/orgs/join", { code: "ABCD2345" })).status).toBe(404);
  });

  it.each(["removed", "demoted"])("an admin %s loses the agent tokens they had, and the owner hears which", async (how) => {
    const agent = (await call(owner, "POST", `/orgs/${org}/agents`, { name: "Helper" })).body.agent as { userId: string };
    const key = async (u: TestUser) => (await call(u, "POST", `/orgs/${org}/agents/${agent.userId}/keys`, { name: "k" })).body.token as string;
    const [byOwner, byAdmin] = [await key(owner), await key(admin)];
    expect([await live(byOwner), await live(byAdmin)]).toEqual([true, true]);
    if (how === "removed") await call(owner, "DELETE", `/orgs/${org}/members/${admin.userId}`);
    else await call(owner, "PATCH", `/orgs/${org}/members/${admin.userId}`, { role: "member" });
    expect([await live(byOwner), await live(byAdmin)]).toEqual([true, false]);
    await flush();
    expect(mails.find((m) => m.subject.includes("need a new token"))?.text).toContain("Helper");
  });

  it("an app connected to a deleted vault never moves to another one", async () => {
    const other = (await createOrg(owner, "Private", `p-${randomUUID().slice(0, 8)}`)).id;
    await pool.query(`INSERT INTO "oauthApplication" (id, name, "clientId", "redirectUrls", type) VALUES ('ap','App','c1','x','web')`);
    await pool.query("INSERT INTO mcp_oauth_vault (client_id, user_id, organization_id) VALUES ('c1', $1, $2)", [owner.userId, org]);
    await pool.query(
      `INSERT INTO "oauthAccessToken" (id, "accessToken", "refreshToken", "accessTokenExpiresAt", "refreshTokenExpiresAt", "clientId", "userId", scopes)
       VALUES ('t', 'a', 'r', now() + interval '1 hour', now() + interval '1 hour', 'c1', $1, '')`,
      [owner.userId],
    );
    await pool.query("DELETE FROM organization WHERE id = $1", [org]);
    expect(await grantOrgs("c1", owner.userId)).toEqual([other]);
    expect((await pool.query('SELECT 1 FROM "oauthAccessToken"')).rowCount).toBe(0);
  });
});

describe("a sign-in finished in another browser", () => {
  const finish = `${config.betterAuthUrl}/api/desktop-auth/finish`;
  const run = (callbackURL: string) =>
    oauthStateBoundBefore({
      path: "/callback/google",
      query: { state: "s" },
      getSignedCookie: async () => null,
      redirect: (url) => new Error(url),
      context: {
        secret: "x",
        createAuthCookie: (name) => ({ name }),
        internalAdapter: { findVerificationValue: async () => ({ value: JSON.stringify({ callbackURL }) }) },
      },
    });
  it("passes only for the page that hands over to the app on this computer", async () => {
    const to = encodeURIComponent("http://127.0.0.1:5000/cb");
    await expect(run(`${finish}?redirect=${to}`)).resolves.toBeUndefined();
    for (const bad of ["", "?redirect=https%3A%2F%2Fx.test", `?redirect=${to}&error=x`, `?redirect=${to}&redirect=${to}`]) {
      await expect(run(finish + bad), bad).rejects.toThrow("state_mismatch");
    }
  });
});
