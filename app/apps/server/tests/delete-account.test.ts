// Delete my account (#453).
import { storedSessionToken } from "../src/auth/session-store.js";
import { randomBytes } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { pool } from "../src/db/pool.js";
import { config } from "../src/config.js";
import { ensureAccountForOrg, ensureAccountForUser } from "../src/billing/accounts.js";
import { CLIENT_VERSION_HEADER, VAULT_KEYS_MIN_DESKTOP } from "../src/http/client-version.js";
import { recordingAppDeps } from "./helpers/app.js";
import { makeFakeProvider } from "./helpers/billing-provider.js";
import { resetDb } from "./helpers/db.js";
import { authHeaders, createOrg, signUp, type TestUser } from "./helpers/auth.js";
import { sealVault, seedMember, seedNote, seedVault } from "./helpers/seed.js";
import { removeUserRows, StillOwnerError } from "../src/members/delete-account.js";

/** Every (table.column) holding this id, over every text column. */
async function whereIs(id: string): Promise<string[]> {
  const { rows: cols } = await pool.query<{ t: string; c: string }>(
    `SELECT c.table_name AS t, c.column_name AS c FROM information_schema.columns c
       JOIN information_schema.tables x ON x.table_name = c.table_name AND x.table_schema = c.table_schema
      WHERE c.table_schema = 'public' AND x.table_type = 'BASE TABLE' AND c.data_type = 'text'`,
  );
  const hits: string[] = [];
  for (const { t, c } of cols) {
    const r = await pool.query(`SELECT 1 FROM "${t}" WHERE "${c}" = $1 LIMIT 1`, [id]);
    if (r.rowCount) hits.push(`${t}.${c}`);
  }
  return hits.sort();
}
/** Kept on purpose: history (who changed access, who sealed a key), and the deleted vault's subscription record. */
const KEPT = new Set(["access_audit.actor_user_id", "access_audit.target_user_id", "vault_key_wraps.sealed_by_user_id", "vault_key_wrap_history.sealed_by_user_id", "subscriptions.owner_user_id"]);

const fakeProvider = makeFakeProvider();
const app = createApp(recordingAppDeps({ billingProvider: fakeProvider }).deps);
const mutable = config as unknown as { billingModel: "vault" | "team" };
const originalModel = mutable.billingModel;
const PASSWORD = "password12345"; // helpers/auth signUp's default password

async function call(user: TestUser, method: string, path: string, body?: unknown) {
  const res = await app.request(`/api${path}`, {
    method,
    headers: { ...authHeaders(user), [CLIENT_VERSION_HEADER]: VAULT_KEYS_MIN_DESKTOP },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
}
const exists = async (sql: string, args: unknown[]) => ((await pool.query(sql, args)).rowCount ?? 0) > 0;

let me: TestUser;
let other: TestUser;
let mine: string; // a vault only I use
let theirs: string; // other's vault, I'm a member
let myNoteInTheirs: string;

beforeEach(async () => {
  await resetDb();
  fakeProvider.reset();
  const tag = randomBytes(3).toString("hex");
  me = await signUp(`me-${tag}@delete.test`);
  other = await signUp(`other-${tag}@delete.test`);
  mine = (await createOrg(me, "Mine", `mine-${tag}`)).id;
  await seedVault(mine);
  theirs = (await createOrg(other, "Theirs", `theirs-${tag}`)).id;
  const v = await seedVault(theirs);
  await sealVault(theirs);
  await seedMember(theirs, me.userId, "member");
  myNoteInTheirs = await seedNote(v, null, "mine.md", me.userId);
});
afterAll(async () => {
  mutable.billingModel = originalModel;
  await pool.end();
});

describe("what deleting would do", () => {
  it("names vaults that block it, vaults that go, and vaults left", async () => {
    const p = await call(me, "GET", "/me/delete-account");
    expect(p.status).toBe(200);
    expect(p.body.hasPassword).toBe(true);
    expect(p.body.ownedShared).toEqual([]);
    expect(p.body.ownedAlone.map((v: any) => v.orgId)).toEqual([mine]);
    expect(p.body.memberOf.map((v: any) => v.orgId)).toEqual([theirs]);
    const q = await call(other, "GET", "/me/delete-account");
    expect(q.body.ownedShared.map((v: any) => [v.orgId, v.people])).toEqual([[theirs, 1]]);
  });
});

describe("refusals change nothing", () => {
  it("wrong email, missing or wrong password", async () => {
    expect((await call(me, "POST", "/me/delete-account", { email: "nope@x.test", password: PASSWORD })).body.error).toBe("email_mismatch");
    expect((await call(me, "POST", "/me/delete-account", { email: me.email })).body.error).toBe("password_required");
    const wrong = await call(me, "POST", "/me/delete-account", { email: me.email, password: "wrong-password" });
    expect(wrong.status).toBe(401);
    expect(wrong.body.error).toBe("wrong_password");
    expect(await exists(`SELECT 1 FROM "user" WHERE id = $1`, [me.userId])).toBe(true);
    expect(await exists("SELECT 1 FROM organization WHERE id = $1", [mine])).toBe(true);
  });

  it("an owner of a vault other people use must give it away or delete it first", async () => {
    const res = await call(other, "POST", "/me/delete-account", { email: other.email, password: PASSWORD });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe("owns_shared_vaults");
    expect(res.body.vaults.map((v: any) => v.orgId)).toEqual([theirs]);
    expect(await exists(`SELECT 1 FROM "user" WHERE id = $1`, [other.userId])).toBe(true);
    expect(await exists(`SELECT 1 FROM member WHERE "organizationId" = $1 AND "userId" = $2`, [theirs, me.userId])).toBe(true);
  });

  it("an agent is not a person: a vault with only an agent is still used alone", async () => {
    const agent = await call(me, "POST", `/orgs/${mine}/agents`, { name: "Helper" });
    expect(agent.status).toBe(201);
    const p = await call(me, "GET", "/me/delete-account");
    expect(p.body.ownedAlone.map((v: any) => v.orgId)).toEqual([mine]);
  });
});

describe("deleting", () => {
  it("deletes my own vault, leaves the others, signs me out everywhere, keeps the team's notes", async () => {
    await pool.query(
      `INSERT INTO shares (id, org_id, resource_type, resource_id, principal_type, principal_id, permission)
       VALUES ('s-del-1', $1, 'vault', $1, 'user', $2, 'edit')`,
      [theirs, me.userId],
    );
    const res = await call(me, "POST", "/me/delete-account", { email: me.email.toUpperCase(), password: PASSWORD });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ deleted: true, vaultsDeleted: 1, vaultsLeft: 1 });
    expect(await exists(`SELECT 1 FROM "user" WHERE id = $1`, [me.userId])).toBe(false);
    expect(await exists(`SELECT 1 FROM session WHERE "userId" = $1`, [me.userId])).toBe(false);
    expect((await call(me, "GET", "/me/delete-account")).status).toBe(401);
    expect(await exists("SELECT 1 FROM organization WHERE id = $1", [mine])).toBe(false);
    // Their vault and my note in it stay, with no author.
    expect(await exists("SELECT 1 FROM organization WHERE id = $1", [theirs])).toBe(true);
    const note = await pool.query<{ created_by: string | null; deleted_at: Date | null }>(
      "SELECT created_by, deleted_at FROM notes WHERE id = $1",
      [myNoteInTheirs],
    );
    expect(note.rows[0]).toEqual({ created_by: null, deleted_at: null });
    expect(await exists(`SELECT 1 FROM shares WHERE principal_type = 'user' AND principal_id = $1`, [me.userId])).toBe(false);
  });

  it("leaves nothing that names them, beyond history kept on purpose", async () => {
    // Rows that name a person without a foreign key, seeded so their clean-up runs.
    await pool.query(
      `INSERT INTO shares (id, org_id, resource_type, resource_id, principal_type, principal_id, permission)
       VALUES ('s-sweep-1', $1, 'vault', $1, 'user', $2, 'edit')`,
      [theirs, me.userId],
    );
    await pool.query(`INSERT INTO shrink_brake_events (id, vault_id, user_id, note_count) VALUES ('sb-1', 'v', $1, 1)`, [me.userId]).catch(() => undefined);
    await pool.query(`INSERT INTO signin_throttle (email, failures) VALUES (lower($1), 1)`, [me.email]).catch(() => undefined);
    // The unlock count and a known computer's count name them too.
    await pool.query(`INSERT INTO signin_throttle (email, failures) VALUES (lower($1), 1)`, [`unlock:${me.userId}`]);
    await pool.query(`INSERT INTO signin_throttle (email, failures) VALUES ('known:abcdefghijklmnop:' || lower($1), 1)`, [me.email]);
    // Someone else's known-computer count whose address merely ends the same way stays.
    await pool.query(`INSERT INTO signin_throttle (email, failures) VALUES ('known:abcdefghijklmnop:x' || lower($1), 1)`, [me.email]);
    const res = await call(me, "POST", "/me/delete-account", { email: me.email, password: PASSWORD });
    expect(res.status).toBe(200);
    const left = (await whereIs(me.userId)).filter((h) => !KEPT.has(h));
    expect(left).toEqual([]);
    expect(await exists("SELECT 1 FROM signin_throttle WHERE email = lower($1)", [me.email])).toBe(false);
    expect(await exists("SELECT 1 FROM signin_throttle WHERE email LIKE '%' || lower($1)", [me.email])).toBe(true);
    expect(await exists("SELECT 1 FROM signin_throttle WHERE email = 'known:abcdefghijklmnop:' || lower($1)", [me.email])).toBe(false);
  });

  it("a new sign-in nobody has confirmed can't delete the account", async () => {
    const res0 = await app.request("/api/auth/sign-in/email", {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": "Mozilla/5.0 (Windows NT 10.0) Baalda", origin: "http://localhost:3010" },
      body: JSON.stringify({ email: me.email, password: PASSWORD }),
    });
    const token = res0.headers.get("set-auth-token") ?? ((await res0.clone().json()) as { token?: string }).token ?? "";
    const second = { ...me, token } as TestUser;
    await pool.query(`UPDATE sign_ins SET needs_answer = true, answered_at = NULL WHERE session_id = (SELECT id FROM session WHERE token = $1)`, [storedSessionToken(token)]);
    const res = await call(second, "POST", "/me/delete-account", { email: me.email, password: PASSWORD });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("sign_in_not_confirmed");
    expect(await exists(`SELECT 1 FROM "user" WHERE id = $1`, [me.userId])).toBe(true);
    // The older computer can.
    expect((await call(me, "POST", "/me/delete-account", { email: me.email, password: PASSWORD })).status).toBe(200);
  });

  it("refuses at the last step if they own a vault again (an offer accepted meanwhile)", async () => {
    await expect(removeUserRows(other.userId, other.email, [])).rejects.toBeInstanceOf(StillOwnerError);
    expect(await exists(`SELECT 1 FROM "user" WHERE id = $1`, [other.userId])).toBe(true);
  });

  it("a password-less account confirms with its email alone", async () => {
    await pool.query(`DELETE FROM account WHERE "userId" = $1 AND "providerId" = 'credential'`, [me.userId]);
    expect((await call(me, "GET", "/me/delete-account")).body.hasPassword).toBe(false);
    const res = await call(me, "POST", "/me/delete-account", { email: me.email });
    expect(res.status).toBe(200);
  });
});

describe("with a paid plan (managed service, Team model)", () => {
  beforeEach(async () => {
    process.env.POLAR_ACCESS_TOKEN = "test-polar-access-token";
    process.env.BAALDA_DEPLOYMENT = "cloud";
    mutable.billingModel = "team";
    await ensureAccountForOrg(pool, mine);
    const account = await ensureAccountForUser(pool, me.userId);
    await pool.query(
      `INSERT INTO subscriptions (organization_id, billing_account_id, provider, provider_customer_id,
         provider_subscription_id, plan, status, current_period_end, cancel_at_period_end, interval, amount, currency)
       VALUES (NULL, $1, 'polar', 'cus_test', 'sub_del_1', 'pro', 'active', $2, false, 'month', 1000, 'usd')`,
      [account, new Date(Date.now() + 30 * 86400_000)],
    );
  });
  afterEach(() => {
    delete process.env.POLAR_ACCESS_TOKEN;
    delete process.env.BAALDA_DEPLOYMENT;
    mutable.billingModel = originalModel;
  });

  it("stops the plan at the end of its period, and keeps the account record without an owner", async () => {
    const account = await ensureAccountForUser(pool, me.userId);
    expect((await call(me, "GET", "/me/delete-account")).body.plan).not.toBeNull();
    const res = await call(me, "POST", "/me/delete-account", { email: me.email, password: PASSWORD });
    expect(res.status).toBe(200);
    expect(fakeProvider.canceled).toEqual([{ id: "sub_del_1", mode: "period_end" }]);
    const row = await pool.query<{ owner_user_id: string | null }>("SELECT owner_user_id FROM billing_accounts WHERE id = $1", [account]);
    expect(row.rows[0]).toEqual({ owner_user_id: null });
  });

  it("deletes nothing when the plan can't be stopped", async () => {
    fakeProvider.failCancel = new Error("provider is down");
    const res = await call(me, "POST", "/me/delete-account", { email: me.email, password: PASSWORD });
    expect(res.status).toBe(502);
    expect(res.body.error).toBe("subscription_cancel_failed");
    expect(await exists(`SELECT 1 FROM "user" WHERE id = $1`, [me.userId])).toBe(true);
    expect(await exists("SELECT 1 FROM organization WHERE id = $1", [mine])).toBe(true);
    expect(await exists(`SELECT 1 FROM member WHERE "organizationId" = $1 AND "userId" = $2`, [theirs, me.userId])).toBe(true);
  });
});
