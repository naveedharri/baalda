// SPDX-License-Identifier: Apache-2.0
//
// Who made or copied an MCP token. A token outlives the sign-in that made it,
// which is what lets an AI keep working after its person signs out. But when a
// sign-in turns out to be a stranger's, or someone stops managing a vault, the
// tokens they had in hand must stop too.
import type pg from "pg";
import { pool as defaultPool } from "../db/pool.js";

type Queryable = Pick<pg.Pool, "query">;

export async function noteTokenSeen(
  tokenId: string,
  by: { userId: string; sessionId?: string },
  db: Queryable = defaultPool,
): Promise<void> {
  await db.query(
    `INSERT INTO mcp_token_seen (token_id, user_id, session_id) VALUES ($1, $2, $3)
     ON CONFLICT (token_id, user_id, session_id) DO UPDATE SET seen_at = now()`,
    [tokenId, by.userId, by.sessionId ?? ""],
  );
}

const DROP = `gone AS (DELETE FROM mcp_tokens WHERE id IN (SELECT id FROM seen) RETURNING id, user_id),
       k AS (DELETE FROM mcp_token_keys WHERE token_id IN (SELECT id FROM gone)),
       a AS (DELETE FROM mcp_token_allow WHERE token_id IN (SELECT id FROM gone))
  SELECT DISTINCT user_id FROM gone`;

/** The tokens one sign-in made or copied. Returns whose they were. */
export async function dropTokensSeenBySignIn(sessionId: string, db: Queryable = defaultPool): Promise<string[]> {
  if (!sessionId) return [];
  const { rows } = await db.query<{ user_id: string }>(
    `WITH seen AS (SELECT token_id AS id FROM mcp_token_seen WHERE session_id = $1), ${DROP}`,
    [sessionId],
  );
  return rows.map((r) => r.user_id);
}

/** The vault's agent tokens a person made or copied. Returns the agents' ids. */
export async function dropAgentTokensSeenBy(orgId: string, userId: string, db: Queryable = defaultPool): Promise<string[]> {
  const { rows } = await db.query<{ user_id: string }>(
    `WITH seen AS (
       SELECT s.token_id AS id FROM mcp_token_seen s JOIN mcp_tokens t ON t.id = s.token_id
        WHERE s.user_id = $2 AND t.organization_id = $1 AND t.user_id <> $2), ${DROP}`,
    [orgId, userId],
  );
  return rows.map((r) => r.user_id);
}

/** AI apps connected since a sign-in was made, which it may have connected. */
export async function dropConnectionsMadeSince(userId: string, since: Date, db: Queryable = defaultPool): Promise<void> {
  await db.query(
    `WITH clients AS (
       SELECT client_id FROM mcp_oauth_vault WHERE user_id = $1 AND updated_at >= $2
       UNION SELECT "clientId" FROM "oauthConsent" WHERE "userId" = $1 AND greatest("createdAt", "updatedAt") >= $2
       UNION SELECT client_id FROM oauth_consents WHERE user_id = $1 AND approved_at >= $2),
     gone AS (DELETE FROM "oauthAccessToken" WHERE "userId" = $1 AND "clientId" IN (SELECT client_id FROM clients) RETURNING id),
     k AS (DELETE FROM oauth_grant_keys WHERE grant_id IN (SELECT id FROM gone)),
     al AS (DELETE FROM oauth_grant_allow WHERE grant_id IN (SELECT id FROM gone)),
     c1 AS (DELETE FROM "oauthConsent" WHERE "userId" = $1 AND "clientId" IN (SELECT client_id FROM clients)),
     c2 AS (DELETE FROM oauth_consents WHERE user_id = $1 AND client_id IN (SELECT client_id FROM clients))
     DELETE FROM verification
      WHERE value LIKE '{"clientId":%'
        AND position(('"userId":' || to_json($1::text)::text) IN value) > 0
        AND "createdAt" >= $2`,
    [userId, since],
  );
}
