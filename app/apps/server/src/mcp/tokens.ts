import { createHash, randomBytes, randomUUID } from "node:crypto";
import type pg from "pg";
import { pool as defaultPool } from "../db/pool.js";
import { vaultKeysEnabled } from "../crypto/config.js";
import { resolveTokenKeys, storeTokenWraps, type HeldKey } from "./token-keys.js";
import { keepTokenSecret } from "./token-secret.js";

/**
 * MCP access tokens (migration 006).
 *
 * A token authenticates an AI client to POST /api/mcp AS one user WITHIN one
 * vault. It is found by sha256(token); the token itself is kept only sealed
 * with a vault key the server holds (mcp/token-secret.ts), so it can be
 * copied again.
 */

type Queryable = Pick<pg.Pool, "query">;

const PREFIX = "mcp_";
/** How many leading chars we keep for display (prefix + a short peek). */
const DISPLAY_LEN = PREFIX.length + 6;

export interface McpTokenRow {
  id: string;
  name: string;
  tokenPrefix: string;
  createdAt: string;
  lastUsedAt: string | null;
  /** How many tool calls this connection has made (bumped per tools/call). */
  useCount: number;
  /** The last client's User-Agent, so the UI can name the connection. */
  lastClient: string | null;
  /** The token can be copied again (kept when it was made). */
  copyable: boolean;
  /** When it stops working; null = no end date. */
  expiresAt: string | null;
}

export interface McpAuth {
  userId: string;
  /** The one vault this call acts in. */
  organizationId: string;
  /**
   * Every vault the connection reaches, when that is more than one (an AI app
   * that signed in and was given several). `scope.ts` turns it into the one
   * vault of a call before any tool runs; nothing below it reads this.
   */
  organizationIds?: readonly string[];
  /**
   * The mcp_tokens row id when auth came from a minted token, so the request
   * handler can attribute tool-call usage back to the connection. Absent for
   * OAuth-authenticated requests (no token row exists for those).
   */
  tokenId?: string;
  /** The OAuth client id when auth came from an OAuth access token; with the
   *  user and vault it keys that connection (e.g. its rate-limit bucket). */
  oauthClientId?: string;
  /**
   * W3: this call's verified vault keys, by `vaults.id`, unwrapped from the
   * token's own wraps. Per call only; never cached. Absent when the flag is
   * off or no vault of the org is keyed (today's path).
   */
  vaultKeys?: Map<string, HeldKey>;
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** A URL-safe opaque token: `mcp_` + 24 random bytes (base64url ≈ 32 chars). */
function generateToken(): string {
  return PREFIX + randomBytes(24).toString("base64url");
}

/** Tokens one person (or agent) can have in one vault, and a name's length. */
export const MAX_TOKENS = 50;
export const TOKEN_NAME_MAX = 80;

/** Advertised in `GET /health` `features`: a new token takes `expiresInDays`. */
export const TOKEN_END_DATE_FEATURE = "token-end-date";
const MAX_EXPIRY_DAYS = 3650;

/** `expiresInDays` of a request: null = no end date, undefined = not a usable value. */
export function readExpiryDays(value: unknown): number | null | undefined {
  if (value === undefined || value === null) return null;
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= MAX_EXPIRY_DAYS ? value : undefined;
}

/** A mint past {@link MAX_TOKENS}. */
export class TooManyTokensError extends Error {
  readonly code = "too_many_tokens";
  constructor() {
    super("There are already 50 tokens here. Remove one you don't use, then make a new one.");
  }
}

/**
 * Mint a token for (userId, organizationId). Returns the PLAINTEXT token (shown
 * once) plus the stored row. Caller must have verified the user's role in the org.
 */
export async function createMcpToken(
  auth: McpAuth,
  name: string,
  db: Queryable = defaultPool,
  vaultKeys: Array<{ vaultId: string; key: Buffer; generation: number }> = [],
  expiresInDays: number | null = null,
): Promise<{ token: string; row: McpTokenRow }> {
  name = name.slice(0, TOKEN_NAME_MAX);
  const token = generateToken();
  const id = randomUUID();
  const tokenPrefix = token.slice(0, DISPLAY_LEN) + "…";
  const { rows } = await db.query<{ created_at: string; expires_at: string | null }>(
    `INSERT INTO mcp_tokens (id, user_id, organization_id, name, token_hash, token_prefix, expires_at)
     SELECT $1, $2, $3, $4, $5, $6, now() + make_interval(days => $8::int)
      WHERE (SELECT count(*) FROM mcp_tokens WHERE user_id = $2 AND organization_id = $3) < $7
     RETURNING created_at, expires_at`,
    [id, auth.userId, auth.organizationId, name, hashToken(token), tokenPrefix, MAX_TOKENS, expiresInDays],
  );
  if (!rows[0]) throw new TooManyTokensError();
  if (vaultKeys.length > 0) await storeTokenWraps(token, id, vaultKeys, db);
  const copyable = await keepTokenSecret(id, auth.organizationId, token, db, vaultKeys);
  return {
    token,
    row: {
      id,
      name,
      tokenPrefix,
      createdAt: rows[0].created_at,
      lastUsedAt: null,
      useCount: 0,
      lastClient: null,
      copyable,
      expiresAt: rows[0].expires_at,
    },
  };
}

// ── usage stamps, written in batches ───────────────────────────────────────
// Every MCP request stamped `last_used_at` and every tool call bumped
// `use_count`: two row updates per call (each a dead row to vacuum). They are gathered here and written together every
// {@link MCP_USAGE_FLUSH_MS}; every reader of these columns in this process
// flushes first, so what it shows is exact.

export const MCP_USAGE_FLUSH_MS = 30_000;

interface PendingUse {
  /** ms of the latest request, when there was one to stamp. */
  usedAt: number | null;
  client: string | null;
  count: number;
}

const pendingUse = new Map<string, PendingUse>();
let usageTimer: ReturnType<typeof setTimeout> | null = null;

function noteUse(tokenId: string, use: Partial<PendingUse>, db: Queryable): void {
  const cur = pendingUse.get(tokenId) ?? { usedAt: null, client: null, count: 0 };
  if (use.usedAt != null) cur.usedAt = Math.max(cur.usedAt ?? 0, use.usedAt);
  if (use.client) cur.client = use.client;
  cur.count += use.count ?? 0;
  pendingUse.set(tokenId, cur);
  if (!usageTimer) {
    usageTimer = setTimeout(() => {
      usageTimer = null;
      void flushMcpTokenUsage(db);
    }, MCP_USAGE_FLUSH_MS);
    usageTimer.unref?.();
  }
}

/** Write every gathered stamp and count now (one statement). Never throws. */
export async function flushMcpTokenUsage(db: Queryable = defaultPool): Promise<void> {
  if (pendingUse.size === 0) return;
  const batch = [...pendingUse.entries()];
  pendingUse.clear();
  try {
    await db.query(
      `UPDATE mcp_tokens t
          SET last_used_at = CASE WHEN u.used_at IS NULL THEN t.last_used_at
                                  ELSE GREATEST(coalesce(t.last_used_at, '-infinity'), to_timestamp(u.used_at / 1000.0)) END,
              last_client = COALESCE(u.client, t.last_client),
              use_count = t.use_count + u.n
         FROM unnest($1::text[], $2::float8[], $3::text[], $4::int[]) AS u(id, used_at, client, n)
        WHERE t.id = u.id`,
      [
        batch.map(([id]) => id),
        batch.map(([, u]) => u.usedAt),
        batch.map(([, u]) => u.client),
        batch.map(([, u]) => u.count),
      ],
    );
  } catch {
    // Keep what was not written (a busy pool, a restart of the database) for
    // the next flush: dropped, every token's use count lost 30 s of calls for
    // good. Merged, since calls may have been noted while the write ran.
    for (const [id, u] of batch) {
      const cur = pendingUse.get(id);
      if (!cur) {
        pendingUse.set(id, u);
        continue;
      }
      if (u.usedAt != null) cur.usedAt = Math.max(cur.usedAt ?? 0, u.usedAt);
      cur.client ??= u.client;
      cur.count += u.count;
    }
    if (!usageTimer && pendingUse.size > 0) {
      usageTimer = setTimeout(() => {
        usageTimer = null;
        void flushMcpTokenUsage(db);
      }, MCP_USAGE_FLUSH_MS);
      usageTimer.unref?.();
    }
  }
}

/** An AI app connected by signing in from the app itself (a connector, OAuth),
 *  not with a token copied from Baalda. */
export type McpConnectorRow = { name: string; connectedAt: string };

/**
 * The connectors acting on this vault for this person: each one the person
 * signed in to that was issued an access token, whose chosen vaults include this one
 * (or who chose none and has only this vault, as `grantOrgs` resolves it). No
 * token or secret is read, only that one was issued.
 */
export async function listMcpConnectors(auth: McpAuth, db: Queryable = defaultPool): Promise<McpConnectorRow[]> {
  const { rows } = await db.query<{ name: string; connected_at: string }>(
    `SELECT a.name, min(t."createdAt") AS connected_at
       FROM "oauthAccessToken" t
       JOIN "oauthApplication" a ON a."clientId" = t."clientId"
       LEFT JOIN mcp_oauth_vault b ON b.client_id = t."clientId" AND b.user_id = t."userId"
      WHERE t."userId" = $1
        AND (b.organization_id = $2
             OR (b.client_id IS NULL
                 AND (SELECT count(*) FROM member m WHERE m."userId" = $1) = 1
                 AND EXISTS (SELECT 1 FROM member m WHERE m."userId" = $1 AND m."organizationId" = $2)))
      GROUP BY a."clientId", a.name
      ORDER BY min(t."createdAt")`,
    [auth.userId, auth.organizationId],
  );
  return rows.map((r) => ({ name: r.name, connectedAt: new Date(r.connected_at).toISOString() }));
}

/** List a user's tokens for one vault (never returns hashes). */
export async function listMcpTokens(
  auth: McpAuth,
  db: Queryable = defaultPool,
): Promise<McpTokenRow[]> {
  await flushMcpTokenUsage(db);
  const { rows } = await db.query<{
    id: string;
    name: string;
    token_prefix: string;
    created_at: string;
    last_used_at: string | null;
    use_count: number;
    last_client: string | null;
    copyable: boolean;
    expires_at: string | null;
  }>(
    `SELECT id, name, token_prefix, created_at, last_used_at, use_count, last_client,
            secret_enc IS NOT NULL AS copyable, expires_at
       FROM mcp_tokens
      WHERE user_id = $1 AND organization_id = $2
      ORDER BY created_at DESC`,
    [auth.userId, auth.organizationId],
  );
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    tokenPrefix: r.token_prefix,
    createdAt: r.created_at,
    lastUsedAt: r.last_used_at,
    // pg returns INTEGER as a JS number, but coerce defensively.
    useCount: Number(r.use_count ?? 0),
    lastClient: r.last_client,
    copyable: !!r.copyable,
    expiresAt: r.expires_at,
  }));
}

/** Revoke a token the caller owns. Returns true if a row was deleted. */
export async function revokeMcpToken(
  userId: string,
  tokenId: string,
  db: Queryable = defaultPool,
): Promise<boolean> {
  const { rowCount } = await db.query(
    "DELETE FROM mcp_tokens WHERE id = $1 AND user_id = $2",
    [tokenId, userId],
  );
  if ((rowCount ?? 0) > 0 && vaultKeysEnabled()) {
    // Explicit cleanup: the key tables have no FK cascade (migration 075).
    await db.query("DELETE FROM mcp_token_keys WHERE token_id = $1", [tokenId]);
    await db.query("DELETE FROM mcp_token_allow WHERE token_id = $1", [tokenId]);
  }
  return (rowCount ?? 0) > 0;
}

/**
 * Remove every MCP token a person made, with its key rows. Run where every
 * other way in goes too (an unconfirmed account taken back by its address's
 * owner, a password reset or change), so whoever had the account before keeps
 * nothing through a token they made.
 */
export async function revokeUserMcpTokens(db: Queryable, userId: string): Promise<number> {
  const { rows } = await db.query<{ n: string }>(
    `WITH gone AS (DELETE FROM mcp_tokens WHERE user_id = $1 RETURNING id),
          k AS (DELETE FROM mcp_token_keys WHERE token_id IN (SELECT id FROM gone)),
          a AS (DELETE FROM mcp_token_allow WHERE token_id IN (SELECT id FROM gone))
     SELECT count(*) AS n FROM gone`,
    [userId],
  );
  return Number(rows[0]?.n ?? 0);
}

/** Longest client string we retain — a User-Agent, trimmed so it can't bloat the row. */
const CLIENT_MAX = 200;

/**
 * Resolve a presented token to its auth context. Returns null when the token is
 * unknown OR the user is no longer a member of the vault it was scoped to
 * (membership can be revoked out from under a live token). Stamps last_used_at
 * (and the client, when given) best-effort — this drives the desktop's "active"
 * indicator. This is the single gate every MCP request passes through.
 */
export async function verifyMcpToken(
  token: string,
  db: Queryable = defaultPool,
  meta?: { client?: string | null },
): Promise<McpAuth | null> {
  if (!token || !token.startsWith(PREFIX)) return null;
  // Membership can be revoked after the token was minted, so it is re-checked
  // every time, in the same statement as the token: token_hash is UNIQUE and
  // (organizationId, userId) is UNIQUE on member (migration 011), so this is
  // at most one row, and role is NULL exactly when orgRole() would say none.
  const { rows } = await db.query<{
    id: string;
    user_id: string;
    organization_id: string;
    role: string | null;
  }>(
    `SELECT t.id, t.user_id, t.organization_id, m.role
       FROM mcp_tokens t
       LEFT JOIN LATERAL (
         SELECT role FROM member
          WHERE "organizationId" = t.organization_id AND "userId" = t.user_id LIMIT 1
       ) m ON true
      WHERE t.token_hash = $1 AND (t.expires_at IS NULL OR t.expires_at > now())`,
    [hashToken(token)],
  );
  const row = rows[0];
  if (!row) return null;
  if (!row.role) return null;

  // Best-effort activity stamp; never block the request on it. use_count is NOT
  // bumped here — that happens per tools/call via bumpMcpTokenUsage so the count
  // reflects real work, not initialize/tools-list handshakes.
  const client = meta?.client ? meta.client.slice(0, CLIENT_MAX) : null;
  noteUse(row.id, { usedAt: Date.now(), client }, db);

  const auth: McpAuth = { userId: row.user_id, organizationId: row.organization_id, tokenId: row.id };
  if (vaultKeysEnabled()) {
    const keys = await resolveTokenKeys(token, row.id, hashToken(token), row.organization_id, db);
    if (keys.size > 0) auth.vaultKeys = keys;
  }
  return auth;
}

/** Who a token speaks for, as sync over HTTP needs it (`http/token-sync.ts`). */
export interface SyncTokenAuth {
  tokenId: string;
  userId: string;
  email: string;
  name: string | null;
  organizationId: string;
  role: string;
  agent: boolean;
}

/**
 * Check a token for the sync routes (#435): the same token, the same
 * membership check in the same statement as `verifyMcpToken`, without the
 * vault-key work an MCP call needs (sync reads content with the key the server
 * holds). `client` names what used it, for the Tokens tab.
 */
export async function verifyTokenForSync(
  token: string,
  client: string | null,
  db: Queryable = defaultPool,
): Promise<SyncTokenAuth | null> {
  if (!token || !token.startsWith(PREFIX)) return null;
  const { rows } = await db.query<{
    id: string;
    user_id: string;
    organization_id: string;
    role: string | null;
    email: string;
    name: string | null;
    agent: boolean;
  }>(
    `SELECT t.id, t.user_id, t.organization_id, m.role, u.email, u.name,
            EXISTS (SELECT 1 FROM agent_accounts a WHERE a.user_id = t.user_id) AS agent
       FROM mcp_tokens t
       JOIN "user" u ON u.id = t.user_id
       LEFT JOIN LATERAL (
         SELECT role FROM member
          WHERE "organizationId" = t.organization_id AND "userId" = t.user_id LIMIT 1
       ) m ON true
      WHERE t.token_hash = $1 AND (t.expires_at IS NULL OR t.expires_at > now())`,
    [hashToken(token)],
  );
  const row = rows[0];
  if (!row || !row.role) return null;
  noteUse(row.id, { usedAt: Date.now(), client: client ? client.slice(0, CLIENT_MAX) : null }, db);
  return {
    tokenId: row.id,
    userId: row.user_id,
    email: row.email,
    name: row.name,
    organizationId: row.organization_id,
    role: row.role,
    agent: row.agent,
  };
}

/**
 * Attribute `count` tool calls to a token (best-effort; never blocks the reply).
 * Called by the MCP route after a request so the desktop's usage figure tracks
 * actual tool invocations rather than every JSON-RPC handshake message.
 */
export function bumpMcpTokenUsage(
  tokenId: string,
  count: number,
  db: Queryable = defaultPool,
): void {
  if (count <= 0) return;
  noteUse(tokenId, { count }, db);
}
