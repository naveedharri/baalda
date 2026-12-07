import { Hono } from "hono";
import { invitationRecipientThrottle, invitationSenderThrottle } from "../../email/send-throttle.js";
import { pool } from "../../db/pool.js";
import { config } from "../../config.js";
import { emailEnabled, sendMail } from "../../email/mailer.js";
import { invitationEmail } from "../../email/templates.js";
import { orgRole } from "../../permissions/lookup.js";
import { getSession, emailConfirmed } from "../session.js";
import {
  invitationJson,
  invitationState,
  listPendingInvitationsFor,
  loadInvitation,
} from "../../registry/invitations.js";
import { InvitationListingError, listInvitationExpiries } from "../../invitations/expiries.js";
import { redactAddresses } from "../../invitations/sweep.js";

/**
 * Invitation read endpoints the desktop uses around Better Auth's own
 * invite/accept/cancel routes (issue #99):
 *
 *  - GET /api/invitations/:id/preview  (public) — what an invite link points
 *    at, so the app can greet the invitee by vault name and prefill the email
 *    BEFORE they have an account. An invitation id is an unguessable Better
 *    Auth id that only ever reaches the invitee's mailbox, and the page/email
 *    that carried it already showed everything returned here.
 *
 *  - GET /api/invitations/mine (session) — pending invitations addressed to the
 *    signed-in user's email. Better Auth's `list-user-invitations` exists for
 *    this but answers 403 for any user whose email is not verified — which was
 *    every password sign-up. Ours lists them only for a CONFIRMED address too
 *    (anyone can sign up with any address); an unconfirmed one gets [] and
 *    uses the invite link, which confirms it on accept (auth.ts). Membership
 *    actions still go through Better Auth (accept checks the invitation's
 *    email against the session's).
 *
 *  - POST /api/invitations/:id/send (owner/admin) — email the invitation link
 *    and REPORT the outcome: 200 { sent: true }, 502 { error: "send_failed",
 *    message }, 400 { error: "email_not_configured" }, 410 when it is no longer
 *    pending. Deliberately not a Better Auth `sendInvitationEmail` hook: that
 *    runs after the row is created and swallows send errors, so the admin would
 *    see "Invitation emailed" for mail that never left. The desktop calls this
 *    right after invite-member and falls back to the copyable link on failure.
 *
 *  - GET /api/vaults/:vaultId/invitation-expiries (member) — the Activity
 *    feed's "invitation expired unaccepted" notices (#268), recorded once by
 *    the sweep (`invitations/sweep.ts`). Owners/admins see the vault's, anyone
 *    else only the ones they sent. Resend is the desktop's ordinary
 *    invite-member + send pair, which supersedes the notice.
 */
export const invitationRoutes = new Hono();

const ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

invitationRoutes.get("/invitations/mine", async (c) => {
  const session = await getSession(c);
  if (!session) return c.json({ error: "Authentication required" }, 401);
  // Anyone can sign up with any address: until it is confirmed, the
  // invitations sent to it reach them only through the link in the email.
  if (!(await emailConfirmed(session.userId))) return c.json([]);
  const rows = await listPendingInvitationsFor(pool, session.email);
  return c.json(rows.map(invitationJson));
});

invitationRoutes.post("/invitations/:id/send", async (c) => {
  const session = await getSession(c);
  if (!session) return c.json({ error: "Authentication required" }, 401);
  const id = c.req.param("id");
  if (!ID_RE.test(id)) return c.json({ error: "Malformed invitation id" }, 400);
  const inv = await loadInvitation(pool, id);
  if (!inv) return c.json({ error: "Invitation not found" }, 404);
  const role = await orgRole(inv.organizationId, session.userId);
  if (role !== "owner" && role !== "admin") {
    return c.json({ error: "Only the vault owner or an admin can send invitations" }, 403);
  }
  if (!emailEnabled()) {
    return c.json(
      { error: "email_not_configured", message: "This server doesn't send email. Share the invitation link instead." },
      400,
    );
  }
  if (invitationState(inv) !== "pending") {
    return c.json({ error: "invitation_not_pending", message: "This invitation is no longer pending." }, 410);
  }
  // However many invitations are made, one address gets a few of these a day
  // and one person sends at most a team's worth an hour (send-throttle.ts).
  if (
    !invitationSenderThrottle.take(session.userId) ||
    !invitationRecipientThrottle.take(inv.email.trim().toLowerCase())
  ) {
    return c.json(
      { error: "rate_limited", message: "Too many invitation emails for now. Share the invitation link instead." },
      429,
    );
  }
  const url = `${config.betterAuthUrl}/invite/${encodeURIComponent(inv.id)}`;
  try {
    await sendMail(
      invitationEmail({
        to: inv.email,
        url,
        organizationName: inv.organizationName,
        inviterName: inv.inviterName,
        role: inv.role ?? "member",
        expiresAt: inv.expiresAt,
      }),
    );
  } catch (err) {
    console.error(`[email] invitation ${inv.id} failed: ${redactAddresses(err)}`);
    return c.json(
      { error: "send_failed", message: `The mail provider refused the message: ${(err as Error).message}` },
      502,
    );
  }
  return c.json({ sent: true });
});

invitationRoutes.get("/vaults/:vaultId/invitation-expiries", async (c) => {
  const session = await getSession(c);
  if (!session) return c.json({ error: "Authentication required" }, 401);
  const vaultId = c.req.param("vaultId");
  if (!ID_RE.test(vaultId)) return c.json({ error: "Malformed vault id" }, 400);
  try {
    return c.json(await listInvitationExpiries(session.userId, vaultId));
  } catch (err) {
    if (err instanceof InvitationListingError) return c.json({ error: err.message }, err.status);
    throw err;
  }
});

invitationRoutes.get("/invitations/:id/preview", async (c) => {
  const id = c.req.param("id");
  if (!ID_RE.test(id)) return c.json({ error: "Malformed invitation id" }, 400);
  const inv = await loadInvitation(pool, id);
  if (!inv) return c.json({ error: "Invitation not found" }, 404);
  return c.json(invitationJson(inv));
});
