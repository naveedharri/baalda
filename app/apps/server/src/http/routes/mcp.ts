import { createHash } from "node:crypto";
import { noteTokenSeen } from "../../mcp/token-seen.js";
import { Hono } from "hono";
import { pool } from "../../db/pool.js";
import { config } from "../../config.js";
import { orgRole } from "../../permissions/lookup.js";
import { getSession } from "../session.js";
import { closeUserConnections } from "./computers.js";
import type { DocWriter } from "../../mcp/doc-writer.js";
import { handleMcpMessage, type JsonRpcRequest, type JsonRpcResponse } from "../../mcp/protocol.js";
import { HELLO_VERSIONS, MCP_VERSION, isNotification, readRevision, type McpRevision } from "../../mcp/revision.js";
import type { McpContext } from "../../mcp/service.js";
import { resolveOAuthMcpAuth } from "../../mcp/oauth.js";
import {
  bumpMcpTokenUsage,
  createMcpToken,
  listMcpConnectors,
  listMcpTokens,
  readExpiryDays,
  revokeMcpToken,
  verifyMcpToken,
  TooManyTokensError,
} from "../../mcp/tokens.js";
import { TOOLS, MANAGER_ONLY_TOOLS, TOOLS_BY_NAME } from "../../mcp/tools.js";
import {
  SKILL_CHARS_PER_UNIT,
  mcpBuckets,
  mcpSkillBuckets,
  rateLimitKey,
  toolCallCost,
  type TakeResult,
} from "../../mcp/rate-limit.js";
import { inc } from "../../metrics/sync-metrics.js";
import { vaultKeysEnabled } from "../../crypto/config.js";
import { keyRequiredResponse, VK_HEADER } from "../../crypto/transport.js";
import { keysForMint } from "../../mcp/token-keys.js";
import { readTokenSecret } from "../../mcp/token-secret.js";
import { takeHeavyTurn, takeSkillTurn } from "../admission.js";
import { allowedOrigins } from "../origins.js";

/**
 * The tool catalog every connection can reach (identical for all tokens; the
 * per-file ACL gates what each call actually touches). Surfaced to the desktop
 * so a connection card can show "which tools it has access to" without the UI
 * hard-coding the list. `access` classifies each tool for a compact badge.
 */
const TOOL_CATALOG = TOOLS.map((t) => ({
  name: t.name,
  description: t.description,
  access: t.annotations?.destructiveHint
    ? ("destructive" as const)
    : t.annotations?.readOnlyHint
      ? ("read" as const)
      : ("write" as const),
  managersOnly: MANAGER_ONLY_TOOLS.has(t.name),
}));

/**
 * Sent on every 401 from the MCP endpoint. Per the MCP auth spec (RFC 9728),
 * this points OAuth-capable clients (e.g. a Claude custom connector) at our
 * protected-resource metadata so they can discover the auth server and start
 * the OAuth flow instead of expecting a hand-pasted token.
 */
const WWW_AUTHENTICATE = `Bearer resource_metadata="${config.betterAuthUrl}/.well-known/oauth-protected-resource"`;

/**
 * The Model Context Protocol surface, part of the same server as everything
 * else (spec: MCP integration):
 *
 *   POST   /api/mcp          → the MCP endpoint AI clients connect to. Auth is a
 *                              minted MCP token (Bearer header or ?key=…). Speaks
 *                              JSON-RPC 2.0 / Streamable-HTTP (single JSON reply).
 *   GET/DELETE /api/mcp       → 405 (we don't offer a server→client SSE stream).
 *
 *   GET    /api/mcp/tokens        → list the caller's tokens for the active vault
 *   POST   /api/mcp/tokens {name} → mint a token (plaintext returned once)
 *   DELETE /api/mcp/tokens/:id    → revoke a token
 *
 * The token endpoints are session-authenticated (the desktop Settings page);
 * the /api/mcp endpoint is token-authenticated (the AI client).
 */

/**
 * Backoff for a token that keeps failing.
 *
 * Prod 2026-09-23: scripts kept POSTing a revoked/unknown token every ~20 s,
 * forever, each one a token lookup plus an OAuth lookup. After
 * {@link BAD_TOKEN_LIMIT} rejections of the SAME token inside
 * {@link BAD_TOKEN_WINDOW_MS}, it is answered 429 with `Retry-After` until the
 * window ends — no lookups. Keyed by a hash of the token, never by IP: Claude's
 * connector traffic arrives from shared egress addresses, and an OAuth client's
 * first discovery request carries NO token and is never limited.
 */
/** Most JSON-RPC messages one POST /api/mcp may carry. */
export const MCP_MAX_BATCH = 50;

/**
 * JSON-RPC error code for a rate-limited request. MCP keeps -32020 to -32099
 * for itself and asks for new codes outside JSON-RPC's own range.
 */
export const MCP_RATE_LIMITED = 429;

/** What `mcpSkillBuckets` and the skill turns are for. */
const SKILL_METHODS: ReadonlySet<string> = new Set(["skills/list", "skills/get", "resources/read"]);

/** Units owed for what was sent, on top of the one paid per call. */
function skillReadCost(responses: JsonRpcResponse[]): number {
  let units = 0;
  for (const r of responses) {
    const read = (r.result as { contents?: Array<{ text?: string; blob?: string }> } | undefined)?.contents?.[0];
    units += Math.floor((read?.text ?? read?.blob ?? "").length / SKILL_CHARS_PER_UNIT);
  }
  return units;
}

/** Which versions apps speak, so the older hello can go once nobody needs it. */
function countVersion(revision: McpRevision | JsonRpcResponse, spoken: string | undefined, body: unknown): void {
  if (typeof revision !== "string") inc(`mcp.version.refused.${revision.error?.code}`);
  else if (revision === "current") inc(`mcp.version.${MCP_VERSION}`);
  else {
    const asked = (body as { params?: { protocolVersion?: unknown } } | null)?.params?.protocolVersion;
    const said = spoken ?? (typeof asked === "string" ? asked : undefined);
    // Only names we know: anything else is the caller's own text.
    inc(`mcp.version.${said === undefined ? "unsaid" : HELLO_VERSIONS.includes(said) ? said : "other"}`);
  }
}

const BAD_TOKEN_LIMIT = 20;
const BAD_TOKEN_WINDOW_MS = 10 * 60_000;
const BAD_TOKEN_MAX_KEYS = 10_000;
const badTokens = new Map<string, { count: number; since: number }>();

function tokenKey(token: string): string {
  return createHash("sha256").update(token).digest("hex").slice(0, 32);
}

/** Seconds until this token may be tried again, or 0 when it may be now. */
function badTokenRetryAfter(token: string, now = Date.now()): number {
  const hit = badTokens.get(tokenKey(token));
  if (!hit) return 0;
  if (now - hit.since >= BAD_TOKEN_WINDOW_MS) {
    badTokens.delete(tokenKey(token));
    return 0;
  }
  return hit.count >= BAD_TOKEN_LIMIT ? Math.ceil((hit.since + BAD_TOKEN_WINDOW_MS - now) / 1000) : 0;
}

function noteBadToken(token: string, now = Date.now()): void {
  const key = tokenKey(token);
  const hit = badTokens.get(key);
  if (hit && now - hit.since < BAD_TOKEN_WINDOW_MS) {
    hit.count++;
    return;
  }
  if (badTokens.size >= BAD_TOKEN_MAX_KEYS) {
    for (const [k, v] of badTokens) if (now - v.since >= BAD_TOKEN_WINDOW_MS) badTokens.delete(k);
    if (badTokens.size >= BAD_TOKEN_MAX_KEYS) badTokens.clear();
  }
  badTokens.set(key, { count: 1, since: now });
}

/** Test seam: forget every remembered failure. */
export function resetMcpBadTokens(): void {
  badTokens.clear();
}

export interface McpDeps {
  docWriter: DocWriter;
  disconnectDoc: (vaultId: string, docId: string) => void;
  /** Broadcast a folder/note create/delete to connected apps. Same callback the
   *  registry routes use, so an AI's structural edit lands live exactly like a
   *  teammate's. */
  onRegistryChanged?: (vaultId: string, originId: string | null) => void;
  onAclChanged?: (vaultId: string, users?: readonly string[]) => void;
}

/** Pull the MCP token from an Authorization: Bearer header or a ?key=/?token= query. */
function extractToken(c: {
  req: { header: (n: string) => string | undefined; query: (n: string) => string | undefined };
}): string | null {
  const auth = c.req.header("authorization") ?? c.req.header("Authorization");
  if (auth && /^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, "").trim();
  return c.req.query("key") ?? c.req.query("token") ?? null;
}

/** Active vault: the session's active org, else the user's sole membership. */
async function resolveActiveOrg(
  userId: string,
  activeOrganizationId: string | null,
): Promise<string | null> {
  if (activeOrganizationId) return activeOrganizationId;
  const { rows } = await pool.query<{ organizationId: string }>(
    `SELECT "organizationId" FROM member WHERE "userId" = $1`,
    [userId],
  );
  return rows.length === 1 ? rows[0].organizationId : null;
}

export function createMcpRoutes(deps: McpDeps): Hono {
  const app = new Hono();

  // ── The MCP endpoint (token- OR OAuth-authenticated) ──────────────────────
  // Two ways in, both resolving to the SAME (user, vault) McpAuth:
  //   1. a minted `mcp_` token (Bearer header or ?key=) — desktop power users;
  //   2. an OAuth 2.1 access token (Bearer header) from the custom-connector
  //      flow — the vault comes from the user's consent-screen choice.
  app.post("/mcp", async (c) => {
    const token = extractToken(c);
    const client = c.req.header("user-agent") ?? c.req.header("User-Agent") ?? null;
    const wait = token ? badTokenRetryAfter(token) : 0;
    if (wait > 0) {
      c.header("Retry-After", String(wait));
      return c.json(
        {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32001, message: "Too many failed attempts with this token. Mint a new one in Baalda." },
        },
        429,
      );
    }
    let auth = token ? await verifyMcpToken(token, undefined, { client }) : null;
    let noVault = false;
    if (!auth) {
      auth = await resolveOAuthMcpAuth(c.req.raw.headers, undefined, (reason) => {
        noVault = reason === "no_vault_selected";
      });
    }
    if (!auth) {
      if (token) noteBadToken(token);
      c.header("WWW-Authenticate", WWW_AUTHENTICATE);
      c.header("Access-Control-Expose-Headers", "WWW-Authenticate");
      return c.json(
        {
          jsonrpc: "2.0",
          id: null,
          error: {
            code: -32001,
            message: noVault
              ? "Unauthorized: signed in, but no vault is selected for this connection. Log in to the connector again and pick a vault."
              : "Unauthorized: authentication required",
          },
        },
        401,
      );
    }

    // The per-call vault keys this token unwrapped (auth.vaultKeys) live only
    // for this request: zero them however it ends.
    try {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json(
        { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } },
        400,
      );
    }

    // Which MCP version this is, and is it said the way that version asks
    // (mcp/revision.ts)? Refused before anything is spent or run.
    const spoken = c.req.header("mcp-protocol-version");
    const revision = readRevision(body, {
      version: spoken,
      method: c.req.header("mcp-method"),
      name: c.req.header("mcp-name"),
    });
    countVersion(revision, spoken, body);
    const origin = c.req.header("origin");
    // Counted, not refused: every call needs a token, which no web page has.
    if (origin && !allowedOrigins().includes(origin)) inc("mcp.origin.unknown");
    if (typeof revision !== "string") return c.json(revision, 400);
    // Nobody waits for an answer to these, and we act on none of them.
    if (revision === "current" && isNotification(body)) return c.body(null, 202);

    const ctx: McpContext = {
      auth,
      docWriter: deps.docWriter,
      disconnectDoc: deps.disconnectDoc,
      // No origin to skip: an MCP client isn't a vault-channel subscriber, so
      // every connected app should hear about this write.
      onRegistryChanged: (vaultId) => deps.onRegistryChanged?.(vaultId, null),
      onAclChanged: deps.onAclChanged,
    };

    // A batch (array) or a single message. Notifications yield no response.
    const messages = Array.isArray(body) ? body : [body];
    // Bound the work one request can ask for: every message is a tool call run
    // in sequence, and an unbounded batch is unbounded cost per request. The
    // current MCP revision dropped JSON-RPC batching altogether, so no client
    // that follows it comes near this.
    if (messages.length > MCP_MAX_BATCH) {
      return c.json(
        {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: `Batch too large: at most ${MCP_MAX_BATCH} messages per request` },
        },
        400,
      );
    }
    // A file can be megabytes and a batch is answered whole, so one at a time.
    if (messages.length > 1 && messages.filter((m) => (m as JsonRpcRequest)?.method === "resources/read").length > 1) {
      return c.json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Read one resource per request" } }, 400);
    }
    // Rate limit, per connection and per call: the whole request is paid for up
    // front, all or nothing, so a batch counts every call in it and a refused
    // request ran nothing (a client can retry it whole).
    const calls = messages.filter((m) => (m as JsonRpcRequest)?.method === "tools/call") as JsonRpcRequest[];
    const skillReads = messages.filter((m) => SKILL_METHODS.has((m as JsonRpcRequest)?.method)).length;
    const cost = calls.reduce((n, m) => {
      const p = (m.params ?? {}) as { name?: unknown; arguments?: unknown };
      return n + toolCallCost(p.name, p.arguments);
    }, 0);
    // One call heavier than the whole bucket waits for a full one; a batch
    // that heavy could never be paid and must be split.
    const tooBig = calls.length > 1 && cost > mcpBuckets.burst;
    const key = rateLimitKey(auth);
    let taken: TakeResult = tooBig
      ? { ok: false, retryAfterSeconds: Math.ceil((mcpBuckets.burst * 60) / mcpBuckets.perMinute) }
      : { ok: true };
    let refusedSkills = false;
    if (taken.ok && skillReads > 0) {
      taken = mcpSkillBuckets.take(key, skillReads);
      refusedSkills = !taken.ok;
    }
    if (taken.ok && calls.length > 0) taken = mcpBuckets.take(key, Math.min(cost, mcpBuckets.burst));
    if (!taken.ok) {
      inc("mcp.ratelimited");
      // Per tool too, so a client dashboard's error rate can be matched to it.
      for (const m of refusedSkills ? [] : calls) {
        const name = (m.params as { name?: unknown } | undefined)?.name;
        if (typeof name === "string" && TOOLS_BY_NAME.has(name)) inc(`mcp.tool.${name}.ratelimited`);
      }
      if (refusedSkills) inc("mcp.skills.ratelimited");
      c.header("Retry-After", String(taken.retryAfterSeconds));
      const isBatch = Array.isArray(body);
      const message = tooBig
        ? "Rate limit: this batch costs more than one request may spend. Send fewer tool calls per request."
        : refusedSkills
          ? `Rate limit: too many skill reads on this connection. Retry in ${taken.retryAfterSeconds}s.`
          : `Rate limit: too many tool calls on this connection. Slow down and retry in ${taken.retryAfterSeconds}s. For large vaults, page list_notes with limit and cursor (cheap) instead of listing the whole vault.`;
      const ids = isBatch ? messages.map((m) => (m as JsonRpcRequest)?.id ?? null) : [(body as JsonRpcRequest)?.id ?? null];
      const errors = ids.map((id) => ({
        jsonrpc: "2.0" as const,
        id,
        error: { code: MCP_RATE_LIMITED, message, data: { retryAfterSeconds: taken.retryAfterSeconds } },
      }));
      return c.json(isBatch ? errors : errors[0], 429);
    }

    // A turn among the heavy requests, taken only now: the token is verified,
    // the body read and the rate limit paid (http/admission.ts). Counted per
    // person, so more tokens don't mean more turns. Skill files have turns of
    // their own: Claude asks for hundreds at once, and they must not hold up
    // anyone's notes. The rest is fixed text and needs none.
    const turn =
      calls.length > 0
        ? await takeHeavyTurn(c, auth.userId)
        : skillReads > 0
          ? await takeSkillTurn(c, auth.userId)
          : null;
    if (turn instanceof Response) return turn;
    const responses: JsonRpcResponse[] = [];
    try {
      for (const m of messages) {
        const res = await handleMcpMessage(m as JsonRpcRequest, ctx, revision);
        if (res) responses.push(res);
      }
    } finally {
      turn?.();
    }
    if (skillReads > 0) mcpSkillBuckets.charge(key, skillReadCost(responses));

    // Attribute real tool work to the connection (token-auth only; OAuth has no row).
    if (auth.tokenId) bumpMcpTokenUsage(auth.tokenId, calls.length);

    if (responses.length === 0) return c.body(null, 202); // notifications only
    if (Array.isArray(body)) return c.json(responses);
    const unknown = revision === "current" && responses[0].error?.code === -32601;
    return c.json(responses[0], unknown ? 404 : 200);
    } finally {
      zeroAuthKeys(auth);
    }
  });

  // No server-initiated stream; be explicit so clients fall back to POST-only.
  const noStream = (c: { text: (t: string, s: 405) => Response }) =>
    c.text("Method Not Allowed", 405);
  app.get("/mcp", noStream);
  app.delete("/mcp", noStream);

  // ── Token management (session-authenticated; used by desktop Settings) ─────
  app.get("/mcp/tokens", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const org = await resolveActiveOrg(session.userId, session.activeOrganizationId);
    if (!org) return c.json({ error: "No active vault" }, 400);
    if (!(await orgRole(org, session.userId))) {
      return c.json({ error: "Not a member of this vault" }, 403);
    }
    const auth = { userId: session.userId, organizationId: org };
    const [tokens, connectors] = await Promise.all([listMcpTokens(auth), listMcpConnectors(auth)]);
    // `tools` is the catalog every connection can reach — the desktop shows it
    // as "tools it has access to" per connection. `connectors`: AI apps that
    // signed in themselves (no token), so the app can see an AI is connected.
    return c.json({ tokens, connectors, tools: TOOL_CATALOG });
  });

  app.post("/mcp/tokens", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const org = await resolveActiveOrg(session.userId, session.activeOrganizationId);
    if (!org) return c.json({ error: "No active vault" }, 400);
    if (!(await orgRole(org, session.userId))) {
      return c.json({ error: "Not a member of this vault" }, 403);
    }
    const body = (await c.req.json().catch(() => ({}))) as { name?: unknown; expiresInDays?: unknown };
    const expiresInDays = readExpiryDays(body.expiresInDays);
    if (expiresInDays === undefined) return c.json({ error: "Choose an end date between 1 day and 10 years", code: "invalid_expiry" }, 400);
    const name =
      typeof body.name === "string" && body.name.trim() ? body.name.trim() : "MCP token";
    // A key the app presents (X-Baalda-VK) is still wrapped under the new
    // token's secret; without one the token uses the server's copy. Refused
    // only for a keyed vault the server has no key for.
    let vaultKeys: Array<{ vaultId: string; key: Buffer; generation: number }> = [];
    try {
    if (vaultKeysEnabled()) {
      const mint = await keysForMint(org, c.req.header(VK_HEADER), pool);
      if (mint.missing.length > 0) {
        return keyRequiredResponse(c, mint.missing[0] ?? null);
      }
      vaultKeys = mint.keys;
    }
    const { token, row } = await createMcpToken(
      { userId: session.userId, organizationId: org },
      name,
      pool,
      vaultKeys,
      expiresInDays,
    );
    await noteTokenSeen(row.id, session);
    // The plaintext token is returned exactly once.
    return c.json({ token, ...row }, 201);
    } catch (err) {
      if (err instanceof TooManyTokensError) return c.json({ error: err.message, code: err.code, message: err.message }, 409);
      throw err;
    } finally {
      for (const k of vaultKeys) k.key.fill(0);
    }
  });

  // The token again, to copy (only its own person, still a member).
  app.get("/mcp/tokens/:id/secret", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const org = await resolveActiveOrg(session.userId, session.activeOrganizationId);
    if (!org || !(await orgRole(org, session.userId))) return c.json({ error: "Token not found" }, 404);
    const found = await readTokenSecret(c.req.param("id"), session.userId, org);
    c.header("Cache-Control", "no-store");
    if ("token" in found) {
      await noteTokenSeen(c.req.param("id"), session);
      return c.json({ token: found.token });
    }
    if (found.missing === "token") return c.json({ error: "Token not found" }, 404);
    return c.json({ error: "not_kept", code: "not_kept", message: "This token can't be shown again" }, 409);
  });

  app.delete("/mcp/tokens/:id", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const revoked = await revokeMcpToken(session.userId, c.req.param("id"));
    if (!revoked) return c.json({ error: "Token not found" }, 404);
    // A command line syncing with it (#435) stops now, not when its socket
    // tokens run out: their live sockets close, and only it fails to
    // reconnect (the person's apps reconnect at once, as after "Sign it out").
    closeUserConnections(session.userId);
    return c.json({ revoked: c.req.param("id") });
  });

  return app;
}

/** Zero the vault keys an MCP request unwrapped for itself (never the cache's). */
export function zeroAuthKeys(auth: { vaultKeys?: Map<string, { key: Buffer }> } | null): void {
  if (!auth?.vaultKeys) return;
  for (const held of auth.vaultKeys.values()) held.key.fill(0);
  auth.vaultKeys.clear();
}
