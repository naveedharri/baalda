import type pg from "pg";
import { pool as defaultPool } from "../db/pool.js";

/**
 * Agent accounts (#435, migration 105): a vault member that is not a person.
 *
 * The agent's `"user"` row is an ordinary user with an undeliverable address
 * (the reserved `.invalid` top-level domain) and no `account` row, so it has
 * no password and no Google identity. `agent_accounts` marks it. Access is
 * resolved exactly as for anyone; nothing in `permissions/` knows about agents.
 */

type Queryable = Pick<pg.Pool, "query">;

export { AGENT_EMAIL_DOMAIN, agentEmail, isAgentEmail, isUndeliverableEmail } from "./address.js";

/** Is this user an agent (removed ones included)? */
export async function isAgent(userId: string, db: Queryable = defaultPool): Promise<boolean> {
  const { rows } = await db.query("SELECT 1 FROM agent_accounts WHERE user_id = $1", [userId]);
  return rows.length > 0;
}

/** The agents among these users (removed ones included). */
export async function agentIdsAmong(userIds: readonly string[], db: Queryable = defaultPool): Promise<Set<string>> {
  if (userIds.length === 0) return new Set();
  const { rows } = await db.query<{ user_id: string }>(
    "SELECT user_id FROM agent_accounts WHERE user_id = ANY($1::text[])",
    [userIds],
  );
  return new Set(rows.map((r) => r.user_id));
}
