import { createHash, randomUUID } from "node:crypto";
import { pool } from "../db/pool.js";
import { addressGroup } from "../http/client-address.js";
import { callerAddress } from "../members/join-code-guard.js";
import { KNOWN_SIGNIN_HEADER, knownSigninId, mintKnownSignin } from "./known-signin.js";

/**
 * Per-account throttle for failed email/password sign-ins (issue #237).
 *
 * Counts failures per lowercased email in Postgres (`signin_throttle`, migration
 * 036), so it holds across restarts and instances and is independent of the
 * client IP. After `MAX_FAILURES` inside `WINDOW_MS` the account is locked for
 * the next step of `LOCKOUT_LADDER_MS`; a success or a password reset clears it.
 * Keyed by the string, not the user row: unknown addresses behave identically.
 *
 * A computer that signed in before carries a known-computer token
 * (`known-signin.ts`): its attempts count under their own key
 * ({@link knownBucket}), so wrong guesses from strangers never lock it out.
 */
export const MAX_FAILURES = 5;
export const WINDOW_MS = 15 * 60_000;
export const LOCKOUT_LADDER_MS = [60_000, 5 * 60_000, 15 * 60_000] as const;
/** A lockout this long in the past no longer escalates the next one. */
const LOCKOUT_MEMORY_MS = 24 * 60 * 60_000;

export function throttleKey(email: string): string {
  return email.trim().toLowerCase();
}

/** The bucket of one signed-in person's password unlocks (stored lowercased, like every key). */
export function unlockBucket(userId: string): string {
  return `unlock:${userId}`;
}

/** The throttle key of one known computer's attempts for this address. */
export function knownBucket(email: string, id: string): string {
  return `known:${id}:${throttleKey(email)}`;
}

/**
 * Where a reset for an address was just finished: sign-ins to it from there
 * count on their own for a while, like a known computer's, so a stranger's
 * wrong guesses can't keep out someone who just proved the address is theirs.
 */
const RESET_GRACE_MS = 60 * 60_000;
const resetsFrom = new Map<string, number>();
const resetKey = (email: string, address: string) => `${throttleKey(email)}\u0000${addressGroup(address)}`;

export function noteResetFrom(email: string, headers: Headers | undefined, now = Date.now()): void {
  const address = headers && callerAddress(headers);
  if (!address) return;
  for (const [k, until] of resetsFrom) if (until <= now) resetsFrom.delete(k);
  resetsFrom.set(resetKey(email, address), now + RESET_GRACE_MS);
}

function resetBucket(email: string, headers: Headers, now = Date.now()): string | null {
  const address = callerAddress(headers);
  if (!address || (resetsFrom.get(resetKey(email, address)) ?? 0) <= now) return null;
  return knownBucket(email, `reset-${createHash("sha256").update(addressGroup(address)).digest("hex").slice(0, 16)}`);
}

/** Seconds until the account may try again, or 0 when it is not locked. */
export async function lockedForSeconds(email: string): Promise<number> {
  const { rows } = await pool.query<{ ms: string | null }>(
    `SELECT EXTRACT(EPOCH FROM (locked_until - now())) * 1000 AS ms
       FROM signin_throttle WHERE email = $1 AND locked_until > now()`,
    [throttleKey(email)],
  );
  const ms = rows[0]?.ms ? Number(rows[0].ms) : 0;
  return ms > 0 ? Math.ceil(ms / 1000) : 0;
}

/** Record one failed attempt; returns the lockout length (s) it triggered, or 0. */
export async function recordFailure(email: string): Promise<number> {
  const key = throttleKey(email);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO signin_throttle (email) VALUES ($1) ON CONFLICT (email) DO NOTHING`,
      [key],
    );
    const { rows } = await client.query<{
      failures: number;
      lockouts: number;
      window_expired: boolean;
      lockout_forgotten: boolean;
    }>(
      `SELECT failures, lockouts,
              window_start < now() - make_interval(secs => $2::double precision / 1000) AS window_expired,
              (locked_until IS NOT NULL
                 AND locked_until < now() - make_interval(secs => $3::double precision / 1000))
                AS lockout_forgotten
         FROM signin_throttle WHERE email = $1 FOR UPDATE`,
      [key, WINDOW_MS, LOCKOUT_MEMORY_MS],
    );
    const row = rows[0]!;
    const lockouts = row.lockout_forgotten ? 0 : row.lockouts;
    const failures = row.window_expired ? 1 : row.failures + 1;
    let lockMs = 0;
    if (failures >= MAX_FAILURES) {
      lockMs = LOCKOUT_LADDER_MS[Math.min(lockouts, LOCKOUT_LADDER_MS.length - 1)]!;
      await client.query(
        `UPDATE signin_throttle
            SET failures = 0, window_start = now(), lockouts = $2,
                locked_until = now() + make_interval(secs => $3::double precision / 1000),
                updated_at = now()
          WHERE email = $1`,
        [key, lockouts + 1, lockMs],
      );
    } else {
      await client.query(
        `UPDATE signin_throttle
            SET failures = $2,
                window_start = CASE WHEN $3::boolean THEN now() ELSE window_start END,
                lockouts = $4, updated_at = now()
          WHERE email = $1`,
        [key, failures, row.window_expired, lockouts],
      );
    }
    await client.query("COMMIT");
    return Math.ceil(lockMs / 1000);
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Every count kept for one person: the address's own, each known computer's
 * for that address, and their unlock count (account deletion).
 */
export async function clearAccountThrottles(
  email: string,
  userId: string,
  db: Pick<typeof pool, "query"> = pool,
): Promise<void> {
  const key = throttleKey(email);
  await db.query(
    `DELETE FROM signin_throttle
      WHERE email = $1 OR email = $2
         OR (email LIKE 'known:%' AND right(email, length($1) + 1) = ':' || $1)`,
    [key, throttleKey(unlockBucket(userId))],
  );
}

/** Forget every failure and lockout for this account (success / password reset). */
export async function clearThrottle(email: string): Promise<void> {
  await pool.query(`DELETE FROM signin_throttle WHERE email = $1`, [throttleKey(email)]);
}

/** The 429 every locked attempt gets — the same body whether or not the account exists. */
export function throttledResponse(retryAfterSeconds: number): Response {
  return new Response(
    JSON.stringify({
      code: "TOO_MANY_ATTEMPTS",
      message: "Too many failed sign-in attempts. Try again later, or reset your password.",
      retryAfterSeconds,
    }),
    {
      status: 429,
      headers: { "content-type": "application/json", "retry-after": String(retryAfterSeconds) },
    },
  );
}

const JSON_TYPE = /^application\/([a-z0-9.+-]*\+)?json/i;

/**
 * The email Better Auth's sign-in will use. Its body parser (better-call
 * `getBody`) reads JSON for a JSON content type, else a form post, where the
 * last of a repeated field wins; this reads the same one, or null.
 */
async function signInEmailOf(req: Request): Promise<string | null> {
  const type = (req.headers.get("content-type") ?? "").toLowerCase();
  let value: unknown = null;
  try {
    if (JSON_TYPE.test(type)) {
      value = ((await req.clone().json()) as { email?: unknown } | null)?.email;
    } else if (type.includes("application/x-www-form-urlencoded")) {
      value = (await req.clone().formData()).getAll("email").at(-1);
    }
  } catch {
    return null;
  }
  return typeof value === "string" && value.trim() ? value : null;
}

/**
 * Wraps Better Auth's handler for `POST /api/auth/sign-in/email`: refuses a
 * locked account before any password check (from any IP), counts a 401 as a
 * failure, and clears the count on success. The attempt that trips the lock
 * still answers its own 401; the NEXT one gets the 429.
 */
export async function throttledSignIn(
  req: Request,
  handler: (req: Request) => Promise<Response>,
): Promise<Response> {
  const email = await signInEmailOf(req);
  // No email we can read means no throttle to apply: refuse rather than let
  // Better Auth read a body we could not (a form post once skipped the lock).
  if (!email) {
    return new Response(JSON.stringify({ code: "INVALID_EMAIL", message: "Sign in with an email and password" }), {
      status: 400,
      headers: { "content-type": "application/json" },
    });
  }

  // A known computer counts in its own bucket: a stranger's wrong guesses
  // locked the shared one, never this. Its success leaves the shared bucket
  // alone, so the stranger stays locked out.
  const known = await knownSigninId(email, req.headers.get(KNOWN_SIGNIN_HEADER));
  const bucket = known ? knownBucket(email, known) : (resetBucket(email, req.headers) ?? email);
  const out = await withPasswordSlot(bucket, async () => {
    const wait = await lockedForSeconds(bucket);
    if (wait > 0) return throttledResponse(wait);
    const res = await handler(req);
    if (res.status === 401) await recordFailure(bucket);
    else if (res.ok) await clearThrottle(bucket);
    return res;
  });
  if (!out) return throttledResponse(1);
  if (!out.ok) return out;
  // Right password: this computer is known from now on (the same token again;
  // a new one when the password hash moved, e.g. an old hash upgraded).
  const token = known ? (req.headers.get(KNOWN_SIGNIN_HEADER) as string) : await mintKnownSignin(email);
  if (!token) return out;
  const headers = new Headers(out.headers);
  headers.set(KNOWN_SIGNIN_HEADER, token);
  return new Response(out.body, { status: out.status, statusText: out.statusText, headers });
}

/** How long an attempt waits for the account's password slot before 429. */
export const PASSWORD_SLOT_WAIT_MS = 5_000;
const SLOT_POLL_MS = 20;
/** A slot left behind by a crash is free again after this long. */
export const PASSWORD_SLOT_LEASE_S = 30;

/**
 * Serialize check → password verify → failure record per account, across
 * instances: without it, N simultaneous wrong attempts all pass the lock check
 * before any failure is recorded (50 at once = 50 guesses instead of 5).
 *
 * The slot is a lease row (`signin_slots`, migration 106) taken and given back
 * with one short query each, so NO pool connection is held while `fn` runs.
 * An advisory lock did hold one, for the whole password hash, while `fn`
 * needed a second: ~30 sign-ins at once (any addresses) used up the pool and
 * every request on the server waited. Null when the slot stayed busy for
 * {@link PASSWORD_SLOT_WAIT_MS}.
 */
export async function withPasswordSlot<T>(email: string, fn: () => Promise<T>): Promise<T | null> {
  const key = createHash("sha256").update(`signin:${throttleKey(email)}`).digest("hex");
  const holder = randomUUID();
  const deadline = Date.now() + PASSWORD_SLOT_WAIT_MS;
  for (;;) {
    const { rowCount } = await pool.query(
      `INSERT INTO signin_slots (key, holder, until)
         VALUES ($1, $2, now() + make_interval(secs => $3))
       ON CONFLICT (key) DO UPDATE SET holder = EXCLUDED.holder, until = EXCLUDED.until
         WHERE signin_slots.until < now()`,
      [key, holder, PASSWORD_SLOT_LEASE_S],
    );
    if (rowCount === 1) {
      try {
        return await fn();
      } finally {
        await pool
          .query(`DELETE FROM signin_slots WHERE key = $1 AND holder = $2`, [key, holder])
          .catch(() => {});
      }
    }
    if (Date.now() >= deadline) return null;
    await new Promise((r) => setTimeout(r, SLOT_POLL_MS + Math.floor(Math.random() * SLOT_POLL_MS)));
  }
}
