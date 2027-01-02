import type pg from "pg";
import { pool as defaultPool } from "../db/pool.js";
import { vaultKeysEnabled } from "../crypto/config.js";
import type { McpAuth } from "./tokens.js";
import { bearerFrom, findAccessRow, hashRowInPlace } from "./oauth-token-hash.js";
import { grantOrgs, resolveGrantKeys } from "./oauth-grant-keys.js";

/**
 * The OAuth half of MCP auth (migration 007 + the Better Auth `mcp` plugin).
 *
 * A minted `mcp_` token already encodes its (user, vault) scope in its DB
 * row. An OAuth access token, by contrast, only tells us WHO the caller is —
 * the vaults are chosen by the user on the consent screen and recorded in
 * `mcp_oauth_vault`, one row per (client, user, vault). This module bridges an incoming OAuth bearer to the same
 * `McpAuth` context an mcp_ token produces, so everything downstream
 * (service.ts ACL checks) is identical either way.
 */

type Queryable = Pick<pg.Pool, "query">;

/**
 * Record the vaults the user granted a connector access to. The choice replaces
 * the earlier one: connecting the same app again is how it is changed.
 */
export async function setVaultBindings(
  clientId: string,
  userId: string,
  organizationIds: readonly string[],
  db: Queryable = defaultPool,
): Promise<void> {
  // One statement, so a call in between never sees half a choice.
  await db.query(
    `WITH gone AS (
       DELETE FROM mcp_oauth_vault
        WHERE client_id = $1 AND user_id = $2 AND organization_id <> ALL ($3::text[]))
     INSERT INTO mcp_oauth_vault (client_id, user_id, organization_id)
     SELECT $1, $2, x FROM unnest($3::text[]) AS x
     ON CONFLICT (client_id, user_id, organization_id) DO UPDATE SET updated_at = now()`,
    [clientId, userId, [...new Set(organizationIds)]],
  );
}

// The vaults a grant acts on (bindings, else the user's sole vault) live in
// oauth-grant-keys.ts `grantOrgs`, shared with the token endpoint's rewrap.

/** Why an OAuth bearer did not resolve: signed in, but no vault chosen. */
export type OAuthMcpFailure = "no_vault_selected" | null;

/**
 * Resolve an incoming request carrying an OAuth `Authorization: Bearer` access
 * token to an `McpAuth`, or null if the token is missing/invalid/expired, no
 * vault can be determined, or the user is no longer a member of it
 * (membership can be revoked out from under a live token — re-checked here,
 * exactly like verifyMcpToken does for mcp_ tokens). `onFailure` learns when
 * the token itself was valid but no vault was bound, so the 401 can say so.
 */
export async function resolveOAuthMcpAuth(
  headers: Headers,
  db: Queryable = defaultPool,
  onFailure?: (reason: OAuthMcpFailure) => void,
): Promise<McpAuth | null> {
  // Better Auth's getMcpSession matched the bearer verbatim; tokens are now
  // stored as hashes (lazily), so the lookup accepts either stored form.
  const bearer = bearerFrom(headers);
  if (!bearer) return null;
  const session = await findAccessRow(db, bearer);
  if (!session?.userId || !session.clientId) return null;
  if (session.legacyPlaintext) {
    hashRowInPlace(db, session.id).catch(() => {}); // lazy; a plaintext row still resolves
  }

  const granted = await grantOrgs(session.clientId, session.userId, db);
  if (granted.length === 0) {
    onFailure?.("no_vault_selected");
    return null;
  }

  // Leaving one vault ends the connection to that one only.
  const { rows } = await db.query<{ organizationId: string }>(
    `SELECT "organizationId" FROM member WHERE "userId" = $1 AND "organizationId" = ANY ($2::text[])`,
    [session.userId, granted],
  );
  const member = new Set(rows.map((r) => r.organizationId));
  const orgs = granted.filter((id) => member.has(id));
  if (orgs.length === 0) return null;

  const out: McpAuth = { userId: session.userId, organizationId: orgs[0], oauthClientId: session.clientId };
  if (orgs.length > 1) out.organizationIds = orgs;
  if (vaultKeysEnabled()) {
    const keys = await resolveGrantKeys(bearer, session, orgs, db);
    if (keys.size > 0) out.vaultKeys = keys;
  }
  return out;
}
