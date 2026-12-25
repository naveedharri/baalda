import { randomBytes } from "node:crypto";
import { MailThrottle } from "../../email/send-throttle.js";
import { Hono } from "hono";
import { auth, RESET_TOKEN_TTL_SECONDS } from "../../auth/auth.js";
import { config } from "../../config.js";
import { pool } from "../../db/pool.js";
import { emailEnabled, sendMail } from "../../email/mailer.js";
import { resetPasswordEmail } from "../../email/templates.js";
import { isAgentEmail } from "../../agents/address.js";
import { redactAddresses } from "../../invitations/sweep.js";
import { clientAddress, isPrivateAddress } from "../client-address.js";

/**
 * `POST /api/password-reset/request { email }` — ask for a reset link, and be
 * TOLD what happened (issue #99, second pass).
 *
 * Better Auth's own `request-password-reset` answers the same "if this account
 * exists, check your email" whether the address is unknown, the send failed, or
 * the mail went out, and it swallows the send error (`runInBackgroundOrAwait`
 * only logs). Neutral-by-design, but in practice it hid the two things that
 * actually go wrong: the person typed an address that has no account on THIS
 * server (they signed up on the managed instance, or with another email), or
 * the mail provider refused the message. Both ended as "the email never came".
 *
 * The enumeration this gives up is already given up by sign-up, which answers
 * "user already exists" for a taken address — so this route says plainly:
 *
 *   200 { sent: true }                       the email is with the provider
 *   404 { error: "no_account" }              no account for that address here
 *                                            (200 where password sign-up is off)
 *   502 { error: "send_failed", message }    the provider rejected it (logged too)
 *   400 { error: "email_not_configured" }    this server can't send email
 *   429 { error: "too_many_requests" }       per-address throttle
 *
 * The token is minted through Better Auth's own internal adapter, exactly as its
 * endpoint does, so its `reset-password` endpoint consumes it unchanged (single
 * use, `RESET_TOKEN_TTL_SECONDS`, revokes other sessions — see auth.ts).
 */
export const passwordResetRoutes = new Hono();

/** Per-address throttle: a burst of requests for one email is either a stuck
 *  retry loop or someone hammering the oracle; neither needs more mail. */
const resetThrottle = new MailThrottle(60 * 60_000, 5);
/** Per caller: one computer asking for many addresses is checking which have
 *  accounts, or sending mail to people who didn't ask. Counted before the
 *  lookup, so a refusal says nothing. */
const callerThrottle = new MailThrottle(60 * 60_000, 20);
/** The whole server's reset mail per hour, so no number of callers turns this
 *  into a way to mail every account. */
export const RESET_MAIL_PER_HOUR = 500;
const allResetMail = new MailThrottle(60 * 60_000, RESET_MAIL_PER_HOUR);

/** Bounded (MailThrottle): a stream of made-up addresses never makes every
 *  call walk a growing map. */
function throttled(email: string, now = Date.now()): boolean {
  return !resetThrottle.take(email, now);
}

/** Tests only. */
export function __clearResetThrottle(): void {
  resetThrottle.clear();
  callerThrottle.clear();
  allResetMail.clear();
}

passwordResetRoutes.post("/password-reset/request", async (c) => {
  if (!emailEnabled()) {
    return c.json(
      { error: "email_not_configured", message: "This server doesn't send email, so passwords can't be reset here." },
      400,
    );
  }
  const body = await c.req.json().catch(() => ({}));
  const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  if (!email || !email.includes("@")) return c.json({ error: "invalid_email" }, 400);
  // A private address means nothing in front said who is calling (a server
  // with no proxy headers): everyone would share that one count, and one
  // person could stop resets for all. The whole-server budget still holds.
  const caller = clientAddress(c);
  if ((caller && !isPrivateAddress(caller) && !callerThrottle.take(caller)) || throttled(email)) {
    return c.json(
      { error: "too_many_requests", message: "Too many reset requests for this address. Try again in an hour." },
      429,
    );
  }

  const { rows } = await pool.query<{ id: string; email: string }>(
    `SELECT id, email FROM "user" WHERE lower(email) = $1`,
    [email],
  );
  const user = rows[0];
  // An agent account has no password and no mailbox: answer as for an unknown
  // address (#435).
  if (!user || isAgentEmail(user.email)) {
    // Where nobody can sign up, sign-up doesn't already say who has an
    // account, so neither does this.
    if (config.disablePasswordSignup) return c.json({ sent: true });
    return c.json({ error: "no_account" }, 404);
  }

  // Same shape Better Auth's request-password-reset writes: the token is the
  // identifier, the user id the value. Its reset-password endpoint consumes it.
  const token = randomBytes(24).toString("base64url");
  const ctx = await auth.$context;
  await ctx.internalAdapter.createVerificationValue({
    identifier: `reset-password:${token}`,
    value: user.id,
    expiresAt: new Date(Date.now() + RESET_TOKEN_TTL_SECONDS * 1000),
  });

  if (!allResetMail.take("all")) {
    return c.json(
      { error: "too_many_requests", message: "Too many reset requests right now. Try again in an hour." },
      429,
    );
  }
  const url = `${config.betterAuthUrl}/reset-password?token=${encodeURIComponent(token)}`;
  try {
    await sendMail(
      resetPasswordEmail({ to: user.email, url, validMinutes: RESET_TOKEN_TTL_SECONDS / 60 }),
    );
  } catch (err) {
    console.error(`[email] password reset for user ${user.id} failed: ${redactAddresses(err)}`);
    return c.json(
      {
        error: "send_failed",
        message: "The email could not be sent. Try again in a few minutes.",
      },
      502,
    );
  }
  return c.json({ sent: true });
});
