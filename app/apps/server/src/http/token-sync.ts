import { Hono, type Context, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { pool } from "../db/pool.js";
import { verifyTokenForSync, type SyncTokenAuth } from "../mcp/tokens.js";
import type { SessionInfo } from "./session.js";

/**
 * Sync with a token (#435, decided 2026-12-21): the `baalda` command line
 * signs in with a token made for AI tools (an agent's, or a person's own). A
 * token speaks for one person or agent in one vault, so it is accepted only on
 * the routes sync needs (`TOKEN_ROUTES`), and only when the request touches
 * that vault. Every other route answers 403 `token_not_allowed`: membership is
 * checked route by route across the server, and a person's token for one vault
 * belongs to someone who may be in others, so "a member of the vault this
 * route touches" is not enough.
 *
 * The check runs as one middleware, before any route, and decides from the
 * route Hono matched (never from a prefix), so a route added later is refused
 * until it is listed here. `getSession` then answers with the token's person.
 */

export const TOKEN_SYNC_FEATURE = "token-sync";

/** `TOKEN_SYNC=off` turns it off (read live). */
export function tokenSyncOn(): boolean {
  const v = (process.env.TOKEN_SYNC ?? "").trim().toLowerCase();
  return v !== "off" && v !== "0" && v !== "false";
}

/** Where a route names the vault it touches. */
type VaultFrom =
  /** The token's own answer: nothing to match. */
  | { kind: "own" }
  /** A note collection id in the path, the query or the JSON body. */
  | { kind: "vault"; from: "path" | "query" | "body"; key: string }
  /** An organization id in the path. */
  | { kind: "org"; from: "path"; key: string }
  /** `POST /vaults`: an `organizationId` in the body, if any, must be the token's. */
  | { kind: "bodyOrg"; key: string }
  /** `membership-check`: every id asked about must be the token's. */
  | { kind: "bodyOrgs"; key: string }
  /** A row by id, in the path or the body: its vault must be the token's. */
  | { kind: "row"; table: RowTable; from: "path" | "body"; key: string }
  /** Folder swap: `{a, b}` or `{cycle: [...]}`, every folder the token's. */
  | { kind: "folderSwap" };

/** `doc`: a note OR a file, the way `/sync-token` looks its id up. */
type RowTable = "note" | "folder" | "file" | "blob" | "doc";

const path = (key: string): VaultFrom => ({ kind: "vault", from: "path", key });

/**
 * Every route a token may use, by method and Hono pattern. Only what the sync
 * engine calls: listings, creates, moves, deletes, content, files and their
 * bytes, sync rules, locks, socket tokens. Never accounts, members, access
 * settings, keys, billing, versions or tokens.
 */
export const TOKEN_ROUTES: Readonly<Record<string, VaultFrom>> = {
  "GET /api/token/session": { kind: "own" },
  "GET /api/vaults": { kind: "own" },
  "POST /api/vaults": { kind: "bodyOrg", key: "organizationId" },
  "POST /api/orgs/membership-check": { kind: "bodyOrgs", key: "orgIds" },
  "GET /api/orgs/:orgId/sync-rules": { kind: "org", from: "path", key: "orgId" },
  "PUT /api/orgs/:orgId/sync-rules": { kind: "org", from: "path", key: "orgId" },
  "POST /api/vault-sync-token": { kind: "vault", from: "body", key: "vaultId" },
  "POST /api/sync-token": { kind: "row", table: "doc", from: "body", key: "docId" },

  "GET /api/folders": { kind: "vault", from: "query", key: "vaultId" },
  "GET /api/notes": { kind: "vault", from: "query", key: "vaultId" },
  "GET /api/files": { kind: "vault", from: "query", key: "vaultId" },
  "POST /api/folders": { kind: "vault", from: "body", key: "vaultId" },
  "POST /api/notes": { kind: "vault", from: "body", key: "vaultId" },
  "POST /api/files": { kind: "vault", from: "body", key: "vaultId" },
  "PATCH /api/folders/:id": { kind: "row", table: "folder", from: "path", key: "id" },
  "DELETE /api/folders/:id": { kind: "row", table: "folder", from: "path", key: "id" },
  "POST /api/folders/swap": { kind: "folderSwap" },
  "PATCH /api/notes/:id": { kind: "row", table: "note", from: "path", key: "id" },
  "DELETE /api/notes/:id": { kind: "row", table: "note", from: "path", key: "id" },
  "DELETE /api/files/:id": { kind: "row", table: "file", from: "path", key: "id" },

  "GET /api/vaults/:vaultId/locks": path("vaultId"),
  "POST /api/vaults/:vaultId/access-check": path("vaultId"),
  "POST /api/vaults/:vaultId/notes/confirm-empty": path("vaultId"),
  "POST /api/vaults/:vaultId/folders/batch": path("vaultId"),
  "POST /api/vaults/:vaultId/notes/batch": path("vaultId"),
  "POST /api/vaults/:vaultId/files/batch": path("vaultId"),
  "POST /api/vaults/:vaultId/docs/batch": path("vaultId"),
  "POST /api/vaults/:vaultId/notes/delete-batch": path("vaultId"),
  "POST /api/vaults/:vaultId/bootstrap": path("vaultId"),
  // "Does the server hold this vault's key?" (and keys an unkeyed vault on
  // the server before the first note goes up). The command line holds no keys.
  "POST /api/vaults/:vaultId/keys/deposit": path("vaultId"),
  "GET /api/vaults/:vaultId/bootstrap/:sessionId": path("vaultId"),
  "GET /api/vaults/:vaultId/file-tombstones": path("vaultId"),
  "GET /api/vaults/:vaultId/blobs": path("vaultId"),
  "POST /api/vaults/:vaultId/blobs": path("vaultId"),
  "POST /api/vaults/:vaultId/blobs/intent": path("vaultId"),
  // Each step in it is checked again on its own route.
  "POST /api/vaults/:vaultId/blobs/batch": path("vaultId"),
  "POST /api/vaults/:vaultId/blobs/texts": path("vaultId"),
  "PUT /api/vaults/:vaultId/blobs/:blobId/text": path("vaultId"),

  "GET /api/blobs/:id": { kind: "row", table: "blob", from: "path", key: "id" },
  "HEAD /api/blobs/:id": { kind: "row", table: "blob", from: "path", key: "id" },
  "GET /api/blobs/:id/url": { kind: "row", table: "blob", from: "path", key: "id" },
  "PUT /api/blobs/:id/data": { kind: "row", table: "blob", from: "path", key: "id" },
  "POST /api/blobs/:id/parts": { kind: "row", table: "blob", from: "path", key: "id" },
  "POST /api/blobs/:id/complete": { kind: "row", table: "blob", from: "path", key: "id" },
  "DELETE /api/blobs/:id": { kind: "row", table: "blob", from: "path", key: "id" },
  "DELETE /api/blobs/:id/upload": { kind: "row", table: "blob", from: "path", key: "id" },
};

/** The largest JSON body a listed route reads (`POST /api/notes` with a note's state). */
const TOKEN_BODY_MAX = 16 * 1024 * 1024;

const tokenSessions = new WeakMap<Context, SessionInfo>();

/** The token's person, when this request came with a token the check let through. */
export function tokenSessionOf(c: Context): SessionInfo | null {
  return tokenSessions.get(c) ?? null;
}

function bearerToken(c: Context): string | null {
  const h = c.req.header("authorization");
  if (!h) return null;
  const m = /^Bearer\s+(\S+)$/i.exec(h.trim());
  return m ? m[1]! : null;
}

/**
 * The route Hono will run: the first matched entry that is not a `use`
 * middleware (those register as `ALL`).
 */
export function routeKey(c: Context): string | null {
  const own = c.req.matchedRoutes.find((r) => r.method !== "ALL");
  return own ? `${own.method} ${own.path}` : null;
}

/** `/api/vaults/:vaultId/x` against `/api/vaults/abc/x` → `{vaultId: "abc"}`. */
export function paramsOf(pattern: string, path: string): Record<string, string> {
  const want = pattern.split("/");
  const got = path.split("/");
  const out: Record<string, string> = {};
  want.forEach((seg, i) => {
    if (seg.startsWith(":") && got[i] !== undefined) {
      try {
        out[seg.slice(1)] = decodeURIComponent(got[i]!);
      } catch {
        out[seg.slice(1)] = got[i]!;
      }
    }
  });
  return out;
}

const ROW_ORG: Record<RowTable, string> = {
  note: `SELECT v.organization_id AS org FROM notes n JOIN vaults v ON v.id = n.vault_id WHERE n.id = ANY($1)`,
  folder: `SELECT v.organization_id AS org FROM folders f JOIN vaults v ON v.id = f.vault_id WHERE f.id = ANY($1)`,
  file: `SELECT v.organization_id AS org FROM files f JOIN vaults v ON v.id = f.vault_id WHERE f.id = ANY($1)`,
  blob: `SELECT COALESCE(b.org_id, v.organization_id) AS org
           FROM blobs b LEFT JOIN vaults v ON v.id = b.vault_id WHERE b.id = ANY($1)`,
  // Every table the route's own lookup reads, or an id it finds and this
  // check doesn't would pass as "not found" here and reach another vault there.
  doc: `SELECT v.organization_id AS org FROM notes n JOIN vaults v ON v.id = n.vault_id WHERE n.id = ANY($1)
        UNION ALL
        SELECT v.organization_id AS org FROM files f JOIN vaults v ON v.id = f.vault_id WHERE f.id = ANY($1)`,
};

async function orgsOfRows(table: RowTable, ids: string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const { rows } = await pool.query<{ org: string | null }>(ROW_ORG[table], [ids]);
  return rows.map((r) => r.org ?? "");
}

async function orgOfVault(vaultId: string): Promise<string | null> {
  const { rows } = await pool.query<{ org: string }>(
    "SELECT organization_id AS org FROM vaults WHERE id = $1",
    [vaultId],
  );
  return rows[0]?.org ?? null;
}

/**
 * Read the JSON body once, under the cap the route itself would apply (the
 * route reads it again from Hono's cache). A body that is not JSON reads as
 * `{}`: the route answers that itself.
 */
async function jsonBody(c: Context): Promise<Record<string, unknown> | Response> {
  let body: Record<string, unknown> = {};
  const limited = await bodyLimit({
    maxSize: TOKEN_BODY_MAX,
    onError: (ctx) => ctx.json({ error: "request_too_large", message: "The request is too large." }, 413),
  })(c, async () => {
    const text = await c.req.text().catch(() => "");
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed && typeof parsed === "object") body = parsed as Record<string, unknown>;
    } catch {
      // Not JSON: the route answers that itself.
    }
    // The route reads the body again, some behind a size check of their own
    // that reads the stream: hand them a fresh one of the same bytes.
    const headers = new Headers(c.req.raw.headers);
    headers.set("content-length", String(Buffer.byteLength(text)));
    c.req.raw = new Request(c.req.raw, { body: text, headers });
  });
  return limited instanceof Response ? limited : body;
}

const strings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : typeof v === "string" ? [v] : [];

/**
 * The organizations a request touches, as far as its route says. An id with no
 * row adds nothing: the route answers "not found" itself.
 */
async function touchedOrgs(c: Context, rule: VaultFrom, pattern: string): Promise<string[] | Response> {
  const params = paramsOf(pattern, c.req.path);
  switch (rule.kind) {
    case "own":
      return [];
    case "org":
      return [params[rule.key] ?? ""];
    case "vault": {
      let id: string | undefined;
      if (rule.from === "path") id = params[rule.key];
      else if (rule.from === "query") id = c.req.query(rule.key);
      else {
        const body = await jsonBody(c);
        if (body instanceof Response) return body;
        id = typeof body[rule.key] === "string" ? (body[rule.key] as string) : undefined;
      }
      if (!id) return [];
      const org = await orgOfVault(id);
      return org ? [org] : [];
    }
    case "bodyOrg":
    case "bodyOrgs": {
      const body = await jsonBody(c);
      if (body instanceof Response) return body;
      return strings(body[rule.key]);
    }
    case "row": {
      let ids: string[];
      if (rule.from === "path") ids = params[rule.key] ? [params[rule.key]!] : [];
      else {
        const body = await jsonBody(c);
        if (body instanceof Response) return body;
        ids = strings(body[rule.key]);
      }
      return orgsOfRows(rule.table, ids);
    }
    case "folderSwap": {
      const body = await jsonBody(c);
      if (body instanceof Response) return body;
      const ids = Array.isArray(body.cycle) ? strings(body.cycle) : [...strings(body.a), ...strings(body.b)];
      return orgsOfRows("folder", ids);
    }
  }
}

function sessionFrom(auth: SyncTokenAuth): SessionInfo {
  return {
    userId: auth.userId,
    email: auth.email,
    activeOrganizationId: auth.organizationId,
    token: { id: auth.tokenId, organizationId: auth.organizationId, agent: auth.agent, role: auth.role, name: auth.name },
  };
}

/**
 * Lets a token through to the routes it may use. A request without one, and
 * the MCP endpoint (which checks its own tokens), pass untouched.
 */
export function tokenSync(): MiddlewareHandler {
  return async (c, next) => {
    const token = bearerToken(c);
    if (!token || !token.startsWith("mcp_") || c.req.path === "/api/mcp") return next();

    const key = routeKey(c);
    const rule = key ? TOKEN_ROUTES[key] : undefined;
    if (!tokenSyncOn()) {
      return c.json(
        { error: "token_sync_off", message: "This server doesn't take tokens for syncing right now." },
        403,
      );
    }
    if (!rule || !key) {
      return c.json(
        { error: "token_not_allowed", message: "This token can't be used here. Sign in to the Baalda app instead." },
        403,
      );
    }

    const auth = await verifyTokenForSync(token, c.req.header("x-baalda-client") ?? "baalda-cli");
    if (!auth) return c.json({ error: "token_rejected", message: "The server did not accept the token." }, 401);

    const orgs = await touchedOrgs(c, rule, key.slice(key.indexOf(" ") + 1));
    if (orgs instanceof Response) return orgs;
    if (orgs.some((org) => org !== auth.organizationId)) {
      return c.json(
        { error: "token_wrong_vault", message: "This token belongs to another vault." },
        403,
      );
    }

    tokenSessions.set(c, sessionFrom(auth));
    return next();
  };
}

/**
 * `GET /api/token/session`: who the token speaks for, in the shape the app's
 * sign-in check reads (`user` + `session.activeOrganizationId`), plus the
 * token itself. A token is no sign-in, so Better Auth's own session route
 * never answers for it.
 */
export const tokenSessionRoutes = new Hono();

tokenSessionRoutes.get("/token/session", async (c) => {
  const s = tokenSessionOf(c);
  if (!s?.token) return c.json({ error: "Authentication required" }, 401);
  // The vault's name, so `baalda whoami` can say which vault the token is for.
  const { rows } = await pool.query<{ name: string }>(`SELECT name FROM organization WHERE id = $1`, [
    s.token.organizationId,
  ]);
  return c.json({
    user: { id: s.userId, email: s.email, name: s.token.name ?? "" },
    session: { activeOrganizationId: s.token.organizationId },
    token: {
      id: s.token.id,
      organizationId: s.token.organizationId,
      vaultName: rows[0]?.name ?? null,
      role: s.token.role,
      agent: s.token.agent,
    },
  });
});
