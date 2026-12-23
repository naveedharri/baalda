// SPDX-License-Identifier: Apache-2.0
import { createHmac, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import { config } from "../config.js";

/**
 * "Known computer" tokens for the password sign-in throttle.
 *
 * The throttle locks an address after a few wrong passwords from ANYWHERE, so
 * guesses spread over many machines still stop. On its own that lets anyone
 * who knows an address keep its owner out. A computer that signed in with the
 * right password gets a token (sent back in {@link KNOWN_SIGNIN_HEADER}); later
 * attempts that carry it count in a bucket of their own, with the same limits,
 * so a stranger's wrong guesses never lock it out. The token is signed (no
 * table), bound to the address, and only chooses a bucket: it opens nothing.
 */
export const KNOWN_SIGNIN_HEADER = "X-Baalda-Known-Signin";

const b64url = (b: Buffer) => b.toString("base64url");

function secret(): Buffer {
  return Buffer.from(hkdfSync("sha256", config.jwtSecret, Buffer.alloc(0), "baalda-known-signin-v1", 32));
}

function mac(email: string, id: string): Buffer {
  return createHmac("sha256", secret()).update(`${email.trim().toLowerCase()}\u0000${id}`).digest();
}

/** A new token for this address. */
export function mintKnownSignin(email: string): string {
  const id = b64url(randomBytes(16));
  return `${id}.${b64url(mac(email, id))}`;
}

/** The token's id when it is one this server made for this address, else null. */
export function knownSigninId(email: string, token: string | null | undefined): string | null {
  if (!token || token.length > 200) return null;
  const [id, sig, extra] = token.split(".");
  if (!id || !sig || extra !== undefined || !/^[A-Za-z0-9_-]{16,64}$/.test(id)) return null;
  const want = mac(email, id);
  const got = Buffer.from(sig, "base64url");
  return got.length === want.length && timingSafeEqual(got, want) ? id : null;
}
