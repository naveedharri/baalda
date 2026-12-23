// SPDX-License-Identifier: Apache-2.0
import { createHmac, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import { config } from "../config.js";
import { pool } from "../db/pool.js";

/**
 * "Known computer" tokens for the password sign-in throttle.
 *
 * The throttle locks an address after a few wrong passwords from ANYWHERE, so
 * guesses spread over many machines still stop. On its own that lets anyone
 * who knows an address keep its owner out. A computer that signed in with the
 * right password gets a token (sent back in {@link KNOWN_SIGNIN_HEADER}); later
 * attempts that carry it count in a bucket of their own, with the same limits,
 * so a stranger's wrong guesses never lock it out. The token is signed (no
 * table), bound to the address AND to the account's current password hash, so
 * a password change or reset ends every token made before it (someone who once
 * knew the old password can't keep buckets of their own against the new one).
 * It only chooses a bucket: it opens nothing.
 */
export const KNOWN_SIGNIN_HEADER = "X-Baalda-Known-Signin";

const b64url = (b: Buffer) => b.toString("base64url");

function secret(): Buffer {
  return Buffer.from(hkdfSync("sha256", config.jwtSecret, Buffer.alloc(0), "baalda-known-signin-v1", 32));
}

/** The address's current password hash, or null (no account, no password). */
async function passwordHashOf(email: string): Promise<string | null> {
  const { rows } = await pool.query<{ password: string | null }>(
    `SELECT a.password FROM account a JOIN "user" u ON u.id = a."userId"
      WHERE lower(u.email) = lower($1) AND a."providerId" = 'credential' LIMIT 1`,
    [email.trim()],
  );
  return rows[0]?.password ?? null;
}

function mac(email: string, id: string, hash: string): Buffer {
  return createHmac("sha256", secret())
    .update(`${email.trim().toLowerCase()}\u0000${id}\u0000${hash}`)
    .digest();
}

/** A new token for this address, or null when it has no password. */
export async function mintKnownSignin(email: string): Promise<string | null> {
  const hash = await passwordHashOf(email);
  if (!hash) return null;
  const id = b64url(randomBytes(16));
  return `${id}.${b64url(mac(email, id, hash))}`;
}

/** The token's id when this server made it for this address under its current password, else null. */
export async function knownSigninId(email: string, token: string | null | undefined): Promise<string | null> {
  if (!token || token.length > 200) return null;
  const [id, sig, extra] = token.split(".");
  if (!id || !sig || extra !== undefined || !/^[A-Za-z0-9_-]{16,64}$/.test(id)) return null;
  const hash = await passwordHashOf(email);
  if (!hash) return null;
  const want = mac(email, id, hash);
  const got = Buffer.from(sig, "base64url");
  return got.length === want.length && timingSafeEqual(got, want) ? id : null;
}
