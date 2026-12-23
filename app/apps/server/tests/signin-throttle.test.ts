import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { testAppDeps } from "./helpers/app.js";
import { pool } from "../src/db/pool.js";
import { resetDb } from "./helpers/db.js";
import { signUp } from "./helpers/auth.js";
import { clearThrottle, lockedForSeconds, recordFailure, withPasswordSlot } from "../src/auth/signin-throttle.js";

/** Issue #237: failed sign-ins are throttled per account, from any IP. */
const app = createApp(testAppDeps());

function attempt(email: string, password: string, ip: string, known?: string) {
  return app.request("/api/auth/sign-in/email", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-real-ip": ip,
      origin: "http://localhost",
      ...(known ? { "x-baalda-known-signin": known } : {}),
    },
    body: JSON.stringify({ email, password }),
  });
}

async function failN(email: string, n: number) {
  const statuses: number[] = [];
  for (let i = 0; i < n; i++) statuses.push((await attempt(email, "wrong-password-x", `10.0.0.${i + 1}`)).status);
  return statuses;
}

describe("sign-in throttle", () => {
  beforeEach(async () => {
    await resetDb();
  });
  afterAll(async () => {
    await pool.end();
  });

  it("locks the account after 5 failures; the 6th from a different IP gets 429 + Retry-After", async () => {
    await signUp("victim@example.com", "correct-horse-battery");
    expect(await failN("victim@example.com", 5)).toEqual([401, 401, 401, 401, 401]);

    // Even the RIGHT password from a fresh IP is refused while locked.
    const res = await attempt("Victim@Example.com", "correct-horse-battery", "192.168.99.99");
    expect(res.status).toBe(429);
    const retry = Number(res.headers.get("retry-after"));
    expect(retry).toBeGreaterThan(0);
    expect(retry).toBeLessThanOrEqual(60);
  });

  it("50 simultaneous wrong attempts get at most 5 password checks; the rest 429", async () => {
    await signUp("burst@example.com", "correct-horse-battery");
    const statuses = await Promise.all(
      Array.from({ length: 50 }, (_, i) => attempt(i % 2 ? "Burst@Example.com" : "burst@example.com", `wrong-${i}`, `10.1.0.${i + 1}`).then((r) => r.status)),
    );
    expect(statuses.filter((s) => s === 401).length).toBeLessThanOrEqual(5);
    expect(statuses.filter((s) => s === 429).length).toBeGreaterThanOrEqual(45);
    expect(statuses.every((s) => s === 401 || s === 429)).toBe(true);
  });

  it("a stranger's wrong guesses never lock out a computer that signed in before", async () => {
    await signUp("owner@known.test", "correct-horse-battery");
    const first = await attempt("owner@known.test", "correct-horse-battery", "10.1.1.1");
    expect(first.status).toBe(200);
    const token = first.headers.get("x-baalda-known-signin");
    expect(token).toBeTruthy();

    // Someone else locks the address…
    expect(await failN("owner@known.test", 5)).toEqual([401, 401, 401, 401, 401]);
    expect((await attempt("owner@known.test", "correct-horse-battery", "10.9.9.9")).status).toBe(429);
    // …but the owner's computer still signs in, and keeps its token.
    const again = await attempt("owner@known.test", "correct-horse-battery", "10.1.1.1", token!);
    expect(again.status).toBe(200);
    expect(again.headers.get("x-baalda-known-signin")).toBe(token);
    // The stranger stays locked out: the owner's success did not lift it.
    expect((await attempt("owner@known.test", "correct-horse-battery", "10.9.9.9")).status).toBe(429);
  });

  it("a known computer's own wrong guesses still stop at five; a forged or another address's token is a stranger", async () => {
    await signUp("own2@known.test", "correct-horse-battery");
    await signUp("other@known.test", "correct-horse-battery");
    const token = (await attempt("own2@known.test", "correct-horse-battery", "10.1.1.1")).headers.get("x-baalda-known-signin")!;
    const otherToken = (await attempt("other@known.test", "correct-horse-battery", "10.1.1.1")).headers.get("x-baalda-known-signin")!;
    for (let i = 0; i < 5; i++) expect((await attempt("own2@known.test", "nope-nope-nope", "10.1.1.1", token)).status).toBe(401);
    expect((await attempt("own2@known.test", "correct-horse-battery", "10.1.1.1", token)).status).toBe(429);
    // The shared bucket was untouched by those, so a fresh computer may still try.
    expect((await attempt("own2@known.test", "correct-horse-battery", "10.2.2.2")).status).toBe(200);
    // Another address's token, or a made-up one, counts as no token.
    await recordFailure("other@known.test");
    for (let i = 0; i < 4; i++) await recordFailure("other@known.test");
    expect((await attempt("other@known.test", "correct-horse-battery", "10.1.1.1", token)).status).toBe(429);
    expect((await attempt("other@known.test", "correct-horse-battery", "10.1.1.1", "AAAAAAAAAAAAAAAAAAAAAA.forged")).status).toBe(429);
    expect((await attempt("other@known.test", "correct-horse-battery", "10.1.1.1", otherToken)).status).toBe(200);
  });

  it("a password change ends every known-computer token made before it", async () => {
    await signUp("moved@known.test", "correct-horse-battery");
    const token = (await attempt("moved@known.test", "correct-horse-battery", "10.1.1.1")).headers.get("x-baalda-known-signin")!;
    expect(token).toBeTruthy();
    // The password changes (a reset): the stored hash moves.
    await pool.query(
      `UPDATE account SET password = password || 'x' WHERE "userId" = (SELECT id FROM "user" WHERE email = 'moved@known.test')`,
    );
    // Guesses with the old token now land in the shared count and lock it.
    for (let i = 0; i < 5; i++) expect((await attempt("moved@known.test", "nope-nope-nope", "10.1.1.1", token)).status).toBe(401);
    expect((await attempt("moved@known.test", "anything-at-all", "10.7.7.7")).status).toBe(429);
  });

  it("escalates the lockout 1 min → 5 min → 15 min", async () => {
    const email = "ladder@example.com";
    const expected = [60, 300, 900, 900];
    for (const cap of expected) {
      await failN(email, 5);
      const res = await attempt(email, "x-wrong-pass", "10.9.9.9");
      expect(res.status).toBe(429);
      const retry = Number(res.headers.get("retry-after"));
      expect(retry).toBeGreaterThan(cap - 5);
      expect(retry).toBeLessThanOrEqual(cap);
      // Expire the lock (but keep its lockout count) to try the next rung.
      await pool.query(`UPDATE signin_throttle SET locked_until = now() - interval '1 second'`);
    }
  });

  it("a successful sign-in resets the failure count", async () => {
    await signUp("reset@example.com", "correct-horse-battery");
    await failN("reset@example.com", 4);
    expect((await attempt("reset@example.com", "correct-horse-battery", "10.1.1.1")).status).toBe(200);
    // The count restarted: four more failures still do not lock.
    expect(await failN("reset@example.com", 4)).toEqual([401, 401, 401, 401]);
    expect((await attempt("reset@example.com", "correct-horse-battery", "10.1.1.2")).status).toBe(200);
  });

  it("clearing (password reset) lifts an active lockout", async () => {
    await signUp("forgot@example.com", "correct-horse-battery");
    await failN("forgot@example.com", 5);
    expect((await attempt("forgot@example.com", "correct-horse-battery", "10.2.2.2")).status).toBe(429);
    await clearThrottle("forgot@example.com");
    expect((await attempt("forgot@example.com", "correct-horse-battery", "10.2.2.3")).status).toBe(200);
  });

  it("an unknown email behaves identically to a real one", async () => {
    await signUp("real@example.com", "correct-horse-battery");
    const real = await failN("real@example.com", 5);
    const ghost = await failN("ghost@example.com", 5);
    expect(ghost).toEqual(real);

    const a = await attempt("real@example.com", "whatever-pass", "172.16.0.1");
    const b = await attempt("ghost@example.com", "whatever-pass", "172.16.0.2");
    expect(b.status).toBe(a.status);
    expect(a.status).toBe(429);
    expect(b.headers.get("retry-after")).toBe(a.headers.get("retry-after"));
    const ab = (await a.json()) as Record<string, unknown>;
    const bb = (await b.json()) as Record<string, unknown>;
    expect(bb).toEqual(ab);
  });
describe("the per-account password slot", () => {
  it("many sign-ins at once, for different addresses, never use up the database pool", async () => {
    // More checks in flight than the pool has connections. Each check reads the
    // lock, takes a while (the password hash) and records a failure, the way a
    // real one does. None may hold a connection while it waits on another.
    const n = pool.options.max + 15;
    const started = Date.now();
    const results = Promise.all(
      Array.from({ length: n }, (_, i) =>
        withPasswordSlot(`burst-${i}@example.com`, async () => {
          await lockedForSeconds(`burst-${i}@example.com`);
          await new Promise((r) => setTimeout(r, 300));
          await recordFailure(`burst-${i}@example.com`);
          return i;
        }),
      ),
    );
    // Other requests keep being served meanwhile.
    await new Promise((r) => setTimeout(r, 100));
    const t0 = Date.now();
    await pool.query("SELECT 1");
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(await results).toEqual(Array.from({ length: n }, (_, i) => i));
    expect(Date.now() - started).toBeLessThan(4000);
    const { rows } = await pool.query<{ n: string }>("SELECT count(*) AS n FROM signin_slots");
    expect(Number(rows[0].n)).toBe(0);
  });

  it("one account still runs one check at a time", async () => {
    let inside = 0;
    let most = 0;
    await Promise.all(
      Array.from({ length: 6 }, () =>
        withPasswordSlot("one@example.com", async () => {
          inside++;
          most = Math.max(most, inside);
          await new Promise((r) => setTimeout(r, 30));
          inside--;
        }),
      ),
    );
    expect(most).toBe(1);
  });

  it("a slot left behind by a crash frees itself once its lease ends", async () => {
    const { createHash } = await import("node:crypto");
    const key = createHash("sha256").update("signin:crashed@example.com").digest("hex");
    await pool.query(
      "INSERT INTO signin_slots (key, holder, until) VALUES ($1, 'gone', now() - interval '1 second')",
      [key],
    );
    expect(await withPasswordSlot("Crashed@Example.com", async () => "ran")).toBe("ran");
    // A live one is waited on, then answered busy.
    await pool.query(
      "INSERT INTO signin_slots (key, holder, until) VALUES ($1, 'live', now() + interval '1 minute')",
      [key],
    );
    expect(await withPasswordSlot("crashed@example.com", async () => "ran")).toBeNull();
    await pool.query("DELETE FROM signin_slots WHERE key = $1", [key]);
  }, 15000);
});

describe("every body format the sign-in route accepts is throttled", () => {
    const send = (contentType: string | null, body: string, ip = "10.9.0.1") =>
      app.request("/api/auth/sign-in/email", {
        method: "POST",
        headers: { ...(contentType ? { "content-type": contentType } : {}), "x-real-ip": ip, origin: "http://localhost" },
        body,
      });
    const form = (email: string, password: string) => new URLSearchParams({ email, password }).toString();

    it("form-encoded guesses count and are refused once locked", async () => {
      await signUp("formvictim@example.com", "correct-horse-battery");
      const statuses: number[] = [];
      for (let i = 0; i < 5; i++) {
        statuses.push((await send("application/x-www-form-urlencoded", form("formvictim@example.com", `wrong-${i}`), `10.9.1.${i}`)).status);
      }
      expect(statuses).toEqual([401, 401, 401, 401, 401]);
      const right = await send("application/x-www-form-urlencoded", form("FormVictim@Example.com", "correct-horse-battery"), "10.9.2.1");
      expect(right.status).toBe(429);
      expect(right.headers.get("set-auth-token")).toBeNull();
      // …and the JSON route sees the same lock.
      expect((await attempt("formvictim@example.com", "correct-horse-battery", "10.9.2.2")).status).toBe(429);
    });

    it("JSON and form failures add up to one lock", async () => {
      await signUp("mixed@example.com", "correct-horse-battery");
      await failN("mixed@example.com", 3);
      for (let i = 0; i < 2; i++) {
        expect((await send("application/x-www-form-urlencoded; charset=utf-8", form("mixed@example.com", "nope"))).status).toBe(401);
      }
      expect((await send("application/x-www-form-urlencoded", form("mixed@example.com", "correct-horse-battery"))).status).toBe(429);
    });

    it("a repeated form field is judged by the value the sign-in actually uses", async () => {
      await signUp("dupe@example.com", "correct-horse-battery");
      await failN("dupe@example.com", 5);
      const body = "email=decoy%40example.com&email=dupe%40example.com&password=correct-horse-battery";
      const res = await send("application/x-www-form-urlencoded", body);
      expect(res.status).toBe(429);
      expect(res.headers.get("set-auth-token")).toBeNull();
    });

    it("a locked account cannot sign in through any content type", async () => {
      await signUp("locked@example.com", "correct-horse-battery");
      await failN("locked@example.com", 5);
      const json = JSON.stringify({ email: "locked@example.com", password: "correct-horse-battery" });
      for (const [ct, body] of [
        ["application/json; charset=utf-8", json],
        ["application/vnd.api+json", json],
        ["APPLICATION/X-WWW-FORM-URLENCODED", form("locked@example.com", "correct-horse-battery")],
        ["text/plain", json],
        [null, json],
        ["multipart/form-data; boundary=x", "--x\r\nContent-Disposition: form-data; name=\"email\"\r\n\r\nlocked@example.com\r\n--x\r\nContent-Disposition: form-data; name=\"password\"\r\n\r\ncorrect-horse-battery\r\n--x--\r\n"],
      ] as const) {
        const res = await send(ct, body);
        expect(res.ok, `${ct}`).toBe(false);
        expect(res.headers.get("set-auth-token"), `${ct}`).toBeNull();
      }
    });

    it("the right password still signs in by form when not locked", async () => {
      await signUp("formok@example.com", "correct-horse-battery");
      const res = await send("application/x-www-form-urlencoded", form("formok@example.com", "correct-horse-battery"));
      expect(res.status).toBe(200);
      expect(res.headers.get("set-auth-token")).toBeTruthy();
    });
  });
});
