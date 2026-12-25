// SPDX-License-Identifier: Apache-2.0
//
// A socket token outlives a click on "Sign it out" by up to its TTL. It names
// the sign-in (or the MCP token) that minted it, so a socket opened with it is
// refused once that sign-in has ended, instead of letting a signed-out
// computer reconnect with a token it kept.
import type pg from "pg";
import { pool as defaultPool } from "../db/pool.js";

type Queryable = Pick<pg.Pool, "query">;

/** What minted a socket token: a sign-in (`sid`) or an MCP token (`tid`). */
export interface TokenOrigin {
  sid?: string;
  tid?: string;
}

/**
 * Is the sign-in or MCP token that minted this socket token still live? A
 * token that names neither (minted before these claims existed) answers yes
 * and dies at its expiry.
 */
export async function mintedByLiveCredential(origin: TokenOrigin, db: Queryable = defaultPool): Promise<boolean> {
  if (origin.sid) {
    const { rows } = await db.query(`SELECT 1 FROM session WHERE id = $1 AND "expiresAt" > now()`, [origin.sid]);
    if (rows.length === 0) return false;
  }
  if (origin.tid) {
    const { rows } = await db.query("SELECT 1 FROM mcp_tokens WHERE id = $1 AND (expires_at IS NULL OR expires_at > now())", [origin.tid]);
    if (rows.length === 0) return false;
  }
  return true;
}
