import { pool } from "../db/pool.js";

/** How long a name read from the account is used before it is read again. */
const NAME_FRESH_MS = 30_000;
const NAMES_MAX = 5_000;
const names = new Map<string, { at: number; name: Promise<string | null> }>();

/**
 * The name teammates see for this person, from their account. Presence, voice
 * and pings show this one, never a name the sending app chose. Null when it
 * cannot be read.
 */
export function accountName(userId: string): Promise<string | null> {
  const known = names.get(userId);
  if (known && Date.now() - known.at < NAME_FRESH_MS) return known.name;
  const name = pool
    .query<{ name: string | null; email: string }>('SELECT name, email FROM "user" WHERE id = $1', [userId])
    .then(({ rows }) => (rows[0] ? rows[0].name || rows[0].email : null))
    .catch((err) => {
      console.error("Reading an account name failed:", (err as Error)?.message ?? err);
      names.delete(userId);
      return null;
    });
  if (names.size >= NAMES_MAX) names.delete(names.keys().next().value as string);
  names.set(userId, { at: Date.now(), name });
  return name;
}
