// SPDX-License-Identifier: Apache-2.0
//
// An account whose address was never confirmed proves nothing about who made
// it: anyone can sign up with a password, or with Microsoft from a company
// tenant of their own, under someone else's address. When the address's real
// owner later signs in with a provider that proves it (Google, or Microsoft
// vouching for the address), Better Auth joins them to that account. The
// earlier ways in must not come along, or whoever made the account keeps
// signing in to what the owner now believes is theirs.
import type pg from "pg";
import { dropUserCliCodes } from "./cli-sign-in.js";
import { clearPasswordWrap } from "./login-pepper.js";
import { revokeUserOAuthGrants } from "../mcp/oauth-token-endpoint.js";
import { revokeUserMcpTokens } from "../mcp/tokens.js";

type Queryable = Pick<pg.Pool, "query">;

/**
 * Before a sign-in provider is joined to an EXISTING account: if that
 * account's address was never confirmed, drop its other ways in (password,
 * other providers), its sessions and AI connectors. A confirmed account, or a
 * brand-new one (no ways in yet), is left exactly as it is.
 */
export async function dropUnprovenWaysIn(db: Queryable, userId: string, providerId: string): Promise<boolean> {
  if (providerId === "credential") return false;
  const { rows } = await db.query<{ emailVerified: boolean }>(
    `SELECT "emailVerified" FROM "user" WHERE id = $1`,
    [userId],
  );
  if (!rows[0] || rows[0].emailVerified) return false;
  const gone = await db.query(`DELETE FROM account WHERE "userId" = $1`, [userId]);
  if ((gone.rowCount ?? 0) === 0) return false;
  await db.query(`DELETE FROM session WHERE "userId" = $1`, [userId]);
  await dropUserCliCodes(db, userId);
  await revokeUserOAuthGrants(db, userId);
  await revokeUserMcpTokens(db, userId);
  await clearPasswordWrap(userId, db);
  console.warn(`[auth] address proven by ${providerId}: earlier ways in to an unconfirmed account removed (user=${userId})`);
  return true;
}

/**
 * After a password reset (the reset mail proves the address): a Microsoft
 * identity joined to the account goes. Microsoft is never trusted by name,
 * and one made from a stranger's tenant could have created the account; the
 * owner's own Microsoft sign-in joins again next time when Microsoft vouches
 * for the address.
 */
export async function dropMicrosoftAfterReset(db: Queryable, userId: string): Promise<void> {
  await db.query(`DELETE FROM account WHERE "userId" = $1 AND "providerId" = 'microsoft'`, [userId]);
}
