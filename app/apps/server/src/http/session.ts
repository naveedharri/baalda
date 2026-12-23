import type { Context } from "hono";
import { auth } from "../auth/auth.js";
import { pool } from "../db/pool.js";
import { tokenSessionOf } from "./token-sync.js";

export interface SessionInfo {
  userId: string;
  email: string;
  activeOrganizationId: string | null;
  /**
   * Set when the request came with a token instead of a sign-in (`token-sync.ts`):
   * it speaks for one person or agent in ONE vault, and only the sync routes
   * accept it.
   */
  token?: { id: string; organizationId: string; agent: boolean; role: string; name: string | null };
  /** The Better Auth sign-in this request came with (absent for a token). */
  sessionId?: string;
}

/**
 * Validate a Better Auth session from the request (cookie OR bearer token —
 * the bearer plugin rewrites `Authorization: Bearer <token>` into the session
 * cookie before this runs). Returns null when there is no valid session.
 */
export async function getSession(c: Context): Promise<SessionInfo | null> {
  const viaToken = tokenSessionOf(c);
  if (viaToken) return viaToken;
  const result = await auth.api.getSession({ headers: c.req.raw.headers });
  if (!result?.user) return null;
  return {
    userId: result.user.id,
    email: result.user.email,
    sessionId: (result.session as { id?: string } | undefined)?.id,
    activeOrganizationId:
      (result.session as { activeOrganizationId?: string | null } | undefined)
        ?.activeOrganizationId ?? null,
  };
}

/**
 * Has this account shown it owns its email address (the confirm-email link,
 * Google, a verified Microsoft sign-in, or an invite link it opened)? Read from
 * the database, never a cached session. Only a confirmed address may claim
 * what was sent to it: the invitations waiting for it, or an invited role.
 */
export async function emailConfirmed(userId: string): Promise<boolean> {
  const { rows } = await pool.query<{ v: boolean }>('SELECT "emailVerified" AS v FROM "user" WHERE id = $1', [userId]);
  return rows[0]?.v === true;
}

/** Throwing guard for routes that require auth. */
export async function requireSession(c: Context): Promise<SessionInfo> {
  const session = await getSession(c);
  if (!session) {
    throw new HttpError(401, "Authentication required");
  }
  return session;
}

export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}
