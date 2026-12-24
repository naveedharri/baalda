// SPDX-License-Identifier: Apache-2.0
//
// "Your computers" and the new sign-in notice (decided 2026-12-12).
//
// The SERVER notes every sign-in when its session is made (auth.ts calls
// `noteSessionCreated`), so a sign-in through any app or script is seen. A
// session made while the account already had another one signed in is a NEW
// SIGN-IN: the person's other apps show a notice (they refetch on the messages
// hint) and one email says the same. Only a sign-in OLDER than the new one may
// answer "It was me", so a second sign-in by the same stranger cannot dismiss
// the first. "Sign it out" ends that session and closes the
// account's live connections, so the signed-out computer stops at once (the
// others reconnect). The app only names its own session (`/seen`). Nothing
// here ever refuses a sign-in, so nobody can be locked out by it.
//
// POST   /api/me/computers/seen          { platform? }  names the caller's session
// GET    /api/me/computers               live sign-ins, newest use first
// POST   /api/me/computers/:id/answer    { mine: boolean }
// DELETE /api/me/computers/:id           sign that one out
import { Hono, type Context } from "hono";
import type pg from "pg";
import { auth } from "../../auth/auth.js";
import { dropUserCliCodes } from "../../auth/cli-sign-in.js";
import { pool } from "../../db/pool.js";
import { dispatchMail } from "../../email/mailer.js";
import { MailThrottle } from "../../email/send-throttle.js";
import { newSignInEmail } from "../../email/templates.js";
import { dropConnectionsMadeSince, dropTokensSeenBySignIn } from "../../mcp/token-seen.js";
import { announceUserMessagesChanged } from "../../messages/events.js";

type Queryable = Pick<pg.Pool, "query">;

/** An unanswered notice is shown for this long. */
export const NOTICE_DAYS = 14;
/**
 * Only another sign-in used this recently makes a new one "new": a session
 * left behind (an offline sign-out, a reinstall) would otherwise announce the
 * person's own sign-in on their only computer, to nobody.
 */
export const ACTIVE_DAYS = 30;
const PLATFORMS = new Set(["macos", "windows", "linux", "other"]);
/** At most this many new-sign-in emails per account per hour. */
const signInMail = new MailThrottle(60 * 60_000, 3);

/** "A Mac" / "a Windows computer" / …, from what the app said or the sign-in's user agent. */
export function computerLabel(name: string | null, platform: string | null, userAgent?: string | null): string {
  if (name?.trim()) return name.trim();
  const p = platform ?? platformOf(userAgent);
  const where =
    p === "macos"
      ? "a Mac"
      : p === "windows"
        ? "a Windows computer"
        : p === "linux"
          ? "a Linux computer"
          : p === "mobile"
            ? "a phone or tablet"
            : "a computer or app";
  // `baalda login` (#435): fixed words, never text the client chose.
  if (/^Baalda-CLI\//.test(userAgent ?? "")) {
    return where === "a computer or app" ? "the Baalda command line" : `the Baalda command line on ${where}`;
  }
  return where;
}

export function platformOf(userAgent: string | null | undefined): string | null {
  const ua = userAgent ?? "";
  // Its own word: "other" is what a desktop on an unknown system reports.
  if (/iPhone|iPad/.test(ua)) return "mobile";
  if (/Mac OS X|Macintosh/.test(ua)) return "macos";
  if (/Windows/.test(ua)) return "windows";
  if (/Linux|X11/.test(ua)) return "linux";
  return null;
}

let signedOutPublisher: ((userId: string) => void) | null = null;
/** index.ts: close the account's live sockets when one of its sign-ins ends. */
/** Close every live connection of this person at once (their apps then find no session). */
export function closeUserConnections(userId: string): void {
  try {
    signedOutPublisher?.(userId);
  } catch (err) {
    console.error("[sign-ins] closing connections failed:", (err as Error).message);
  }
}

export function setSignedOutPublisher(fn: ((userId: string) => void) | null): void {
  signedOutPublisher = fn;
}

/**
 * A session was just made. Recorded; announced when the account already had
 * another live session. Never throws: a sign-in must not fail because of this.
 */
export async function noteSessionCreated(
  session: { id: string; userId: string; userAgent?: string | null },
  db: Queryable = pool,
): Promise<boolean> {
  try {
    const { rows } = await db.query<{ needs: boolean; email: string | null }>(
      `INSERT INTO sign_ins (session_id, user_id, platform, needs_answer)
       VALUES ($1, $2, $3,
               EXISTS (SELECT 1 FROM session x
                        WHERE x."userId" = $2 AND x.id <> $1 AND x."expiresAt" > now()
                          AND x."updatedAt" > now() - make_interval(days => $4)))
       ON CONFLICT (session_id) DO NOTHING
       RETURNING needs_answer AS needs, (SELECT email FROM "user" WHERE id = $2) AS email`,
      [session.id, session.userId, platformOf(session.userAgent), ACTIVE_DAYS],
    );
    const row = rows[0];
    if (!row?.needs) return false;
    announceUserMessagesChanged(session.userId);
    if (row.email && signInMail.take(session.userId)) {
      dispatchMail(
        "new-sign-in",
        newSignInEmail({ to: row.email, computer: computerLabel(null, null, session.userAgent), when: new Date() }),
      );
    }
    return true;
  } catch (err) {
    console.error("[sign-ins] could not record a sign-in:", (err as Error).message);
    return false;
  }
}

async function sessionOf(c: Context): Promise<{ userId: string; sessionId: string } | null> {
  const r = await auth.api.getSession({ headers: c.req.raw.headers });
  if (!r?.user || !r.session) return null;
  return { userId: r.user.id, sessionId: (r.session as { id: string }).id };
}

interface Target {
  live: boolean;
  newerThanCaller: boolean;
}

/**
 * The caller is itself a new sign-in nobody has answered yet: for the first
 * {@link NOTICE_DAYS}, and after that for as long as an older computer is
 * signed in and could answer (time alone never makes a sign-in the owner's). It may not sign out sign-ins older than it: a stranger who
 * got in must not be able to sign the owner out and bury the notice about
 * themselves. The owner's older computers can always sign it out.
 */
export async function isUnconfirmedSignIn(sessionId: string, db: Queryable = pool): Promise<boolean> {
  const { rows } = await db.query(
    `SELECT 1 FROM sign_ins
      WHERE session_id = $1 AND needs_answer AND answered_at IS NULL
        AND (created_at > now() - make_interval(days => $2)
             OR EXISTS (SELECT 1 FROM session me JOIN session o ON o."userId" = me."userId"
                         WHERE me.id = $1 AND o.id <> me.id AND o."expiresAt" > now()
                           AND o."createdAt" < me."createdAt"))`,
    [sessionId, NOTICE_DAYS],
  );
  return rows.length > 0;
}
async function targetOf(userId: string, callerSession: string, id: string): Promise<Target | null> {
  const { rows } = await pool.query<{ live: boolean; newer: boolean }>(
    `SELECT t."expiresAt" > now() AS live,
            t."createdAt" > (SELECT me."createdAt" FROM session me WHERE me.id = $3) AS newer
       FROM session t WHERE t.id = $2 AND t."userId" = $1`,
    [userId, id, callerSession],
  );
  return rows[0] ? { live: rows[0].live, newerThanCaller: rows[0].newer === true } : null;
}

async function signOut(userId: string, id: string): Promise<boolean> {
  // A sign-in nobody ever said was theirs takes with it what it could have
  // copied or connected; a computer the person confirmed leaves those alone.
  if (await isUnconfirmedSignIn(id)) {
    const { rows } = await pool.query<{ createdAt: Date }>(
      `SELECT "createdAt" FROM session WHERE id = $1 AND "userId" = $2`,
      [id, userId],
    );
    if (rows[0]) {
      for (const agent of await dropTokensSeenBySignIn(id)) if (agent !== userId) closeUserConnections(agent);
      await dropConnectionsMadeSince(userId, rows[0].createdAt);
    }
  }
  const { rowCount } = await pool.query(`DELETE FROM session WHERE id = $1 AND "userId" = $2`, [id, userId]);
  await dropUserCliCodes(pool, userId);
  await pool.query(
    "UPDATE sign_ins SET needs_answer = false, answered_at = now() WHERE session_id = $1 AND user_id = $2",
    [id, userId],
  );
  announceUserMessagesChanged(userId);
  try {
    signedOutPublisher?.(userId);
  } catch (err) {
    console.error("[sign-ins] closing connections failed:", (err as Error).message);
  }
  return (rowCount ?? 0) > 0;
}

export const SIGN_IN_NOT_CONFIRMED = {
  error: "This sign-in is new: sign out other computers from one signed in earlier, or after it was confirmed",
  code: "sign_in_not_confirmed",
};

/** The same refusal for something a new, unanswered sign-in may not do yet. */
export function notConfirmedYet(what: string): { error: string; message: string; code: string } {
  const message = `This sign-in is new. On a computer you signed in on earlier, open Baalda and confirm it was you, then ${what}.`;
  return { error: message, message, code: SIGN_IN_NOT_CONFIRMED.code };
}

export function createComputerRoutes(): Hono {
  const routes = new Hono();

  routes.post("/me/computers/seen", async (c) => {
    const s = await sessionOf(c);
    if (!s) return c.json({ error: "Authentication required" }, 401);
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    // No free-text name: a stranger's script could call its sign-in "Naveed's
    // MacBook" and invite "It was me". The label comes from the platform only.
    const name = null;
    const platform = typeof body?.platform === "string" && PLATFORMS.has(body.platform) ? body.platform : null;
    // Only the caller's own session; one made before this existed is recorded
    // quietly (never announced).
    await pool.query(
      `INSERT INTO sign_ins (session_id, user_id, name, platform) VALUES ($1, $2, $3, $4)
       ON CONFLICT (session_id) DO UPDATE
         SET name = COALESCE(EXCLUDED.name, sign_ins.name), platform = COALESCE(EXCLUDED.platform, sign_ins.platform)
       WHERE sign_ins.user_id = EXCLUDED.user_id`,
      [s.sessionId, s.userId, name, platform],
    );
    return c.json({ ok: true });
  });

  routes.get("/me/computers", async (c) => {
    const s = await sessionOf(c);
    if (!s) return c.json({ error: "Authentication required" }, 401);
    const { rows } = await pool.query<{
      id: string;
      name: string | null;
      platform: string | null;
      user_agent: string | null;
      created_at: Date;
      updated_at: Date;
      needs: boolean;
      newer: boolean;
    }>(
      `SELECT x.id, si.name, si.platform, x."userAgent" AS user_agent, x."createdAt" AS created_at,
              x."updatedAt" AS updated_at,
              COALESCE(si.needs_answer, false) AS needs,
              x."createdAt" > (SELECT me."createdAt" FROM session me WHERE me.id = $2) AS newer
         FROM session x LEFT JOIN sign_ins si ON si.session_id = x.id
        WHERE x."userId" = $1 AND x."expiresAt" > now()
        ORDER BY x."updatedAt" DESC LIMIT 50`,
      [s.userId, s.sessionId],
    );
    // Only a confirmed sign-in is asked about others (the answer route's rule).
    const callerConfirmed = !(await isUnconfirmedSignIn(s.sessionId));
    return c.json({
      computers: rows.map((r) => ({
        id: r.id,
        name: computerLabel(r.name, r.platform, r.user_agent),
        platform: r.platform ?? platformOf(r.user_agent),
        signedInAt: r.created_at.toISOString(),
        lastUsedAt: r.updated_at.toISOString(),
        thisComputer: r.id === s.sessionId,
        // Asked only of sign-ins older than it, never of itself.
        needsAnswer: callerConfirmed && r.needs && r.id !== s.sessionId && r.newer === true,
      })),
    });
  });

  routes.post("/me/computers/:id/answer", async (c) => {
    const s = await sessionOf(c);
    if (!s) return c.json({ error: "Authentication required" }, 401);
    const id = c.req.param("id");
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (typeof body?.mine !== "boolean") return c.json({ error: "mine (boolean) is required", code: "invalid_argument" }, 400);
    if (id === s.sessionId) return c.json({ error: "This is the computer you are using", code: "own_computer" }, 409);
    const t = await targetOf(s.userId, s.sessionId, id);
    if (!t?.live) return c.json({ error: "Unknown sign-in" }, 404);
    if (!body.mine) {
      if (!t.newerThanCaller && (await isUnconfirmedSignIn(s.sessionId))) return c.json(SIGN_IN_NOT_CONFIRMED, 403);
      return c.json({ signedOut: await signOut(s.userId, id) });
    }
    // "Yes, it's me" only from a confirmed sign-in made before it.
    if (!t.newerThanCaller) return c.json({ error: "Answer from a computer signed in earlier", code: "not_older" }, 403);
    if (await isUnconfirmedSignIn(s.sessionId)) return c.json(SIGN_IN_NOT_CONFIRMED, 403);
    await pool.query(
      "UPDATE sign_ins SET needs_answer = false, answered_at = now() WHERE session_id = $1 AND user_id = $2",
      [id, s.userId],
    );
    announceUserMessagesChanged(s.userId);
    return c.json({ signedOut: false });
  });

  routes.delete("/me/computers/:id", async (c) => {
    const s = await sessionOf(c);
    if (!s) return c.json({ error: "Authentication required" }, 401);
    const id = c.req.param("id");
    if (id === s.sessionId) return c.json({ error: "This is the computer you are using", code: "own_computer" }, 409);
    const t = await targetOf(s.userId, s.sessionId, id);
    if (!t) return c.json({ error: "Unknown sign-in" }, 404);
    if (!t.newerThanCaller && (await isUnconfirmedSignIn(s.sessionId))) return c.json(SIGN_IN_NOT_CONFIRMED, 403);
    return c.json({ signedOut: await signOut(s.userId, id) });
  });

  return routes;
}

/** Tests only. */
export function resetSignInMailForTests(): void {
  signInMail.clear();
}
