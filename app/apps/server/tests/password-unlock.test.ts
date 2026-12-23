// SPDX-License-Identifier: Apache-2.0
//
// Seamless keys F: the password unlocks the account key. Peppered login
// hashes (`p1$`), in-place rehash after sign-in, `POST /me/keys/unlock`
// sharing the sign-in throttle, and `PUT /me/keys/password-wrap`.
import { clearPasswordWrap } from "../src/auth/login-pepper.js";
import { createHmac, hkdfSync, randomBytes } from "node:crypto";
import { hash as argonHash, Algorithm } from "@node-rs/argon2";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/http/app.js";
import { pool } from "../src/db/pool.js";
import { memoryOutbox } from "../src/email/mailer.js";
import { __clearResetThrottle } from "../src/http/routes/password-reset.js";
import { MAX_FAILURES } from "../src/auth/signin-throttle.js";
import { testAppDeps } from "./helpers/app.js";
import { resetDb } from "./helpers/db.js";
import { authHeaders, signIn, signUp, type TestUser } from "./helpers/auth.js";

const app = createApp(testAppDeps());
const PEPPER = randomBytes(32);
const b64 = (b: Buffer) => b.toString("base64");

function call(user: TestUser | null, method: string, path: string, body?: unknown) {
  return app.request(path, {
    method,
    headers: { ...(user ? authHeaders(user) : {}), "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function storedHash(userId: string): Promise<string> {
  const { rows } = await pool.query<{ password: string }>(
    `SELECT password FROM account WHERE "userId" = $1 AND "providerId" = 'credential'`,
    [userId],
  );
  return rows[0].password;
}

function expectedUnlockKey(userId: string, password: string): string {
  const ikm = createHmac("sha256", PEPPER).update(password, "utf8").digest();
  return b64(Buffer.from(hkdfSync("sha256", ikm, Buffer.from(userId, "utf8"), "baalda-account-unlock-v1", 32)));
}

describe("password unlocks the account key (F)", () => {
  beforeEach(async () => {
    vi.stubEnv("BAALDA_VAULT_KEYS", "on");
    vi.stubEnv("ACCOUNT_KEY_PEPPER", b64(PEPPER));
    await resetDb();
    memoryOutbox.length = 0;
    __clearResetThrottle();
  });
  afterEach(() => vi.unstubAllEnvs());
  afterAll(async () => {
    await pool.end();
  });

  it("pepper unset: login hashing is plain argon2id and unlock / password-wrap answer 503", async () => {
    vi.stubEnv("ACCOUNT_KEY_PEPPER", "");
    const u = await signUp("plain@unlock.test", "password-plain-1");
    const h = await storedHash(u.userId);
    expect(h.startsWith("$argon2id$")).toBe(true);
    await signIn("plain@unlock.test", "password-plain-1");
    expect(await storedHash(u.userId)).toBe(h); // no rehash
    const res = await call(u, "POST", "/api/me/keys/unlock", { password: "password-plain-1" });
    expect(res.status).toBe(503);
    expect((await res.json()).code).toBe("password_unlock_off");
    expect((await call(u, "PUT", "/api/me/keys/password-wrap", { privWrapped: b64(randomBytes(80)) })).status).toBe(503);
  });

  it("sign-up and password reset store p1$ hashes that sign in", async () => {
    const u = await signUp("pep@unlock.test", "password-pep-1");
    expect((await storedHash(u.userId)).startsWith("p1$$argon2id$")).toBe(true);
    await signIn("pep@unlock.test", "password-pep-1");

    expect((await call(null, "POST", "/api/password-reset/request", { email: "pep@unlock.test" })).status).toBe(200);
    const mail = [...memoryOutbox].reverse().find((m) => m.to === "pep@unlock.test" && /reset/i.test(m.subject))!;
    const token = mail.text.match(/\/reset-password\?token=([A-Za-z0-9._-]+)/)![1];
    const before = await storedHash(u.userId);
    expect((await call(null, "POST", "/api/auth/reset-password", { newPassword: "password-pep-2", token })).status).toBe(200);
    const after = await storedHash(u.userId);
    expect(after).not.toBe(before);
    expect(after.startsWith("p1$")).toBe(true);
    await signIn("pep@unlock.test", "password-pep-2");

    // A p1$ hash never verifies without the pepper (fails closed, no crash).
    vi.stubEnv("ACCOUNT_KEY_PEPPER", "");
    await expect(signIn("pep@unlock.test", "password-pep-2")).rejects.toThrow();
  });

  it("an old unpeppered hash still signs in and is rehashed to p1$ after success; a failure never rehashes", async () => {
    const u = await signUp("old@unlock.test", "password-old-1");
    const legacy = await argonHash("password-old-1", { algorithm: Algorithm.Argon2id });
    await pool.query(`UPDATE account SET password = $2 WHERE "userId" = $1 AND "providerId" = 'credential'`, [
      u.userId,
      legacy,
    ]);
    const bad = await call(null, "POST", "/api/auth/sign-in/email", { email: "old@unlock.test", password: "nope-nope-1" });
    expect(bad.status).toBe(401);
    expect(await storedHash(u.userId)).toBe(legacy);
    const ok = await call(null, "POST", "/api/auth/sign-in/email", { email: "Old@Unlock.test", password: "password-old-1" });
    expect(ok.status).toBe(200);
    const upgraded = await storedHash(u.userId);
    expect(upgraded.startsWith("p1$")).toBe(true);
    await signIn("old@unlock.test", "password-old-1");
  });

  it("unlock: right password → the contract's unlockKey; wrong one counts in the sign-in throttle and locks", async () => {
    const u = await signUp("lock@unlock.test", "password-lock-1");
    const ok = await call(u, "POST", "/api/me/keys/unlock", { password: "password-lock-1" });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ unlockKey: expectedUnlockKey(u.userId, "password-lock-1") });

    for (let i = 0; i < MAX_FAILURES; i++) {
      const bad = await call(u, "POST", "/api/me/keys/unlock", { password: `wrong-${i}` });
      expect(bad.status).toBe(401);
      expect((await bad.json()).code).toBe("wrong_password");
    }
    const locked = await call(u, "POST", "/api/me/keys/unlock", { password: "password-lock-1" });
    expect(locked.status).toBe(429);
    expect(locked.headers.get("retry-after")).toBeTruthy();
    // The same lock applies to email sign-in (shared throttle).
    const signin = await call(null, "POST", "/api/auth/sign-in/email", { email: "lock@unlock.test", password: "password-lock-1" });
    expect(signin.status).toBe(429);
  });

  it("a password reset ends an unlock lock along with the old password", async () => {
    const u = await signUp("reset@unlock.test", "password-reset-1");
    for (let i = 0; i < MAX_FAILURES; i++) await call(u, "POST", "/api/me/keys/unlock", { password: `wrong-${i}` });
    expect((await call(u, "POST", "/api/me/keys/unlock", { password: "password-reset-1" })).status).toBe(429);
    await clearPasswordWrap(u.userId);
    expect((await call(u, "POST", "/api/me/keys/unlock", { password: "password-reset-1" })).status).toBe(200);
  });

  it("a stranger's wrong sign-ins never lock a signed-in person out of unlocking", async () => {
    const u = await signUp("calm@unlock.test", "password-calm-1");
    for (let i = 0; i < MAX_FAILURES; i++) {
      await call(null, "POST", "/api/auth/sign-in/email", { email: "calm@unlock.test", password: `wrong-${i}` });
    }
    const signin = await call(null, "POST", "/api/auth/sign-in/email", { email: "calm@unlock.test", password: "password-calm-1" });
    expect(signin.status).toBe(429);
    const ok = await call(u, "POST", "/api/me/keys/unlock", { password: "password-calm-1" });
    expect(ok.status).toBe(200);
  });


  it("50 simultaneous wrong unlocks get at most 5 password checks; the rest 429", async () => {
    const u = await signUp("burst@unlock.test", "password-burst-1");
    const statuses = await Promise.all(
      Array.from({ length: 50 }, (_, i) => call(u, "POST", "/api/me/keys/unlock", { password: `wrong-${i}` }).then((r) => r.status)),
    );
    expect(statuses.filter((s) => s === 401).length).toBeLessThanOrEqual(5);
    expect(statuses.filter((s) => s === 429).length).toBeGreaterThanOrEqual(45);
  });
  it("unlock: Google-only account → 409 no_password; no session → 401", async () => {
    const u = await signUp("google@unlock.test", "password-g-1");
    await pool.query(`DELETE FROM account WHERE "userId" = $1 AND "providerId" = 'credential'`, [u.userId]);
    const res = await call(u, "POST", "/api/me/keys/unlock", { password: "password-g-1" });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("no_password");
    expect((await call(null, "POST", "/api/me/keys/unlock", { password: "x" })).status).toBe(401);
  });

  it("password-wrap: needs an account key; round-trips in GET /me/keys; cleared, not kept in history, on key replacement", async () => {
    const u = await signUp("wrap@unlock.test", "password-wrap-1");
    const wrap = b64(randomBytes(96));
    const none = await call(u, "PUT", "/api/me/keys/password-wrap", { privWrapped: wrap });
    expect(none.status).toBe(409);
    expect((await call(u, "PUT", "/api/me/keys", { publicKey: b64(randomBytes(32)) })).status).toBe(200);
    expect(await (await call(u, "GET", "/api/me/keys")).json()).toMatchObject({ privWrappedPassword: null });
    const stored = await call(u, "PUT", "/api/me/keys/password-wrap", { privWrapped: wrap });
    expect(stored.status).toBe(200);
    expect(await stored.json()).toEqual({ stored: true });
    expect(await (await call(u, "GET", "/api/me/keys")).json()).toMatchObject({ privWrappedPassword: wrap });

    // Lost every device: the account key is replaced. The old password wrap
    // is cleared on the live row and not kept in history (nothing reads it,
    // and it is one more thing to guess the password against).
    expect((await call(u, "PUT", "/api/me/keys", { publicKey: b64(randomBytes(32)) })).status).toBe(200);
    expect(await (await call(u, "GET", "/api/me/keys")).json()).toMatchObject({ privWrappedPassword: null });
    const { rows } = await pool.query("SELECT priv_wrapped_password FROM user_key_history WHERE user_id = $1", [u.userId]);
    expect(rows).toHaveLength(1);
    expect(rows[0].priv_wrapped_password).toBeNull();
  });

  it("version 2: a stretched key, the old one only while the stored wrap is old, and the wrap records its version", async () => {
    const u = await signUp("v2@unlock.test", "password-v2-1");
    expect((await call(u, "PUT", "/api/me/keys", { publicKey: b64(randomBytes(32)) })).status).toBe(200);
    const v1 = expectedUnlockKey(u.userId, "password-v2-1");
    const ask = async (kdf?: 2) =>
      (await (await call(u, "POST", "/api/me/keys/unlock", { password: "password-v2-1", ...(kdf ? { kdf } : {}) })).json()) as {
        unlockKey: string;
        legacyUnlockKey?: string;
        kdf?: number;
      };

    // A version 1 wrap: an older computer still gets the key it was made with;
    // a newer one gets the stretched key plus the old one to rewrite it.
    expect((await call(u, "PUT", "/api/me/keys/password-wrap", { privWrapped: b64(randomBytes(96)) })).status).toBe(200);
    expect((await ask()).unlockKey).toBe(v1);
    const fresh = await ask(2);
    expect(fresh.kdf).toBe(2);
    expect(fresh.legacyUnlockKey).toBe(v1);
    expect(fresh.unlockKey).not.toBe(v1);
    expect(Buffer.from(fresh.unlockKey, "base64")).toHaveLength(32);

    // Rewritten as version 2: the old key is never handed out again, to anyone.
    expect((await call(u, "PUT", "/api/me/keys/password-wrap", { privWrapped: b64(randomBytes(96)), kdf: 2 })).status).toBe(200);
    const after = await ask(2);
    expect(after.legacyUnlockKey).toBeUndefined();
    expect(after.unlockKey).toBe(fresh.unlockKey); // the same password, the same key
    expect((await ask()).unlockKey).toBe(fresh.unlockKey);
    const { rows } = await pool.query("SELECT password_wrap_kdf FROM user_keys WHERE user_id = $1", [u.userId]);
    expect(rows[0].password_wrap_kdf).toBe(2);
  });

  // The wrap sits under an unlock key derived from the password it was made
  // with. After ANY password change it can never open again, but a non-null
  // column tells the desktop's conversion rule "a lost laptop is recoverable
  // by password": a solo owner would convert on a dead wrap and lose the vault
  // with the laptop. Every password change clears it; the in-place p1$ rehash
  // (same password, same unlock key) never does.
  it("a password change or reset clears the now-dead password wrap; the p1$ rehash keeps it", async () => {
    const u = await signUp("stale@unlock.test", "password-stale-1");
    expect((await call(u, "PUT", "/api/me/keys", { publicKey: b64(randomBytes(32)) })).status).toBe(200);
    const wrap = b64(randomBytes(96));
    const wrapped = async () =>
      ((await (await call(u, "GET", "/api/me/keys")).json()) as { privWrappedPassword: string | null }).privWrappedPassword;

    // In-place rehash of an old unpeppered hash: same password, wrap kept.
    expect((await call(u, "PUT", "/api/me/keys/password-wrap", { privWrapped: wrap })).status).toBe(200);
    const legacy = await argonHash("password-stale-1", { algorithm: Algorithm.Argon2id });
    await pool.query(`UPDATE account SET password = $2 WHERE "userId" = $1 AND "providerId" = 'credential'`, [u.userId, legacy]);
    expect((await call(null, "POST", "/api/auth/sign-in/email", { email: "stale@unlock.test", password: "password-stale-1" })).status).toBe(200);
    expect((await storedHash(u.userId)).startsWith("p1$")).toBe(true);
    expect(await wrapped()).toBe(wrap);
    expect((await call(u, "POST", "/api/me/keys/unlock", { password: "password-stale-1" })).status).toBe(200);
    expect(await wrapped()).toBe(wrap);

    // Better Auth's change-password (session kept): cleared.
    const changed = await call(u, "POST", "/api/auth/change-password", {
      currentPassword: "password-stale-1",
      newPassword: "password-stale-2",
    });
    expect(changed.status).toBe(200);
    expect((await storedHash(u.userId)).startsWith("p1$")).toBe(true);
    expect(await wrapped()).toBeNull();
    // A refused change (wrong current password) clears nothing.
    expect((await call(u, "PUT", "/api/me/keys/password-wrap", { privWrapped: wrap })).status).toBe(200);
    const refused = await call(u, "POST", "/api/auth/change-password", {
      currentPassword: "not-the-password",
      newPassword: "password-stale-3",
    });
    expect(refused.ok).toBe(false);
    expect(await wrapped()).toBe(wrap);

    // Reset by email link (revokes sessions): cleared.
    expect((await call(null, "POST", "/api/password-reset/request", { email: "stale@unlock.test" })).status).toBe(200);
    const mail = [...memoryOutbox].reverse().find((m) => m.to === "stale@unlock.test" && /reset/i.test(m.subject))!;
    const token = mail.text.match(/\/reset-password\?token=([A-Za-z0-9._-]+)/)![1];
    expect((await call(null, "POST", "/api/auth/reset-password", { newPassword: "password-stale-4", token })).status).toBe(200);
    const { rows } = await pool.query("SELECT priv_wrapped_password, password_wrap_at FROM user_keys WHERE user_id = $1", [u.userId]);
    expect(rows[0]).toEqual({ priv_wrapped_password: null, password_wrap_at: null });
  });

  it("a Google-only account sets a Baalda password once: peppered, then unlock and email sign-in both work", async () => {
    const u = await signUp("google@unlock.test", "throwaway-pass-1");
    // Make it Google-only: no password login.
    await pool.query(`DELETE FROM account WHERE "userId" = $1 AND "providerId" = 'credential'`, [u.userId]);
    await pool.query(
      `INSERT INTO account (id, "accountId", "providerId", "userId", "createdAt", "updatedAt")
       VALUES ($1, $2, 'google', $3, now(), now())`,
      [`acc-${u.userId}`, `g-${u.userId}`, u.userId],
    );
    expect((await call(u, "POST", "/api/me/keys/unlock", { password: "x" })).status).toBe(409);

    expect((await call(u, "POST", "/api/me/password", { password: "short" })).status).toBe(400);
    const set = await call(u, "POST", "/api/me/password", { password: "my-new-baalda-pass-1" });
    expect(set.status).toBe(201);
    expect((await storedHash(u.userId)).startsWith("p1$")).toBe(true);
    // Only once: a second set is refused (changing it is the normal change-password flow).
    expect((await call(u, "POST", "/api/me/password", { password: "another-pass-2" })).status).toBe(409);
    expect((await call(null, "POST", "/api/me/password", { password: "another-pass-2" })).status).toBe(401);

    const unlock = await call(u, "POST", "/api/me/keys/unlock", { password: "my-new-baalda-pass-1" });
    expect(unlock.status).toBe(200);
    expect(((await unlock.json()) as { unlockKey: string }).unlockKey).toBe(expectedUnlockKey(u.userId, "my-new-baalda-pass-1"));
    expect((await signIn("google@unlock.test", "my-new-baalda-pass-1")).userId).toBe(u.userId);
  });
});
