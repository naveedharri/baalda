// Accepting a vault, removing a member and deleting an account can run at the
// same moment on different computers; none of them may leave a vault with no owner.

import { randomBytes } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { pool } from "../src/db/pool.js";
import { createDocWriter } from "../src/mcp/doc-writer.js";
import { acceptOffer } from "../src/members/vault-transfer.js";
import { clearOwnSettings } from "../src/http/routes/orgs.js";
import { CLIENT_VERSION_HEADER, VAULT_KEYS_MIN_DESKTOP } from "../src/http/client-version.js";
import { testAppDeps } from "./helpers/app.js";
import { removeUserRows } from "../src/members/delete-account.js";
import { resetDb } from "./helpers/db.js";
import { authHeaders, createOrg, signUp } from "./helpers/auth.js";
import { sealVault, seedMember, seedVault } from "./helpers/seed.js";
const server = { hocuspocus: { documents: new Map() } } as any;
const app = createApp(testAppDeps({ docWriter: createDocWriter(server) }));
async function call(user: any, method: string, path: string, body?: unknown) {
  const res = await app.request("/api" + path, { method, headers: { ...authHeaders(user), [CLIENT_VERSION_HEADER]: VAULT_KEYS_MIN_DESKTOP }, body: body === undefined ? undefined : JSON.stringify(body) });
  let b: any = null; try { b = await res.json(); } catch {}
  return { status: res.status, body: b };
}
const roles = async (org: string) => (await pool.query('SELECT "userId", role FROM member WHERE "organizationId" = $1', [org])).rows;
afterAll(async () => { await pool.end(); });
async function base() {
  await resetDb();
  const tag = randomBytes(3).toString("hex");
  const owner = await signUp("o-" + tag + "@p.test");
  const member = await signUp("m-" + tag + "@p.test");
  const org = (await createOrg(owner, "Team", "t-" + tag)).id;
  await seedMember(org, member.userId, "member");
  await seedVault(org); await sealVault(org);
  return { owner, member, org };
}
describe("ownership never lands on nobody", () => {
  it("accept racing the receiver's removal leaves the vault with an owner", async () => {
    const { owner, member, org } = await base();
    expect((await call(owner, "POST", "/orgs/" + org + "/transfer", { toUserId: member.userId })).status).toBe(200);
    const other = await pool.connect();
    await other.query("BEGIN");
    await other.query('DELETE FROM member WHERE "organizationId" = $1 AND "userId" = $2', [org, member.userId]);
    const p = acceptOffer({ orgId: org, userId: member.userId }, clearOwnSettings).then(() => "ok", (e) => "err:" + e.code);
    await new Promise((r) => setTimeout(r, 500));
    await other.query("COMMIT"); other.release();
    const out = await p; expect(out).toBe("err:no_offer");
    const rs = await roles(org);
    expect(rs.some((r: any) => r.role === "owner")).toBe(true);
  });
  it("receiver of a pending offer can delete their account", async () => {
    const { owner, member, org } = await base();
    expect((await call(owner, "POST", "/orgs/" + org + "/transfer", { toUserId: member.userId })).status).toBe(200);
    const r = await call(member, "POST", "/me/delete-account", { email: member.email, password: "password12345" });
    expect(r.status).toBe(200);
    expect((await pool.query("SELECT count(*)::int n FROM vault_transfers")).rows[0].n).toBe(0);
  });
  it("accept by a member while delete-account of the same user is in flight", async () => {
    const { owner, member, org } = await base();
    expect((await call(owner, "POST", "/orgs/" + org + "/transfer", { toUserId: member.userId })).status).toBe(200);
    const [a, d] = await Promise.all([
      call(member, "POST", "/orgs/" + org + "/transfer/accept"),
      call(member, "POST", "/me/delete-account", { email: member.email, password: "password12345" }),
    ]);
    const rs = await roles(org);
    expect(rs.some((r: any) => r.role === "owner")).toBe(true);
  });
});

describe("deleting an account while an accept lands", () => {
  it("removeUserRows racing an accept that makes them owner", async () => {
    await resetDb();
    const tag = randomBytes(3).toString("hex");
    const owner = await signUp("o-" + tag + "@p.test");
    const member = await signUp("m-" + tag + "@p.test");
    const org = (await createOrg(owner, "Team", "t-" + tag)).id;
    await seedMember(org, member.userId, "member");
    const acc = await pool.connect();
    await acc.query("BEGIN");
    await acc.query('UPDATE member SET role = $3 WHERE "organizationId" = $1 AND "userId" = $2', [org, owner.userId, "admin"]);
    await acc.query('UPDATE member SET role = $3 WHERE "organizationId" = $1 AND "userId" = $2', [org, member.userId, "owner"]);
    const p = removeUserRows(member.userId, member.email, [org]).then(() => "deleted", (e) => "err:" + e.constructor.name);
    await new Promise((r) => setTimeout(r, 500));
    await acc.query("COMMIT"); acc.release();
    const out = await p;
    const rs = (await pool.query('SELECT role FROM member WHERE "organizationId" = $1', [org])).rows;
    expect(out).toBe("err:StillOwnerError"); expect(rs.some((r: any) => r.role === "owner")).toBe(true);
  });
});
