// SPDX-License-Identifier: Apache-2.0
//
// A token with an end date stops at that moment. New requests and reconnects
// are refused where the token is checked; a sync connection it already holds
// open is closed here, like when the token is removed.
import type pg from "pg";
import { pool as defaultPool } from "../db/pool.js";
import { closeUserConnections } from "../http/routes/computers.js";

type Queryable = Pick<pg.Pool, "query">;

/** Looked at again at least this often. The shortest end date is a day away,
 *  so a token made meanwhile, here or on another server, is never missed. */
export const TOKEN_EXPIRY_LOOK_MS = 6 * 60 * 60_000;
const RETRY_MS = 60_000;

/** Close the connections of everyone whose token ended after `since`. Returns
 *  the database's time of this look and when the next token ends. */
export async function closeEndedTokens(
  since: Date | null,
  db: Queryable = defaultPool,
): Promise<{ at: Date; nextInMs: number | null }> {
  const { rows } = await db.query<{ at: Date; users: string[] | null; next_ms: number | null }>(
    `SELECT t.at,
            (SELECT array_agg(DISTINCT user_id) FROM mcp_tokens WHERE expires_at > coalesce($1, t.at) AND expires_at <= t.at) AS users,
            (SELECT extract(epoch FROM min(expires_at) - t.at) * 1000 FROM mcp_tokens WHERE expires_at > t.at)::float8 AS next_ms
       FROM (SELECT date_trunc('milliseconds', now()) AS at) t`,
    [since],
  );
  for (const userId of rows[0].users ?? []) closeUserConnections(userId);
  return { at: rows[0].at, nextInMs: rows[0].next_ms };
}

let timer: ReturnType<typeof setTimeout> | null = null;
let running = false;

/** Started only from index.ts. A connection from before this start is gone, so
 *  the first look only finds the next end date. */
export function startTokenExpiry(db: Queryable = defaultPool): void {
  if (running) return;
  running = true;
  let since: Date | null = null;
  const look = async () => {
    let wait = RETRY_MS;
    try {
      const { at, nextInMs } = await closeEndedTokens(since, db);
      since = at;
      wait = Math.min(TOKEN_EXPIRY_LOOK_MS, nextInMs === null ? TOKEN_EXPIRY_LOOK_MS : nextInMs + 1000);
    } catch (err) {
      console.error("[mcp] token end dates could not be read:", (err as Error).message);
    }
    if (!running) return;
    timer = setTimeout(() => void look(), wait);
    timer.unref?.();
  };
  void look();
}

export function stopTokenExpiry(): void {
  running = false;
  if (timer) clearTimeout(timer);
  timer = null;
}
