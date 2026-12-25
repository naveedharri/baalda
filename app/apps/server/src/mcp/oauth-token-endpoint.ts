// SPDX-License-Identifier: Apache-2.0
//
// Wraps Better Auth's `POST /api/auth/mcp/token` so OAuth connector tokens are
// stored as hashes (see `oauth-token-hash.ts`) without changing what the
// client sees: the same request in, the same JSON out.
//
// Before: a refresh_token grant has its token mapped to the value the row
//   actually holds (legacy plaintext or `h1:` hash). An unknown token, or a
//   hash presented as a credential, is swapped for a value no row holds, so
//   Better Auth answers "invalid refresh token" exactly as today.
// After: the row Better Auth just wrote in plaintext is rewritten to hashes,
//   the consumed legacy row (Better Auth keeps it) is hashed in place, and the
//   `onIssued` hook (vault-key rewrap) runs. A failure after Better Auth
//   answered is logged and never fails the response: the client already has
//   working tokens, and a row left in plaintext still resolves.
import type pg from "pg";
import {
  findRefreshRow,
  hashIssuedRow,
  hashRowInPlace,
  unmatchableToken,
} from "./oauth-token-hash.js";

type Queryable = Pick<pg.Pool, "query">;

/**
 * A refresh token is good for ONE exchange. The one it replaced keeps working
 * this long, so a client that lost the answer to its refresh can retry; after
 * that it is dead. Without this a copied refresh token minted new pairs for
 * as long as it had left, each pair with a fresh week.
 */
export const REFRESH_REUSE_GRACE_SECONDS = 60;

/** Was this row's refresh token already exchanged, longer ago than the grace? */
async function replacedLongAgo(db: Queryable, grantId: string): Promise<boolean> {
  const { rows } = await db.query(
    `SELECT 1 FROM oauth_grant_consumed
      WHERE grant_id = $1 AND consumed_at < now() - make_interval(secs => $2)`,
    [grantId, REFRESH_REUSE_GRACE_SECONDS],
  );
  return rows.length > 0;
}

/**
 * Disconnect every AI connector (OAuth grant) a person has: their tokens stop
 * at once, the vault-key wraps made for them go. Run on a password reset or
 * change, so someone who had the old password keeps nothing through a
 * connector they set up.
 */
export async function revokeUserOAuthGrants(db: Queryable, userId: string): Promise<number> {
  const { rows } = await db.query<{ n: string }>(
    `WITH gone AS (DELETE FROM "oauthAccessToken" WHERE "userId" = $1 RETURNING id),
          k AS (DELETE FROM oauth_grant_keys WHERE grant_id IN (SELECT id FROM gone)),
          a AS (DELETE FROM oauth_grant_allow WHERE grant_id IN (SELECT id FROM gone)),
          -- Sign-in codes handed out but not yet swapped for tokens, and the
          -- consents behind them: made with the old password, they must not
          -- open a new connection after it changed.
          codes AS (
            DELETE FROM verification
             WHERE value LIKE '{"clientId":%'
               AND position(('"userId":' || to_json($1::text)::text) IN value) > 0
          ),
          c1 AS (DELETE FROM "oauthConsent" WHERE "userId" = $1),
          c2 AS (DELETE FROM oauth_consents WHERE user_id = $1)
     SELECT count(*) AS n FROM gone`,
    [userId],
  );
  return Number(rows[0]?.n ?? 0);
}

export interface IssuedGrant {
  /** The new row's id. */
  grantId: string;
  accessToken: string;
  refreshToken?: string;
  /** For a refresh grant: the consumed row and the plaintext refresh token. */
  previous?: { grantId: string; refreshToken: string; refreshHashHex: string };
}

export interface TokenEndpointHooks {
  onIssued?: (grant: IssuedGrant, db: Queryable) => Promise<void>;
}

/** True for the token endpoint path (trailing slashes tolerated). */
export function isMcpTokenPath(path: string): boolean {
  return path.replace(/\/+$/, "").toLowerCase() === "/api/auth/mcp/token";
}

/** True for Better Auth's HTTP session probe, which would answer a hashed
 *  value presented as a bearer; nothing of ours uses it over HTTP. */
export function isMcpGetSessionPath(path: string): boolean {
  return path.replace(/\/+$/, "").toLowerCase() === "/api/auth/mcp/get-session";
}

/** Better Auth's own rule for a JSON body (better-call `getBody`). */
const JSON_TYPE = /^application\/([a-z0-9.+-]*\+)?json/i;

async function readParams(req: Request): Promise<{ params: Record<string, string>; json: boolean } | null> {
  const type = (req.headers.get("content-type") ?? "").trim();
  const text = await req.text();
  if (JSON_TYPE.test(type)) {
    try {
      const v = JSON.parse(text) as unknown;
      if (!v || typeof v !== "object") return null;
      const params: Record<string, string> = {};
      for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
        if (val !== undefined && val !== null) params[k] = String(val);
      }
      return { params, json: true };
    } catch {
      return null;
    }
  }
  return { params: Object.fromEntries(new URLSearchParams(text)), json: false };
}

export async function handleMcpToken(
  req: Request,
  handler: (r: Request) => Promise<Response>,
  db: Queryable,
  hooks: TokenEndpointHooks = {},
): Promise<Response> {
  const parsed = await readParams(req.clone());
  // A body this can't read is refused, never handed on as it came: Better Auth
  // might read it another way and skip every check below.
  if (!parsed) {
    return new Response(
      JSON.stringify({ error: "invalid_request", error_description: "The request body could not be read" }),
      { status: 400, headers: { "content-type": "application/json", "cache-control": "no-store" } },
    );
  }
  const { params, json } = parsed;

  let previous: IssuedGrant["previous"];
  let consumed: { id: string; legacyPlaintext: boolean } | null = null;
  if (params.grant_type === "refresh_token" && params.refresh_token) {
    const presented = params.refresh_token;
    const found = await findRefreshRow(db, presented);
    const row = found && !(await replacedLongAgo(db, found.id)) ? found : null;
    params.refresh_token = row ? row.stored : unmatchableToken();
    if (row) {
      consumed = row;
      previous = { grantId: row.id, refreshToken: presented, refreshHashHex: row.refreshHashHex };
    }
  }

  const headers = new Headers(req.headers);
  headers.delete("content-length");
  // Better Auth reads the body as exactly what was read here.
  headers.set("content-type", json ? "application/json" : "application/x-www-form-urlencoded");
  const body = json ? JSON.stringify(params) : new URLSearchParams(params).toString();
  const res = await handler(new Request(req.url, { method: "POST", headers, body }));
  if (!res.ok) return res;

  const text = await res.text();
  const out = new Response(text, { status: res.status, statusText: res.statusText, headers: res.headers });
  try {
    const issued = JSON.parse(text) as { access_token?: unknown; refresh_token?: unknown };
    if (typeof issued.access_token !== "string") return out;
    const refreshToken = typeof issued.refresh_token === "string" ? issued.refresh_token : undefined;
    const grantId = await hashIssuedRow(db, issued.access_token, refreshToken);
    if (consumed?.legacyPlaintext) await hashRowInPlace(db, consumed.id);
    // The presented refresh token now has a successor: the conversion gate
    // stops waiting for this row an hour later (crypto/conversion.ts).
    if (consumed) {
      // Disconnected while this was being answered (a password reset): the new
      // tokens go too.
      const { rowCount } = await db.query('SELECT 1 FROM "oauthAccessToken" WHERE id = $1 FOR SHARE', [consumed.id]);
      if (!rowCount) {
        if (grantId) await db.query('DELETE FROM "oauthAccessToken" WHERE id = $1', [grantId]);
        return new Response(
          JSON.stringify({ error: "invalid_grant", error_description: "This connection was ended" }),
          { status: 400, headers: { "content-type": "application/json", "cache-control": "no-store" } },
        );
      }
      await db.query(
        "INSERT INTO oauth_grant_consumed (grant_id) VALUES ($1) ON CONFLICT (grant_id) DO NOTHING",
        [consumed.id],
      );
      // Single use: the replaced refresh token ends after the retry grace.
      await db.query(
        `UPDATE "oauthAccessToken"
            SET "refreshTokenExpiresAt" = LEAST("refreshTokenExpiresAt", now() + make_interval(secs => $2))
          WHERE id = $1`,
        [consumed.id, REFRESH_REUSE_GRACE_SECONDS],
      );
    }
    if (grantId && hooks.onIssued) {
      await hooks.onIssued({ grantId, accessToken: issued.access_token, refreshToken, previous }, db);
    }
  } catch (err) {
    console.warn("[oauth] post-issue step failed (tokens stay valid):", (err as Error).message);
  }
  return out;
}
