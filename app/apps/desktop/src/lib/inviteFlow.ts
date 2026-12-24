/**
 * The invite-accept flow's pure parts: the pending-invite queue (an invitation
 * that arrived before there was a session, or before the app was pointed at the
 * right server) and the failure-message mapping.
 *
 * Pure and store-free so it unit-tests in node, the `noteLinkFlow` pattern.
 */

import type { InviteDeepLink } from "./inviteLink";
import { normalizeServerUrl } from "./auth/serverChoice";
import { classifyLimitError, freePeopleIncluded, limitFromError, peoplePlanFromError, seatLimitFromError, seatsFullCopy } from "./billing";

// ---- Pending invite queue --------------------------------------------------
// Module state, not store state — a handoff between two moments of one flow
// (link arrives → session exists), never something the UI renders. The UI reads
// `invitePrompt` in the store instead, which holds the PREVIEW.
//
// Only the latest invite is kept: clicking two invitation links while signed
// out means the second one is the one the person is still waiting on.

let pendingInvite: InviteDeepLink | null = null;

export function queueInvite(invite: InviteDeepLink): void {
  pendingInvite = invite;
}

/** An invitation that names another server than the one in use waits for the
 *  person to connect to it: it is never answered on the wrong server. */
function isFor(invite: InviteDeepLink, serverUrl: string): boolean {
  return invite.server == null || normalizeServerUrl(invite.server) === normalizeServerUrl(serverUrl);
}

export function takePendingInvite(serverUrl: string): InviteDeepLink | null {
  const invite = peekPendingInvite(serverUrl);
  if (!invite) return null;
  pendingInvite = null;
  return invite;
}

/** Read without consuming — for guards that must not eat the invite they check
 *  for (the landing skip in signIn/signUp reads it, acceptance consumes it). */
export function peekPendingInvite(serverUrl: string): InviteDeepLink | null {
  return pendingInvite && isFor(pendingInvite, serverUrl) ? pendingInvite : null;
}

/** "Not now" to a link's server: the invitation that named it goes with it. */
export function dropInviteForOtherServer(serverUrl: string): void {
  if (pendingInvite && !isFor(pendingInvite, serverUrl)) pendingInvite = null;
}

export function clearPendingInvite(): void {
  pendingInvite = null;
}

// ---- Failure-message mapping -----------------------------------------------

/** Copy shown for an invitation the server will no longer accept. Shared with
 *  the arrival path, which shows it for a 404 preview or a non-pending status
 *  before any accept is attempted — the two must read identically, because to
 *  the person holding the link they are the same situation. */
export const INVITE_GONE_MESSAGE =
  "This invitation has expired or was already used. Ask your admin to send a new one.";

export interface AcceptInviteContext {
  /** The address the invitation was sent to, when we know it (from the
   *  preview). Null when we never got one — then the mismatch copy has to
   *  stay vague rather than name the wrong address. */
  inviteEmail: string | null;
  /** The address the app is signed in as. */
  sessionEmail: string | null;
}

/**
 * Turn an accept-invitation failure into something a person can act on.
 *
 * Better Auth's two messages here are both dead ends as written. "You are not
 * the recipient of the invitation" is really "you are signed in as the wrong
 * account", and the fix (sign out, or ask for an invite to this address) is
 * only obvious once both addresses are on screen next to each other.
 * "Invitation not found" covers expired, already-accepted and revoked alike —
 * we keep them merged, since the server deliberately doesn't distinguish them.
 *
 * Anything else keeps the server's own message: an unrecognised failure that
 * gets rewritten into friendly copy is a failure nobody can debug.
 */
export function acceptInviteFailureMessage(err: unknown, ctx: AcceptInviteContext): string {
  // A people limit at acceptance (the hard seat gate) speaks to the INVITEE:
  // they cannot buy seats, so the sentence says whom to ask.
  const limit = classifyLimitError(err);
  if (limit === "seat_limit") {
    return `${seatsFullCopy(seatLimitFromError(err)?.seats ?? null)} Ask the person who invited you to add a seat, then accept again.`;
  }
  if (limit === "member_limit") {
    return `${freePeopleIncluded(limitFromError(err) ?? 2, peoplePlanFromError(err) ?? "free")} This vault is full. Ask the person who invited you to upgrade to Team, then accept again.`;
  }
  if (limit === "read_only") {
    return "This vault's subscription ended, so it can't take new people right now. Ask the person who invited you to resume it.";
  }
  const raw = err instanceof Error ? err.message : String(err ?? "");
  if (/not the recipient of the invitation/i.test(raw)) {
    const invited = ctx.inviteEmail;
    const current = ctx.sessionEmail;
    if (!invited || !current) {
      return "This invitation was sent to a different email address than the one you're signed in with. Sign out and sign in with the invited address, or ask your admin to invite this one instead.";
    }
    return `This invitation was sent to ${invited}, but you're signed in as ${current}. Sign out and sign in with ${invited}, or ask your admin to invite ${current} instead.`;
  }
  if (/invitation not found/i.test(raw)) return INVITE_GONE_MESSAGE;
  return raw || INVITE_GONE_MESSAGE;
}
